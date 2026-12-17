import { createClient } from 'redis';
import { config } from '../../config/index.js';

const GENERATION_KEY = 'accounting-cache:generation';
const CACHE_READ_TIMEOUT_MS = 50;
const CACHE_WRITE_TIMEOUT_MS = 50;
const CACHE_INVALIDATION_TIMEOUT_MS = 1_000;
const CACHE_CONNECTION_TIMEOUT_MS = 1_000;
export const MAX_CACHE_TTL_SECONDS = 300;
export const CACHE_INVALIDATION_BYPASS_MS = (MAX_CACHE_TTL_SECONDS * 1_000) + 60_000;
const LOCAL_CACHE_MAX_ENTRIES = 500;
const LOCAL_CACHE_TTL_SAFETY_MARGIN_MS = 1_000;

export interface CacheStore {
  get(key: string): Promise<string | null>;
  mGet(keys: string[]): Promise<(string | null)[]>;
  set(key: string, value: string, options: { EX: number }): Promise<unknown>;
  incr(key: string): Promise<number>;
}

type LocalCacheEntry = {
  value: string;
  expiresAt: number;
};

const redisClient = config.redisUrl
  ? createClient({
    url: config.redisUrl,
    socket: {
      connectTimeout: 1_000,
      reconnectStrategy: (retries) => (retries < 1 ? 250 : false),
    },
  })
  : null;

redisClient?.on('error', (error) => {
  console.warn('[ACCOUNTING_REDIS_CLIENT_ERROR]', error);
});

const redisStore: CacheStore | null = redisClient
  ? {
    get: (key) => redisClient.get(key),
    mGet: (keys) => redisClient.mGet(keys),
    set: (key, value, options) => redisClient.set(key, value, options),
    incr: (key) => redisClient.incr(key),
  }
  : null;

let connectionPromise: Promise<boolean> | null = null;
let redisUnavailableUntil = 0;

const getRedisStore = async (): Promise<CacheStore | null> => {
  if (!redisClient || !redisStore || Date.now() < redisUnavailableUntil) return null;
  if (redisClient.isReady) return redisStore;
  if (redisClient.isOpen) {
    if (!connectionPromise) return null;
    const connected = await waitForConnection(connectionPromise);
    return connected && redisClient.isReady ? redisStore : null;
  }

  if (!connectionPromise) {
    connectionPromise = redisClient.connect()
      .then(() => redisClient.isReady)
      .catch((error: unknown) => {
        redisUnavailableUntil = Date.now() + 5_000;
        console.warn('[ACCOUNTING_REDIS_CONNECT_FAILED] Falling back to PostgreSQL', error);
        return false;
      })
      .finally(() => {
        connectionPromise = null;
      });
  }

  const connected = await waitForConnection(connectionPromise);
  return connected && redisClient.isReady ? redisStore : null;
};

async function waitForConnection(connection: Promise<boolean>): Promise<boolean> {
  const result = await withTimeout(connection, CACHE_CONNECTION_TIMEOUT_MS);
  return 'timedOut' in result ? false : result.value;
}

async function withTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
): Promise<{ value: T } | { timedOut: true }> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation.then((value) => ({ value })),
      new Promise<{ timedOut: true }>((resolve) => {
        timeoutId = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
      }),
    ]);
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

function normalizeTtl(ttlSeconds: number): number {
  if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) return 1;
  return Math.min(MAX_CACHE_TTL_SECONDS, Math.floor(ttlSeconds));
}

export class CacheService {
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private readonly localCache = new Map<string, LocalCacheEntry>();
  private cacheBypassUntil = 0;
  private localGeneration = 0;

  constructor(
    private readonly storeProvider: () => Promise<CacheStore | null> = getRedisStore,
  ) {}

  async getOrLoad<T>(key: string, ttlSeconds: number, load: () => Promise<T>): Promise<T> {
    const ttl = normalizeTtl(ttlSeconds);
    let store = await this.getStore();
    let version = '0';
    let versionKnown = false;
    const loadGeneration = this.localGeneration;

    if (store) {
      const storeForRead = store;
      try {
        const generationRead = await this.readWithTimeout(
          () => storeForRead.mGet([GENERATION_KEY]),
        );
        if ('timedOut' in generationRead) {
          store = null;
        } else {
          if (generationRead.value.length !== 1) {
            throw new Error('Invalid accounting cache generation response');
          }
          version = generationRead.value[0] ?? '0';
          versionKnown = true;

          const valueRead = await this.readWithTimeout(
            () => storeForRead.mGet([this.valueKeyFor(version, key)]),
          );
          if ('timedOut' in valueRead) {
            store = null;
          } else if (valueRead.value.length !== 1) {
            throw new Error('Invalid accounting cache value response');
          } else {
            const cachedValue = valueRead.value[0];
            if (cachedValue === null) {
              const localCacheKey = `${loadGeneration}:${this.keyFor(version, key)}`;
              const localValue = this.getLocalValue(localCacheKey);
              if (localValue !== null) {
                try {
                  return JSON.parse(localValue) as T;
                } catch (error) {
                  this.localCache.delete(localCacheKey);
                  console.warn('[ACCOUNTING_CACHE_LOCAL_VALUE_INVALID]', error);
                }
              }
            } else {
            try {
              const entry: unknown = JSON.parse(cachedValue);
              if (
                typeof entry === 'object'
                && entry !== null
                && 'version' in entry
                && 'value' in entry
                && typeof entry.value === 'string'
              ) {
                if (entry.version === version) return JSON.parse(entry.value) as T;
              } else {
                console.warn('[ACCOUNTING_CACHE_VALUE_INVALID] Refreshing from PostgreSQL');
              }
            } catch (error) {
              console.warn('[ACCOUNTING_CACHE_VALUE_INVALID] Refreshing from PostgreSQL', error);
            }
            }
          }
        }
      } catch (error) {
        console.warn('[ACCOUNTING_CACHE_READ_FAILED] Falling back to PostgreSQL', error);
        store = null;
      }
    }

    const cacheKey = `${loadGeneration}:${versionKnown ? this.keyFor(version, key) : `offline:${key}`}`;
    const pending = this.inFlight.get(cacheKey);
    if (pending) return pending as Promise<T>;

    const request = load().then((value) => {
      if (!store) {
        this.inFlight.delete(cacheKey);
        return value;
      }

      try {
        const serialized = JSON.stringify(value);
        if (serialized === undefined) {
          this.inFlight.delete(cacheKey);
          return value;
        }
        const storedValue = JSON.stringify({ version, value: serialized });
        const localExpiresAt = Date.now()
          + ttl * 1_000
          - LOCAL_CACHE_TTL_SAFETY_MARGIN_MS;
        void withTimeout(
          store.set(this.valueKeyFor(version, key), storedValue, { EX: ttl }),
          CACHE_WRITE_TIMEOUT_MS,
        )
          .then((write) => {
            if (
              'timedOut' in write
              || this.localGeneration !== loadGeneration
              || Date.now() < this.cacheBypassUntil
            ) {
              return;
            }
            if (localExpiresAt > Date.now()) {
              this.setLocalValue(cacheKey, serialized, localExpiresAt);
            }
          })
          .catch((error: unknown) => {
            console.warn('[ACCOUNTING_CACHE_WRITE_FAILED] Returning PostgreSQL result', error);
          })
          .finally(() => this.inFlight.delete(cacheKey));
      } catch (error) {
        console.warn('[ACCOUNTING_CACHE_WRITE_FAILED] Returning PostgreSQL result', error);
        this.inFlight.delete(cacheKey);
      }
      return value;
    }, (error: unknown) => {
      this.inFlight.delete(cacheKey);
      throw error;
    });

    this.inFlight.set(cacheKey, request);
    return request;
  }

  async invalidate(): Promise<void> {
    this.localCache.clear();
    this.localGeneration += 1;

    try {
      const storeRead = await withTimeout(
        Promise.resolve().then(() => this.storeProvider()),
        CACHE_INVALIDATION_TIMEOUT_MS,
      );
      if ('timedOut' in storeRead || !storeRead.value) {
        this.activateCacheBypass();
        console.warn('[ACCOUNTING_CACHE_INVALIDATE_FAILED] Redis unavailable; bypassing cache reads');
        return;
      }

      const increment = await withTimeout(
        storeRead.value.incr(GENERATION_KEY),
        CACHE_READ_TIMEOUT_MS,
      );
      if ('timedOut' in increment) {
        this.activateCacheBypass();
        console.warn('[ACCOUNTING_CACHE_INVALIDATE_FAILED] Redis INCR timed out; bypassing cache reads');
        return;
      }
      this.cacheBypassUntil = 0;
    } catch (error) {
      this.activateCacheBypass();
      console.warn('[ACCOUNTING_CACHE_INVALIDATE_FAILED] Bypassing cache reads', error);
    }
  }

  async close(): Promise<void> {
    if (!redisClient?.isReady) return;
    try {
      await redisClient.quit();
    } catch (error) {
      console.warn('[ACCOUNTING_REDIS_SHUTDOWN_FAILED]', error);
    }
  }

  initialize(): void {
    void this.getStore();
  }

  private async getStore(): Promise<CacheStore | null> {
    if (Date.now() < this.cacheBypassUntil) return null;
    try {
      return await this.storeProvider();
    } catch (error) {
      console.warn('[ACCOUNTING_REDIS_UNAVAILABLE] Falling back to PostgreSQL', error);
      return null;
    }
  }

  private activateCacheBypass(): void {
    this.cacheBypassUntil = Math.max(
      this.cacheBypassUntil,
      Date.now() + CACHE_INVALIDATION_BYPASS_MS,
    );
  }

  private keyFor(version: string, key: string): string {
    return `accounting-cache:${version}:${key}`;
  }

  private valueKeyFor(version: string, key: string): string {
    return `accounting-cache:${version}:value:${key}`;
  }

  private getLocalValue(key: string): string | null {
    const entry = this.localCache.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      this.localCache.delete(key);
      return null;
    }

    this.localCache.delete(key);
    this.localCache.set(key, entry);
    return entry.value;
  }

  private setLocalValue(key: string, value: string, expiresAt: number): void {
    for (const [cachedKey, entry] of this.localCache) {
      if (entry.expiresAt <= Date.now()) this.localCache.delete(cachedKey);
    }
    if (this.localCache.size >= LOCAL_CACHE_MAX_ENTRIES && !this.localCache.has(key)) {
      const oldestKey = this.localCache.keys().next().value;
      if (oldestKey !== undefined) this.localCache.delete(oldestKey);
    }
    this.localCache.delete(key);
    this.localCache.set(key, { value, expiresAt });
  }

  private async readWithTimeout<T>(
    read: () => Promise<T>,
  ): Promise<{ value: T } | { timedOut: true }> {
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        read().then((value) => ({ value })),
        new Promise<{ timedOut: true }>((resolve) => {
          timeoutId = setTimeout(() => resolve({ timedOut: true }), CACHE_READ_TIMEOUT_MS);
        }),
      ]);
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
    }
  }
}

export const accountingCacheService = new CacheService();
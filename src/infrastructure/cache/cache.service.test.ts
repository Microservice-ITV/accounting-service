import assert from 'node:assert/strict';
import test from 'node:test';
import { CacheService, type CacheStore } from './cache.service.js';

class MemoryCacheStore implements CacheStore {
  private readonly values = new Map<string, { value: string; expiresAt: number | null }>();
  multiReads = 0;

  async get(key: string): Promise<string | null> {
    return this.read(key);
  }

  async mGet(keys: string[]): Promise<(string | null)[]> {
    this.multiReads += 1;
    return keys.map((key) => this.read(key));
  }

  async set(key: string, value: string, options: { EX: number }): Promise<string> {
    this.values.set(key, { value, expiresAt: Date.now() + options.EX * 1_000 });
    return 'OK';
  }

  async incr(key: string): Promise<number> {
    const value = Number(this.read(key) ?? '0') + 1;
    this.values.set(key, { value: String(value), expiresAt: null });
    return value;
  }

  private read(key: string): string | null {
    const entry = this.values.get(key);
    if (!entry) return null;
    if (entry.expiresAt !== null && entry.expiresAt <= Date.now()) {
      this.values.delete(key);
      return null;
    }
    return entry.value;
  }
}

test('cache-aside returns cached values and reloads after generation invalidation', async () => {
  const store = new MemoryCacheStore();
  const cache = new CacheService(async () => store);
  let loads = 0;
  const load = async () => ({ value: ++loads });

  assert.deepEqual(await cache.getOrLoad('accounts:list', 30, load), { value: 1 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(await cache.getOrLoad('accounts:list', 30, load), { value: 1 });
  assert.equal(store.multiReads, 4);
  await cache.invalidate();
  assert.deepEqual(await cache.getOrLoad('accounts:list', 30, load), { value: 2 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(await cache.getOrLoad('accounts:list', 30, load), { value: 2 });
  assert.equal(loads, 2);
});

test('concurrent cache misses share one database load', async () => {
  const store = new MemoryCacheStore();
  const cache = new CacheService(async () => store);
  let loads = 0;
  const load = async () => {
    loads += 1;
    await new Promise((resolve) => setTimeout(resolve, 5));
    return ['account'];
  };

  const [first, second] = await Promise.all([
    cache.getOrLoad('accounts:list', 30, load),
    cache.getOrLoad('accounts:list', 30, load),
  ]);

  assert.deepEqual(first, ['account']);
  assert.deepEqual(second, ['account']);
  assert.equal(loads, 1);
});

test('cache provider failures fall back to the database loader', async () => {
  const cache = new CacheService(async () => {
    throw new Error('Redis offline');
  });
  let loads = 0;

  const result = await cache.getOrLoad('accounts:list', 30, async () => {
    loads += 1;
    return ['account'];
  });

  assert.deepEqual(result, ['account']);
  assert.equal(loads, 1);
});

test('Redis read failures fall back to the database loader', async () => {
  const store = new MemoryCacheStore();
  store.mGet = async () => {
    throw new Error('Redis read failed');
  };
  const cache = new CacheService(async () => store);
  let loads = 0;

  const result = await cache.getOrLoad('accounts:list', 30, async () => {
    loads += 1;
    return ['account'];
  });

  assert.deepEqual(result, ['account']);
  assert.equal(loads, 1);
});

test('cache values expire using the requested TTL', async () => {
  const store = new MemoryCacheStore();
  const cache = new CacheService(async () => store);
  let loads = 0;
  const load = async () => ++loads;

  assert.equal(await cache.getOrLoad('accounts:list', 1, load), 1);
  await new Promise((resolve) => setTimeout(resolve, 1_050));
  assert.equal(await cache.getOrLoad('accounts:list', 1, load), 2);
  assert.equal(loads, 2);
});

test('Redis read timeout falls back to PostgreSQL loader', async () => {
  const store = new MemoryCacheStore();
  store.mGet = async () => new Promise<(string | null)[]>(() => undefined);
  const cache = new CacheService(async () => store);
  let loads = 0;

  const result = await cache.getOrLoad('accounts:list', 30, async () => {
    loads += 1;
    return ['database-result'];
  });

  assert.deepEqual(result, ['database-result']);
  assert.equal(loads, 1);
});

test('Redis INCR timeout activates cache bypass', async () => {
  const store = new MemoryCacheStore();
  store.incr = async () => new Promise<number>(() => undefined);
  const cache = new CacheService(async () => store);
  let loads = 0;

  await cache.invalidate();
  const result = await cache.getOrLoad('accounts:list', 30, async () => {
    loads += 1;
    return ['database-result'];
  });

  assert.deepEqual(result, ['database-result']);
  assert.equal(loads, 1);
});

test('Redis INCR failure activates cache bypass', async () => {
  const store = new MemoryCacheStore();
  store.incr = async () => {
    throw new Error('INCR failed');
  };
  const cache = new CacheService(async () => store);
  let loads = 0;

  await cache.invalidate();
  const result = await cache.getOrLoad('accounts:list', 30, async () => {
    loads += 1;
    return ['database-result'];
  });

  assert.deepEqual(result, ['database-result']);
  assert.equal(loads, 1);
});

test('invalidation waits a bounded time for Redis connection startup', async () => {
  const store = new MemoryCacheStore();
  const cache = new CacheService(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    return store;
  });

  await cache.invalidate();
  assert.equal(await store.get('accounting-cache:generation'), '1');
});

test('concurrent cache loading cannot overwrite a newer Redis generation', async () => {
  const store = new MemoryCacheStore();
  const cache = new CacheService(async () => store);
  let oldLoads = 0;

  const oldLoad = cache.getOrLoad('accounts:list', 30, async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    oldLoads += 1;
    return { value: 'old' };
  });

  await new Promise((resolve) => setTimeout(resolve, 5));
  await cache.invalidate();
  const oldResult = await oldLoad;

  let newLoads = 0;
  const newResult = await cache.getOrLoad('accounts:list', 30, async () => {
    newLoads += 1;
    return { value: 'new' };
  });

  assert.deepEqual(oldResult, { value: 'old' });
  assert.deepEqual(newResult, { value: 'new' });
  assert.equal(oldLoads, 1);
  assert.equal(newLoads, 1);
});

test('read timeout does not return stale local cache values', async () => {
  const store = new MemoryCacheStore();
  const cache = new CacheService(async () => store);

  assert.equal(await cache.getOrLoad('accounts:list', 30, async () => 'cached'), 'cached');
  await new Promise((resolve) => setImmediate(resolve));

  store.mGet = async () => new Promise<(string | null)[]>(() => undefined);
  let loads = 0;
  const result = await cache.getOrLoad('accounts:list', 30, async () => {
    loads += 1;
    return 'from-postgresql';
  });

  assert.equal(result, 'from-postgresql');
  assert.equal(loads, 1);
});

test('Redis value-read timeout bypasses an existing local cache entry', async () => {
  const store = new MemoryCacheStore();
  const cache = new CacheService(async () => store);

  assert.equal(await cache.getOrLoad('accounts:list', 30, async () => 'cached'), 'cached');
  await new Promise((resolve) => setImmediate(resolve));

  let reads = 0;
  store.mGet = async (keys) => {
    reads += 1;
    if (reads === 1) return ['0'];
    if (keys[0]?.includes(':value:')) {
      return new Promise<(string | null)[]>(() => undefined);
    }
    return [null];
  };

  let loads = 0;
  const result = await cache.getOrLoad('accounts:list', 30, async () => {
    loads += 1;
    return 'from-postgresql';
  });

  assert.equal(result, 'from-postgresql');
  assert.equal(loads, 1);
});
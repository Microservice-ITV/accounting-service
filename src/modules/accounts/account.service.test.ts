import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Prisma, type Account } from '@prisma/client';
import { AccountApplicationError } from './errors/account.error.js';
import type { IAccountRepository } from './interfaces/account.repository.interface.js';
import type { AccountInput } from './interfaces/account.types.js';
import { AccountService } from './services/account.service.js';
import type { AccountCache } from './services/account.service.js';

const account = (overrides: Partial<Account> = {}): Account => ({
  id: 'account-1',
  code: '1000',
  name: 'Cash',
  type: 'ASSET',
  status: 'ACTIVE',
  statusDomain: 'ACCOUNT',
  description: null,
  parentId: null,
  createdAt: new Date(),
  updatedAt: new Date(),
  ...overrides,
});

function repository(overrides: Partial<IAccountRepository> = {}): IAccountRepository {
  return {
    list: async () => [],
    findByCode: async () => null,
    findWithParentByCode: async () => null,
    create: async () => ({ ...account(), parent: null }),
    updateByCode: async () => ({ ...account(), parent: null }),
    ...overrides,
  };
}

function cache(overrides: Partial<AccountCache> = {}): AccountCache {
  return {
    getOrLoad: async (_key, _ttl, load) => load(),
    invalidate: async () => undefined,
    ...overrides,
  };
}

const validInput: AccountInput = {
  code: ' 1100 ',
  name: ' Bank ',
  type: 'ASSET',
};

test('AccountService normalizes create values and applies active default', async () => {
  let createdData: Parameters<IAccountRepository['create']>[0] | undefined;
  const service = new AccountService(repository({
    create: async (data) => {
      createdData = data;
      return { ...account({ code: '1100', name: 'Bank' }), parent: null };
    },
  }));

  await service.create(validInput);

  assert.equal(createdData?.code, '1100');
  assert.equal(createdData?.name, 'Bank');
  assert.equal(createdData?.status, 'ACTIVE');
  assert.equal(createdData?.description, null);
});

test('AccountService resolves a parent and rejects a missing parent', async () => {
  const parent = account({ id: 'parent-1', code: '1000' });
  let createdData: Parameters<IAccountRepository['create']>[0] | undefined;
  const service = new AccountService(repository({
    findByCode: async (code) => code === '1000' ? parent : null,
    create: async (data) => {
      createdData = data;
      return { ...account(), parent: null };
    },
  }));

  await service.create({ ...validInput, parentCode: '1000' });
  assert.equal(createdData?.parentId, 'parent-1');

  await assert.rejects(
    service.create({ ...validInput, parentCode: '9999' }),
    (error: unknown) => error instanceof AccountApplicationError && error.statusCode === 400,
  );
});

test('AccountService rejects self-parenting', async () => {
  const service = new AccountService(repository({
    findByCode: async (code) => account({ code }),
  }));

  await assert.rejects(
    service.update('1100', { ...validInput, code: '1100', parentCode: '1100' }),
    (error: unknown) => error instanceof AccountApplicationError && /own parent/.test(error.message),
  );
});

test('AccountService preserves status on update when omitted and toggles status', async () => {
  let updatedStatus: string | undefined;
  const service = new AccountService(repository({
    findByCode: async () => account({ status: 'INACTIVE' }),
    findWithParentByCode: async () => ({ ...account(), parent: null }),
    updateByCode: async (_code, data) => {
      updatedStatus = typeof data.status === 'string' ? data.status : data.status?.set;
      return { ...account({ status: updatedStatus ?? 'ACTIVE' }), parent: null };
    },
  }));

  await service.update('1000', validInput);
  assert.equal(updatedStatus, 'INACTIVE');

  await service.toggleStatus('1000');
  assert.equal(updatedStatus, 'ACTIVE');
});

test('AccountService returns null for update when the account does not exist', async () => {
  const service = new AccountService(repository());
  assert.equal(await service.update('missing', validInput), null);
});

test('AccountService maps account-code uniqueness conflicts to HTTP conflict errors', async () => {
  const service = new AccountService(repository({
    create: async () => {
      throw new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: 'test',
        meta: { target: ['code'] },
      });
    },
  }));

  await assert.rejects(
    service.create(validInput),
    (error: unknown) => error instanceof AccountApplicationError && error.statusCode === 409,
  );
});

test('AccountService caches account list with accounts:list', async () => {
  let loads = 0;
  let loadKey: string | undefined;
  let loadTtl: number | undefined;
  const service = new AccountService(repository({
    list: async () => {
      loads += 1;
      return [{ ...account(), parent: null }];
    },
  }), cache({
    getOrLoad: async (key, ttl, load) => {
      loadKey = key;
      loadTtl = ttl;
      return load();
    },
  }));

  await service.list();
  assert.equal(loadKey, 'accounts:list');
  assert.equal(loadTtl, 300);
  assert.equal(loads, 1);
});

test('AccountService repeated list GET reuses cached data', async () => {
  let loads = 0;
  let cached: unknown;
  const service = new AccountService(repository({
    list: async () => {
      loads += 1;
      return [{ ...account(), parent: null }];
    },
  }), cache({
    getOrLoad: async <T>(key: string, _ttl: number, load: () => Promise<T>): Promise<T> => {
      if (cached !== undefined && key === 'accounts:list') return cached as T;
      const loaded = await load();
      cached = loaded;
      return loaded;
    },
  }));

  const first = await service.list();
  const second = await service.list();

  assert.deepEqual(second, first);
  assert.equal(loads, 1);
});

test('AccountService uses separate cache keys for different account codes', async () => {
  const keys: string[] = [];
  const loads: string[] = [];
  const service = new AccountService(repository({
    findWithParentByCode: async (code) => {
      loads.push(code);
      return { ...account({ code }), parent: null };
    },
  }), cache({
    getOrLoad: async (key, _ttl, load) => {
      keys.push(key);
      return load();
    },
  }));

  await service.getByCode('1000');
  await service.getByCode('1000/part');

  assert.deepEqual(keys, [
    'accounts:by-code:1000',
    'accounts:by-code:1000%2Fpart',
  ]);
  assert.deepEqual(loads, ['1000', '1000/part']);
});

test('AccountService create invalidates cache only after a successful write', async () => {
  let invalidations = 0;
  const service = new AccountService(repository({
    create: async (data) => ({ ...account({ code: String(data.code) }), parent: null }),
  }), cache({
    invalidate: async () => {
      invalidations += 1;
    },
  }));

  await service.create(validInput);
  assert.equal(invalidations, 1);
});

test('AccountService update invalidates cache only after a successful write', async () => {
  let invalidations = 0;
  const service = new AccountService(repository({
    findByCode: async () => account(),
    updateByCode: async () => ({ ...account(), parent: null }),
  }), cache({
    invalidate: async () => {
      invalidations += 1;
    },
  }));

  await service.update('1000', validInput);
  assert.equal(invalidations, 1);
});

test('AccountService toggle-status invalidates cache only after a successful write', async () => {
  let invalidations = 0;
  const service = new AccountService(repository({
    findByCode: async () => account({ status: 'ACTIVE' }),
    updateByCode: async () => ({ ...account({ status: 'INACTIVE' }), parent: null }),
  }), cache({
    invalidate: async () => {
      invalidations += 1;
    },
  }));

  await service.toggleStatus('1000');
  assert.equal(invalidations, 1);
});

test('AccountService database write failures do not invalidate cache or report success', async () => {
  let invalidations = 0;
  const service = new AccountService(repository({
    create: async () => {
      throw new Error('database write failed');
    },
  }), cache({
    invalidate: async () => {
      invalidations += 1;
    },
  }));

  await assert.rejects(service.create(validInput), /database write failed/);
  assert.equal(invalidations, 0);
});

test('AccountService update and toggle failures do not invalidate cache', async () => {
  let invalidations = 0;
  const service = new AccountService(repository({
    findByCode: async () => account(),
    updateByCode: async () => {
      throw new Error('database write failed');
    },
  }), cache({
    invalidate: async () => {
      invalidations += 1;
    },
  }));

  await assert.rejects(service.update('1000', validInput), /database write failed/);
  await assert.rejects(service.toggleStatus('1000'), /database write failed/);
  assert.equal(invalidations, 0);
});

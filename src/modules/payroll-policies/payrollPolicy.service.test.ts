import assert from 'node:assert/strict';
import test from 'node:test';
import { Prisma } from '@prisma/client';
import { CacheService } from '../../infrastructure/cache/cache.service.js';
import type { PayrollPolicyInput } from './dto/payrollPolicy.dto.js';
import type {
  IPayrollPolicyRepository,
  PayrollPolicyRecord,
} from './interfaces/payrollPolicy.repository.interface.js';
import {
  PayrollPolicyService,
  type PayrollPolicyCache,
} from './services/payrollPolicy.service.js';

const policy: PayrollPolicyRecord = {
  id: 'policy-1',
  shopId: 'shop-1',
  name: 'Standard',
  currency: 'USD',
  standardWorkingDays: 22,
  standardDailyHours: new Prisma.Decimal(8),
  overtimeRateMultiplier: new Prisma.Decimal(1.5),
  taxRate: new Prisma.Decimal(0.1),
  latenessDeductionPerMin: new Prisma.Decimal(0.25),
  absenceDeductionPerDay: new Prisma.Decimal(50),
  unpaidLeaveDeductionPerDay: new Prisma.Decimal(40),
  isActive: true,
  effectiveFrom: null,
  effectiveTo: null,
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  updatedAt: new Date('2026-01-01T00:00:00.000Z'),
};

function repository(
  overrides: Partial<IPayrollPolicyRepository> = {},
): IPayrollPolicyRepository {
  return {
    findMany: async () => [policy],
    count: async () => 1,
    findById: async () => policy,
    findActiveForShop: async () => policy,
    findDefaultForShop: async () => policy,
    create: async () => policy,
    update: async () => policy,
    delete: async () => policy,
    ...overrides,
  };
}

class TestCache implements PayrollPolicyCache {
  readonly keys: Array<{ key: string; ttlSeconds: number }> = [];
  readonly values = new Map<string, unknown>();
  invalidations = 0;

  constructor(private readonly overrides: Partial<PayrollPolicyCache> = {}) {}

  async getOrLoad<T>(key: string, ttlSeconds: number, load: () => Promise<T>): Promise<T> {
    this.keys.push({ key, ttlSeconds });
    if (this.overrides.getOrLoad) {
      return this.overrides.getOrLoad(key, ttlSeconds, load);
    }
    if (this.values.has(key)) return this.values.get(key) as T;
    const value = await load();
    this.values.set(key, value);
    return value;
  }

  async invalidate(): Promise<void> {
    this.invalidations += 1;
    if (this.overrides.invalidate) {
      await this.overrides.invalidate();
      return;
    }
    this.values.clear();
  }
}

test('PayrollPolicyService caches list misses and hits for 300 seconds', async () => {
  const cache = new TestCache();
  let findManyCalls = 0;
  let countCalls = 0;
  const service = new PayrollPolicyService(repository({
    findMany: async () => {
      findManyCalls += 1;
      return [policy];
    },
    count: async () => {
      countCalls += 1;
      return 1;
    },
  }), cache);

  const first = await service.list({ shopId: 'shop-1', isActive: true, page: 2, perPage: 10 });
  const second = await service.list({ shopId: 'shop-1', isActive: true, page: 2, perPage: 10 });

  assert.deepEqual(second, first);
  assert.equal(findManyCalls, 1);
  assert.equal(countCalls, 1);
  assert.equal(cache.keys[0]?.ttlSeconds, 300);
  assert.match(cache.keys[0]?.key ?? '', /payroll-policies:list:/);
});

test('PayrollPolicyService list cache keys isolate shop and query scopes', async () => {
  const cache = new TestCache();
  const service = new PayrollPolicyService(repository(), cache);

  await service.list({ shopId: 'shop/one', isActive: false, page: 1, perPage: 20 });
  await service.list({ shopId: 'shop-two', isActive: false, page: 1, perPage: 20 });
  await service.list({ shopId: 'shop/one', isActive: true, page: 1, perPage: 20 });
  await service.list({ shopId: 'shop/one', isActive: false, page: 2, perPage: 20 });

  assert.equal(new Set(cache.keys.map(({ key }) => key)).size, 4);
  assert.ok(cache.keys[0]?.key.includes('shop%2Fone'));
});

test('PayrollPolicyService caches active policy per shop and policy by ID', async () => {
  const cache = new TestCache();
  const service = new PayrollPolicyService(repository(), cache);

  await service.getActiveForShop('shop/one');
  await service.getActiveForShop('shop-two');
  await service.getById('policy/1');
  await service.getById('policy/1');

  assert.deepEqual(cache.keys.map(({ key }) => key), [
    'payroll-policies:active:shop:shop%2Fone',
    'payroll-policies:active:shop:shop-two',
    'payroll-policies:by-id:policy%2F1',
    'payroll-policies:by-id:policy%2F1',
  ]);
  assert.ok(cache.keys.every(({ ttlSeconds }) => ttlSeconds === 300));
});

test('PayrollPolicyService does not cache active policy without a shop scope', async () => {
  const cache = new TestCache();
  const service = new PayrollPolicyService(repository(), cache);

  assert.equal(await service.getActiveForShop(null), null);
  assert.equal(cache.keys.length, 0);
});

test('PayrollPolicyService invalidates after create succeeds', async () => {
  const events: string[] = [];
  const service = new PayrollPolicyService(repository({
    create: async () => {
      events.push('write');
      return policy;
    },
  }), new TestCacheWithEvents(events));

  await service.create({ name: 'New policy' });
  assert.deepEqual(events, ['write', 'invalidate']);
});

test('PayrollPolicyService invalidates after update and active-status changes succeed', async () => {
  let invalidations = 0;
  const service = new PayrollPolicyService(repository({
    update: async () => policy,
  }), new TestCache({
    invalidate: async () => {
      invalidations += 1;
    },
  }));

  await service.update(policy.id, { name: 'Updated policy' });
  await service.update(policy.id, { isActive: false });

  assert.equal(invalidations, 2);
});

test('PayrollPolicyService invalidates after delete succeeds', async () => {
  let invalidations = 0;
  const service = new PayrollPolicyService(repository(), new TestCache({
    invalidate: async () => {
      invalidations += 1;
    },
  }));

  assert.equal(await service.delete(policy.id), true);
  assert.equal(invalidations, 1);
});

test('PayrollPolicyService does not invalidate when update or delete finds no policy', async () => {
  let invalidations = 0;
  const service = new PayrollPolicyService(repository({
    findById: async () => null,
  }), new TestCache({
    invalidate: async () => {
      invalidations += 1;
    },
  }));

  assert.equal(await service.update('missing', { name: 'Updated' }), null);
  assert.equal(await service.delete('missing'), false);
  assert.equal(invalidations, 0);
});

test('PayrollPolicyService write failures propagate and do not invalidate', async () => {
  let invalidations = 0;
  const service = new PayrollPolicyService(repository({
    create: async () => {
      throw new Error('database write failed');
    },
  }), new TestCache({
    invalidate: async () => {
      invalidations += 1;
    },
  }));

  await assert.rejects(service.create({ name: 'New policy' }), /database write failed/);
  assert.equal(invalidations, 0);
});

test('PayrollPolicyService falls back to repository when Redis is unavailable', async () => {
  let findByIdCalls = 0;
  const unavailableCache = new CacheService(async () => null);
  const service = new PayrollPolicyService(repository({
    findById: async () => {
      findByIdCalls += 1;
      return policy;
    },
  }), unavailableCache);

  assert.equal(await service.getById(policy.id), policy);
  assert.equal(findByIdCalls, 1);
});

test('PayrollPolicyService preserves supplied input when creating', async () => {
  let captured: PayrollPolicyInput | undefined;
  const service = new PayrollPolicyService(repository({
    create: async (data) => {
      captured = {
        name: data.name,
        shopId: data.shopId,
        isActive: data.isActive,
      };
      return policy;
    },
  }), new TestCache());

  await service.create({ shopId: 'shop-1', name: 'Policy', isActive: false });
  assert.deepEqual(captured, { shopId: 'shop-1', name: 'Policy', isActive: false });
});

class TestCacheWithEvents extends TestCache {
  constructor(private readonly events: string[]) {
    super();
  }

  override async invalidate(): Promise<void> {
    this.events.push('invalidate');
  }
}

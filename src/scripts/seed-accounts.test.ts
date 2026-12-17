import test from 'node:test';
import assert from 'node:assert/strict';

import {
  seedAccounts,
  seedExpenseCategories,
  shouldSeedRequiredMasterData,
} from './seed-accounts.js';

test('development defaults to seeding required accounting data unless explicitly disabled', () => {
  const previousEnable = process.env.ACCOUNTING_ENABLE_SEED;
  const previousNodeEnv = process.env.NODE_ENV;

  try {
    delete process.env.ACCOUNTING_ENABLE_SEED;
    process.env.NODE_ENV = 'development';
    assert.equal(shouldSeedRequiredMasterData(), true);

    process.env.ACCOUNTING_ENABLE_SEED = 'false';
    assert.equal(shouldSeedRequiredMasterData(), false);

    process.env.ACCOUNTING_ENABLE_SEED = 'true';
    assert.equal(shouldSeedRequiredMasterData(), true);
  } finally {
    if (previousEnable === undefined) {
      delete process.env.ACCOUNTING_ENABLE_SEED;
    } else {
      process.env.ACCOUNTING_ENABLE_SEED = previousEnable;
    }

    if (previousNodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = previousNodeEnv;
    }
  }
});

test('seed account writes invalidate cache once after partial success', async () => {
  let writes = 0;
  let invalidations = 0;
  const accounts = [
    { code: '1000', name: 'Cash', type: 'ASSET' as const },
    { code: '1010', name: 'Bank', type: 'ASSET' as const },
  ];

  await assert.rejects(
    seedAccounts(
      accounts,
      async () => {
        writes += 1;
        if (writes === 2) throw new Error('seed write failed');
      },
      async () => {
        invalidations += 1;
      },
    ),
    /seed write failed/,
  );

  assert.equal(writes, 2);
  assert.equal(invalidations, 1);
});

test('seed accounts invalidate once after all successful writes', async () => {
  let invalidations = 0;
  const accounts = [
    { code: '1000', name: 'Cash', type: 'ASSET' as const },
  ];

  await seedAccounts(
    accounts,
    async () => undefined,
    async () => {
      invalidations += 1;
    },
  );

  assert.equal(invalidations, 1);
});

test('seed expense categories invalidates once after successful writes', async () => {
  let invalidations = 0;
  await seedExpenseCategories(
    [{ code: 'OFFICE', name: 'Office', description: 'Office expenses' }],
    async () => undefined,
    async () => {
      invalidations += 1;
    },
  );

  assert.equal(invalidations, 1);
});

test('seed expense categories invalidates after partial success when a later write fails', async () => {
  let writes = 0;
  let invalidations = 0;

  await assert.rejects(
    seedExpenseCategories(
      [
        { code: 'OFFICE', name: 'Office', description: 'Office expenses' },
        { code: 'TRAVEL', name: 'Travel', description: 'Travel expenses' },
      ],
      async () => {
        writes += 1;
        if (writes === 2) throw new Error('seed write failed');
      },
      async () => {
        invalidations += 1;
      },
    ),
    /seed write failed/,
  );

  assert.equal(writes, 2);
  assert.equal(invalidations, 1);
});

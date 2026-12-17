import assert from 'node:assert/strict';
import test from 'node:test';
import { writePayrollPolicyAndInvalidate } from './seed-payroll.js';

test('payroll policy seed invalidates only after successful write', async () => {
  const events: string[] = [];
  const result = await writePayrollPolicyAndInvalidate(
    async () => {
      events.push('write');
      return 'policy-id';
    },
    async () => {
      events.push('invalidate');
    },
  );

  assert.equal(result, 'policy-id');
  assert.deepEqual(events, ['write', 'invalidate']);
});

test('payroll policy seed failure does not invalidate', async () => {
  let invalidations = 0;

  await assert.rejects(
    writePayrollPolicyAndInvalidate(
      async () => {
        throw new Error('seed write failed');
      },
      async () => {
        invalidations += 1;
      },
    ),
    /seed write failed/,
  );

  assert.equal(invalidations, 0);
});

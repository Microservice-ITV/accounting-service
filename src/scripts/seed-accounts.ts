import prisma from '../lib/prisma.js';
import { accountingCacheService } from '../infrastructure/cache/cache.service.js';

type AccountType = 'ASSET' | 'LIABILITY' | 'EQUITY' | 'INCOME' | 'EXPENSE';

const defaultAccounts: Array<{
  code: string;
  name: string;
  type: AccountType;
}> = [
  { code: '1000', name: 'Cash', type: 'ASSET' },
  { code: '1010', name: 'Bank Account', type: 'ASSET' },
  { code: '1100', name: 'Accounts Receivable', type: 'ASSET' },
  { code: '1200', name: 'COD Receivable', type: 'ASSET' },
  { code: '1210', name: 'COD Collection Clearing', type: 'ASSET' },
  { code: '2000', name: 'Accounts Payable', type: 'LIABILITY' },
  { code: '2100', name: 'Seller Payables', type: 'LIABILITY' },
  { code: '3000', name: 'Owner Equity', type: 'EQUITY' },
  { code: '4000', name: 'Revenue', type: 'INCOME' },
  { code: '5000', name: 'Operating Expenses', type: 'EXPENSE' },
];

const defaultExpenseCategories = [
  { code: 'DELI', name: 'Deli', description: 'Shop-paid Delivery Company charges' },
  { code: 'OFFICE', name: 'Office', description: 'General office expenses' },
  { code: 'TRAVEL', name: 'Travel', description: 'Travel and transportation expenses' },
  { code: 'PURCHASE', name: 'Purchase', description: 'Business purchases and procurement' },
  { code: 'OFFICE_SUPPLIES', name: 'Office Supplies', description: 'Office, stationery, and small supplies' },
  { code: 'MARKETING', name: 'Marketing', description: 'Advertising and promotional costs' },
  { code: 'UTILITIES', name: 'Utilities', description: 'Internet, electricity, and water bills' },
  { code: 'SOFTWARE', name: 'Software', description: 'Software subscriptions and tools' },
  { code: 'OTHER', name: 'Other', description: 'Other operational expenses' },
];

export function shouldSeedRequiredMasterData() {
  const envValue = process.env.ACCOUNTING_ENABLE_SEED;

  if (envValue !== undefined) {
    return envValue === 'true';
  }

  return process.env.NODE_ENV !== 'production';
}

async function ensureAccount(account: {
  code: string;
  name: string;
  type: AccountType;
}) {
  return prisma.account.upsert({
    where: { code: account.code },
    update: {
      name: account.name,
      type: account.type,
    },
    create: {
      code: account.code,
      name: account.name,
      type: account.type,
    },
  });
}

async function ensureExpenseCategory(category: {
  code: string;
  name: string;
  description?: string | null;
}) {
  return prisma.expenseCategory.upsert({
    where: { code: category.code },
    update: {
      name: category.name,
      description: category.description,
    },
    create: {
      code: category.code,
      name: category.name,
      description: category.description,
    },
  });
}

export async function seedAccounts(
  accounts: typeof defaultAccounts = defaultAccounts,
  ensure: (account: typeof defaultAccounts[number]) => Promise<unknown> = ensureAccount,
  invalidate: () => Promise<void> = () => accountingCacheService.invalidate(),
): Promise<void> {
  let accountWriteSucceeded = false;
  try {
    for (const account of accounts) {
      await ensure(account);
      accountWriteSucceeded = true;
    }
  } finally {
    if (accountWriteSucceeded) {
      await invalidate();
    }
  }
}

export async function seedExpenseCategories(
  categories: typeof defaultExpenseCategories = defaultExpenseCategories,
  ensure: (category: typeof defaultExpenseCategories[number]) => Promise<unknown> = ensureExpenseCategory,
  invalidate: () => Promise<void> = () => accountingCacheService.invalidate(),
): Promise<void> {
  let categoryWriteSucceeded = false;
  try {
    for (const category of categories) {
      await ensure(category);
      categoryWriteSucceeded = true;
    }
  } finally {
    if (categoryWriteSucceeded) {
      await invalidate();
    }
  }
}

export async function seedRequiredMasterData() {
  if (!shouldSeedRequiredMasterData()) {
    console.log(
      'Accounting seed is disabled; skipping required master-data setup.',
    );
    return;
  }

  await seedAccounts();
  await seedExpenseCategories();

  console.log(
    'Accounting seed complete: required chart-of-account and expense-category data was ensured.',
  );
}
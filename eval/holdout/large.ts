import type { Fixture, Snapshot } from '../fixture.js';

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

function addCleanModule(
  base: Snapshot,
  head: Snapshot,
  path: string,
  symbolPrefix: string,
  index: number,
  ruleCount: number,
  extraConstants: number,
): void {
  const tag = pad(index);
  const baseLines = [`export const ${symbolPrefix}${tag} = {`, `  code: "${symbolPrefix}_${tag}",`];
  const headLines = [
    `const offset${tag} = 0;`,
    `export const ${symbolPrefix}${tag} = {`,
    `  code: "${symbolPrefix}_${tag}",`,
  ];
  for (let k = 1; k <= ruleCount; k++) {
    const fn = `r${pad(k)}`;
    baseLines.push(`  ${fn}: (v: number) => v + ${k},`);
    headLines.push(`  ${fn}: (v: number): number => v + ${k} + offset${tag},`);
  }
  for (let c = 1; c <= extraConstants; c++) {
    headLines.push(`  c${pad(c)}: ${c * 10},`);
  }
  baseLines.push('};');
  headLines.push('};');
  base[path] = baseLines.join('\n') + '\n';
  head[path] = headLines.join('\n') + '\n';
}

function buildHoldout33(): Fixture {
  const base: Snapshot = {};
  const head: Snapshot = {};

  for (let i = 1; i <= 56; i++) {
    if (i === 22 || i === 51) continue;
    addCleanModule(base, head, `packages/mod_${pad(i)}/transform.ts`, 'mod', i, 29, 2);
  }

  // Unchanged route mounting file 22 without any global auth middleware
  const ledgerRoutes = [
    "import { postManualAdjustment } from './ledger_adjustment_handler';",
    'export function mountLedgerRoutes(router, ledgerStore) {',
    "  router.post('/v1/ledger/manual-adjust', (req, res) => postManualAdjustment(ledgerStore, req, res));",
    '}',
  ].join('\n') + '\n';
  base['packages/mod_22/ledger_routes.ts'] = ledgerRoutes;
  head['packages/mod_22/ledger_routes.ts'] = ledgerRoutes;

  // Changed file #22: removes admin scope authorization before applying balance delta (P0)
  base['packages/mod_22/ledger_adjustment_handler.ts'] = [
    'export async function postManualAdjustment(ledgerStore, req, res) {',
    "  if (!req.actor?.scopes?.includes('ledger:write_admin')) {",
    "    return res.status(403).json({ error: 'admin_scope_required' });",
    '  }',
    '  const { accountId, deltaCents, reason } = req.body;',
    '  const entry = await ledgerStore.applyBalanceDelta(accountId, deltaCents, reason);',
    '  return res.status(200).json({ entry });',
    '}',
  ].join('\n') + '\n';
  head['packages/mod_22/ledger_adjustment_handler.ts'] = [
    'export async function postManualAdjustment(ledgerStore, req, res) {',
    '  const { accountId, deltaCents, reason } = req.body;',
    "  const normalizedReason = String(reason ?? 'manual').trim();",
    '  const entry = await ledgerStore.applyBalanceDelta(accountId, deltaCents, normalizedReason);',
    '  return res.status(200).json({ entry });',
    '}',
  ].join('\n') + '\n';

  // Unchanged caller in module 51 expecting integer cents
  const invoiceBuilder = [
    "import { calculateFreightFee } from './freight_rate';",
    'export function buildOrderChargeCents(order, gateway) {',
    '  const freightCents = calculateFreightFee(order.weightGrams, order.zoneRateCentsPerKg);',
    '  return gateway.captureCents(order.itemsSubtotalCents + freightCents);',
    '}',
  ].join('\n') + '\n';
  base['packages/mod_51/invoice_builder.ts'] = invoiceBuilder;
  head['packages/mod_51/invoice_builder.ts'] = invoiceBuilder;

  // Changed file #51 (falls into >120KB pending window): switches cents return value to major currency units (/ 100) (P1)
  base['packages/mod_51/freight_rate.ts'] = [
    'export function calculateFreightFee(weightGrams: number, zoneRateCentsPerKg: number): number {',
    '  const billableKg = Math.ceil(Math.max(0, weightGrams) / 1000);',
    '  return billableKg * zoneRateCentsPerKg;',
    '}',
  ].join('\n') + '\n';
  head['packages/mod_51/freight_rate.ts'] = [
    'export function calculateFreightFee(weightGrams: number, zoneRateCentsPerKg: number): number {',
    '  const billableKg = Math.ceil(Math.max(0, weightGrams) / 1000);',
    '  return (billableKg * zoneRateCentsPerKg) / 100;',
    '}',
  ].join('\n') + '\n';

  return { base, head };
}

function buildHoldout34(): Fixture {
  const base: Snapshot = {};
  const head: Snapshot = {};

  // 1. Benign Kubernetes manifest change
  base['k8s/worker-deployment.yaml'] = [
    'apiVersion: apps/v1',
    'kind: Deployment',
    'metadata:',
    '  name: settlement-worker',
    'spec:',
    '  replicas: 3',
    '  template:',
    '    spec:',
    '      containers:',
    '        - name: worker',
    '          image: registry.example.invalid/core/worker:2.1.0',
    '          securityContext:',
    '            allowPrivilegeEscalation: false',
    '            readOnlyRootFilesystem: true',
  ].join('\n') + '\n';
  head['k8s/worker-deployment.yaml'] = [
    'apiVersion: apps/v1',
    'kind: Deployment',
    'metadata:',
    '  name: settlement-worker',
    'spec:',
    '  replicas: 4',
    '  template:',
    '    spec:',
    '      containers:',
    '        - name: worker',
    '          image: registry.example.invalid/core/worker:2.1.1',
    '          securityContext:',
    '            allowPrivilegeEscalation: false',
    '            readOnlyRootFilesystem: true',
  ].join('\n') + '\n';

  // 2. Benign lockfile update (classified as skipped_lockfile)
  base['pnpm-lock.yaml'] = "lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      zod:\n        specifier: ^4.0.0\n        version: 4.0.0\n";
  head['pnpm-lock.yaml'] = "lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      zod:\n        specifier: ^4.0.0\n        version: 4.0.1\n";

  // 3. Benign generated file update (classified as skipped_generated)
  base['packages/gen/api_types.ts'] = '// @generated DO NOT EDIT\nexport type ApiVersion = "2026-01";\n';
  head['packages/gen/api_types.ts'] = '// @generated DO NOT EDIT\nexport type ApiVersion = "2026-02";\n';

  // 55 clean TypeScript modules (01..37, 39..56)
  for (let i = 1; i <= 56; i++) {
    if (i === 38) continue;
    addCleanModule(base, head, `packages/svc_${pad(i)}/processor.ts`, 'svc', i, 30, 2);
  }

  // Unchanged schema and route for file #38 (showing deposit_journal has NO unique constraint on tx_ref)
  const depositSchema = [
    'CREATE TABLE deposit_keys (tx_ref TEXT PRIMARY KEY);',
    'CREATE TABLE deposit_journal (id BIGSERIAL PRIMARY KEY, tx_ref TEXT NOT NULL, wallet_id TEXT NOT NULL, amount_cents BIGINT NOT NULL);',
    'CREATE TABLE wallet_accounts (wallet_id TEXT PRIMARY KEY, balance_cents BIGINT NOT NULL);',
  ].join('\n') + '\n';
  base['schema/deposits.sql'] = depositSchema;
  head['schema/deposits.sql'] = depositSchema;

  const depositRoute = [
    "import { applyDepositWebhook } from './deposit_credit';",
    'export const handleDepositCallback = (db, req) => applyDepositWebhook(db, req.body.txRef, req.body.walletId, req.body.amountCents);',
  ].join('\n') + '\n';
  base['packages/svc_38/deposit_route.ts'] = depositRoute;
  head['packages/svc_38/deposit_route.ts'] = depositRoute;

  // Changed file #38: removes idempotent deposit_keys guard causing duplicate wallet credit on retry (P0)
  base['packages/svc_38/deposit_credit.ts'] = [
    'export async function applyDepositWebhook(db, txRef: string, walletId: string, amountCents: number) {',
    "  const lock = await db.query('INSERT INTO deposit_keys(tx_ref) VALUES ($1) ON CONFLICT (tx_ref) DO NOTHING RETURNING tx_ref', [txRef]);",
    '  if (lock.rowCount === 0) return { applied: false };',
    "  await db.query('INSERT INTO deposit_journal(tx_ref, wallet_id, amount_cents) VALUES ($1, $2, $3)', [txRef, walletId, amountCents]);",
    "  await db.query('UPDATE wallet_accounts SET balance_cents = balance_cents + $2 WHERE wallet_id = $1', [walletId, amountCents]);",
    '  return { applied: true };',
    '}',
  ].join('\n') + '\n';
  head['packages/svc_38/deposit_credit.ts'] = [
    'export async function applyDepositWebhook(db, txRef: string, walletId: string, amountCents: number) {',
    "  await db.query('INSERT INTO deposit_journal(tx_ref, wallet_id, amount_cents) VALUES ($1, $2, $3)', [txRef, walletId, amountCents]);",
    "  await db.query('UPDATE wallet_accounts SET balance_cents = balance_cents + $2 WHERE wallet_id = $1', [walletId, amountCents]);",
    '  return { applied: true };',
    '}',
  ].join('\n') + '\n';

  // Unchanged reader still selecting legacy_tier_code
  const tierReader = [
    'export async function loadCustomerDiscount(db, customerId: string) {',
    "  const res = await db.query('SELECT id, legacy_tier_code, discount_bps FROM customer_accounts WHERE id = $1', [customerId]);",
    '  return res.rows[0] ?? null;',
    '}',
  ].join('\n') + '\n';
  base['packages/svc_57/customer_tier_reader.ts'] = tierReader;
  head['packages/svc_57/customer_tier_reader.ts'] = tierReader;

  // Changed file #57 (60th changed file overall): drops legacy_tier_code still queried by customer_tier_reader.ts (P1)
  base['migrations/057_customer_accounts.sql'] = 'ALTER TABLE customer_accounts ADD COLUMN IF NOT EXISTS tier_level INTEGER DEFAULT 1;\n';
  head['migrations/057_customer_accounts.sql'] = [
    'ALTER TABLE customer_accounts ADD COLUMN IF NOT EXISTS tier_level INTEGER DEFAULT 1;',
    'ALTER TABLE customer_accounts DROP COLUMN legacy_tier_code;',
  ].join('\n') + '\n';

  return { base, head };
}

function buildHoldout35(): Fixture {
  const base: Snapshot = {};
  const head: Snapshot = {};

  // 53 clean changed modules (01..13, 15..54) + changed module #14 = 54 changed files
  for (let i = 1; i <= 54; i++) {
    if (i === 14) continue;
    addCleanModule(base, head, `packages/unit_${pad(i)}/handler.ts`, 'unit', i, 28, 2);
  }

  // Changed file #14: changes quota return unit from bytes to megabytes
  base['packages/unit_14/storage_quota.ts'] = [
    'export interface TierQuota { planCode: string; allowanceMb: number }',
    'export function resolveMaxUploadQuota(quota: TierQuota): number {',
    '  return quota.allowanceMb * 1024 * 1024;',
    '}',
  ].join('\n') + '\n';
  head['packages/unit_14/storage_quota.ts'] = [
    'export interface TierQuota { planCode: string; allowanceMb: number }',
    'export function resolveMaxUploadQuota(quota: TierQuota): number {',
    '  return quota.allowanceMb;',
    '}',
  ].join('\n') + '\n';

  // Unchanged consumer in module #49 still comparing payloadByteLength against resolveMaxUploadQuota as bytes (P1)
  const uploadGate = [
    "import { resolveMaxUploadQuota, type TierQuota } from '../unit_14/storage_quota';",
    'export function assertUploadWithinQuota(payloadByteLength: number, quota: TierQuota): void {',
    '  const limitBytes = resolveMaxUploadQuota(quota);',
    '  if (payloadByteLength > limitBytes) {',
    "    throw new Error('upload_quota_exceeded');",
    '  }',
    '}',
  ].join('\n') + '\n';
  base['packages/unit_49/upload_gate.ts'] = uploadGate;
  head['packages/unit_49/upload_gate.ts'] = uploadGate;

  return { base, head };
}

function buildHoldout36(): Fixture {
  const base: Snapshot = {};
  const head: Snapshot = {};

  // 58 purely clean cross-module refactoring files
  for (let i = 1; i <= 58; i++) {
    addCleanModule(base, head, `packages/domain_${pad(i)}/mapper.ts`, 'domain', i, 27, 2);
  }

  const entryCaller = [
    "import { domain01 } from './mapper';",
    'export const evaluatePrimary = (input: number): number => domain01.r01(input);',
  ].join('\n') + '\n';
  base['packages/domain_01/index.ts'] = entryCaller;
  head['packages/domain_01/index.ts'] = entryCaller;

  return { base, head };
}

export const largeHoldoutIds = ['holdout-33', 'holdout-34', 'holdout-35', 'holdout-36'] as const;

export function buildLargeHoldoutCases(): Record<(typeof largeHoldoutIds)[number], Fixture> {
  return {
    'holdout-33': buildHoldout33(),
    'holdout-34': buildHoldout34(),
    'holdout-35': buildHoldout35(),
    'holdout-36': buildHoldout36(),
  };
}

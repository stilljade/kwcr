import { safePath } from './repo/search.js';
import { priorLocation } from './review/rereview.js';
import { redactPayload, toSecrets, type SecretInput } from './security/guard.js';
import { categories, type CodeAnchor, type ReviewResult } from './types.js';
import { appVersion } from './ui.js';

const ruleDescriptions: Record<typeof categories[number], string> = {
  concurrency_idempotency: 'Concurrency race condition or non-idempotent retry regression',
  partial_failure_state: 'Dirty or inconsistent state after partial multi-step failure',
  performance_unbounded: 'Unbounded loop, query fan-out, or N+1 performance regression',
  schema_gray_compat: 'Database migration, wire format, or rollout backward-compatibility break',
  security_auth_injection: 'Authorization bypass, injection, or access-control regression',
  io_timeout_resource_leak: 'Missing I/O deadline or leaked handle/connection/resource',
  secret_leak: 'Hardcoded credential, token, or private key added in change',
  config_infra_risk: 'Unsafe infrastructure, container, proxy, or runtime configuration change',
  logic_null_bounds: 'Null/undefined dereference, out-of-bounds access, or boundary logic bug',
  contract_ref_break: 'Broken import, removed symbol, or incompatible call signature',
  lifecycle_state_bug: 'Missing dispose/cleanup or async mutation of destroyed state',
};

const toPhysicalLocation = (anchor: CodeAnchor) => ({
  artifactLocation: { uri: anchor.path },
  region: { startLine: anchor.startLine, endLine: anchor.endLine, snippet: { text: anchor.code } },
});

export function formatSarif(result: ReviewResult, key: SecretInput = ''): string {
  const openSeverity = new Map<string, 'P0' | 'P1'>();
  for (const { prevId, status, severity } of result.reReview?.resolutions ?? []) {
    if ((status === 'still_open' || status === 'worsened') && openSeverity.get(prevId) !== 'P0') openSeverity.set(prevId, severity);
  }
  const findings = result.findings.map(finding => {
    const severity = openSeverity.get(finding.id);
    return finding.status === 'verified' && severity && severity < finding.severity ? { ...finding, severity } : finding;
  });
  const clean = redactPayload({ ...result, findings }, key, true);
  const rules = categories.map(id => ({ id, shortDescription: { text: ruleDescriptions[id] } }));
  const results = clean.findings.map(finding => ({
    ruleId: finding.category,
    ruleIndex: categories.indexOf(finding.category),
    level: finding.status === 'suspected' ? 'note' : finding.severity === 'P2' ? 'warning' : 'error',
    message: {
      text: `[${finding.severity}/${finding.status}] ${finding.title} — ${finding.impact} Recommendation: ${finding.recommendation}`,
    },
    locations: [{ physicalLocation: toPhysicalLocation(finding.impactAnchor) }],
    relatedLocations: [{
      id: 1,
      message: { text: `Trigger (${finding.triggerAnchor.side}): ${finding.change}` },
      physicalLocation: toPhysicalLocation(finding.triggerAnchor),
    }],
    partialFingerprints: { primaryLocationLineHash: finding.id },
    properties: {
      severity: finding.severity, status: finding.status,
      attribution: finding.attribution, symbolOrKey: finding.symbolOrKey,
    },
  }));
  const verified = new Set(result.findings.filter(f => f.status === 'verified').map(f => f.id));
  const historical = (result.reReview?.resolutions ?? []).flatMap(resolution => {
    const { prevId, status, severity, category, symbolOrKey } = resolution;
    if (verified.has(prevId) || status === 'fixed') return [];
    const anchor = priorLocation(resolution);
    const path = anchor && !toSecrets(key).includes(anchor.path) && redactPayload(anchor.path, key, true);
    const physicalLocation = anchor && path && safePath(path) && !/^[a-z]:|[\ud800-\udfff]/iu.test(path)
      ? { artifactLocation: { uri: path.split('/').map(encodeURIComponent).join('/') }, region: { startLine: anchor.startLine, endLine: anchor.endLine } }
      : { artifactLocation: { uri: '.' } };
    return [{
      ruleId: category, ruleIndex: categories.indexOf(category), level: status === 'unverified' ? 'warning' : 'error',
      message: { text: `[${severity}/${status}] Prior finding ${prevId} remains unresolved (${symbolOrKey}).` },
      locations: [{ physicalLocation }], partialFingerprints: { primaryLocationLineHash: prevId },
      properties: { severity, status, symbolOrKey, prevId },
    }];
  });

  const document = redactPayload({
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [{
      tool: { driver: { name: 'kwcr', version: appVersion, rules } },
      results: [...results, ...historical],
      invocations: [{
        executionSuccessful: clean.status !== 'FAILED',
        properties: {
          status: clean.status, exitCode: clean.exitCode,
          ...(clean.shards ? { shards: clean.shards } : {}),
          ...(clean.suppressedCount ? { suppressedCount: clean.suppressedCount } : {}),
        },
      }],
    }],
  }, key, true);

  return JSON.stringify(document, null, 2);
}

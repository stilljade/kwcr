import { posix } from 'node:path';
import type { CodeAnchor, FileDiff, Finding, ReviewEvent, SourceView } from '../types.js';
import { linesOf, triggerInDiff } from '../repo/diff.js';
import { hash, redactText, secrets } from '../security/guard.js';
import { covers, diffEvidence, type Draft, type Ledger } from './tools.js';

const normalizeCode = (text: string) => text.replace(/\r\n/g, '\n').replace(/[ \t\r]+$/gm, '').replace(/^\n+|\n+$/g, '');
export function fingerprintId({ category, symbolOrKey, impactAnchor }: Pick<Finding, 'category' | 'symbolOrKey'> & { impactAnchor: Pick<CodeAnchor, 'path'> & Partial<CodeAnchor> }): string {
  const parts = [category, impactAnchor.path.normalize('NFC'), symbolOrKey.trim().replace(/\s+/g, ' ').normalize('NFC')];
  const { code, startLine, endLine } = impactAnchor;
  // Credentials and incomplete historical coordinates retain their original identity.
  if (category !== 'secret_leak' && code) {
    const rows = normalizeCode(code).split('\n');
    if (!startLine || !endLine || rows.length === endLine - startLine + 1) parts.push(rows.map(row => row.trimStart()).join('\n').normalize('NFC'));
  }
  return hash(JSON.stringify(parts)).slice(0, 24);
}

const lifecycle = 'dispose close cancel abort unmount cleanup destroy finally timeout';
const defenses: Partial<Record<Draft['category'], string>> = {
  security_auth_injection: 'auth middleware guard permission role route csrf cors token sanitize escape',
  concurrency_idempotency: 'unique lock mutex transaction tx atomic constraint index idempoten',
  schema_gray_compat: 'schema migration table column index compat fallback version',
  contract_ref_break: 'import export interface type signature override caller',
  lifecycle_state_bug: lifecycle, io_timeout_resource_leak: lifecycle,
  partial_failure_state: 'rollback compensat atomic transaction tx',
  performance_unbounded: 'limit page batch chunk max cap bound',
  config_infra_risk: 'config env default fallback override limit timeout allowlist whitelist tls ssl healthcheck',
  logic_null_bounds: 'null nil undefined optional guard check bound length empty range default fallback',
};
const common = new Set(('src lib app main test tests java swift dart sql json yaml yml html tsx jsx vue com org function class const var let return export import '
  + 'from async await new public private static void string number boolean null true false this self def for if else try catch throw default data value name type index mod utils types services insert').split(' '));
const concepts: Record<string, RegExp> = {
  auth: /鉴权|认证|授权/, permission: /权限/, middleware: /中间件/, route: /路由/, role: /角色/, token: /令牌/, escape: /转义/,
  unique: /唯一/, lock: /锁/, mutex: /互斥/, transaction: /事务/, tx: /事务/, atomic: /原子/, constraint: /约束/, index: /索引/, idempoten: /幂等/,
  schema: /表结构/, migration: /迁移/, column: /字段|列名/, compat: /兼容/, fallback: /回退|兜底/, version: /版本/,
  import: /导入/, export: /导出/, interface: /接口/, signature: /签名/, caller: /调用方|调用者/,
  dispose: /释放|销毁/, close: /关闭/, cancel: /取消/, cleanup: /清理/, timeout: /超时/, rollback: /回滚/, compensat: /补偿/,
  limit: /限额|上限/, page: /分页/, batch: /批量|分批/, bound: /边界|越界/,
  config: /配置/, env: /环境变量|环境/, default: /默认/, override: /覆盖/, allowlist: /白名单/, whitelist: /白名单/,
  tls: /证书|加密/, ssl: /证书|加密/, healthcheck: /探针|健康检查/,
  null: /空指针|空值|判空/, nil: /空指针|空值|判空/, undefined: /未定义|判空/, optional: /可选|空安全/,
  guard: /守卫|拦截|校验/, check: /校验|检查|判空/, length: /长度/, empty: /非空|空数组|判空/, range: /范围|越界/,
};
const words = (text: string) => text.toLowerCase().match(/[a-z][a-z0-9_]*/g) ?? [];

export const mandatory = new Set(['security_auth_injection', 'concurrency_idempotency', 'schema_gray_compat', 'contract_ref_break']);
const variants: Record<string, RegExp> = {
  auth: /^(?:authn|authz|authenticate|authenticated|authentication|authorize|authorized|authorization)$/,
  type: /^(?:types|typing)$/, idempoten: /^(?:idempotent|idempotency|idempotence)$/,
  compensat: /^(?:compensate|compensation|compensating)$/, compat: /^(?:compatible|compatibility)$/,
};
const tokens = (s: string) => words(s.replace(/([a-z])([A-Z])/g, '$1 $2').replaceAll('_', ' '));

function relevantGuard(draft: Draft, ledger: Ledger, id: string): boolean {
  const entry = ledger.get(id);
  if (!entry || (entry.kind === 'read' && entry.totalLines === 0) || (entry.kind === 'search' && entry.complete !== true)) return false;
  const anchors = [draft.triggerAnchor, draft.impactAnchor];
  const paths = new Set(anchors.map(a => a.path));
  const referenced = entry.refs.some(ref => paths.has(ref.path));
  if (entry.kind === 'diff') return !mandatory.has(draft.category) && (referenced || paths.has(entry.path));
  if (entry.kind === 'search' && referenced) return true;
  const sameFile = entry.kind === 'read' && (referenced || paths.has(entry.path ?? ''));
  if (sameFile && entry.refs.some(ref => anchors.some(a => ref.path === a.path
    && ref.line >= a.startLine - 40 && ref.line <= a.endLine + 40))) return true;

  // A distant read must stand on its text alone, never its own filename.
  const identifiers = new Set(words(draft.symbolOrKey));
  if (!sameFile) for (const path of paths) identifiers.add(posix.parse(path).name.toLowerCase());
  const text = entry.kind === 'search' ? entry.query ?? '' : sameFile ? entry.text ?? '' : [entry.path, entry.text].join(' ');
  const hasIdentifier = words(text).some(word => word.length >= 3 && !common.has(word) && identifiers.has(word));
  if (entry.kind !== 'search' && hasIdentifier) return true;
  if (entry.kind === 'search' && entry.refs.length > 0 && hasIdentifier) return true;
  const evidence = tokens(text), note = tokens(draft.guardCheck.note);
  return defenses[draft.category]?.split(' ').some(key => {
    const has = (word: string) => word === key || variants[key]?.test(word);
    return evidence.some(has) && (note.some(has) || concepts[key]?.test(draft.guardCheck.note));
  }) ?? false;
}

function matchingCode(actualText: string, submittedText: string): boolean {
  const actual = normalizeCode(actualText), submitted = normalizeCode(submittedText);
  if (actual === submitted) return true;
  const actualRows = actual.split('\n'), submittedRows = submitted.split('\n');
  if (actualRows.length !== submittedRows.length) return false;
  const pairs: [string, string][] = [];
  for (let i = 0; i < actualRows.length; i++) {
    const aLead = /^[ \t]*/.exec(actualRows[i])![0], sLead = /^[ \t]*/.exec(submittedRows[i])![0];
    const aBody = actualRows[i].slice(aLead.length), sBody = submittedRows[i].slice(sLead.length);
    if (aBody !== sBody) return false;
    if (aBody.length > 0) pairs.push([aLead, sLead]);
  }
  if (!pairs.length) return false;
  for (const tabWidth of [4, 2, 8]) {
    const expand = (s: string) => s.replaceAll('\t', ' '.repeat(tabWidth)).length;
    const delta = expand(pairs[0][0]) - expand(pairs[0][1]);
    if (pairs.every(([a, b]) => expand(a) - expand(b) === delta)) return true;
  }
  return false;
}

async function realAnchor(source: SourceView, anchor: CodeAnchor, signal?: AbortSignal): Promise<boolean> {
  try {
    const rows = linesOf((await source.read(anchor.path, anchor.side, signal)).replace(/\r\n/g, '\n'));
    const selected = rows.slice(anchor.startLine - 1, anchor.endLine);
    return selected.length === anchor.endLine - anchor.startLine + 1
      && matchingCode(redactText(selected.join('\n')), redactText(anchor.code));
  } catch {
    signal?.throwIfAborted();
    return false;
  }
}

export async function verify(drafts: Draft[], files: FileDiff[], source: SourceView, ledger: Ledger,
  emit: (event: ReviewEvent) => void, signal?: AbortSignal): Promise<Finding[]> {
  const findings: Finding[] = [];
  const changedPaths = new Set(files.map(file => file.path));
  for (const draft of drafts) {
    const { triggerAnchor: trigger, impactAnchor: impact, evidenceIds: ids, guardCheck } = draft;
    const changed = files.some(file => triggerInDiff(file, trigger));
    const obsolete = impact.side === 'base' && files.some(file => !file.deleted && triggerInDiff(file, impact));
    const physical = changed && !obsolete && ids.every(id => ledger.has(id)) && covers(ledger, ids, trigger) && covers(ledger, ids, impact)
      && await realAnchor(source, trigger, signal) && await realAnchor(source, impact, signal);
    const attribution = draft.attribution === 'introduced' || draft.attribution === 'worsened';
    const required = mandatory.has(draft.category);
    let guards = guardCheck.checked
      ? guardCheck.evidenceIds.every(id => ledger.has(id)) && guardCheck.evidenceIds.some(id => relevantGuard(draft, ledger, id))
      : !required;
    if (guards && draft.category === 'contract_ref_break' && !changedPaths.has(impact.path)) {
      const readIds = [...ids, ...guardCheck.evidenceIds].filter(id => ledger.get(id)?.kind === 'read');
      guards = covers(ledger, readIds, impact);
    }
    const status = physical && attribution && guards ? 'verified' : 'suspected';
    const id = fingerprintId(draft);
    findings.push({ ...draft, id, status });
    emit({ stage: 'verifier', detail: { id, status, physical, attribution, guards } });
  }
  return findings;
}

export function localFindings(files: FileDiff[], ledger: Ledger): Finding[] {
  const findings: Finding[] = [];
  for (const file of files) {
    if (file.status !== 'checked' && !file.localKeys?.length) continue;
    let evidenceId: string | undefined;
    const record = (head: number, code: string, symbolOrKey: string) => {
      const anchor: CodeAnchor = { path: file.path, side: 'head', startLine: head, endLine: head, code };
      const draft: Omit<Finding, 'id' | 'status'> = {
        category: 'secret_leak', symbolOrKey, severity: 'P0', attribution: 'introduced',
        triggerAnchor: anchor, impactAnchor: anchor, evidenceIds: [evidenceId ??= diffEvidence(ledger, file)],
        title: 'Credential material added', change: 'The diff adds recognizable credential material.',
        trigger: 'An authorized reader receives this change.', impact: 'A credential may be exposed to repository readers.',
        regression: 'The added line introduces this exposure relative to the base.',
        guardCheck: { checked: false, evidenceIds: [], note: 'Detected locally from the added line.' },
        recommendation: 'Remove the credential material and rotate it if it was issued.',
      };
      findings.push({ ...draft, id: fingerprintId(draft), status: 'verified' });
    };
    if (file.localKeys?.length) {
      const text = '[REDACTED_SECRET]';
      evidenceId = diffEvidence(ledger, { ...file, lines: file.localKeys.map(({ head }) => ({ kind: '+', head, text })) });
      for (const { head, digest } of file.localKeys) record(head, text, digest);
    }
    if (file.status !== 'checked') continue;
    let removed: Set<string> | undefined;
    for (const row of file.lines) {
      if (row.kind !== '+' || row.head === undefined) continue;
      for (const match of secrets(row.text, file.path)) {
        removed ??= new Set(file.lines.flatMap(r => r.kind === '-' ? secrets(r.text, file.oldPath ?? file.path) : []));
        if (!removed.has(match)) record(row.head, redactText(row.text), hash(match).slice(0, 16));
      }
    }
  }
  return findings;
}

const credential = /\b(?:secrets?|credentials?|api[ _-]?keys?|tokens?|private[ _-]?keys?|passwords?)\b|密钥|凭证|凭据|令牌|密码/i;
const hardcoded = /hard[ -]?cod|\b(?:plaintext|embedded|literal|committed)\b|硬编|写死|明文/i;
const exposure = /\b(?:expos\w*|leak\w*)\b|泄露|暴露/;
const credentialExposure = new RegExp(
  `(?:${exposure.source})(?:\\s+(?:the|a|an))?[\\s_-]*(?:了|的)?(?:${credential.source})|`
  + `(?:${credential.source})(?:\\s+(?:is|was|are|were))?[\\s_-]*(?:被)?(?:${exposure.source})`, 'i');
const independentVulnerability = new RegExp([
  /\b(?:SQLi|injection|XSS|SSRF|CSRF|RCE|IDOR|unauthori[sz]ed|unauthenticated)\b/,
  /\b(?:command|remote code)[ -]+execution\b|\b(?:path|directory)[ -]+traversal\b/,
  /\bprivilege[ -]+escalation\b|\baccess[ -]+control\b/,
  /\b(?:auth(?:entication|ori[sz]ation)?|permissions?|token validation)[ -]+bypass\b/,
  /\bbypass(?:es|ed|ing)?\s+(?:the\s+)?(?:auth(?:entication|ori[sz]ation)?|permissions?|token validation)\b/,
  /注入|越权|绕过|未授权|未认证|权限提升|提权|命令执行|远程代码执行|路径穿越|目录遍历|跨站/,
].map(pattern => pattern.source).join('|'), 'i');
const nearOrOverlaps = (a: CodeAnchor, b: CodeAnchor, distance: number) => a.path === b.path && a.side === b.side
  && a.startLine <= b.endLine + distance && b.startLine <= a.endLine + distance;
const overlaps = (a: CodeAnchor, b: CodeAnchor) => nearOrOverlaps(a, b, 0);

export function deduplicate(findings: Finding[]): Finding[] {
  const secretLines = findings.filter(item => item.category === 'secret_leak' && item.status === 'verified'
    && item.severity === 'P0').map(item => item.triggerAnchor);
  const ordered = findings.slice().sort((a, b) =>
    Number(b.status === 'verified') - Number(a.status === 'verified') || a.severity.localeCompare(b.severity));
  const unique = new Map<string, Finding>();
  for (const finding of ordered) {
    if (finding.category === 'security_auth_injection'
      && secretLines.some(line => overlaps(line, finding.triggerAnchor))
      && [finding.title, finding.change].some(text =>
        (credential.test(text) && hardcoded.test(text)) || credentialExposure.test(text))
      && ![finding.title, finding.change, finding.trigger, finding.impact, finding.regression]
        .some(text => independentVulnerability.test(text))) continue;
    if (unique.has(finding.id)) continue;
    if (finding.category !== 'secret_leak' && [...unique.values()].some(kept =>
      kept.category === finding.category && overlaps(kept.triggerAnchor, finding.triggerAnchor)
      && nearOrOverlaps(kept.impactAnchor, finding.impactAnchor, 3))) continue;
    unique.set(finding.id, finding);
  }
  return [...unique.values()].sort((a, b) => a.severity.localeCompare(b.severity));
}

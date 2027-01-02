import { posix } from 'node:path';
import type { CodeAnchor, FileDiff, Finding, ReviewEvent, SourceView } from '../types.js';
import { linesOf, triggerInDiff } from '../repo/diff.js';
import { hash, redactText, secrets } from '../security/guard.js';
import { covers, diffEvidence, type Draft, type Evidence, type Ledger } from './tools.js';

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

export const mandatory = new Set(['security_auth_injection', 'concurrency_idempotency', 'schema_gray_compat', 'contract_ref_break']);
const namedDeclaration = /^(?:class|interface|object|struct|enum|type|fun(?:\s*<[^<>]+>)?|def|fn|func(?:\s*\([^)]*\))?|function(?:\s*\*)?|val|var|const|let|trait)\s+(?:[\w$]+\.)*([\w$]+)/;
const modifiers = new RegExp('^(?:(?:' + [
  /public|private|protected|static|final|abstract|override|export|default|async|suspend|open|internal|declare|readonly|virtual/,
  /pub(?:\((?:crate|super)\))?|unsafe|extern(?:\s+"[^"]+")?|const(?=\s+(?:unsafe\s+)?fn\b)|class(?=\s+func\b)/,
  /mutating|nonisolated|convenience|required|lazy|lateinit|inline|operator|infix/,
].map(pattern => pattern.source).join('|') + ')\\s+)+');
const statement = /^(?:if|for|while|switch|catch|return|throw|new|super|this|await|yield|import|from|case|else)\b/;
function declares(line: string, symbol: string, path: string, nextLine = ''): boolean {
  const raw = line.trim();
  if (/^(?:\/\/|\/\*|\*|#|<!--)/.test(raw)) return false;
  if (/\bid\s*=\s*["']@\+id\/([\w$]+)["']/.exec(raw)?.[1] === symbol) return true;
  if (/^export\s*\{/.test(raw)) {
    return raw.slice(raw.indexOf('{') + 1).split('}')[0].split(',').some(item => item.trim().split(/\s+as\s+/).at(-1) === symbol);
  }
  const code = raw.replace(modifiers, '');
  if (namedDeclaration.exec(code)?.[1] === symbol) return true;
  const member = code.replace(/^(?:(?:class|interface|struct|object)\s+[\w$]+|type\s+[\w$]+\s*=)\s*\{\s*/, '').replace(modifiers, '');
  if (statement.test(member)) return false;
  if (namedDeclaration.exec(member)?.[1] === symbol) return true;
  if (member !== raw && /^([\w$]+)\??\s*[:;=]/.exec(member)?.[1] === symbol) return true;
  const typescript = /\.[cm]?tsx?$/.test(path);
  if (typescript && /^([\w$]+)\??\s*:\s*[a-zA-Z_$][\w$.\[\]<>? |&]*;/.exec(member)?.[1] === symbol) return true;
  if (/\.pyi?$/.test(path) && /^(\w+)\s*:\s*[a-zA-Z_][\w.]*(?:\[[^\]]+\])?(?:\s*=.*)?$/.exec(member)?.[1] === symbol) return true;
  if (path.endsWith('.go')) {
    if (/^(?:go|defer)\b/.test(member)) return false;
    if (/^(\w+)\s+(?:\[\]|\*)*[\w.]+$/.exec(member)?.[1] === symbol) return true;
    return /^(\w+)\s*\([^()]*\)\s+(?:\([^()]+,[^()]+\)|\*?[\w.]+)$/.exec(member)?.[1] === symbol;
  }
  if (/^(?:<[^<>]+>\s+)?[\w$<>\[\].?]+\s+([\w$]+)\s*(?=[(;={])/.exec(member)?.[1] === symbol) return true;
  const method = /^([\w$]+)(?:\s*<[^<>]+>)?\s*\(/.exec(member);
  if (method?.[1] !== symbol) return false;
  const params = member.slice(method[0].length);
  if (!params.includes(')')) return member !== raw || (typescript && /^\s*[\w$]+\??\s*:/.test(params || nextLine));
  return /^(?:[^()]|\([^()]*\))*\)\s*[:{]/.test(params);
}
const typeHeader = /\b(?:class|interface|struct|object|enum|type|trait|impl|extension)\s+([\w$]+)/;
function memberInType(rows: string[], path: string, owner: string, symbol: string, allowed: Set<number>) {
  const scopes: (string | undefined)[] = [];
  const last = [...allowed].at(-1)!;
  let pending: string | undefined, blockComment = false;
  const python = /\.pyi?$/.test(path);
  let indent = -1;
  for (const [index, row] of rows.entries()) {
    if (index >= last) break;
    const line = row.replace(/\/\*|\*\/|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\/\/.*|[^"'/*]+|./g, token => {
      if (token === '/*') blockComment = true;
      if (token === '*/') { blockComment = false; return ''; }
      return blockComment || /^["']|^\/\//.test(token) ? '' : token;
    });
    const cited = allowed.has(index + 1);
    if (python) {
      if (line.trim() && line.search(/\S/) <= indent) pending = undefined;
      if (/^\s*class\s/.test(line)) { pending = typeHeader.exec(line)?.[1]; indent = line.search(/\S/); }
      if (cited && pending === owner && declares(line, symbol, path)) return true;
      continue;
    }
    if (cited && /^\s*func\s*\(\s*(?:\w+\s+)?\*?(\w+)\)/.exec(line)?.[1] === owner && declares(line, symbol, path)) return true;
    for (const [part, text, brace] of line.matchAll(/([^{}]*)([{}]|$)/g)) {
      if (cited && scopes.at(-1) === owner && declares(part, symbol, path, rows[index + 1])) return true;
      pending = typeHeader.exec(text)?.[1] ?? pending;
      if (brace === '{') scopes.push(pending);
      if (brace === '}') scopes.pop();
      if (brace || text.includes(';')) pending = undefined;
    }
  }
  return false;
}
async function contractGuard(draft: Draft, files: FileDiff[], entries: Evidence[], source: SourceView, signal?: AbortSignal, diagnostics = '') {
  const impact = draft.impactAnchor;
  const names = draft.symbolOrKey.replace(/<[^<>]+>/g, '').split('(', 1)[0].trim().split(/[.:#/]+/);
  const symbol = names.pop();
  if (!symbol || !/^[\w$]+$/.test(symbol)) return false;
  const usage = impact.code.replace(/\bas[?!]?\s+([\w$.]+)\s*\)/g, ' $1').replace(/\(\s*([A-Z][\w$]*)\)\s*\w+\s*\)/g, ' $1');
  const receiver = new RegExp(`(?<![\\w$])([\\w$]+)(?:\\([^()]*\\))?\\s*(?:\\??\\.|::)\\s*${symbol.replaceAll('$', '\\$')}(?![\\w$])`).exec(usage)?.[1];
  const variable = receiver?.replaceAll('$', '\\$');
  const inferred = variable && (/^[A-Z]/.test(variable) ? receiver :
    new RegExp(`\\b${variable}\\s*(?::|=)\\s*(?:new\\s+)?(?:[\\w$]+\\.)*([A-Z][\\w$]*)`).exec(usage)?.[1]
    ?? new RegExp(`\\b([A-Z][\\w$]*)\\s+${variable}\\b`).exec(usage)?.[1]);
  const qualifier = names.at(-1);
  if (inferred && qualifier && /^[A-Z]/.test(qualifier) && qualifier !== inferred) return false;
  const owner = inferred ?? qualifier;
  if (diagnostics.split('\n').some(line => {
    const at = line.indexOf(impact.path);
    if (at < 0 || (at && !/[\s/\\]/.test(line[at - 1]))) return false;
    const message = line.slice(at + impact.path.length);
    const n = Number(/^(?::\s*\(?|\()(\d+)\b/.exec(message)?.[1]);
    return n >= impact.startLine && n <= impact.endLine && /\berror\b|^e:/i.test(line) && message.match(/[\w$]+/g)?.includes(symbol);
  })) return true;
  for (const entry of entries) {
    if (entry.kind === 'search' || !entry.refs.length) continue;
    const { path, side } = entry.kind === 'read' ? entry.refs[0] : entry.refs.find(ref => ref.side === 'base') ?? {};
    if (!path || !side) continue;
    if (entry.kind === 'read' && entry.text !== undefined && !entry.text.includes(symbol)) continue;
    const cited = new Set(entry.refs.filter(r => r.side === side).map(r => r.line));
    const candidates = entry.kind === 'read' ? entry.refs.filter(r => r.path !== impact.path || r.side !== impact.side || r.line < impact.startLine || r.line > impact.endLine).map(r => r.line)
      : files.find(f => f.path === entry.path)?.lines.flatMap(r => r.kind === '-' && r.base && cited.has(r.base) && r.text.includes(symbol) ? [r.base] : []) ?? [];
    if (!candidates.length) continue;
    try {
      const rows = linesOf(await source.read(path, side, signal));
      if (owner ? memberInType(rows, path, owner, symbol, new Set(candidates))
        : candidates.some(n => n > 0 && declares(rows[n - 1] ?? '', symbol, path, rows[n]))) return true;
    } catch { signal?.throwIfAborted(); }
  }
  return false;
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
    return selected.length === anchor.endLine - anchor.startLine + 1 && matchingCode(redactText(selected.join('\n')), redactText(anchor.code));
  } catch { signal?.throwIfAborted(); return false; }
}

export async function verify(drafts: Draft[], files: FileDiff[], source: SourceView, ledger: Ledger,
  emit: (event: ReviewEvent) => void, signal?: AbortSignal, diagnostics?: string): Promise<Finding[]> {
  const findings: Finding[] = [], changedPaths = new Set(files.map(file => file.path));
  for (const draft of drafts) {
    const { triggerAnchor: trigger, impactAnchor: impact, evidenceIds: ids, guardCheck } = draft;
    const changed = files.some(file => triggerInDiff(file, trigger));
    const obsolete = impact.side === 'base' && files.some(file => !file.deleted && triggerInDiff(file, impact));
    const physical = changed && !obsolete && ids.every(id => ledger.has(id)) && covers(ledger, ids, trigger) && covers(ledger, ids, impact)
      && await realAnchor(source, trigger, signal) && await realAnchor(source, impact, signal);
    const cited = [...new Set([...ids, ...guardCheck.evidenceIds])];
    const impactRead = covers(ledger, cited.filter(id => ledger.get(id)?.kind === 'read'), impact);
    const attribution = draft.attribution === 'introduced' || draft.attribution === 'worsened' ||
      (draft.attribution === 'pre_existing' && impactRead && trigger.side === 'head' && impact.side === 'head'
        && posix.dirname(trigger.path) === posix.dirname(impact.path) && (trigger.path !== impact.path || trigger.endLine < impact.startLine || impact.endLine < trigger.startLine)
        && files.some(file => file.path === trigger.path && file.lines.some(row => row.kind === '+' && row.head && row.head >= trigger.startLine && row.head <= trigger.endLine)));
    const guards = guardCheck.evidenceIds.every(id => {
      const entry = ledger.get(id);
      return entry && (entry.kind !== 'search' || entry.refs.length > 0 || entry.complete === true);
    }) && (draft.category !== 'contract_ref_break' || (physical && (changedPaths.has(impact.path) || impactRead)
      && await contractGuard(draft, files, cited.map(id => ledger.get(id)!), source, signal, diagnostics)));
    const status = physical && attribution && guards ? 'verified' : 'suspected', id = fingerprintId(draft);
    findings.push({ ...draft, id, status });
    emit({ stage: 'verifier', detail: { id, status, physical, attribution, guards } });
  }
  return findings;
}

const jsTsExtension = /\.[cm]?[jt]sx?$/i;
const nonTestDir = /(?:^|\/)(?:docs?|docs_src|examples?|fixtures?|__fixtures__|mocks?|__mocks__|third_party|third-party|vendor|vendored)\//i;
const testFileName = /(?:^|\/)[^/]+\.(?:test|spec)\.[cm]?[jt]sx?$/i;
const testDirectory = /(?:^|\/)(?:__tests__|tests?|e2e|spec)\//i;

export function isJsTsTestFile(path: string): boolean {
  if (!jsTsExtension.test(path) || nonTestDir.test(path)) return false;
  return testFileName.test(path) || testDirectory.test(path);
}

type StripState = { block: boolean; template: boolean };

function stripLine(text: string, state: StripState): string {
  if (!state.block && !state.template && /^\s*\*(?:\s|$|\/)/.test(text)) return '';
  let out = '', i = 0;
  const length = text.length;
  while (i < length) {
    if (state.block) {
      const end = text.indexOf('*/', i);
      if (end < 0) return out;
      state.block = false;
      i = end + 2;
      continue;
    }
    if (state.template) {
      while (i < length) {
        const ch = text[i++];
        if (ch === '\\') { i++; continue; }
        if (ch === '`') { state.template = false; break; }
      }
      continue;
    }
    const ch = text[i];
    if (ch === '/' && text[i + 1] === '/') break;
    if (ch === '/' && text[i + 1] === '*') { state.block = true; i += 2; continue; }
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      i++;
      let closed = false;
      while (i < length) {
        const current = text[i++];
        if (current === '\\') { i++; continue; }
        if (current === quote) { closed = true; break; }
      }
      if (quote === '`' && !closed) state.template = true;
      out += '""';
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

export function stripJsStringsAndComments(file: FileDiff): { head: Map<number, string>; base: Map<number, string> } {
  const head = new Map<number, string>(), base = new Map<number, string>();
  let headState: StripState = { block: false, template: false }, baseState: StripState = { block: false, template: false };
  let lastHead: number | undefined, lastBase: number | undefined;
  for (const row of file.lines) {
    if (row.kind !== '-' && row.head !== undefined) {
      if (lastHead !== undefined && row.head !== lastHead + 1) headState = { block: false, template: false };
      lastHead = row.head;
      head.set(row.head, stripLine(row.text, headState));
    }
    if (row.kind !== '+' && row.base !== undefined) {
      if (lastBase !== undefined && row.base !== lastBase + 1) baseState = { block: false, template: false };
      lastBase = row.base;
      base.set(row.base, stripLine(row.text, baseState));
    }
  }
  return { head, base };
}

const focusedCall = /(?<![\w$.])((?:test|it|describe|suite|context|specify|bench)(?:\.(?:concurrent|sequential|serial))?\.only)\s*\(/;
const skippedCall = /(?<![\w$.])(?:(?:test|it|describe|suite|context|specify|bench)(?:\.(?:concurrent|sequential|serial))?\.skip|(?:xit|xtest|xdescribe))\s*\(/;
const tautologicalExpect = /(?<![\w$.])expect\s*\(\s*(true|false|null|undefined|0|1)\s*\)\s*\.\s*(?:toBe|toEqual|toStrictEqual)\s*\(\s*\1\s*\)/;
const tautologicalAssertEqual = /(?<![\w$.])assert\s*\.\s*(?:equal|strictEqual|deepEqual|deepStrictEqual)\s*\(\s*(true|false|null|undefined|0|1)\s*,\s*\1\s*\)/;
const tautologicalAssertOk = /(?<![\w$.])assert(?:\.ok)?\s*\(\s*true\s*\)/;

const onlyCall = (code: string): string | undefined => focusedCall.exec(code)?.[1];
const weakeningCall = (code: string): true | undefined =>
  skippedCall.test(code) || tautologicalExpect.test(code) || tautologicalAssertEqual.test(code) || tautologicalAssertOk.test(code)
    ? true : undefined;
const strippedKey = (code: string) => code.trim().replace(/\s+/g, ' ');

function removalCounts<T>(allFiles: readonly FileDiff[], detect: (code: string) => T | undefined): Map<string, number> {
  const removed = new Map<string, number>();
  for (const candidate of allFiles) {
    if (candidate.status !== 'checked' || !isJsTsTestFile(candidate.oldPath ?? candidate.path)) continue;
    const { base } = stripJsStringsAndComments(candidate);
    for (const row of candidate.lines) {
      if (row.kind !== '-' || row.base === undefined) continue;
      const code = base.get(row.base);
      if (code === undefined || detect(code) === undefined) continue;
      const key = strippedKey(code);
      removed.set(key, (removed.get(key) ?? 0) + 1);
    }
  }
  return removed;
}

function addedHits<T>(file: FileDiff, removed: Map<string, number>, detect: (code: string) => T | undefined, limit?: number) {
  const { head } = stripJsStringsAndComments(file);
  const hits: { head: number; text: string; value: T }[] = [];
  for (const row of file.lines) {
    if (row.kind !== '+' || row.head === undefined) continue;
    const code = head.get(row.head);
    if (code === undefined) continue;
    const value = detect(code);
    if (value === undefined) continue;
    const key = strippedKey(code);
    const count = removed.get(key) ?? 0;
    if (count > 0) {
      removed.set(key, count - 1);
      continue;
    }
    hits.push({ head: row.head, text: row.text, value });
    if (limit !== undefined && hits.length >= limit) break;
  }
  return hits;
}

export function createTestWeakeningScanner(allFiles: readonly FileDiff[]) {
  let removed: Map<string, number> | undefined;
  return (file: FileDiff): number[] | undefined => {
    if (file.status !== 'checked' || file.deleted || !isJsTsTestFile(file.path)) return undefined;
    removed ??= removalCounts(allFiles, weakeningCall);
    const hits = addedHits(file, removed, weakeningCall, 20);
    return hits.length ? hits.map(hit => hit.head) : undefined;
  };
}

export function testWeakeningHints(file: FileDiff, allFiles: readonly FileDiff[] = [file]): number[] | undefined {
  return createTestWeakeningScanner(allFiles)(file);
}

export function localFindings(files: FileDiff[], ledger: Ledger): Finding[] {
  const findings: Finding[] = [];
  const removedOnly = removalCounts(files, onlyCall);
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
    if (file.deleted || !isJsTsTestFile(file.path)) continue;
    for (const { head, text, value } of addedHits(file, removedOnly, onlyCall)) {
      const anchor: CodeAnchor = { path: file.path, side: 'head', startLine: head, endLine: head, code: redactText(text) };
      const draft: Omit<Finding, 'id' | 'status'> = {
        category: 'logic_null_bounds', symbolOrKey: value, severity: 'P2', attribution: 'introduced',
        triggerAnchor: anchor, impactAnchor: anchor, evidenceIds: [evidenceId ??= diffEvidence(ledger, file)],
        title: 'Focused test (.only) added',
        change: 'The diff adds a focused test call (.only) in a JS/TS test file.',
        trigger: 'The test suite runs with this focused call committed.',
        impact: 'Other tests in the file or suite are skipped silently.',
        regression: 'The added line introduces a test focus filter not present in base.',
        guardCheck: { checked: false, evidenceIds: [], note: 'Detected locally from the added line.' },
        recommendation: 'Remove .only so the full test suite executes.',
      };
      findings.push({ ...draft, id: fingerprintId(draft), status: 'verified' });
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
function nearOrOverlaps(a: CodeAnchor, b: CodeAnchor, distance: number) {
  return a.path === b.path && a.side === b.side
    && a.startLine <= b.endLine + distance
    && b.startLine <= a.endLine + distance;
}

const overlaps = (a: CodeAnchor, b: CodeAnchor) => nearOrOverlaps(a, b, 0);
const verifiedFirst = (a: Finding, b: Finding) => Number(b.status === 'verified') - Number(a.status === 'verified');
const compareText = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

function compareAnchor(a: CodeAnchor, b: CodeAnchor) {
  return compareText(a.path.normalize('NFC'), b.path.normalize('NFC'))
    || compareText(a.side, b.side)
    || a.startLine - b.startLine
    || a.endLine - b.endLine;
}

function triggerCode(item: Finding) {
  return normalizeCode(item.triggerAnchor.code)
    .split('\n')
    .map(row => row.trimStart())
    .join('\n')
    .normalize('NFC');
}

function duplicatesSecret(finding: Finding, secretLines: CodeAnchor[]) {
  if (finding.category !== 'security_auth_injection') return false;
  if (!secretLines.some(line => overlaps(line, finding.triggerAnchor))) return false;
  const { title, change, trigger, impact, regression } = finding;
  return [title, change].some(text => (credential.test(text) && hardcoded.test(text)) || credentialExposure.test(text))
    && ![title, change, trigger, impact, regression].some(text => independentVulnerability.test(text));
}

type Entry = { item: Finding; id: string; index: number };

function resolveCollisions(base: string, bucket: Entry[], used: Set<string>) {
  if (bucket.length < 2) return;
  bucket.sort(({ item: a }, { item: b }) =>
    verifiedFirst(a, b)
    || compareAnchor(a.triggerAnchor, b.triggerAnchor)
    || compareAnchor(a.impactAnchor, b.impactAnchor)
    || compareText(triggerCode(a), triggerCode(b))
  );
  for (const entry of bucket.slice(1)) {
    const trigger = entry.item.triggerAnchor;
    const parts = [base, trigger.path.normalize('NFC'), trigger.side, triggerCode(entry.item)];
    let id = hash(JSON.stringify(parts)).slice(0, 24);
    for (let n = 0; used.has(id); n++) {
      const coordinates = [...parts, trigger.startLine, trigger.endLine, ...(n ? [n] : [])];
      id = hash(JSON.stringify(coordinates)).slice(0, 24);
    }
    used.add(id);
    entry.id = id;
  }
}

function canonicalOrder(a: Entry, b: Entry) {
  const x = a.item, y = b.item;
  return verifiedFirst(x, y)
    || x.severity.localeCompare(y.severity)
    || compareAnchor(x.triggerAnchor, y.triggerAnchor)
    || compareAnchor(x.impactAnchor, y.impactAnchor)
    || compareText(triggerCode(x), triggerCode(y))
    || compareText(x.category, y.category)
    || compareText(x.symbolOrKey, y.symbolOrKey)
    || compareText(x.id, y.id)
    || compareText(x.title, y.title)
    || compareText(x.recommendation, y.recommendation)
    || a.index - b.index;
}

export function deduplicate(findings: Finding[]): Finding[] {
  const secretLines = findings
    .filter(item => item.category === 'secret_leak' && item.status === 'verified' && item.severity === 'P0')
    .map(item => item.triggerAnchor);
  const ordered = findings
    .map((item, index) => ({ item, id: '', index }))
    .sort(canonicalOrder);
  const unique: Entry[] = [];
  const buckets = new Map<string, Entry[]>();

  for (const { item: finding, index } of ordered) {
    if (duplicatesSecret(finding, secretLines)) continue;
    const { triggerAnchor, impactAnchor, category, id } = finding;
    const base = category !== 'secret_leak' && /^[a-f0-9]{24}$/.test(id) ? fingerprintId(finding) : id;
    const duplicate = category === 'secret_leak'
      ? buckets.has(base)
      : unique.some(({ item, id: keptId }) =>
        item.category === category
        && overlaps(item.triggerAnchor, triggerAnchor)
        && (keptId === base || nearOrOverlaps(item.impactAnchor, impactAnchor, 3))
      );
    if (duplicate) continue;
    const entry = { item: finding, id: base, index };
    unique.push(entry);
    if (!buckets.has(base)) buckets.set(base, []);
    buckets.get(base)!.push(entry);
  }

  const used = new Set(buckets.keys());
  for (const [base, bucket] of buckets) resolveCollisions(base, bucket, used);
  return unique
    .map(({ item, id, index }) => ({ item: id === item.id ? item : { ...item, id }, index }))
    .sort((a, b) => a.item.severity.localeCompare(b.item.severity) || a.index - b.index)
    .map(({ item }) => item);
}

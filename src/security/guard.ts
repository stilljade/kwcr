import { createHash } from 'node:crypto';
import { posix } from 'node:path';

export function hash(text: string | Buffer): string {
  return createHash('sha256').update(text).digest('hex');
}

export function sensitive(path: string): boolean {
  const normalized = posix.normalize(path.replaceAll('\\', '/')).toLowerCase().replace(/^(?:\.\/)+/, '');
  const name = posix.basename(normalized);
  const isExample = /\.(?:env\.example|env\.sample|example)$/.test(normalized);
  return /(?:^|\/)(?:\.aws\/credentials|\.kube\/config|\.docker\/config\.json)$/.test(normalized)
    || (!isExample && /(?:^|\/)[^/]*\.env(?:\..+)?$/.test(normalized))
    || (!isExample && /\.tfvars$/.test(name))
    || /\.(?:pem|key|p12|pfx|jks|keystore|p8|mobileprovision)$/.test(name)
    || name === '.pypirc'
    || /^(?:id_(?:rsa|ed25519|ecdsa|dsa)|\.netrc|\.npmrc|\.kw(?:cr|-review)\.env)/.test(name)
    || /credentials.*\.json$|^(?:google-services\.json|googleservice-info\.plist)$/.test(name);
}

const privateKeyPattern = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----/g;
const patterns = [
  /\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g,
  /(?:glpat|gloas|glrt)-[A-Za-z0-9_-]{20,}(?:\.[A-Za-z0-9_-]+)*/g,
  /\b(?:sk_live|rk_live|whsec)_[A-Za-z0-9]{20,}\b/g,
  /\bnpm_[A-Za-z0-9]{36}\b/g,
  /\bpypi-AgEI[A-Za-z0-9_-]{40,}/g,
  /\bSG\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /(?:gh[pousr]_|github_pat_)[A-Za-z0-9_-]{20,}/g,
  /\bsk-[A-Za-z0-9_-]{20,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|amqps|mssql):\/\/[^/\s:@'"]+:[^/\s@'"]{6,}@[^\s'"]+/gi,
  privateKeyPattern,
  /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,
];
const assignment = new RegExp(
  '\\b[\\w-]*(?:api[_-]?key|secret|token|password|passwd|pwd|dsn|auth|cookie|bearer|connection[_-]?string)[\\w-]*["\']?[ \\t]*[:=][ \\t]*'
  + '(?:"([A-Za-z0-9_+=/.,:@-]{20,})"|\'([A-Za-z0-9_+=/.,:@-]{20,})\'|([A-Za-z0-9_+=/.,:@-]{20,})(?=[ \\t]*(?:[,;}\\r\\n]|$)))',
  'gi',
);

const testPath = /(?:^|\/)(?:tests?|__tests__|__mocks__|fixtures?|specs?|mocks?)\/|\.(?:test|spec)\.[^/]+$/i;
export function secrets(text: string, path = ''): string[] {
  const hits = patterns.flatMap(pattern => [...text.matchAll(pattern)].map(match => match[0]));
  const webhook = /\b([\w-]*webhook[_-]?secret|x-gitlab-token|x-hub-signature-256|private-token)(["']?)[ \t]*([:=])(?![=>])[ \t]*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"',;}]+))/gi;
  for (const [, name, quote, operator, double, single, bare] of text.matchAll(webhook)) {
    if (bare && (quote || /^[\w$.]+\($/.test(bare) || operator === ':' && !name.includes('-') && /^[\w$.]+$/.test(bare))) continue;
    const value = double ?? single ?? bare;
    if (/^sha256=$/i.test(value) || /^process\.env\./.test(value) || !/[\w]/.test(value)) continue;
    hits.push(value);
  }
  for (const [, double, single, bare] of text.matchAll(assignment)) {
    const value = double ?? single ?? bare;
    if (testPath.test(path) && /test|mock|dummy|fake|example|sample|placeholder/i.test(value)) continue;
    if (/^[a-z][a-z0-9]*(?:-[a-z0-9]+)+$/.test(value)) continue;
    if (/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/.test(value)) continue;
    if (/^(?:\.{0,2}\/)[A-Za-z0-9._/-]+$/.test(value) && !/[+=]/.test(value) && (value.includes('-') || !/[A-Z]/.test(value))) continue;
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value) && !/:\/\/[^/\s:@]+:[^/\s@]+@/.test(value)) continue;
    if (new Set(value).size >= 12 && /[a-z]/i.test(value) && /[0-9]/.test(value)) hits.push(value);
  }
  return [...new Set(hits)].sort((a, b) => b.length - a.length);
}

// For source withheld due to a private key, retain only the first line of each distinct credential and its digest.
export function localKeyLines(text: string, path: string) {
  const lines = new Map<string, number>();
  const add = (value: string, head: number) => {
    const digest = hash(value).slice(0, 16);
    if (!lines.has(digest)) lines.set(digest, head);
  };
  text = text.replace(/\r\n/g, '\n');
  let offset = 0, head = 1;
  for (const block of text.matchAll(privateKeyPattern)) {
    head += text.slice(offset, block.index).match(/\n/g)?.length ?? 0;
    offset = block.index;
    add(block[0], head);
  }
  for (const [index, row] of text.split('\n').entries()) {
    if (row) for (const value of secrets(row, path)) if (!value.startsWith('-----BEGIN ')) add(value, index + 1);
  }
  return lines;
}

export function sanitizeOutbound(text: string): string {
  return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, '');
}

export function sanitizeOutput(text: string): string {
  return text.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|$)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-_]/g, '')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, '');
}

export function redactText(text: string): string {
  for (const secret of secrets(text)) text = text.replaceAll(secret, `[REDACTED_SECRET:${hash(secret).slice(0, 8)}]`);
  return text;
}

export type SecretInput = string | readonly string[];
export const toSecrets = (input: SecretInput) => typeof input === 'string' ? [input] : input;
const profileKeys = new WeakMap<object, string>();
export function retainKey<T extends object>(profile: T, key?: string): T {
  if (key) profileKeys.set(profile, key);
  return profile;
}
export const profileKey = (profile: object) => profileKeys.get(profile);
type PlatformSecrets = Record<string, { token: string; webhookSecret: string }>;
export const platformSecrets = (platforms?: PlatformSecrets) =>
  Object.values(platforms ?? {}).flatMap(p => [p.token, p.webhookSecret]).filter(Boolean);
export function configSecrets({ apiKey, savedCustom, savedDeepSeek, platforms }: { platforms?: PlatformSecrets; apiKey: string; savedCustom?: object; savedDeepSeek?: object }) {
  const keys = [apiKey];
  for (const profile of [savedCustom, savedDeepSeek]) {
    const key = profile && profileKey(profile);
    if (key) keys.push(key);
  }
  return [...keys, ...platformSecrets(platforms)];
}

export function redactPayload<T>(value: T, known: SecretInput = [], clean = false, exact = false): T {
  const literals = toSecrets(known).filter(s => s.length >= (exact ? 1 : 8)).sort((a, b) => b.length - a.length)
    .map(s => [s, `[REDACTED_SECRET:${hash(s).slice(0, 8)}]`] as const);
  const redact = (text: string) => {
    for (const [secret, replacement] of literals) text = text.replaceAll(secret, replacement);
    return redactText(clean ? sanitizeOutput(redactText(text)) : text);
  };
  const redactKey = (key: string) => key.length >= 8 ? redact(key) : clean ? sanitizeOutput(key) : key;
  function visit(item: unknown): unknown {
    if (typeof item === 'string') return redact(item);
    if (Array.isArray(item)) return item.map(visit);
    if (!item || typeof item !== 'object') return item;
    return Object.fromEntries(Object.entries(item).map(([key, child]) => [redactKey(key), visit(child)]));
  }
  return visit(value) as T;
}

export const displayText = (text: string, key: SecretInput) => redactPayload(sanitizeOutput(text), key, true).replace(/\s+/g, ' ').trim();

export function envSecrets() {
  return [
    process.env.KWCR_GITLAB_TOKEN ?? '', process.env.KWCR_GITHUB_TOKEN ?? '',
    process.env.KWCR_GITLAB_WEBHOOK_SECRET ?? '', process.env.KWCR_GITHUB_WEBHOOK_SECRET ?? '',
    process.env.KWCR_API_KEY ?? '', process.env.KWCR_CUSTOM_API_KEY ?? '', process.env.DEEPSEEK_API_KEY ?? '',
    process.env.OPENAI_API_KEY ?? '', process.env.ANTHROPIC_API_KEY ?? '',
  ];
}

const feedbackRoot = /(?:~[\\/]|\/(?:Users|home|root)\/|[A-Za-z]:[\\/][Uu][Ss][Ee][Rr][Ss][\\/]|\\\\)/.source;
const feedbackPath = new RegExp(
  /(["'])/.source + feedbackRoot + '.*?\\1' + /(?=$|[\s:;,.!?<>、，；。？！）)\]])/.source
  + '|' + /(?<![\p{L}\p{N}_./\\~-])/u.source + feedbackRoot
  + /(?:(?!:\s)[^"'<>\n;,，；。、）)\]]|(?<=\p{L})'(?=\p{L}))*/u.source, 'gu',
);

function redactAuth(match: string, scheme: string, value: string) {
  const credential = scheme.toLowerCase() === 'basic'
    ? Buffer.from(value, 'base64').includes(':')
    : value.length >= 20 || value.length >= 8 && /[^a-z]/i.test(value);
  return credential ? '[REDACTED_SECRET]' : match;
}

export function redactFeedback(text: string, known: string[]) {
  const clean = text.replace(/\r\n?|\p{Zl}|\p{Zp}/gu, '\n')
    .replace(/[\p{Cc}\p{Cf}]/gu, c => c === '\n' ? c : /\s/.test(c) ? ' ' : '');
  return redactPayload(clean, [...known, ...envSecrets()], true, true)
    .replace(feedbackPath, '$1[path]$1')
    .replaceAll('\n', ' ')
    .replace(/(?:api[ _-]?key|webhook[ _-]?secret|private-token|x-gitlab-token|password|passwd|token|secret|authorization)["']?\s*[:=]\s*(?:(?:basic|bearer)\s+)?(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '[REDACTED_SECRET]')
    .replace(/\b(basic|bearer)\s+([a-z0-9._~+/-]+=*)/gi, redactAuth)
    .trim();
}

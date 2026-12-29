import { readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { allowsKeyless } from './config.js';
import type { Language } from './types.js';
import type { BalanceInfo, ClientConfig } from './llm/deepseek.js';
import { git, inventoryLimit } from './repo/git.js';
import { displayText } from './security/guard.js';

export { displayText } from './security/guard.js';

function readVersion(): string {
  try {
    const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    if (typeof version === 'string' && version) return version;
  } catch { /* The package manifest may be unavailable. */ }
  return '0.0.0';
}
export const appVersion = readVersion();

export const useColor = (stream?: { isTTY?: boolean }, env = process.env) =>
  Boolean(stream?.isTTY) && !('NO_COLOR' in env) && env.TERM !== 'dumb';
export function palette(enabled: boolean) {
  enabled &&= useColor({ isTTY: true });
  const wrap = (code: string) => (text: string) => enabled ? `\x1b[${code}m${text}\x1b[0m` : text;
  return {
    brand: wrap('1;38;5;81'), accent: wrap('38;5;141'), muted: wrap('38;5;245'), border: wrap('38;5;240'), bold: wrap('1;97'),
    ok: wrap('38;5;114'), warn: wrap('38;5;215'), err: wrap('38;5;203'), activeRow: wrap('48;5;236;97'),
    pill: (code: number, text: string) => enabled ? wrap(`48;5;${code};97;1`)(` ${text} `) : text,
    ink: (code: number, text: string) => wrap(`38;5;${code}`)(text),
  };
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const wide = /[\u1100-\u115f\u2329\u232a\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6\u{16fe0}-\u{18dff}\u{1b000}-\u{1b2ff}\u{20000}-\u{3fffd}]/u;
function glyphWidth(segment: string): number {
  if (/^[\p{Mark}\p{Control}\p{Format}]+$/u.test(segment)) return 0;
  if (wide.test(segment) || /\p{Emoji_Presentation}|\ufe0f|\u20e3/u.test(segment)) return 2;
  return 1;
}

export function displayWidth(text: string): number {
  let cols = 0;
  for (const { segment } of graphemes.segment(text)) cols += glyphWidth(segment);
  return cols;
}

export function clipCols(text: string, maxCols: number): string {
  const limit = Math.floor(maxCols);
  if (limit < 1) return '';
  let used = 0;
  let end = 0;
  for (const { segment, index } of graphemes.segment(text)) {
    used += glyphWidth(segment);
    if (used > limit) return text.slice(0, end) + '…';
    if (used < limit) end = index + segment.length;
  }
  return text;
}

export function maskKey(apiKey: string): string {
  if (!apiKey.trim()) return '未配置';
  return apiKey.length >= 12 ? `${apiKey.slice(0, 3)}****${apiKey.slice(-4)}` : '****';
}

export type RepoSummary = {
  isGit: boolean; root: string; name: string; branch: string;
  workingCount: number; stagedCount: number;
  bases: { name: string; mergeBase: string; ahead: number }[];
  branches: { name: string; ref: string; subject: string }[];
  commits: { sha: string; shortSha: string; subject: string }[];
};

export async function compareBase(root: string, ref: string, target: string, signal?: AbortSignal) {
  const mergeBase = (await git(root, ['merge-base', '--', ref, target], signal, true)).trim();
  if (mergeBase) return {
    mergeBase,
    ahead: Number(await git(root, ['rev-list', '--count', '--end-of-options', `${mergeBase}..${target}`, '--'], signal)),
  };
}

const branchKey = (ref: string) => ref.replace(/^refs\/(heads|remotes\/origin)\//, '');
async function probeBranches(root: string, exclude: string, signal?: AbortSignal, target = 'HEAD') {
  const [origin, refs] = await Promise.all([
    git(root, ['symbolic-ref', '-q', '--', 'refs/remotes/origin/HEAD'], signal, true),
    git(root, [
      'for-each-ref', '--format=%(refname:short)%09%(refname)%09%(subject)%09%(symref)',
      '--sort=-committerdate', '--', 'refs/heads', 'refs/remotes/origin',
    ], signal, false, { maxBuffer: inventoryLimit, timeout: 15_000 }),
  ]);
  const unique = new Map<string, RepoSummary['branches'][number]>();
  for (const line of refs.split('\n').filter(Boolean)) {
    const [name, ref, ...subject] = line.split('\t');
    const key = branchKey(ref);
    if (subject.pop() || ref === 'refs/remotes/origin/HEAD' || ref === target || [exclude, `origin/${exclude}`, 'HEAD', 'origin/HEAD', 'origin'].includes(name)
        || key === branchKey(target)) continue;
    if (!unique.has(key) || ref.startsWith('refs/heads/')) unique.set(key, { name, ref, subject: subject.join('\t') });
  }
  const branches = [...unique.values()];
  const standard = ['develop', branchKey(origin.trim()), 'main', 'master'].filter(Boolean);
  const rank = (ref: string) => standard.indexOf(branchKey(ref)) < 0 ? standard.length : standard.indexOf(branchKey(ref));
  const candidates = branches.map((branch, order) => ({ ...branch, order })).sort((a, b) => rank(a.ref) - rank(b.ref)).slice(0, 10);
  const matches = await Promise.all(candidates.map(async ({ name, ref, order }) => {
    const match = await compareBase(root, ref, target, signal).catch(() => undefined);
    if (match) return { name, ref, order, ...match };
  }));
  signal?.throwIfAborted();
  const bases = new Map<string, NonNullable<typeof matches[number]>>();
  for (const base of matches) {
    if (!base) continue;
    const key = `${base.mergeBase}:${base.ahead}`;
    const previous = bases.get(key);
    if (!previous || rank(base.ref) < rank(previous.ref) ||
      (rank(base.ref) === rank(previous.ref) && previous.ref.startsWith('refs/remotes/') && base.ref.startsWith('refs/heads/'))) {
      bases.set(key, base);
    }
  }
  const preferred = [...bases.values()].find(base => rank(base.ref) < standard.length);
  return { branches: branches.slice(0, 20), bases: [...bases.values()].sort((a, b) =>
    Number(b === preferred) - Number(a === preferred) ||
    Number(b.ahead > 0) - Number(a.ahead > 0) || rank(a.ref) - rank(b.ref) || a.order - b.order)
    .map(({ name, mergeBase, ahead }) => ({ name, mergeBase, ahead })) };
}

export async function probeBases(root: string, excludeBranch: string, signal?: AbortSignal, targetRef = 'HEAD'): Promise<RepoSummary['bases']> {
  return (await probeBranches(root, excludeBranch, signal, targetRef)).bases;
}

export async function probeRepo(dir: string, signal?: AbortSignal): Promise<RepoSummary> {
  const empty = {
    isGit: false, root: dir, name: basename(resolve(dir)), branch: '',
    workingCount: 0, stagedCount: 0, commits: [], branches: [], bases: [],
  };
  try {
    const root = (await git(dir, ['rev-parse', '--show-toplevel'], signal)).replace(/\r?\n$/, '');
    const head = () => git(root, ['rev-parse', '--short', '-q', '--verify', 'HEAD'], signal, true);
    const [branch, status, log] = await Promise.all([
      (async () => (await git(root, ['symbolic-ref', '--short', '-q', 'HEAD'], signal, true)).trim() || (await head()).trim() || '未提交')(),
      git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=normal'], signal, false, { maxBuffer: inventoryLimit, timeout: 15_000 }),
      git(root, ['log', '-n', '5', '--no-show-signature', '-z', '--format=%H%x1f%h%x1f%s'], signal, true)
        .catch(async error => { if (await head()) throw error; return ''; }),
    ]);
    const records = status.split('\0');
    let stagedCount = 0, workingCount = 0;
    for (let index = 0; index < records.length && records[index]; index++) {
      const [x, y] = records[index];
      if (x !== ' ' && x !== '?') stagedCount++;
      if ((y !== ' ' && y !== '?') || x + y === '??') workingCount++;
      if (/[RC]/.test(x + y)) index++;
    }
    const commits = log.split('\0').filter(Boolean).map(record => {
      const [sha, shortSha, ...subject] = record.split('\x1f');
      return { sha, shortSha, subject: subject.join('\x1f') };
    });
    const refs = await probeBranches(root, branch, signal).catch(() => ({ branches: [], bases: [] }));
    signal?.throwIfAborted();
    return { isGit: true, root, name: basename(root), branch, workingCount, stagedCount, commits, ...refs };
  } catch {
    signal?.throwIfAborted();
    return empty;
  }
}

type Thinking = { thinking?: boolean; effort?: 'low' | 'high' | 'max' };
export const formatThinking = (config: Thinking) => config.thinking === false ? '关闭' : `开启 · ${config.effort ?? 'high'}`;

const hero = [
  '██╗  ██╗ |██╗    ██╗  |██████╗ |██████╗',
  '██║ ██╔╝ |██║    ██║ |██╔════╝ |██╔══██╗',
  '█████╔╝  |██║ █╗ ██║ |██║      |██████╔╝',
  '██╔═██╗  |██║███╗██║ |██║      |██╔══██╗',
  '██║  ██╗ |╚███╔███╔╝ |╚██████╗ |██║  ██║',
  '╚═╝  ╚═╝ | ╚══╝╚══╝   |╚═════╝ |╚═╝  ╚═╝',
];
const subtitles = ['', 'Kuai Wan Code Review', '智能代码审查 · 严格只读', '───────────────────────', '◆ Verified · Zero-Framework', ''];

export function renderHeader(
  repo: RepoSummary, config: Thinking & Pick<ClientConfig, 'apiKey' | 'model' | 'provider' | 'baseUrl'>, columns: number, color: boolean, rows = 40, balance?: BalanceInfo,
): string {
  const style = palette(color);
  const clean = (text: string) => displayText(text, config.apiKey);
  const width = Math.max(1, Math.min(columns - 2, 92));
  const location = repo.isGit ? clean(`${repo.name} · ${repo.branch}`) : '未在 Git 仓库中（按 r 指定路径）';
  const model = clean(config.model ?? (config.provider === 'openai' ? 'gpt-5' : config.provider === 'anthropic' ? 'claude-sonnet-4-5' : 'deepseek-flash'));
  const key = !config.apiKey.trim() && allowsKeyless(config) ? '本地免密钥' : clean(maskKey(config.apiKey));
  const thinking = clean(formatThinking(config));
  const base = repo.bases[0];
  const baseline = base ? clean(`相对 ${base.name}（领先 ${base.ahead} 提交）`) : '无对比基线';
  const state = repo.isGit ? '● 已就绪' : '○ 待选仓库';
  const mode = `◉ 严格只读 · ${repo.isGit ? '已就绪' : '待选仓'}`;
  const paintState = repo.isGit ? style.ok : style.warn;
  const balanceText = balance && clean(balance.text);
  const keyWithBalance = balanceText ? `${key} · 余额 ${balanceText}` : key;
  if (columns < 64 || rows < 20) {
    const details = repo.isGit ? `基线  ${baseline}` : `状态  ${state}`;
    return [style.brand(clipCols(`◆ KWCR v${appVersion} · Kuai Wan Code Review`, width)), ...[
      `仓库  ${location}`, `引擎  ${model} · 思考  ${thinking}`, `密钥  ${keyWithBalance} · ${details}`,
    ].map(line => clipCols(line, width))].join('\n');
  }
  const subtitleStyles = [style.muted, style.bold, style.muted, style.border, style.accent];
  const logo = hero.map((line, i) => {
    const painted = line.split('|').map((letter, j) => letter.replace(/█+|[╔╗╚╝═║]+/g, stroke =>
      style.ink((stroke.startsWith('█') ? [51, 45, 75, 141] : [37, 31, 61, 97])[j], stroke))).join('');
    const space = ' '.repeat(39 - displayWidth(line.replaceAll('|', '')));
    if (i === 1) return painted + space + style.bold(subtitles[i]) +
      style.muted(clipCols(`  v${appVersion}`, columns - 40 - displayWidth(subtitles[i])));
    return painted + (subtitles[i] ? space + subtitleStyles[i](clipCols(subtitles[i], columns - 40)) : '');
  });
  const inner = width - 2;
  const left = Math.floor(inner / 2);
  const field = (label: string, value: string, size: number, paint = (text: string) => text) => {
    const prefix = `  ${label}  `;
    const clipped = clipCols(value, size - displayWidth(prefix) - 1);
    return style.muted(prefix) + paint(clipped) + ' '.repeat(size - displayWidth(prefix + clipped));
  };
  const row = (body: string) => style.border('│') + body + style.border('│');
  const pair = (a: string, b: string, c: string, d: string, paint = style.ok, paintLeft?: typeof paint) =>
    row(field(a, b, left, paintLeft) + field(c, d, inner - left, paint));
  const changes = `● ${clean(String(repo.workingCount))} 工作区  ○ ${clean(String(repo.stagedCount))} 暂存`;
  const bottom = style.border(`╰${'─'.repeat(inner)}╯`);
  if (rows < 28) {
    const badge = clipCols(repo.isGit ? changes : state, inner - 7);
    const available = inner - displayWidth(badge) - 6;
    const heading = clipCols(location, available - 1);
    const rule = '─'.repeat(available - displayWidth(heading));
    const top = style.border('╭─ ') + style.bold(heading) + style.border(` ${rule} `) + style.accent(badge) + style.border(' ─╮');
    const paint = config.thinking === false ? style.muted : style.ok;
    return [...logo, top,
      repo.isGit ? pair('基线', baseline, '引擎', `${model} · ${thinking}`, paint)
        : pair('引擎', model, '思考', `✦ ${thinking}`, paint),
      pair('密钥', config.apiKey.trim() ? keyWithBalance : key, '模式', mode, paintState,
        config.apiKey.trim() && balance?.tone === 'warn' ? style.warn : undefined), bottom].join('\n');
  }
  const repoWidth = repo.isGit ? left : Math.max(left, displayWidth(`  仓库  ${location}`) + 1);
  return [...logo, style.border(`╭${'─'.repeat(inner)}╮`),
    row(field('仓库', location, repoWidth) + field('变更', repo.isGit ? changes : '—', inner - repoWidth, style.accent)),
    pair('基线', baseline, '模式', mode, paintState),
    pair('引擎', model, '思考', `✦ ${thinking}`, config.thinking === false ? style.muted : style.accent),
    balance && balanceText ? pair('密钥', key, '余额', balanceText, style[balance.tone])
      : config.apiKey.trim() ? pair('密钥', key, '状态', state, paintState) : pair('密钥', key, '余额', allowsKeyless(config) ? '—' : '未配置', style.muted),
    bottom,
  ].join('\n');
}

export function formatErrorHint(message: string, lang: Language = 'zh'): string | undefined {
  const t = (zh: string, en: string) => lang === 'en' ? en : zh;
  if (/missing.*(?:api key|model)|(?:api key|DEEPSEEK_API_KEY).*(?:required|未配置)/i.test(message))
    return t('请运行 kwcr 配置模型和 API Key。', 'Run kwcr to configure your model and API key.');
  if (/invalid (?:model endpoint|url)/i.test(message))
    return t('请检查模型 Base URL，远程端点须使用 HTTPS。', 'Check the model base URL. Remote endpoints require HTTPS.');
  if (/Git rev-parse|not a git repo/i.test(message))
    return t('请进入 Git 仓库，或用 --repo 指定仓库路径。', 'Run inside a Git repository or specify one with --repo.');
  if (/HTTP\s+(401|403)\b/i.test(message))
    return t('请检查 API Key 是否有效，以及是否有权访问当前端点和模型。', 'Check that your API key is valid and can access the configured endpoint and model.');
  if (/HTTP\s+429\b/i.test(message)) return t('请求受到限流，请稍后重试并检查 API 配额。', 'Rate limit reached. Retry later and check your API quota.');
  if (/network|timeout|timed out|fetch failed|ECONN|ENOTFOUND|网络|超时/i.test(message))
    return t('请检查网络、代理和模型 API 地址，然后重试。', 'Check your network, proxy, and model endpoint, then retry.');
}

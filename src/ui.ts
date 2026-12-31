import { stripVTControlCharacters } from 'node:util';
import { readFileSync } from 'node:fs';
import type { RepoSummary } from './repo/scope.js';
import { allowsKeyless } from './config.js';
import type { Effort, FileDiff, Language, ModelRouting } from './types.js';
import { customModels } from './llm/providers.js';
import type { BalanceInfo, ClientConfig } from './llm/deepseek.js';
export { compareBase, probeRepo, probeBases, type RepoSummary } from './repo/scope.js';
import { configSecrets, displayText } from './security/guard.js';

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
export function isLightTerminal(env = process.env): boolean {
  if (env.TERM_BACKGROUND === 'light') return true;
  const raw = env.COLORFGBG?.split(';').pop()?.trim();
  if (!raw || !/^\d+$/.test(raw)) return false;
  const bg = Number(raw);
  return bg === 7 || (bg >= 9 && bg <= 15) || (bg >= 180 && bg <= 231) || bg >= 247;
}
export function palette(enabled: boolean, env = process.env) {
  enabled &&= useColor({ isTTY: true }, env);
  const light = isLightTerminal(env);
  const wrap = (code: string) => (text: string) => enabled ? `\x1b[${code}m${text}\x1b[0m` : text;
  return {
    brand: wrap(light ? '1;38;5;25' : '1;38;5;81'), accent: wrap(light ? '38;5;98' : '38;5;141'),
    muted: wrap(light ? '38;5;241' : '38;5;245'), border: wrap(light ? '38;5;248' : '38;5;240'), bold: wrap('1'),
    ok: wrap(light ? '38;5;28' : '38;5;114'), warn: wrap(light ? '38;5;166' : '38;5;215'), err: wrap(light ? '38;5;160' : '38;5;203'),
    activeRow: wrap(light ? '1;38;5;17;48;5;153' : '1;38;5;255;48;5;24'),
    primary: (text: string) => wrap(light ? '1;38;5;231;48;5;25' : '1;38;5;16;48;5;81')(text),
    keycap: (text: string) => enabled ? wrap(light ? '38;5;236;48;5;254' : '38;5;253;48;5;238')(` ${text} `) : text,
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

export function maskKey(apiKey: string, lang: Language = 'zh'): string {
  if (!apiKey.trim()) return lang === 'en' ? 'Not set' : '未配置';
  return apiKey.length >= 12 ? `${apiKey.slice(0, 3)}****${apiKey.slice(-4)}` : '****';
}

type Thinking = { thinking?: boolean; effort?: Effort };
export function formatThinking(config: Thinking, lang: Language = 'zh') {
  if (config.thinking === false) return lang === 'en' ? 'off' : '关闭';
  return `${lang === 'en' ? 'on' : '开启'} · ${config.effort ?? 'high'}`;
}

const hero = [
  '██╗  ██╗ |██╗    ██╗  |██████╗ |██████╗',
  '██║ ██╔╝ |██║    ██║ |██╔════╝ |██╔══██╗',
  '█████╔╝  |██║ █╗ ██║ |██║      |██████╔╝',
  '██╔═██╗  |██║███╗██║ |██║      |██╔══██╗',
  '██║  ██╗ |╚███╔███╔╝ |╚██████╗ |██║  ██║',
  '╚═╝  ╚═╝ | ╚══╝╚══╝   |╚═════╝ |╚═╝  ╚═╝',
];

export function wordmark(color: boolean, step = -1) {
  const style = palette(color), light = isLightTerminal();
  const shades = light ? [[31, 26, 62, 98], [24, 25, 55, 91]] : [[51, 45, 75, 141], [37, 31, 61, 97]];
  return hero.map((row, y) => {
    let x = 0;
    return row.split('|').map((part, letter) => {
      const start = x;
      x += part.length;
      return part.replace(/█+|[╔╗╚╝═║]+/g, (stroke: string, offset: number) => {
        const base = shades[stroke[0] === '█' ? 0 : 1][letter];
        if (step < 0 || step >= 18) return style.ink(base, stroke);
        return [...stroke].map((glyph, i) => {
          const gap = Math.abs(start + offset + i + y - (step * 3 - 3));
          return style.ink(gap < 2 ? (light ? 17 : 231) : gap < 4 ? (light ? 26 : 159) : base, glyph);
        }).join('');
      });
    }).join('');
  });
}
export function wrapCols(text: string, maxCols: number, exact = false): string[] {
  maxCols = Math.max(1,Math.floor(maxCols));
  if (exact && /^[\x20-\x7e]*$/.test(text)) {
    const slices: string[] = [];
    for (let i = 0; i < text.length;) {
      const edge = i + maxCols, word = text.lastIndexOf(' ',edge - 1) + 1;
      const end = edge < text.length && word >= i + maxCols * .6 ? word : edge;
      slices.push(text.slice(i,end)); i = end;
    }
    return slices.length ? slices : [''];
  }
  if (displayWidth(text) <= maxCols) return [text];
  const rows: string[] = [];
  let start = 0, used = 0, boundary = 0, atBoundary = 0;
  for (const { segment, index } of graphemes.segment(text)) {
    const width = glyphWidth(segment);
    if (index > start && used + width > maxCols) {
      const end = boundary > start && (!exact || atBoundary >= maxCols * .6) && used - atBoundary + width <= maxCols ? boundary : index;
      rows.push(text.slice(start, end));
      used = end === index ? 0 : used - atBoundary;
      start = end;
    }
    used += width;
    if (segment === '/' || segment === '\\' || segment === ' ') { boundary = index + 1; atBoundary = used; }
  }
  return [...rows, text.slice(start)];
}

export function pageTarget(key: string | null, now: number, page: number, max: number) {
  const by = Math.max(1, page - 1);
  if (key === 'home') return 0;
  if (key === 'end') return max;
  if (key === 'pageUp') return Math.max(0, now - by);
  if (key === 'pageDown') return Math.min(max, now + by);
}
export function createPager() {
  type Line = { row: number; start: number; text: string };
  let content: Line[] = [], top = 0, page = 0, anchor: Line | undefined;
  let previous: string[] = [], width = 0, parts: Line[][] = [];
  const reset = () => { top = 0; anchor = undefined; };
  function move(key: string | null, arrows = false) {
    const max = Math.max(0,content.length-page);
    let next = pageTarget(key,top,page,max);
    if (arrows && (key === 'up' || key === 'down')) next = Math.min(max,Math.max(0,top + (key === 'up' ? -1 : 1)));
    if (next === undefined) return false;
    top = next;
    anchor = content[top];
    return true;
  }
  function layout(body: string[], w: number, height: number, p: ReturnType<typeof palette>, reader: boolean, focus?: number) {
    function split(line: string, row: number) {
      const raw = stripVTControlCharacters(line).replace(/\t/g,'    ');
      const highlight = raw.startsWith('▌'), color = line.match(/^\x1b\[[\d;]+m/)?.[0];
      let start = 0;
      return raw.split('\n').flatMap(s => wrapCols(s,Math.max(2,w),true)).map(value => {
        const text = raw === value && !line.includes('\t') ? line : highlight ? p.activeRow(value) : color ? color + value + '\x1b[0m' : value;
        const part = {row,start,text};
        start += Math.max(1,value.length);
        return part;
      });
    }
    const controls = split(body.at(-1) ?? '',-1).map(part => part.text);
    const rows = body.slice(0,-1);
    parts = rows.map((s,i) => width === w && previous[i] === s ? parts[i] : split(s,i));
    previous = rows; width = w;
    content = parts.flat();
    const pinned = reader && content[0]?.row === 0 && content[1]?.row !== 0 && height >= 6 ? [content.shift()!.text] : [];
    const overflow = content.length + controls.length + pinned.length > height;
    const footer = controls.length < height-2 ? controls : [p.brand('↑↓ PgUp/PgDn Esc')];
    if (footer !== controls) content.push(...split(body.at(-1) ?? '',body.length-1));
    page = Math.max(1,height-pinned.length-footer.length-Number(overflow));
    if (anchor) top = Math.max(0,content.findLastIndex(v => v.row === anchor!.row && v.start <= anchor!.start));
    else if (focus !== undefined && focus >= 0) {
      const begin = content.findIndex(v => v.row === focus);
      const end = content.findLastIndex(v => v.row <= focus+1);
      top = Math.max(0,Math.min(begin,end-page+1));
    }
    top = Math.min(top,Math.max(0,content.length-page));
    const visible = content.slice(top,top+page).map(v => v.text);
    if (overflow) {
      const label = `PgUp/PgDn  ${top+1}–${top+visible.length} / ${content.length}`;
      visible.push(p.muted(label + ' ' + '─'.repeat(Math.max(0,w - label.length - 1))));
    }
    else if (pinned.length && /^─+$/.test(stripVTControlCharacters(visible.at(-1) ?? '')))
      visible.splice(-1,0,...Array(Math.max(0,page-visible.length)).fill(''));
    return [...pinned,...visible,...footer];
  }
  return { reset,move,layout,visible: () => content.slice(top,top+page).map(line => line.row) };
}
export function canvas(columns: number, rows: number, color: boolean, layout: 'panel' | 'reader' = 'panel') {
  const panelWidth = columns <= 74 ? columns - 2 : Math.min(columns - 4, 144, Math.max(72, Math.floor(columns * 0.88)));
  const w = Math.max(1, layout === 'reader' ? columns - 2 : panelWidth), p = palette(color);
  const size = (text: string) => displayWidth(stripVTControlCharacters(text));
  const spaces = (n: number) => ' '.repeat(Math.max(0, Math.floor(n)));
  const center = (text: string) => spaces((w - size(text)) / 2) + text;
  const apart = (a: string, b: string) => a + (size(a+b) > w ? '  ' : spaces(w - size(a + b))) + b;
  const rule = (t = '') => {
    const n = Math.max(0, w - size(t));
    return p.border('─'.repeat(n / 2)) + t + p.border('─'.repeat(Math.ceil(n / 2)));
  };
  const hint = (key: string, text: string) => p.brand(key) + ' ' + text;
  const finish = (body: string[], pager?: ReturnType<typeof createPager>, focus?: number) => {
    if (pager) body = pager.layout(body,w,Math.max(1,rows-1),p,layout === 'reader',focus);
    const content = body.slice(0, Math.max(1, rows - 1)).map(row => spaces((columns - w) / 2) + (size(row) > w ? clipCols(stripVTControlCharacters(row), w) : row));
    return layout === 'reader' ? content : [...Array(Math.max(0, Math.floor((rows - content.length) / 2))).fill(''), ...content];
  };
  return { w, p, center, apart, size, rule, hint, finish };
}
export function masthead(color: boolean, step = -1) {
  const p = palette(color);
  const mark = wordmark(color, step).map(row => row + ' '.repeat(Math.max(0, 37 - displayWidth(stripVTControlCharacters(row)))));
  return [...mark, 'Kuai Wan Code Review' + p.muted('  /  ') + p.accent('v' + appVersion)];
}

function localizeBalance(text: string, lang: Language) {
  if (lang === 'zh') return text;
  if (text === '暂不可用') return 'Unavailable';
  if (text === '密钥无效') return 'Invalid key';
  if (text === '余额不足') return 'Low balance';
  return text.replace(/（不足）$/, ' (low)');
}

type HeaderConfig = Thinking & Pick<ClientConfig, 'apiKey' | 'model' | 'provider' | 'baseUrl'> & {
  lang?: Language; routing?: ModelRouting; savedCustom?: object; savedDeepSeek?: object;
};
export function formatModelBadge(config: Pick<HeaderConfig, 'provider' | 'model' | 'routing'>, lang: Language = 'zh') {
  const tiers = 1 + Number(!!config.routing?.fast) + Number(!!config.routing?.deep);
  const suffix = tiers > 1 ? ` (${tiers}${lang === 'en' ? ' tiers' : '档'})` : '';
  if (!config.provider || config.provider === 'deepseek') return (config.model ?? 'deepseek-flash') + suffix;
  const model = config.model ?? customModels[config.provider];
  return (config.provider === 'anthropic' ? 'Anthropic' : 'OpenAI') + ' · ' + model + suffix;
}
export function displaySetting(text: string, config: Pick<HeaderConfig, 'apiKey' | 'savedCustom' | 'savedDeepSeek'>) {
  return displayText(text, configSecrets(config));
}
export function account(config: HeaderConfig, balance?: BalanceInfo, width = 66) {
  const lang = config.lang ?? 'zh', t = (zh: string, en: string) => lang === 'en' ? en : zh;
  const balanceText = balance ? displaySetting(localizeBalance(balance.text, lang), config) : '';
  const keyless = !config.apiKey.trim() && allowsKeyless(config);
  const missingKey = !config.apiKey.trim() && !keyless;
  const balLabel = t('余额', 'Bal');
  const statusWord = ['暂不可用', '密钥无效', '余额不足', 'Unavailable', 'Invalid key', 'Low balance'].includes(balanceText);
  const accountFull = balanceText ? (statusWord ? balanceText : `${balLabel} ${balanceText}`)
    : keyless ? t('本地免密钥', 'Local keyless') : missingKey ? `${t('密钥', 'Key')} ${maskKey('', lang)}` : '';
  const accountCompact = balanceText ? (!statusWord && width >= 48 ? `${balLabel} ${balanceText}` : balanceText)
    : keyless ? t('本地免密钥', 'Local keyless') : missingKey ? maskKey('', lang) : '';
  const tone = balance && balanceText ? balance.tone : keyless ? 'muted' : 'warn';
  return { accountFull, accountCompact, tone, degraded: missingKey || tone === 'warn' };
}
export function renderHeader(repo: RepoSummary, config: HeaderConfig, columns: number, color: boolean, rows = 40, balance?: BalanceInfo): string {
  const t = (zh: string, en: string) => config.lang === 'en' ? en : zh, p = palette(color), w = Math.max(1, Math.min(columns - 2, 92));
  const clean = (v: string) => displaySetting(v, config), base = repo.bases[0];
  const branch = repo.branch === '未提交' ? t('未提交', 'unborn') : repo.branch;
  const location = repo.isGit ? clean(`${repo.name} · ${branch}`) : t('未在 Git 仓库（按 r 指定）', 'No Git repo (press r)');
  const baseline = !repo.isGit ? t('○ 待选仓库', '○ Select repo') : base
    ? clean(t(`相对 ${base.name}（领先 ${base.ahead}）`, `vs ${base.name} (+${base.ahead})`)) : t('无对比基线', 'No base branch');
  const { accountFull, accountCompact, tone, degraded } = account(config, balance, w);
  const name = '◆ KWCR', version = ' v' + appVersion, full = rows >= 24 && columns >= 72;
  if (rows < 12) {
    const alert = degraded && accountCompact ? clipCols(' · ' + accountCompact, w * 0.56) : '';
    return p.brand(clipCols(name + (w >= 36 ? version : '') + '  ' + location, w - displayWidth(alert))) + p[tone](alert);
  }
  const max = full ? w - 40 : Math.floor(w * .68), ro = degraded || !repo.isGit ? p.muted : p.accent;
  const wide = t('◉ 严格只读','◉ Read-only'), small = t('◉ 只读','◉ RO');
  const fits = w >= 54 && displayWidth(wide + ' · ' + accountFull) <= max;
  const amount = fits ? accountFull : accountCompact, prefix = fits ? wide : small;
  const status = !amount ? ro(clipCols(prefix, max)) : displayWidth(prefix + ' · ' + amount) <= max
    ? ro(prefix) + p.muted(' · ') + p[tone](amount) : p[tone](clipCols(amount, max));
  const width = (s: string) => displayWidth(stripVTControlCharacters(s));
  const align = (a: string, b: string, n: number) => a + ' '.repeat(Math.max(0, n - width(a))) + b;
  if (full) {
    const title = p.bold('Kuai Wan Code Review') + p.muted(' ' + version);
    const right = ['', title, status, (repo.isGit ? p.bold : p.warn)(clipCols(location, max)), p.muted(clipCols(baseline, max)), ''];
    return wordmark(color).map((row, i) => right[i] ? align(row, right[i], 40) : row.trimEnd()).join('\n');
  }
  const n = w - width(status), left = n >= displayWidth(name + version) + 2 ? p.brand(name) + p.muted(version) : p.brand(clipCols(name, n - 1));
  const brief = base && displayWidth(location + baseline) + 2 > w ? clean(t(`相对 ${base.name} (+${base.ahead})`, `vs ${base.name} (+${base.ahead})`)) : baseline;
  const suffix = w >= 54 && repo.isGit ? clipCols(brief, w * .42) : '', space = w - displayWidth(suffix);
  const loc = (repo.isGit ? p.bold : p.warn)(clipCols(location, space - (suffix ? 2 : 0)));
  return align(left, status, n) + '\n' + (suffix ? align(loc, p.muted(suffix), space) : loc);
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

export function dashboard(c: ReturnType<typeof canvas>, height: number, state: {
  repo?: RepoSummary; scope: number; base?: RepoSummary['bases'][number]; target?: { arg: string; label: string; range?: [string,string] };
  config: HeaderConfig; preview?: { files: FileDiff[]; plus?: number; minus?: number; error?: boolean; partial?: boolean };
  nav: ReturnType<typeof createPager>; funds: string; message: string; color: boolean; animation?: number; hasLast: boolean; loading: boolean;
}) {
  const { w, p, center, apart, size, hint, rule, finish } = c;
  const { repo, scope, base, target, config, preview, funds, message, color, animation, hasLast, loading } = state;
  const en = config.lang === 'en', t = (zh: string, english: string) => en ? english : zh;
  const fit = (s: string) => displaySetting(s, config);
  const full = w >= 66 && height >= 24, outside = !repo?.isGit;
  const names = en ? ['Branch','Working tree','Staged','Latest commit','Compare'] : ['当前分支','工作区','暂存区','最近提交','自选对比'];
  const dot = p.muted('  ·  '), last = repo?.commits[0], count = preview?.files.length;
  const section = outside ? p.accent(t('本次审查','New review')) : p.accent(fit(repo.name)) + p.muted('  /  ') + names[scope];
  const bar = full ? rule('  ' + section + '  ') : center(section);
  const name = (text: string) => p.bold(fit(text));
  const path = (a: string, b: string) => name(a) + p.muted('  →  ') + name(b);
  const clean = scope === 3 && !repo?.workingCount && !repo?.stagedCount;
  let subject = p.bold(t('这次要审查哪个仓库？','Which repository would you like to review?'));
  let note = p.muted(t('当前目录不在 Git 仓库中。','The current directory is outside a Git repository.'));
  let label = t('选择仓库', 'Choose repository');
  let keys = p.muted(t('选好后可以先预览变更。', 'Preview changes before starting.'));
  if (repo?.isGit) {
    const branch = repo.branch === '未提交' ? t('未提交', 'unborn') : repo.branch;
    const desc = [t(`${base?.ahead} 次提交`, `${base?.ahead} commit${base?.ahead === 1 ? '' : 's'}`), t('含暂存区','Includes staged'), t('仅已暂存','Staged only'),
      clean ? t('工作区干净', 'Clean working tree') : fit(branch), t('自选对比', 'Custom')][scope];
    const ref = target?.arg.slice(target.arg.indexOf('=') + 1) ?? '';
    const [from,to] = target?.range ?? ref.split('..');
    subject = !target ? p.bold(scope === 0 && !base ? t('手动输入范围','Enter range') : t('选择分支或提交','Choose a branch or commit'))
      : scope === 0 && base ? path(base.name, branch) : scope < 3 ? path('HEAD', names[scope])
      : scope === 3 && last ? p.brand(fit(last.shortSha)) + '  ' + p.bold(fit(last.subject))
      : to ? path(from, to) : p.bold(fit(ref));
    note = !target ? fit(branch) : preview?.error ? p.warn(t('无法读取变更，请检查范围','Cannot read changes. Check scope.'))
      : desc + (count === undefined ? '' : dot + t(`${count} 个文件`, `${count} file${count === 1 ? '' : 's'}`) + dot +
        (preview?.partial ? p.muted(t('部分文件无统计','Partial stats')) : p.ok('+' + preview?.plus) + '  ' + p.err('−' + preview?.minus)));
    label = !target ? t('选择对比','Choose comparison') : !config.apiKey.trim() && !allowsKeyless(config) ? t('配置密钥','Set API key')
      : hasLast ? t('重新审查','Run again') : clean ? t('审查最近提交','Review latest commit') : t('开始审查','Start review');
    keys = [hint('← →', t('切换范围','Switch scope')), target && hint('Space',t('预览变更','Preview')), hint('Tab',t('范围列表','Scopes'))].filter(Boolean).join('    ');
  }
  const primary = loading ? p.brand(t('正在读取变更…  Esc 返回','Loading changes…  Esc Back')) : p.primary('  Enter  ') + p.activeRow('  ' + label + '  ›  ');
  const badge = fit(formatModelBadge(config, config.lang));
  const oversized = full && (!config.provider || config.provider === 'deepseek') && size(badge) > w;
  const prefix = hint('s', t('设置', 'Settings')) + (oversized ? '' : full ? dot : '  ');
  const suffix = full ? dot + t('思考 ', 'Effort ') + (config.thinking === false ? t('关', 'off') : config.effort ?? 'high') + dot + t('中文', 'EN') : '';
  const safe = t('◇ 严格只读', '◇ Read-only');
  const room = w - size(prefix + suffix) - 2;
  const safety = p.accent(size(badge + safe) <= room ? safe : t('◇ 只读', '◇ RO'));
  const summary = apart(prefix + (oversized ? '' : clipCols(badge, room - size(safety))) + suffix, safety);
  const settings = oversized ? [badge, summary] : [summary];
  const links = [hint('m',t('模型','Model')),hint('t',t('思考','Effort')), !outside && hint('r',t('换仓库','Repo')),
    !scope && (repo?.bases.length ?? 0) > 1 && hint('b',t('基线','Base')), hasLast && hint('v',t('上次结果','Last'))].filter((v): v is string => !!v);
  const quit = hint('q',t('退出','Quit'));
  const ending = (full && funds ? funds + '    ' : '') + quit;
  const language = hint('l',t('EN','中文'));
  const shortcuts = [[...links,hint('l',t('English','中文'))].join('   '), [...links,language].join('  ')]
    .find(line => full && size(line + ending) + 2 <= w) ??
    [...links.map(link => p.brand(stripVTControlCharacters(link)[0])), language].join('  ');
  const footer = apart(shortcuts, ending);
  if (!full) return finish([apart(p.brand('◆ KWCR'), funds), bar, center(subject), center(note), center(primary),
    center(size(keys) <= w ? keys : outside ? '' : '← →   Space   Tab'), rule(), ...settings,
    message, footer],state.nav);
  const mark = masthead(color, animation ? Math.floor((Date.now() - animation) / 45) : -1);
  const top = [...mark.map(center), '', bar];
  if (repo?.isGit && w >= 88) {
    const counts = [base?.ahead, repo.totalCount ?? repo.workingCount, repo.stagedCount, last?.shortSha, repo.branches.length || undefined];
    for (const counted of [true,false]) {
      const strip = names.map((name,i) => {
        const label = name + (counted && counts[i] !== undefined ? ' ' + counts[i] : '');
        return i === scope ? p.brand('● ' + label) : p.muted('○ ' + label);
      }).join('   ');
      if (size(strip) <= w) { top.push(center(strip)); break; }
    }
  }
  top.push('', center(subject), center(note), '', center(primary), '', center(keys), '');
  const bottom = [rule(), ...settings, message, footer];
  if (height < 28 || w < 80) return finish([...top,...bottom],state.nav);
  const fixedLines = [...top,...bottom].reduce((n,line) => n + wrapCols(stripVTControlCharacters(line),w,true).length,0);
  const spare = height - fixedLines - 2;
  if (spare >= 4) {
    const tail = (text: string, limit: number) => {
      let width = size(text);
      if (width <= limit) return text;
      for (const { segment,index } of graphemes.segment(text)) {
        width -= glyphWidth(segment);
        if (width <= limit - 2) return '..' + text.slice(index + segment.length);
      }
      return '..';
    };
    if (!repo?.isGit) {
      top.push(center(p.muted(tail(fit(repo?.root || process.cwd()), w))),
        center(hint('Enter', t('选择仓库', 'Choose repository')) + '   ' + hint('s', t('设置', 'Settings')) + '   ' + hint('l', t('English', '中文'))));
    } else if (target && preview?.files.length) {
      const files = preview.files.map(file => {
        const checked = file.status === 'checked';
        let plus = 0, minus = 0;
        if (checked) for (const line of file.lines) {
          if (line.kind === '+') plus++;
          if (line.kind === '-') minus++;
        }
        return {file, checked, plus, minus, total: plus + minus};
      }).sort((a,b) => Number(b.checked) - Number(a.checked) || b.total - a.total);
      const checked = files.filter(f => f.checked).length, skipped = files.length - checked;
      const detail = skipped || preview.partial ? t(` · 已纳入 ${checked} · 跳过 ${skipped}`,` · ${checked} checked · ${skipped} skipped`) : '';
      top.push(apart(p.bold(t('变更文件预览','Changed files')) + detail,hint('Space',t('展开完整差异','Full diff preview'))));
      const limit = Math.min(files.length, Math.max(3,Math.min(18,spare - 2)));
      const labels = {
        checked: '', skipped_binary: t('已跳过二进制','Binary skipped'), skipped_generated: t('已跳过生成代码','Generated code skipped'),
        skipped_lockfile: t('已跳过锁文件','Lockfile skipped'), skipped_budget: t('超出预算','Budget exceeded'),
        skipped_sensitive: t('已跳过敏感文件','Sensitive file skipped'), unsupported_lfs: t('不支持 LFS 指针','Unsupported LFS pointer'),
        unsupported_submodule: t('不支持子模块','Unsupported submodule'),
      };
      const shownFiles = files.slice(0, limit);
      const peak = Math.max(1, ...shownFiles.map(f => f.total));
      for (const {file,checked,plus,minus,total} of shownFiles) {
        let stat = checked ? p.ok('+' + plus) + ' ' + p.err('−' + minus) : p.muted(labels[file.status]);
        if (w >= 104 && total) {
          const cells = Math.max(1, Math.round(Math.min(10, peak) * total / peak));
          let green = Math.round(cells * plus / total);
          if (plus && minus && cells >= 2) green = Math.max(1, Math.min(cells - 1, green));
          stat += '  ' + p.ok('▓'.repeat(green)) + p.err('▓'.repeat(cells - green));
        }
        top.push(apart((checked ? p.brand : p.muted)('● ') + tail(fit(file.path),w - size(stat) - 4),stat));
      }
      const rest = files.length - limit;
      if (rest) top.push(p.muted(t(`+ 其余 ${rest} 个变更文件，按 Space 浏览全部`,`+ ${rest} more files — press Space to browse all`)));
    } else if (!target || (!preview && !loading) || (preview && !preview.error && !preview.files.length)) {
      const pending = !!target && !preview;
      if (pending) top.push(p.muted(t('正在统计变更文件…','Loading changed files…')));
      if (repo.commits.length) {
        top.push(p.bold(t('最近提交','Recent commits')));
        for (const commit of repo.commits.slice(0,Math.min(5,spare - 1 - Number(pending)))) {
          const sha = fit(commit.shortSha);
          top.push(p.brand(sha) + '  ' + tail(fit(commit.subject),w - size(sha) - 2));
        }
      }
    }
  }
  return finish([...top,...bottom],state.nav);
}

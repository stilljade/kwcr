import { allowsKeyless, configLanguage, loadConfig, saveConfig, settingsFromValues, type SavedCustomProfile } from './config.js';
import { browse, previewFrame, type Preview } from './report.js';
import type { Effort, Language } from './types.js';
import { fetchBalance, isLoopbackEndpoint, safeEndpoint, type BalanceInfo } from './llm/deepseek.js';
import { customModels, defaultUrls, fetchModels, validInput, type ModelListResult } from './llm/providers.js';
import { configSecrets } from './security/guard.js';
import { git } from './repo/git.js';
import {
  createPrompt, createScreen, decodeKey, menuKey, pickRaw as pickTerminal,
  reduceSelection, waitNextAction as waitForInput, type Frame, type PickOptions,
} from './terminal.js';
import {
  account, canvas, createPager, dashboard, masthead, compareBase, probeBases, clipCols, displaySetting, displayText, displayWidth, formatModelBadge, formatThinking,
  maskKey, palette, probeRepo, wrapCols, useColor, type RepoSummary,
} from './ui.js';

export { decodeKey, reduceSelection } from './terminal.js';

export async function pickRaw(items: string[], options: PickOptions & { color: boolean; columns: number }): Promise<number | undefined> {
  return pickTerminal(items, { ...options, lang: options.lang ?? configLanguage() ?? 'zh' },
    text => displayText(text,''), palette(options.color));
}

export async function waitNextAction(
  signal: AbortSignal, stdin: NodeJS.ReadStream = process.stdin, stdout: NodeJS.WriteStream = process.stdout, lang: Language = configLanguage() ?? 'zh',
) {
  return waitForInput(signal, stdin, stdout, text => wrapCols(text,Math.max(2,(stdout.columns || 80)-1),true).join('\r\n'), lang);
}

type Prompt = (text: string, hidden?: boolean) => Promise<string>;
type Settings = Omit<ReturnType<typeof loadConfig>, 'lang'> & { lang?: Language };
type Preset = Effort | 'off';
const isDeepSeek = (config: Pick<Settings, 'provider'>) => !config.provider || config.provider === 'deepseek';
const activeThinking = (config: Pick<Settings, 'provider' | 'thinking' | 'effort'>): Preset => {
  if (config.thinking === false) return 'off';
  return isDeepSeek(config) && config.effort === 'medium' ? 'high' : config.effort ?? 'high';
};
export function cycleThinking(config: Pick<Settings, 'provider' | 'thinking' | 'effort'>, step: 1 | -1): Preset {
  const presets: Preset[] = isDeepSeek(config) ? ['off', 'low', 'high', 'max'] : ['off', 'low', 'medium', 'high', 'max'];
  return presets[(presets.indexOf(activeThinking(config)) + step + presets.length) % presets.length];
}

type MenuOptions = {
  repo?: RepoSummary; started?: number;
  preview?: (root: string, arg: string, signal: AbortSignal) => Promise<Preview>;
  last?: { root: string; arg: string; label: string; model: string; depth: string; show: () => Promise<void> };
  probe?: typeof probeRepo; signal?: AbortSignal; reload?: () => Settings; write?: (text: string) => void;
  pick?: (items: string[], title: string, frame: Frame) => Promise<number | undefined>;
  columns?: number; rows?: number; color?: boolean;
  onReview?: (label: string) => void;
  balance?: BalanceInfo;
  loadModels?: (cfg: Settings) => Promise<ModelListResult>;
  loadBalance?: (cfg: Settings) => Promise<BalanceInfo | undefined>;
};
const menus = {
  zh: [
    '审查当前分支改动', '审查工作区改动', '审查暂存区改动', '审查最近一次提交', '选择其他分支或提交',
    '切换模型', '切换思考深度', '更换仓库路径', '配置 API Key', '界面与输出语言 / Language',
  ],
  en: [
    'Review current branch', 'Review working tree', 'Review staged changes', 'Review latest commit', 'Other branch or commit',
    'Switch model', 'Thinking effort', 'Change repository', 'Configure API key', 'Language',
  ],
};
const models = ['deepseek-flash', 'deepseek-v4-pro'];
type Protocol = SavedCustomProfile['provider'];
const clearTiers = { KWCR_FAST_MODEL: undefined, KWCR_FAST_EFFORT: undefined, KWCR_DEEP_MODEL: undefined, KWCR_DEEP_EFFORT: undefined };
const activeProfile = ({ provider, model, apiKey, baseUrl, thinking, effort, routing }: Settings): SavedCustomProfile | undefined =>
  provider && provider !== 'deepseek' ? {
    provider, model, apiKey: apiKey || undefined, baseUrl, thinking, effort, fastModel: routing?.fast?.model,
    fastEffort: routing?.fast?.thinking === false ? 'off' : routing?.fast?.effort,
    deepModel: routing?.deep?.model, deepEffort: routing?.deep?.effort,
  } : undefined;
const marked = (notes: string[], active: number) => notes.map((note, i) => i === active ? note ? `✓ ${note}` : '✓' : note);
export async function selectAction(config: Settings, ask: Prompt, save: typeof saveConfig, options: MenuOptions = {}): Promise<string[] | undefined> {
  const { probe = probeRepo, signal, reload, write = () => {}, columns = 80, rows = 40, color = false } = options;
  const style = palette(color);
  const t = (zh: string, en: string) => config.lang === 'en' ? en : zh;
  const menu = () => menus[config.lang ?? 'zh'];
  const nav = createPager(), fit = (text: string) => displaySetting(text, config);
  let repo = options.repo;
  let balance = options.balance;
  let repoArgs: string[] = [];
  let status: string | undefined;
  let paintStatus = style.ok;
  const notify = (text: string, paint = style.ok) => { status = text; paintStatus = paint; };
  const warn = (text: string) => notify(text, style.warn);
  let baseIndex = 0;
  const bases = () => repo?.bases ?? [];
  const commitLabel = ({ shortSha, subject }: RepoSummary['commits'][number]) => `${shortSha} · ${subject}`;
  const update = (values: Parameters<typeof saveConfig>[0], settings: Partial<Settings>) => {
    signal?.throwIfAborted();
    save(values);
    config = reload?.() ?? { ...config, ...settings };
  };
  let deepSeekDefaults: Partial<Settings> = isDeepSeek(config) ? config : { apiKey: '', thinking: true, effort: undefined };
  const saveModel = (model: string) => {
    const switching = !isDeepSeek(config);
    const source = switching ? deepSeekDefaults : config;
    const routing = source.routing && { ...source.routing, standard: { ...source.routing.standard, model } };
    update({ KWCR_PROVIDER: undefined, KWCR_BASE_URL: undefined, KWCR_MODEL: undefined, KWCR_API_KEY: undefined, DEEPSEEK_MODEL: model },
      switching ? { ...deepSeekDefaults, lang: config.lang, provider: undefined, routing, baseUrl: deepSeekDefaults.baseUrl, savedCustom: activeProfile(config), model } : { model, routing });
    if (switching) balance = undefined;
    notify(t('✓ 模型已切换为 ', '✓ Switched model to ') + (config.model ?? models[0]));
  };
  const saveThinking = (depth: Preset) => {
    const prefix = isDeepSeek(config) ? 'DEEPSEEK' : 'KWCR';
    const values: Record<string, string> = { [prefix + '_THINKING']: depth === 'off' ? 'disabled' : 'enabled' };
    if (depth !== 'off') values[prefix + '_REASONING_EFFORT'] = depth;
    const standard = { model: config.model, thinking: depth !== 'off', effort: depth === 'off' ? config.effort : depth };
    update(values, { ...standard, ...(config.routing && { routing: { ...config.routing, standard } }) });
    notify(t('✓ 思考深度已切换为 ', '✓ Thinking effort: ') + formatThinking(config, config.lang));
  };
  const switchLanguage = () => {
    const next = config.lang === 'en' ? 'zh' : 'en';
    update({ KWCR_LANG: next }, { lang: next });
    if ((config.lang ?? 'zh') !== next) {
      return warn(t(`已保存 KWCR_LANG=${next}，但当前环境变量 KWCR_LANG=${config.lang ?? 'zh'} 优先级更高`,
        `Saved KWCR_LANG=${next}, but env KWCR_LANG=${config.lang} takes precedence`));
    }
    notify(t('✓ 界面与输出语言：中文', '✓ Interface & output language: English'));
  };
  const keySummary = () => !config.apiKey.trim() && allowsKeyless(config)
    ? t('本地免密钥', 'Local keyless') : maskKey(config.apiKey, config.lang);
  const keyPrompt = async (initial: boolean) => {
    const deepseek = isDeepSeek(config);
    const vendorKey = deepseek && !config.baseUrl && !process.env.KWCR_API_KEY;
    const label = deepseek ? 'DeepSeek API Key' : 'API Key';
    const required = initial && deepseek;
    const prompt = required
      ? t(`粘贴 / Paste ${label} (输入隐藏 / hidden)`, `Paste ${label} (hidden)`)
      : t(`${label}（输入隐藏，Esc 返回）`, `${label} (hidden, Esc Back)`);
    for (;;) {
      const key = await ask(prompt, true);
      if (key === '\x1b' || !required && !key) return;
      if (!validInput(key)) continue;
      update(vendorKey ? { DEEPSEEK_API_KEY: key, KWCR_API_KEY: undefined } : { KWCR_API_KEY: key }, { apiKey: key });
      balance = await options.loadBalance?.(config);
      notify(t('✓ API Key 已更新', '✓ API key updated'));
      return;
    }
  };
  const switchRepo = async () => {
    const path = (await ask(t('目标 Git 仓库路径（Esc 返回）', 'Git repository path (Esc Back)'))).trim();
    if (!path || path === '\x1b') return false;
    const target = await probe(path, signal);
    if (!target.isGit) {
      warn(t('该路径无法识别为 Git 仓库，请检查路径后重试。', 'No Git repository found. Check the path and try again.'));
      return false;
    }
    repo = target;
    baseIndex = 0;
    repoArgs = [`--repo=${repo.root}`];
    notify(t('✓ 已切换仓库：', '✓ Switched repository to ') + repo.name);
    return true;
  };
  type Plan = { arg: string; label: string; range?: [string,string] };
  const review = (arg: string, label: string, range?: [string,string]): Plan => ({ arg, label, range });
  const run = ({ arg, label }: Plan) => {
    if (signal?.aborted) return;
    options.onReview?.(fit(label));
    return ['check', ...repoArgs, arg];
  };
  const chooseBase = ({ name, ahead, mergeBase }: RepoSummary['bases'][number], ref = 'HEAD', title = t('当前分支', 'current branch')) => {
    if (ahead > 0) return review(`--range=${mergeBase}..${ref}`, t(`审查${title}（相对 ${name}）`, `Review ${title} (vs ${name})`), [name,ref.replace(/^refs\/(heads|remotes)\//,'')]);
    warn(t(`无新增提交，请选择其他基线或审查最新提交（${title}相对 ${name}）。`,
      `No new commits on ${title} vs ${name}. Pick another base or review the latest commit.`));
  };
  type Panel = () => { items: string[]; title: string; notes: string[] };
  const pick = async (items: string[], title: string, { panel, meta = () => [], main = false, initial = 0, hint = '' }:
    { panel?: Panel; meta?: () => string[]; main?: boolean; initial?: number; hint?: string } = {}) => {
    const page = createPager();
    if (options.pick) return options.pick(items, title, {
      initial,
      action(key) {
        if (page.move(key)) return 'draw';
        page.reset();
        if (key === 'l' && panel) { switchLanguage(); return 'draw'; }
      },
      render: (index, _, window, size) => {
        const { w, p, finish } = canvas(size?.columns ?? columns, size?.rows ?? rows, color,'reader');
        const view = panel?.() ?? { items, title, notes: meta() };
        const start = window?.start ?? 0, end = window?.end ?? items.length;
        const compact = panel && w < 58 && (size?.rows ?? rows) <= 15;
        const room = compact ? 0 : (size?.rows ?? rows) - (end - start + 3 + Number(!!status));
        const lines = [p.brand('◈ ') + p.bold(fit(view.title))];
        if (compact && status) lines.push(paintStatus(fit(status)));
        if (room >= 2) lines.push('');
        const focus = lines.length + index - start;
        for (let i = start; i < end; i++) lines.push(row(view.items[i], view.notes[i], i === index, w, true));
        if (!compact && status) lines.push(paintStatus(fit(status)));
        if (room >= 1) lines.push('');
        const pager = window ? `${index + 1}/${items.length} · ` : '';
        const hint = t('↑↓ 移动  Enter 确认  Esc 返回', '↑↓ Move  Enter Select  Esc Back');
        lines.push(p.muted(pager + (displayWidth(pager + hint) <= w ? hint : '↑↓ Enter Esc')));
        return finish(lines, page, focus);
      },
    });
    const notes = meta();
    const lines = main && repo && rows >= 22 && columns >= 66 ? [...masthead(false), t('◉ 严格只读','◉ Read-only') + '  ' + fit(account(config,balance).accountFull),
      repo.isGit ? fit(repo.name + ' · ' + (repo.branch === '未提交' ? t('未提交', 'unborn') : repo.branch)) : t('未在 Git 仓库（按 r 指定）','No Git repo (press r)')] : [];
    lines.push(fit(title));
    if (hint) lines.push(fit(hint));
    if (main && repo && !repo.isGit) notes.splice(0, 5, t('请选择仓库','Select a repository'), '', '', '', '');
    items.forEach((name, i) => {
      if (main && i === 5) lines.push(t('运行配置', 'Configuration'));
      const label = '  ' + fit(`${i + 1}) ${name}`), note = fit(notes[i] ?? '');
      if (note && displayWidth(label + note) + 2 >= columns) lines.push(label, '     ' + note);
      else lines.push(label + '  ' + note);
    });
    if (status) lines.splice(lines.length >= rows - 2 ? 1 : lines.length, 0, fit(status));
    const pageSize = Math.max(1, rows - 2);
    const print = (start: number) => {
      const slice = lines.slice(start, start + pageSize).map(line => clipCols(line, columns - 1));
      if (lines.length > pageSize) slice.push(t('p 上页 · n 下页', 'p Previous · n Next'));
      write(slice.join('\n') + '\n');
    };
    let start = 0;
    print(start);
    for (;;) {
      const answer = (await ask(t(`请选择 [${initial + 1}]`, `Select [${initial + 1}]`))).trim();
      if (answer === 'n' || answer === 'p') {
        if (answer === 'p') start = Math.max(0, start - pageSize);
        else if (start + pageSize < lines.length) start += pageSize;
        print(start);
        continue;
      }
      if (/^[1-9]\d*$/.test(answer) && Number(answer) <= items.length) return Number(answer) - 1;
      const key = decodeKey(answer || '\r');
      if (key === 'quit') { if (main) return; continue; }
      if (main && key === 'cancel') continue;
      const result = reduceSelection(initial, menuKey(key, main), items.length);
      if (result.cancelled || result.confirmed !== undefined) return result.confirmed;
    }
  };
  const pickPanel = (panel: Panel, initial = 0) => {
    const { items, title, notes } = panel();
    return pick(items, title, { initial, meta: () => notes, panel });
  };
  const row = (name: string, note = '', focused: boolean, w: number, stack = false) => {
    const label = fit(name), value = fit(note);
    const space = w - displayWidth(label + value) - 3;
    const padding = stack && value && space < 2 ? '\n    ' : ' '.repeat(Math.max(value ? 2 : 0, space));
    if (focused) return style.brand('▌') + style.activeRow(' ' + label + padding + value + ' ');
    return '  ' + label + padding + (value.startsWith('✓') ? style.ok(value) : style.muted(value));
  };
  const readRef = (root: string, ref: string, symbolic = false) =>
    git(root, [
      'rev-parse', ...(symbolic ? ['--symbolic-full-name'] : []), '--verify', '--end-of-options',
      symbolic ? ref : `${ref}^{commit}`,
    ], signal)
      .then(text => text.trim()).catch(() => '');
  const compare = async (root: string, ref: string, title: string, candidates: RepoSummary['bases']) => {
    const items = candidates.map(base => t(`相对 ${base.name}（领先 ${base.ahead} 提交）`, `vs ${base.name} (${base.ahead} ahead)`));
    if (ref !== 'HEAD') items.push(t('仅审该分支最新提交', 'Review only the latest commit'));
    items.push(t('手动输入对比基线…', 'Enter a base manually…'));
    const index = await pick(items, t(`选择 ${title.replace(/^分支 /, '')} 对比基线`, `Select a base for ${title}`));
    if (index === undefined || signal?.aborted) return;
    if (index < candidates.length) return chooseBase(candidates[index], ref, title);
    if (ref !== 'HEAD' && index === candidates.length) return review(`--commit=${ref}`, t(`审查${title} 最新提交`, `Review latest commit on ${title}`));
    const name = (await ask(t('输入基线分支或 SHA（Esc 返回）', 'Base branch or SHA (Esc Back)'))).trim();
    if (!name || name === '\x1b') return;
    const base = await readRef(root, name);
    const match = base && await compareBase(root, base, ref, signal).catch(() => undefined);
    if (match) return chooseBase({ name, ...match }, ref, title);
    warn(t('无法解析基线或找不到共同祖先，请检查基线分支或 SHA。', 'Invalid base or no common ancestor. Check the branch or SHA.'));
  };
  const otherBranch = async ({ branches, root }: RepoSummary) => {
    const index = await pick([...branches.map(b => b.name), t('手动输入分支名…', 'Enter a branch manually…')],
      t('审查其他分支（免切分支）', 'Review another branch without switching'), { meta: () => branches.map(b => b.subject) });
    if (index === undefined || signal?.aborted) return;
    let target = branches[index];
    if (!target) {
      const name = (await ask(t('输入本地或远端分支名（Esc 返回）', 'Local or remote branch (Esc Back)'))).trim();
      if (!name || name === '\x1b') return;
      const ref = await readRef(root, name, true);
      if (!/^refs\/(heads|remotes)\//.test(ref) || !await readRef(root, ref)) {
        return warn(t('无法解析分支，请检查本地或远端分支名。', 'Branch not found. Check the local or remote branch name.'));
      }
      target = { name, ref, subject: '' };
    }
    const candidates = await probeBases(root, target.name, signal, target.ref).catch(() => []);
    if (!signal?.aborted) return compare(root, target.ref, t('分支 ', 'branch ') + target.name, candidates);
  };
  const tierTitle = () => t('按任务风险自动分档', 'Auto effort tiers by risk');
  const tierState = () => {
    const { fast, deep } = config.routing ?? {};
    const std = activeThinking(config);
    return { std, count: 1 + Number(!!fast) + Number(!!deep),
      fast: fast && (fast.thinking === false ? 'off' : fast.effort ?? std), deep: deep && (deep.effort ?? std) };
  };
  const manageDeepSeekTiers = async () => {
    while (!signal?.aborted && isDeepSeek(config)) {
      const { fast, std, deep, count } = tierState();
      const recommended = fast === 'low' && std === 'high' && deep === 'max';
      const index = await pickPanel(() => {
        const fallback = t(`跟随主档（${std}）`, `Uses primary (${std})`);
        const items = [
          t('启用推荐分档（low / high / max）', 'Use recommended (low / high / max)'),
          t('轻审思考深度（fast · 筛查/低风险）', 'Fast effort (screening / low-risk)'),
          t('主审思考深度（standard · 常规）', 'Primary effort (standard)'),
          t('深审思考深度（deep · 高风险/P0）', 'Deep effort (high-risk / P0)'),
        ];
        const notes = [recommended ? t('✓ 已启用', '✓ Active') : t('低风险 low · 常规 high · 高危 max', 'Low-risk low · Std high · High-risk max'),
          fast ?? fallback, std, deep ?? fallback];
        if (count > 1) {
          items.push(t('关闭自动分档（固定单档）', 'Disable auto tiers (fixed effort)'));
          notes.push(t(`当前 ${count} 档路由`, `${count} tiers active`));
        }
        return { title: tierTitle(), items, notes };
      });
      status = undefined;
      if (index === undefined) return;
      if (index === 0) {
        const values = { DEEPSEEK_THINKING: 'enabled', DEEPSEEK_REASONING_EFFORT: 'high',
          DEEPSEEK_FAST_EFFORT: 'low', DEEPSEEK_DEEP_EFFORT: 'max' };
        const { thinking, effort, routing } = settingsFromValues({ ...values, DEEPSEEK_MODEL: config.model });
        update(values, { thinking, effort, routing });
        notify(t('✓ 已启用自动分档 · low / high / max', '✓ Auto tiers enabled · low / high / max'));
      } else if (index === 4) {
        update({ DEEPSEEK_FAST_EFFORT: undefined, DEEPSEEK_DEEP_EFFORT: undefined }, { routing: undefined });
        notify(t('✓ 已关闭自动分档', '✓ Auto tiers disabled'));
      } else if (index === 2) {
        const depth = await pickThinking(() => t('主审 · 思考深度', 'Primary · Thinking effort'));
        if (depth !== undefined) saveThinking(depth);
      } else {
        const role = index === 1 ? 'fast' : 'deep';
        const current = role === 'fast' ? fast : deep;
        const depths: Preset[] = role === 'fast' ? ['low', 'off', 'high', 'max'] : ['max', 'high', 'low'];
        const active = current ? depths.indexOf(current) : -1;
        const choice = await pickPanel(() => {
          const items: string[] = [...depths];
          if (current) items.push(t('关闭此档（跟随主档）', 'Disable tier (use primary)'));
          return { title: role + t(' · 思考深度', ' · Thinking effort'), items,
            notes: marked(items.map((_, i) => i ? '' : t('推荐', 'Recommended')), active) };
        }, Math.max(0, active));
        if (choice === undefined) continue;
        const chosen = depths[choice];
        const standard = { model: config.model, thinking: config.thinking !== false, effort: config.effort };
        const routing = { ...config.routing, standard };
        if (chosen) routing[role] = chosen === 'off' ? { thinking: false } : { thinking: true, effort: chosen };
        else delete routing[role];
        update({ [role === 'fast' ? 'DEEPSEEK_FAST_EFFORT' : 'DEEPSEEK_DEEP_EFFORT']: chosen },
          { routing: routing.fast || routing.deep ? routing : undefined });
      }
    }
  };
  const selectModel = async () => {
    const official = () => t('DeepSeek 官方', 'DeepSeek official');
    const label = (protocol: Protocol) => protocol === 'openai' ? 'OpenAI-compatible' : 'Anthropic';
    const host = (protocol: Protocol, baseUrl?: string) => {
      try { return safeEndpoint(baseUrl, defaultUrls[protocol]).host; } catch { return t('端点无效', 'Invalid endpoint'); }
    };
    const tierCount = (profile: SavedCustomProfile) =>
      1 + Number(!!(profile.fastModel || profile.fastEffort)) + Number(!!(profile.deepModel || profile.deepEffort));
    const summary = (profile: SavedCustomProfile) => {
      const count = tierCount(profile);
      return (profile.model ?? customModels[profile.provider]) + (count > 1 ? t(` · ${count}档`, ` · ${count} tiers`) : '');
    };
    const manual = async () => {
      const name = (await ask(t('Model（必填，Esc 返回）', 'Model (required, Esc Back)'))).trim();
      if (name === '\x1b') return;
      if (validInput(name)) return name;
      warn(t('请输入有效的模型名称。', 'Enter a valid model name.'));
    };
    const endpoint = async (protocol: Protocol, current?: Settings) => {
      const url = current?.baseUrl ?? defaultUrls[protocol];
      const raw = (await ask(fit(t(`Base URL（回车使用 ${url}，Esc 返回）`, `Base URL (Enter for ${url}, Esc Back)`)))).trim();
      if (raw === '\x1b') return;
      const baseUrl = raw || url;
      let local: boolean;
      try { local = isLoopbackEndpoint(safeEndpoint(baseUrl)); }
      catch { return warn(t('Base URL 无效，请检查端点地址。', 'Invalid base URL. Check the endpoint.')); }
      const hint = current?.apiKey ? t('回车保留', 'Enter to keep') : local ? t('回车留空', 'Enter to leave blank') : t('必填', 'required');
      const key = (await ask(t(`API Key（输入隐藏，${hint}，Esc 返回）`, `API key (hidden, ${hint}, Esc Back)`), true)).trim();
      if (key === '\x1b') return;
      const apiKey = key || current?.apiKey || '';
      if ((apiKey || !local) && !validInput(apiKey)) return warn(t('请输入有效的 API Key。', 'Enter a valid API key.'));
      return { provider: protocol, baseUrl, apiKey };
    };
    const cache = new Map<string, ModelListResult>();
    const load = async (cfg: Settings, refresh = false) => {
      if (!options.loadModels) return;
      const key = JSON.stringify([cfg.provider, cfg.baseUrl, cfg.apiKey]);
      if (refresh || !cache.has(key)) {
        const { provider, baseUrl, apiKey } = cfg;
        try { cache.set(key, await options.loadModels({ provider, baseUrl, apiKey, lang: config.lang })); }
        catch { cache.set(key, { ok: false, reason: 'network' }); }
        signal?.throwIfAborted();
      }
      return cache.get(key);
    };
    type Role = 'standard' | 'fast' | 'deep';
    const pickCustomModel = async (cfg: Settings, role: Role, setup = false): Promise<string | undefined> => {
      const { fast, deep } = cfg.routing ?? {};
      const roles = { standard: cfg.model, fast: fast && (fast.model ?? cfg.model), deep: deep && (deep.model ?? cfg.model) };
      const disable = role !== 'standard' && !!cfg.routing?.[role];
      const title = t('选择模型', 'Select model') + ' · ' + role;
      let result = await load(cfg);
      if (setup && (!result?.ok || !result.models.length)) return manual();
      for (;;) {
        const hint = !result || result.ok ? '' : {
          auth: t('认证失败，请检查密钥', 'Authentication failed. Check API key.'),
          unsupported: t('端点不支持 /v1/models', 'Endpoint lacks /v1/models'),
          invalid: t('模型列表无效', 'Invalid model list'),
          network: t('无法获取模型列表', 'Cannot fetch models'),
        }[result.reason];
        const local = Object.values(roles).filter((name): name is string => !!name);
        const all = [...new Set([...(result?.ok ? result.models : []), ...local])];
        let query = '', cursor = 0, count = 0, page = 1;
        const choices: { name: string; note?: string; value?: string; refresh?: boolean }[] = [];
        const filter = () => {
          const match = query.toLowerCase();
          choices.length = 0;
          if (!query && disable) choices.push({ name: t('关闭此档（跟随主模型）', 'Disable tier (use primary)'), value: '' });
          count = 0;
          for (const name of all) {
            if (!name.toLowerCase().includes(match)) continue;
            count++;
            const labels = (Object.keys(roles) as Role[]).filter(r => roles[r] === name);
            const current = labels.includes(role) ? t('✓ 当前 ', '✓ Current ') : '';
            choices.push({ name, note: current + labels.join(' · '), value: name });
          }
          if (!count && validInput(query)) choices.push({ name: t(`使用 "${query}"`, `Use "${query}"`), value: query });
          choices.push({ name: t('手动输入模型名…', 'Enter model name manually…') });
          if (options.loadModels) choices.push({ name: t('↻ 刷新模型列表', '↻ Refresh model list'), refresh: true });
          cursor = !query && roles[role] ? Math.max(0, choices.findIndex(item => item.value === roles[role])) : 0;
        };
        filter();
        const names = choices.map(item => item.name);
        const index = !options.pick ? await pick(names, title, { hint, initial: cursor, meta: () => choices.map(item => item.note ?? '') })
          : await options.pick(names, title, {
            initial: cursor,
            input(token) {
              if (token === '\x1b') {
                if (!query) return 'exit';
                query = '';
              } else if (token === '\x7f' || token === '\b') query = Array.from(query).slice(0, -1).join('');
              else if (!/\p{Control}/u.test(token)) query += token;
              else return;
              filter();
              return 'draw';
            },
            action(key) {
              const last = choices.length - 1;
              if (key === 'enter') return cursor;
              if (key === 'cancel') return 'exit';
              if (key === 'home') cursor = 0;
              if (key === 'end') cursor = last;
              if (key === 'pageDown') cursor = Math.min(last, cursor + page);
              if (key === 'pageUp') cursor = Math.max(0, cursor - page);
              if (key === 'up') cursor = cursor ? cursor - 1 : last;
              if (key === 'down') cursor = cursor === last ? 0 : cursor + 1;
              return 'draw';
            },
            render(_index, _moved, _window, size) {
              const height = size?.rows ?? rows;
              const { w, p, finish, apart } = canvas(size?.columns ?? columns, height, color, 'reader');
              const total = `(${count}/${all.length})`;
              const lines = [p.brand('◈ ') + p.bold(title), apart(clipCols(t('筛选: ', 'Filter: ') + fit(query), w - total.length - 1), total)];
              if (hint) lines.push(p.warn(hint));
              if (status) lines.push(paintStatus(fit(status)));
              page = Math.max(1, height - lines.length - 2);
              const start = Math.max(0, Math.min(cursor - Math.floor(page / 2), choices.length - page));
              choices.slice(start, start + page).forEach(({ name, note }, i) => {
                lines.push(row(name, note, start + i === cursor, w));
              });
              const controls = t('输入筛选  ↑↓ 移动  Enter 确认  Esc 返回', 'Type to filter  ↑↓ Move  Enter Select  Esc Back');
              lines.push(p.muted(displayWidth(controls) <= w ? controls : '↑↓ Enter Esc'));
              return finish(lines);
            },
          });
        status = undefined;
        if (index === undefined) return;
        const choice = choices[index];
        if (choice.value !== undefined) return choice.value;
        if (choice.refresh) result = await load(cfg, true);
        else {
          const model = await manual();
          if (model) return model;
        }
      }
    };
    const activate = (profile: SavedCustomProfile, restore: boolean) => {
      const { provider, baseUrl, model, apiKey, thinking, effort, fastModel, fastEffort, deepModel, deepEffort } = profile;
      if (isDeepSeek(config)) deepSeekDefaults = config;
      const values = {
        KWCR_PROVIDER: provider, KWCR_BASE_URL: baseUrl, KWCR_MODEL: model, KWCR_API_KEY: apiKey || undefined,
        KWCR_FAST_MODEL: fastModel, KWCR_FAST_EFFORT: fastEffort, KWCR_DEEP_MODEL: deepModel, KWCR_DEEP_EFFORT: deepEffort,
        KWCR_CUSTOM_PROFILE: undefined, KWCR_CUSTOM_API_KEY: undefined,
        ...(restore && { KWCR_THINKING: thinking === undefined ? undefined : thinking ? 'enabled' : 'disabled', KWCR_REASONING_EFFORT: effort }),
      };
      const next = settingsFromValues(values);
      update(values, { ...next, lang: config.lang, routing: next.routing, savedCustom: undefined });
      balance = undefined;
      const name = label(provider);
      notify(restore ? t(`✓ 已切回 ${name} · ${config.model}`, `✓ Switched back to ${name} · ${config.model}`)
        : t(`✓ ${name} 配置已保存`, `✓ ${name} settings saved`));
    };
    const manage = async (protocol: Protocol, title: string) => {
      const disabled = t('未启用（跟随主模型）', 'Off · uses primary');
      const roles = ['standard', 'fast', 'deep'] as const;
      const off = t('已关闭', 'disabled');
      while (!signal?.aborted && config.provider === protocol) {
        const { fast, deep } = config.routing ?? {};
        const model = config.model ?? customModels[protocol];
        const count = 1 + Number(!!fast) + Number(!!deep);
        const items = [t('主模型（standard）', 'Primary model (standard)'), t('轻审模型（fast · 筛查/低风险）', 'Fast tier (screening / low-risk)'),
          t('深审模型（deep · 高风险/P0）', 'Deep tier (high-risk / P0)'), t('端点与密钥', 'Endpoint & API key')];
        if (count > 1) items.push(t('恢复单模型模式（清空分档）', 'Reset to single model (clear tiers)'));
        const index = await pick(items, title, { meta: () => [`${model} · ${activeThinking(config)}`,
          fast ? `${fast.model ?? model} · ${fast.thinking === false ? 'off' : fast.effort ?? 'low'}` : disabled,
          deep ? `${deep.model ?? model} · ${deep.effort ?? 'high'}` : disabled,
          host(protocol, config.baseUrl) + ' · ' + keySummary(), t(`当前 ${count} 档路由`, `${count} tiers active`)] });
        status = undefined;
        if (index === undefined) return;
        if (index === 3) {
          const next = await endpoint(protocol, config);
          if (!next) continue;
          update({ KWCR_BASE_URL: next.baseUrl, ...(next.apiKey !== config.apiKey && { KWCR_API_KEY: next.apiKey }) }, next);
          cache.clear();
          notify(t('✓ 端点与密钥已更新', '✓ Endpoint and API key updated'));
        } else if (index === 4) {
          update(clearTiers, { routing: undefined });
          notify(t('✓ 已恢复单模型模式', '✓ Single model restored'));
        } else {
          const role = roles[index];
          const chosen = await pickCustomModel(config, role);
          if (chosen === undefined) continue;
          if (role === 'standard') {
            const effort = await pickThinking(() => role + t(' · 思考深度', ' · Thinking effort'));
            if (effort === undefined) continue;
            const thinking = effort !== 'off';
            const standard = { model: chosen, thinking, effort: effort === 'off' ? config.effort : effort };
            update({ KWCR_MODEL: chosen, KWCR_THINKING: thinking ? 'enabled' : 'disabled',
              ...(thinking && { KWCR_REASONING_EFFORT: effort }) },
              { ...standard, ...(config.routing?.standard && { routing: { ...config.routing, standard } }) });
            notify(t('✓ 主模型已更新 · ', '✓ Primary model updated · ') + chosen + ' · ' + effort);
            continue;
          }
          const efforts: Preset[] = role === 'fast' ? ['off', 'low', 'medium', 'high', 'max'] : ['high', 'max', 'medium', 'low'];
          let effort: Preset | undefined;
          if (chosen) {
            const tier = config.routing?.[role];
            const active = tier ? efforts.indexOf(tier.thinking === false ? 'off' : tier.effort ?? (role === 'fast' ? 'low' : 'high')) : -1;
            const choice = await pick(efforts, role + t(' · 思考深度', ' · Thinking effort'), {
              initial: Math.max(0, active),
              meta: () => marked(efforts.map((_, i) => i === 0 ? t('推荐', 'Recommended') : ''), active),
            });
            if (choice === undefined) continue;
            effort = efforts[choice];
          }
          const prefix = 'KWCR_' + role.toUpperCase();
          const routing = { ...config.routing, [role]: chosen ? {
            model: chosen, thinking: effort !== 'off', effort: effort === 'off' ? undefined : effort,
          } : undefined };
          update({ [prefix + '_MODEL']: chosen || undefined, [prefix + '_EFFORT']: effort },
            { routing: routing.fast || routing.deep ? routing : undefined });
          notify(`✓ ${role} · ${chosen || off}`);
        }
      }
    };
    const customNote = (protocol: Protocol) => {
      const active = activeProfile(config), saved = config.savedCustom;
      if (active?.provider === protocol) return '✓ ' + summary(active);
      if (saved?.provider === protocol) return t('已保存 · ', 'Saved · ') + (saved.model ?? customModels[protocol]);
      return protocol === 'anthropic' ? 'Anthropic Messages API' : 'OpenAI / Ollama / OpenRouter';
    };
    while (!signal?.aborted) {
      const index = await pickPanel(() => {
        const { count } = tierState();
        const suffix = count > 1 ? t(` · ${count}档`, ` · ${count} tiers`) : '';
        const note = isDeepSeek(config) ? '✓ ' + (config.model ?? models[0]) + suffix : models.join(' / ');
        return { title: menu()[5], items: [official(), t('自定义接入（Anthropic）', 'Custom · Anthropic'),
          t('自定义接入（OpenAI-compatible）', 'Custom · OpenAI-compatible')], notes: [note, customNote('anthropic'), customNote('openai')] };
      }, isDeepSeek(config) ? 0 : config.provider === 'anthropic' ? 1 : 2);
      status = undefined;
      if (index === undefined) return;
      if (index === 0) {
        while (!signal?.aborted) {
          const current = models.indexOf(config.model ?? models[0]);
          const choice = await pickPanel(() => {
            const items = [...models, t('其他 DeepSeek 模型名…', 'Other DeepSeek model…')];
            const notes = marked([t('推荐 · 快速经济', 'Recommended · Fast, low cost'), t('旗舰深度推理', 'Advanced reasoning'), ''],
              isDeepSeek(config) ? current < 0 ? 2 : current : -1);
            if (isDeepSeek(config)) {
              const { fast, std, deep, count } = tierState();
              items.push(tierTitle());
              notes.push(count > 1 ? `${fast ?? std} / ${std} / ${deep ?? std}` : t(`关闭 · 固定 ${std}`, `Off · fixed ${std}`));
            }
            return { title: official(), items, notes };
          });
          status = undefined;
          if (choice === undefined) break;
          if (choice === 3) { await manageDeepSeekTiers(); continue; }
          const model = models[choice] ?? await manual();
          if (!model) continue;
          saveModel(model);
          balance = await options.loadBalance?.(config);
          return;
        }
        continue;
      }
      const protocol = index === 1 ? 'anthropic' : 'openai';
      const title = t('自定义接入 · ', 'Custom · ') + label(protocol);
      if (config.provider === protocol) {
        await manage(protocol, title);
        continue;
      }
      const saved = config.savedCustom;
      if (saved?.provider === protocol) {
        const choice = await pick([t('启用已保存配置', 'Activate saved config'), t('重新配置端点与密钥…', 'Reconfigure endpoint & key…')],
          title, { meta: () => [summary(saved), host(protocol, saved.baseUrl)] });
        if (choice === undefined) continue;
        if (choice === 0) return activate(saved, true);
      }
      const next = await endpoint(protocol);
      if (!next) continue;
      const model = await pickCustomModel(next, 'standard', true);
      if (model) return activate({ ...next, model }, false);
    }
  };
  const thinkingChoices = () => {
    const choices: [Preset, string, string][] = [
      ['high', t('高深度 · high', 'High'), t('推荐 · 精度与速度平衡', 'Recommended · Balanced speed and accuracy')],
      ['medium', t('中等深度 · medium', 'Medium'), t('常规审查', 'Routine review')],
      ['max', t('极致深度 · max', 'Max'), t('复杂大改动深度推理', 'Deep reasoning for complex changes')],
      ['low', t('轻量快速 · low', 'Low'), t('低延迟快审', 'Fast review')],
      ['off', t('关闭思考 · off', 'Off'), t('直接输出', 'Direct response')],
    ];
    return choices.filter(([depth]) => depth !== 'medium' || !isDeepSeek(config));
  };
  const pickThinking = async (title: () => string) => {
    const depths = thinkingChoices();
    const initial = depths.findIndex(([depth]) => depth === activeThinking(config));
    const index = await pickPanel(() => {
      const choices = thinkingChoices();
      return { title: title(), items: choices.map(([, label]) => label), notes: marked(choices.map(([, , note]) => note), initial) };
    }, initial);
    return index === undefined ? undefined : depths[index][0];
  };
  const selectThinking = async () => {
    const depth = await pickThinking(() => menu()[6]);
    if (depth !== undefined) saveThinking(depth);
  };
  const settings = [selectModel, selectThinking, switchRepo, () => keyPrompt(false), switchLanguage];
  const resolve = async (choice: number) => {
    const commits = repo?.commits.slice(0, 5) ?? [];
    const branchCount = (n: number, adjective: string) => n + ' ' + adjective + (n === 1 ? ' branch' : ' branches');
    if (choice > 0 && choice < 4) return review(['--working', '--staged', '--commit=HEAD'][choice - 1], menu()[choice]);
    if (choice === 0 && bases()[baseIndex]) {
      return chooseBase(bases()[baseIndex]);
    }
    if (choice === 4) {
      const modes = [
        t('审查其他分支（免切分支）', 'Review another branch without switching'), t('对比当前分支与指定基线', 'Compare current branch with a base'),
        t('选择当前分支最近提交', 'Select a recent commit'), t('手动输入提交或范围', 'Enter a commit or range'),
      ];
      const mode = await pick(modes, menu()[4], { meta: () => [repo?.branches.length
        ? t(`${repo.branches.length} 个最近分支`, branchCount(repo.branches.length, 'recent'))
        : t('手动输入分支名', 'Enter a branch name')] });
      if (mode === 0 || mode === 1) {
        const current = repo ?? await probe(process.cwd(), signal);
        const action = mode === 0 ? await otherBranch(current) : await compare(current.root, 'HEAD', t('当前分支', 'current branch'), current.bases);
        if (action) return action;
      } else if (mode === 2 && commits.length) {
        const index = await pick(commits.map(commitLabel), modes[2]);
        if (index !== undefined) return review(`--commit=${commits[index].sha}`, t(modes[2], `Review commit ${commits[index].shortSha}`));
      } else if (mode === 2) warn(t('当前分支没有可选的最近提交。', 'No recent commits on this branch.'));
      if (mode !== 3) return;
    }
    const target = (await ask(choice === 0 ? t('输入范围 BASE..HEAD（Esc 返回）', 'Range BASE..HEAD (Esc Back)')
      : t('输入提交引用或范围 BASE..HEAD（Esc 返回）', 'Commit or range BASE..HEAD (Esc Back)'))).trim();
    if (target && target !== '\x1b') {
      if (choice === 0 && !target.includes('..')) warn(t('请输入 BASE..HEAD 范围。', 'Enter a range in BASE..HEAD format.'));
      else if (target.includes('..')) return review(`--range=${target}`, choice === 0 ? menu()[0] : t(menu()[4], `Review range ${target}`));
      else return review(`--commit=${target}`, t(menu()[4], `Review commit ${target}`));
    }
  };
  const initialScope = () => bases()[0]?.ahead ? 0 : repo?.workingCount ? 1 : repo?.stagedCount ? 2 : repo?.commits.length ? 3 : 1;
  let scope = initialScope(), cursor = 0, panel: 'home' | 'scopes' | 'settings' = 'home';
  let custom: Plan | undefined, animation = options.started, preview: Preview | undefined, previewing = false, refresh = () => {};
  const plan = () => {
    if (!repo?.isGit) return;
    if (scope === 4) return custom;
    const base = bases()[baseIndex];
    if (scope === 0) return base?.ahead ? chooseBase(base) : undefined;
    return scope !== 3 || repo.commits.length ? review(['--working', '--staged', '--commit=HEAD'][scope - 1], menu()[scope]) : undefined;
  };
  const last = options.last;
  if (last && repo?.root === last.root) {
    const i = ['--working','--staged','--commit=HEAD'].indexOf(last.arg), base = bases().findIndex(b => last.arg === '--range=' + b.mergeBase + '..HEAD');
    if (i >= 0) scope = i + 1;
    else if (base >= 0) { scope = 0; baseIndex = base; }
    else { scope = 4; custom = review(last.arg, last.label); }
  }
  const canView = () => !!last && repo?.root === last.root && last.arg === plan()?.arg && last.model === (config.model ?? models[0]) && last.depth === activeThinking(config);
  const meta = () => {
    const base = bases()[baseIndex], last = repo?.commits[0], n = repo?.branches.length ?? 0;
    const files = (value = 0) => t(`${value} 个文件`, value + (value === 1 ? ' file' : ' files'));
    return [base ? t(`相对 ${base.name} · ${base.ahead} 提交`, `vs ${base.name} (${base.ahead} ahead)`) : t('手动输入范围', 'Enter range'),
      t('含暂存区', 'Includes staged') + ' · ' + files(repo?.totalCount ?? repo?.workingCount), files(repo?.stagedCount),
      last ? commitLabel(last) : t('无提交', 'No commits'),
      n ? t(`${n} 个其他分支 / 提交`, n + (n === 1 ? ' other branch / commits' : ' other branches / commits')) : t('提交 / 手动输入', 'Commits / manual entry'),
      formatModelBadge(config, config.lang), formatThinking(config, config.lang), repo?.isGit ? repo.name : t('未指定', 'Not set'),
      keySummary(), t('中文','English')];
  };
  const adjustable = (i: number) => i === 0 && bases().length > 1 || i === 5 && isDeepSeek(config) || i === 6 || i === 9;
  const cycle = (i: number, dir: 1 | -1) => {
    if (i === 0 && bases().length) baseIndex = (baseIndex + dir + bases().length) % bases().length;
    if (i === 5 && isDeepSeek(config)) saveModel(config.model === models[1] ? models[0] : models[1]);
    if (i === 6) saveThinking(cycleThinking(config, dir));
    if (i === 9) switchLanguage();
  };
  const frame: Frame = {
    mount(draw) {
      let controller: AbortController | undefined, previous: string | undefined;
      refresh = () => {
        const target = plan(), id = target?.arg ?? '';
        if (id === previous) return;
        previous = id;
        controller?.abort();
        preview = undefined;
        if (!target || !repo || !options.preview) return;
        controller = new AbortController();
        const active = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
        const done = (data: Preview) => { if (!active.aborted) { preview = data; draw(); } };
        options.preview(repo.root, target.arg, active).then(done, () => done({ files: [], error: true }));
      };
      refresh();
      const timer = animation ? setInterval(() => {
        if (animation && Date.now() - animation < 810) return draw();
        clearInterval(timer);
        if (animation) { animation = undefined; draw(); }
      }, 45).unref() : undefined;
      return () => { clearInterval(timer); controller?.abort(); preview = undefined; };
    },
    action(key) {
      animation = undefined;
      const dir = key === 'left' || key === 'up' ? -1 : key === 'right' || key === 'down' ? 1 : 0;
      if (key === 'quit') return panel === 'home' && !previewing ? 'exit' : 'draw';
      if (key === 'l') { switchLanguage(); return 'draw'; }
      if (previewing) {
        if (preview && browse(preview, key, dir)) return 'draw';
        if (key === 'cancel' || key === 'space') previewing = false;
        return 'draw';
      }
      if (nav.move(key)) return 'draw';
      nav.reset();
      if (key === 'cancel' || key === 'tab' && panel === 'scopes' || key === 's' && panel === 'settings') {
        panel = 'home'; return 'draw';
      }
      if (!key) return 'draw';
      status = undefined;
      const shortcut = 'mtrk'.indexOf(key);
      if (shortcut >= 0) return 5 + shortcut;
      if (key === 'v' && canView()) return 10;
      if (key === 's' || key === 'tab' && repo?.isGit) {
        panel = key === 's' ? 'settings' : 'scopes';
        cursor = panel === 'settings' ? 5 : scope;
      } else if (key === 'space' && panel === 'home' && plan()) previewing = true;
      else if (key === 'b' && scope === 0 && panel === 'home') cycle(0, 1);
      else if (dir && panel !== 'home') {
        if (key === 'left' || key === 'right') cycle(cursor, dir);
        else cursor = (panel === 'settings' ? 5 : 0) + (cursor + dir + 5) % 5;
      } else if (dir && repo?.isGit) scope = (scope + dir + 5) % 5;
      else if (key === 'enter' && panel === 'home') {
        if (!repo?.isGit) return 7;
        if ((scope === 0 && bases().length || scope === 3) && !plan()) return 4;
        if (!config.apiKey && !allowsKeyless(config) && plan()) return 8;
        return plan() ? 11 : scope;
      } else if (key === 'enter' || Number(key)) {
        const i = key === 'enter' ? cursor : Number(key) - 1;
        if (i >= 5) return i;
        if (!repo?.isGit) return 7;
        if (i === 4) return 4;
        scope = i; panel = 'home';
      }
      refresh();
      return 'draw';
    },
    render(_index, _moved, _window, size) {
      const c = canvas(size?.columns ?? columns, size?.rows ?? rows, color, previewing && preview ? 'reader' : 'panel');
      const { finish, w, p, rule, apart, size: len } = c;
      const height = size?.rows ?? rows;
      const { accountFull, tone } = account(config, balance, w);
      const funds = p[tone](fit(accountFull));
      const message = status ? paintStatus(fit(status)) : '';
      if (previewing && preview) return previewFrame(preview, configSecrets(config), config.lang ?? 'zh', c, height);
      if (panel === 'home') return dashboard(c, height, {
        nav, repo, scope, base: bases()[baseIndex], target: plan(), config, preview, funds, message, color, animation,
        hasLast: canView(), loading: previewing,
      });
      const prefs = panel === 'settings', offset = prefs ? 5 : 0, notes = meta();
      if (prefs && w >= 88 && repo?.isGit) notes[7] = repo.name + ' · ' + repo.root;
      const heading = prefs ? t('设置', 'Settings') : t('审查范围', 'Review scope');
      const title = apart(p.brand('KWCR') + ' / ' + p.bold(heading), funds);
      const items = menu().slice(offset, offset + 5).map((name, j) => {
        const i = offset + j, focus = cursor === i, note = notes[i];
        return row((prefs ? 'mtrkl'[j] : j + 1) + '  ' + name, focus && adjustable(i) ? '◂ ' + note + ' ▸' : note, focus, w);
      });
      const hint = t('↑↓ 移动   ', '↑↓ Move   ') + (adjustable(cursor) ? t('←→ 切换   ', '←→ Change   ') : '') + t('Enter 确认   Esc 返回', 'Enter Select   Esc Back');
      const lines = height >= 20 ? ['', rule(), ...items.flatMap(item => ['', item]), '', '', rule()] : items;
      const foot = p.muted(len(hint) > w ? (adjustable(cursor) ? '↑↓ ←→ ' : '↑↓ ') + 'Enter Esc' : hint);
      return finish([title, ...lines, message, foot],nav,1+lines.findIndex(v=>v.includes('▌')));
    },
  };
  if (!config.apiKey.trim() && !allowsKeyless(config)) await keyPrompt(true);
  while (!signal?.aborted) {
    const choice = options.pick ? await options.pick(menu(), t('本次审查','Review'), frame) : await pick(menu(), t('代码审查', 'Code Review'), { main: true, meta });
    if (choice === undefined || signal?.aborted) return;
    status = undefined;
    if (choice === 10) { await options.last?.show(); continue; }
    if (choice === 11) { const target = plan(); if (target) return run(target); continue; }
    if (choice >= 5) {
      if (choice === 7) {
        if (await switchRepo()) { scope = initialScope(); custom = undefined; panel = 'home'; }
      } else await settings[choice - 5]();
      continue;
    }
    if (repo && !repo.isGit && !await switchRepo()) continue;
    if (signal?.aborted) return;
    const action = await resolve(choice);
    if (!action) continue;
    if (options.pick) { custom = action; scope = 4; panel = 'home'; continue; }
    return run(action);
  }
}
type ReviewAction = { args: string[]; label: string; repoDir: string };
export async function interactive(
  signal: AbortSignal, stdin: NodeJS.ReadStream = process.stdin, stdout: NodeJS.WriteStream = process.stdout, activeRepoDir = process.cwd(),
  session: Pick<MenuOptions, 'last' | 'preview'> & { animate?: boolean } = {},
): Promise<ReviewAction | undefined> {
  const terminal = Boolean(stdin.isTTY && stdout.isTTY && typeof stdin.setRawMode === 'function');
  const raw = terminal && process.env.TERM !== 'dumb';
  const screen = createScreen(stdout, raw);
  const color = useColor(stdout);
  const liveCols = () => stdout.columns || 80, liveRows = () => stdout.rows || 24;
  const cancelled = new AbortController();
  const interrupt = () => cancelled.abort();
  const inputSignal = AbortSignal.any([signal, cancelled.signal]);
  const prompt = createPrompt({ stdin, stdout, terminal, signal: inputSignal, interrupt, screen: raw ? screen : undefined });
  let label = '';
  let started = color && session.animate !== false && !process.env.KWCR_NO_ANIMATION ? Date.now() : undefined;
  let bootTimer: ReturnType<typeof setInterval> | undefined;
  const initialConfig = loadConfig();
  const drawBoot = (clear = false) => {
    const { w, p, center, finish } = canvas(liveCols(), liveRows(), color);
    const msg = initialConfig.lang === 'en' ? 'Loading repository and balance…' : '正在读取仓库与账户状态…';
    const mark = w >= 66 && liveRows() >= 24 ? masthead(color, started ? Math.floor((Date.now()-started)/45) : -1) : ['◆ KWCR'];
    const spin = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏'[Math.floor(Date.now()/100) % 10];
    screen.draw(finish([...mark.map(center), '', '', '', center(p.brand(spin) + ' ' + msg), ...Array(mark.length > 1 ? 10 : 0).fill('')]), clear);
  };
  const resizeBoot = () => drawBoot(true);
  const skipSweep = () => { started = undefined; };
  const clearBoot = () => { clearInterval(bootTimer); stdout.off('resize', resizeBoot); stdin.off('readable', skipSweep); };
  try {
    if (raw) {
      stdout.write('\x1b[?1049h\x1b[?25l');
      drawBoot();
      stdout.on('resize', resizeBoot);
      if (started) stdin.once('readable', skipSweep);
      bootTimer = setInterval(drawBoot, 45).unref();
    }
    const [repo, balance] = await Promise.all([probeRepo(activeRepoDir, inputSignal), fetchBalance(initialConfig, inputSignal)]);
    clearBoot();
    const args = await selectAction(initialConfig, (text, secret) => prompt.ask(wrapCols(displayText(text, ''),Math.max(2,liveCols()-1),true).join('\n'),secret), saveConfig, {
      ...session, started, repo, balance, signal: inputSignal, reload: loadConfig, columns: liveCols(), rows: liveRows(), color,
      loadModels: config => {
        if (raw) {
          const { center, finish } = canvas(liveCols(), liveRows(), color);
          screen.draw(finish([center(config.lang === 'en' ? 'Loading models…' : '正在读取模型列表…')]));
        }
        return fetchModels(config, inputSignal);
      },
      loadBalance: config => fetchBalance(config, inputSignal),
      onReview: text => { label = text; },
      write: text => stdout.write(text),
      pick: raw ? (items, title, frame) => pickRaw(items, {
        stdin, stdout, color, columns: liveCols(), rows: liveRows(), signal: inputSignal, title, frame, screen, interrupt,
      }) : undefined,
    });
    if (!args || inputSignal.aborted) return;
    const path = args.find(arg => arg.startsWith('--repo='));
    const repoDir = path?.slice('--repo='.length) ?? repo.root;
    if (!path) args.splice(1, 0, `--repo=${repoDir}`);
    return { args, label, repoDir };
  } catch (error) {
    if (!inputSignal.aborted && !(error instanceof Error && error.name === 'AbortError')) throw error;
  } finally {
    clearBoot();
    prompt.close();
    if (raw) stdout.write('\x1b[?1049l\x1b[?25h');
  }
}

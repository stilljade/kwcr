import { allowsKeyless, configLanguage, loadConfig, saveConfig } from './config.js';
import { browse, previewFrame, type Preview } from './report.js';
import type { Effort, Language } from './types.js';
import { fetchBalance, isLoopbackEndpoint, safeEndpoint, type BalanceInfo } from './llm/deepseek.js';
import { git } from './repo/git.js';
import {
  createPrompt, createScreen, decodeKey, menuKey, pickRaw as pickTerminal,
  reduceSelection, waitNextAction as waitForInput, type Frame, type PickOptions,
} from './terminal.js';
import {
  account, canvas, createPager, dashboard, masthead, compareBase, probeBases, displayText, displayWidth, formatThinking,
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
const validInput = (value: string) => Boolean(value) && !/[\s\p{Control}]/u.test(value) && !/^(['"]).*\1$/.test(value);
const marked = (notes: string[], active: number) => notes.map((note, i) => i === active ? `✓ ${note}` : note);
export async function selectAction(config: Settings, ask: Prompt, save: typeof saveConfig, options: MenuOptions = {}): Promise<string[] | undefined> {
  const { probe = probeRepo, signal, reload, write = () => {}, columns = 80, rows = 40, color = false } = options;
  const style = palette(color);
  const t = (zh: string, en: string) => config.lang === 'en' ? en : zh;
  const menu = () => menus[config.lang ?? 'zh'];
  const nav = createPager(), fit = (text: string) => displayText(text, config.apiKey);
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
  const saveModel = (model: string) => {
    const switching = !isDeepSeek(config);
    update({ KWCR_PROVIDER: undefined, KWCR_BASE_URL: undefined, KWCR_MODEL: undefined, KWCR_API_KEY: undefined, DEEPSEEK_MODEL: model },
      { provider: undefined, baseUrl: undefined, apiKey: switching ? '' : config.apiKey, model });
    if (switching) balance = undefined;
    notify(t('✓ 模型已切换为 ', '✓ Switched model to ') + (config.model ?? models[0]));
  };
  const saveThinking = (depth: Preset) => {
    const prefix = isDeepSeek(config) ? 'DEEPSEEK' : 'KWCR';
    const values: Record<string, string> = { [prefix + '_THINKING']: depth === 'off' ? 'disabled' : 'enabled' };
    if (depth !== 'off') values[prefix + '_REASONING_EFFORT'] = depth;
    update(values, { thinking: depth !== 'off', ...(depth === 'off' ? {} : { effort: depth }) });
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
      if (!required && (!key || key === '\x1b')) return;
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
    options.onReview?.(displayText(label, config.apiKey));
    return ['check', ...repoArgs, arg];
  };
  const chooseBase = ({ name, ahead, mergeBase }: RepoSummary['bases'][number], ref = 'HEAD', title = t('当前分支', 'current branch')) => {
    if (ahead > 0) return review(`--range=${mergeBase}..${ref}`, t(`审查${title}（相对 ${name}）`, `Review ${title} (vs ${name})`), [name,ref.replace(/^refs\/(heads|remotes)\//,'')]);
    warn(t(`无新增提交，请选择其他基线或审查最新提交（${title}相对 ${name}）。`,
      `No new commits on ${title} vs ${name}. Pick another base or review the latest commit.`));
  };
  let quit = false;
  const pick = async (items: string[], title: string, { meta = () => [], main = false }:
    { meta?: () => string[]; main?: boolean } = {}) => {
    const page = createPager();
    if (options.pick) return options.pick(items, title, {
      action(key) { if (page.move(key)) return 'draw'; page.reset(); },
      render: (index, _, window, size) => {
        const { w, p, finish } = canvas(size?.columns ?? columns, size?.rows ?? rows, color,'reader');
        const start = window?.start ?? 0, end = window?.end ?? items.length, notes = meta();
        const room = (size?.rows ?? rows) - (end - start + 3);
        const lines = [p.brand('◈ ') + p.bold(fit(title))];
        if (room >= 2) lines.push('');
        for (let i = start; i < end; i++) lines.push(row(items[i], notes[i], i === index, w));
        if (room >= 1) lines.push('');
        const pager = window ? `${index + 1}/${items.length} · ` : '';
        const hint = t('↑↓ 移动  Enter 确认  Esc 返回', '↑↓ Move  Enter Select  Esc Back');
        lines.push(p.muted(pager + (displayWidth(pager + hint) <= w ? hint : '↑↓ Enter Esc')));
        return finish(lines,page,index-start+1+Number(room>=2));
      },
    });
    const notes = meta();
    const lines = main && repo ? [...masthead(color), t('◉ 严格只读','◉ Read-only') + '  ' + account(config,balance).accountFull,
      repo.isGit ? fit(repo.name + ' · ' + repo.branch) : t('未在 Git 仓库（按 r 指定）','No Git repo (press r)')] : [];
    lines.push(fit(title));
    if (main && repo && !repo.isGit) notes.splice(0, 5, t('请选择仓库','Select a repository'), '', '', '', '');
    items.forEach((name, i) => {
      if (main && i === 5) lines.push(t('运行配置', 'Configuration'));
      lines.push('  ' + fit(`${i + 1}) ${name}  ${notes[i] ?? ''}`));
    });
    if (status) lines.push(paintStatus(fit(status)));
    write(lines.join('\n') + '\n');
    for (;;) {
      const answer = (await ask(t('请选择 [1]', 'Select [1]'))).trim();
      if (/^[1-9]\d*$/.test(answer) && Number(answer) <= items.length) return Number(answer) - 1;
      const key = decodeKey(answer || '\r');
      if (key === 'quit') { quit = true; return; }
      if (main && key === 'cancel') continue;
      const result = reduceSelection(0, menuKey(key, main), items.length);
      if (result.cancelled || result.confirmed !== undefined) return result.confirmed;
    }
  };
  const row = (name: string, note = '', focused: boolean, w: number) => {
    const label = fit(name), value = fit(note);
    const padding = ' '.repeat(Math.max(value ? 2 : 0, w - displayWidth(label + value) - 3));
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
  const selectModel = async () => {
    const modelIndex = models.indexOf(config.model ?? models[0]);
    const custom = config.provider === 'openai';
    const items = [...models, t('自定义模型名称…', 'Custom model name…'), t('OpenAI-compatible 自定义接入…', 'OpenAI-compatible endpoint…')];
    const index = await pick(items, menu()[5], { meta: () => marked([
      t('推荐 · 快速经济', 'Recommended · Fast, low cost'), t('旗舰深度推理', 'Advanced reasoning'), '',
      custom ? t('自定义端点', 'Custom endpoint') : 'OpenAI / Ollama / OpenRouter',
    ], custom ? 3 : modelIndex < 0 ? 2 : modelIndex) });
    if (index === undefined) return;
    if (index === 3) {
      const defaultUrl = 'https://api.openai.com/v1';
      const raw = (await ask(t(`Base URL（回车使用 ${defaultUrl}，Esc 返回）`, `Base URL (Enter for ${defaultUrl}, Esc Back)`))).trim();
      if (raw === '\x1b') return;
      const baseUrl = raw || defaultUrl;
      let endpoint: URL;
      try { endpoint = safeEndpoint(baseUrl); } catch { return warn(t('Base URL 无效，请检查端点地址。', 'Invalid base URL. Check the endpoint.')); }
      const model = (await ask(t('Model（必填，Esc 返回）', 'Model (required, Esc Back)'))).trim();
      if (model === '\x1b') return;
      if (!validInput(model)) return warn(t('请输入有效的模型名称。', 'Enter a valid model name.'));
      const local = isLoopbackEndpoint(endpoint);
      const apiKey = (await ask(local ? t('API Key（输入隐藏，回车留空，Esc 返回）', 'API key (hidden, Enter to leave blank, Esc Back)')
        : t('API Key（输入隐藏，必填，Esc 返回）', 'API key (hidden, required, Esc Back)'), true)).trim();
      if (apiKey === '\x1b') return;
      if ((apiKey || !local) && !validInput(apiKey)) return warn(t('请输入有效的 API Key。', 'Enter a valid API key.'));
      update({ KWCR_PROVIDER: 'openai', KWCR_BASE_URL: baseUrl, KWCR_MODEL: model, KWCR_API_KEY: apiKey || undefined },
        { provider: 'openai', baseUrl, model, apiKey });
      balance = await options.loadBalance?.(config);
      notify(t('✓ OpenAI-compatible 配置已保存', '✓ OpenAI-compatible settings saved'));
      return;
    }
    const model = index === 2 ? (await ask(t('输入模型名称（Esc 返回）', 'Model name (Esc Back)'))).trim() : models[index];
    if (model === '\x1b' || !validInput(model)) return;
    saveModel(model);
    balance = await options.loadBalance?.(config);
  };
  const selectThinking = async () => {
    const choices: [Preset, string, string][] = [
      ['high', t('高深度 · high', 'High'), t('推荐 · 精度与速度平衡', 'Recommended · Balanced speed and accuracy')],
      ['medium', t('中等深度 · medium', 'Medium'), t('常规审查', 'Routine review')],
      ['max', t('极致深度 · max', 'Max'), t('复杂大改动深度推理', 'Deep reasoning for complex changes')],
      ['low', t('轻量快速 · low', 'Low'), t('低延迟快审', 'Fast review')],
      ['off', t('关闭思考 · off', 'Off'), t('直接输出', 'Direct response')],
    ];
    const depths = choices.filter(([depth]) => depth !== 'medium' || !isDeepSeek(config));
    const index = await pick(depths.map(([, label]) => label), menu()[6], {
      meta: () => marked(depths.map(([, , note]) => note), depths.findIndex(([depth]) => depth === activeThinking(config))),
    });
    if (index !== undefined) saveThinking(depths[index][0]);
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
      config.model ?? models[0], formatThinking(config, config.lang), repo?.isGit ? repo.name : t('未指定', 'Not set'),
      !config.apiKey.trim() && allowsKeyless(config) ? t('本地免密钥', 'Local keyless') : maskKey(config.apiKey, config.lang), t('中文','English')];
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
      if (previewing && preview) return previewFrame(preview, config.apiKey, config.lang ?? 'zh', c, height);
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
  while (!quit && !signal?.aborted) {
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

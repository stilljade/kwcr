import { allowsKeyless, loadConfig, saveConfig } from './config.js';
import { fetchBalance, isLoopbackEndpoint, safeEndpoint, type BalanceInfo } from './llm/deepseek.js';
import { git } from './repo/git.js';
import {
  createPrompt, createScreen, decodeKey, menuKey, pickRaw as pickTerminal,
  reduceSelection, waitNextAction as waitForInput, type Frame, type PickOptions,
} from './terminal.js';
import {
  compareBase, probeBases, clipCols, displayText, displayWidth, formatThinking,
  maskKey, palette, probeRepo, renderHeader, useColor, type RepoSummary,
} from './ui.js';

export { decodeKey, reduceSelection } from './terminal.js';

export async function pickRaw(items: string[], options: PickOptions & { color: boolean; columns: number }): Promise<number | undefined> {
  return pickTerminal(items, options, text => clipCols(displayText(text, ''), options.columns - 1), palette(options.color));
}

export async function waitNextAction(signal: AbortSignal, stdin: NodeJS.ReadStream = process.stdin, stdout: NodeJS.WriteStream = process.stdout) {
  return waitForInput(signal, stdin, stdout, text => clipCols(text, (stdout.columns || 80) - 1));
}

type Prompt = (text: string, hidden?: boolean) => Promise<string>;
type Settings = Omit<ReturnType<typeof loadConfig>, 'lang'> & { lang?: ReturnType<typeof loadConfig>['lang'] };
const presets = ['off', 'low', 'high', 'max'] as const;
type Preset = typeof presets[number];
const activeThinking = (config: Pick<Settings, 'thinking' | 'effort'>): Preset => config.thinking === false ? 'off' : config.effort ?? 'high';
export function cycleThinking(config: Pick<Settings, 'thinking' | 'effort'>, step: 1 | -1): Preset {
  return presets[(presets.indexOf(activeThinking(config)) + step + presets.length) % presets.length];
}

type MenuOptions = {
  repo?: RepoSummary;
  probe?: typeof probeRepo;
  signal?: AbortSignal;
  reload?: () => Settings;
  write?: (text: string) => void;
  pick?: (items: string[], title: string, frame: Frame) => Promise<number | undefined>;
  columns?: number;
  rows?: number;
  color?: boolean;
  onReview?: (label: string) => void;
  balance?: BalanceInfo;
  loadBalance?: (cfg: Settings) => Promise<BalanceInfo | undefined>;
};
const menu = [
  '审查当前分支改动', '审查工作区改动', '审查暂存区改动', '审查最近一次提交', '选择其他分支或提交',
  '切换模型', '切换思考深度', '更换仓库路径', '配置 API Key', '切换输出语言',
];
const models = ['deepseek-flash', 'deepseek-v4-pro', '自定义模型名称…', 'OpenAI-compatible 自定义接入…'];
const depths = ['高深度 · high', '极致深度 · max', '轻量快速 · low', '关闭思考 · off'];
const depthOrder: Preset[] = ['high', 'max', 'low', 'off'];
const validInput = (value: string) => Boolean(value) && !/[\s\p{Control}]/u.test(value) && !/^(['"]).*\1$/.test(value);
const marked = (notes: string[], active: number) => notes.map((note, i) => i === active ? `✓ ${note}` : note);
export async function selectAction(config: Settings, ask: Prompt, save: typeof saveConfig, options: MenuOptions = {}): Promise<string[] | undefined> {
  const { probe = probeRepo, signal, reload, write = () => {}, columns = 80, rows = 40, color = false } = options;
  const style = palette(color);
  const width = Math.max(1, Math.min(columns - 2, 92));
  const fit = (text: string, limit = width) => clipCols(displayText(text, config.apiKey), limit);
  let repo = options.repo;
  let balance = options.balance;
  let repoArgs: string[] = [];
  let status: string | undefined;
  let paintStatus = style.ok;
  const notify = (text: string, paint = style.ok) => { status = text; paintStatus = paint; };
  const warn = (text: string) => notify(text, style.warn);
  let selected = 0, baseIndex = 0;
  const bases = () => repo?.bases ?? [];
  const commitLabel = ({ shortSha, subject }: RepoSummary['commits'][number]) => `${shortSha} · ${subject}`;
  const header = () => repo
    ? renderHeader({ ...repo, bases: bases().slice(baseIndex) }, config, columns, color, rows, balance).split('\n')
    : [];
  const update = (values: Parameters<typeof saveConfig>[0], settings: Partial<Settings>) => {
    signal?.throwIfAborted();
    save(values);
    config = reload?.() ?? { ...config, ...settings };
  };
  const saveModel = (model: string) => {
    const switching = config.provider !== undefined && config.provider !== 'deepseek';
    update({ KWCR_PROVIDER: undefined, KWCR_BASE_URL: undefined, KWCR_MODEL: undefined, KWCR_API_KEY: undefined, DEEPSEEK_MODEL: model },
      { provider: undefined, baseUrl: undefined, apiKey: switching ? '' : config.apiKey, model });
    if (switching) balance = undefined;
    notify(`✓ 模型已切换为 ${config.model ?? models[0]}`);
  };
  const saveThinking = (depth: Preset) => {
    const values: Record<string, string> = { DEEPSEEK_THINKING: depth === 'off' ? 'disabled' : 'enabled' };
    if (depth !== 'off') values.DEEPSEEK_REASONING_EFFORT = depth;
    update(values, { thinking: depth !== 'off', ...(depth === 'off' ? {} : { effort: depth }) });
    notify(`✓ 思考深度已切换为 ${formatThinking(config)}`);
  };
  const switchLanguage = () => {
    const lang = config.lang === 'en' ? 'zh' : 'en';
    update({ KWCR_LANG: lang }, { lang });
    notify(lang === 'en' ? '✓ Output language: English' : '✓ 输出语言：中文');
  };
  const isDeepSeek = () => !config.provider || config.provider === 'deepseek';
  const keyPrompt = async (initial: boolean) => {
    const deepseek = isDeepSeek();
    const vendorKey = deepseek && !config.baseUrl && !process.env.KWCR_API_KEY;
    const label = deepseek ? 'DeepSeek API Key' : 'API Key';
    for (;;) {
      const key = await ask(initial && deepseek ? `粘贴 ${label}（输入隐藏）` : `${label}（回车取消，输入隐藏）`, true);
      if ((!initial || !deepseek) && !key) return;
      if (!validInput(key)) continue;
      update(vendorKey ? { DEEPSEEK_API_KEY: key, KWCR_API_KEY: undefined } : { KWCR_API_KEY: key }, { apiKey: key });
      balance = await options.loadBalance?.(config);
      notify('✓ API Key 已更新');
      return;
    }
  };
  const switchRepo = async () => {
    const path = (await ask('目标 Git 仓库路径（回车取消）')).trim();
    if (!path) return false;
    const target = await probe(path, signal);
    if (!target.isGit) {
      warn('该路径无法识别为 Git 仓库，请检查路径后重试。');
      return false;
    }
    repo = target;
    baseIndex = 0;
    repoArgs = [`--repo=${repo.root}`];
    notify(`✓ 已切换仓库：${repo.name}`);
    return true;
  };
  const manualBase = '手动输入对比基线…';
  const latest = '仅审该分支最新提交';
  const review = (arg: string, label: string) => {
    if (signal?.aborted) return;
    options.onReview?.(displayText(label, config.apiKey));
    return ['check', ...repoArgs, arg];
  };
  const chooseBase = ({ name, ahead, mergeBase }: RepoSummary['bases'][number], ref = 'HEAD', title = '当前分支') => {
    if (ahead > 0) return review(`--range=${mergeBase}..${ref}`, `审查${title}（相对 ${name}）`);
    warn(`无新增提交，请选择其他基线或审查最新提交（${title}相对 ${name}）。`);
  };
  const rule = (title: string) => style.muted(clipCols(`  ◈ ${title} `, width)) + style.border('─'.repeat(Math.max(0, width - displayWidth(title) - 5)));
  const pick = async (items: string[], title: string, { meta = () => [], main = false, initial = 0 }:
    { meta?: () => string[]; main?: boolean; initial?: number } = {}) => {
    const render = (index: number, moved: boolean, window?: { start: number; end: number }, raw = true) => {
      if (main && raw) selected = index;
      if (moved) status = undefined;
      const notes = meta();
      const lines = main ? [...header(), rule('代码审查')] : [style.bold(fit(title))];
      const start = window?.start ?? 0;
      items.slice(start, window?.end).forEach((item, offset) => {
        const row = start + offset;
        if (main && row === 5) lines.push(rule('运行配置'));
        const focused = raw && row === index;
        const adjustable = main && ((row === 0 && bases().length > 1) || (row === 5 && isDeepSeek()) || row === 6 || row === 9);
        const prefix = raw ? focused ? '▌ ' : '  ' : `  ${row + 1}) `;
        const label = prefix + fit(item, width - displayWidth(prefix));
        const remaining = width - displayWidth(label) - 2;
        const note = focused && adjustable && remaining > 4
          ? `◂ ${fit(notes[row] ?? '', remaining - 4)} ▸`
          : fit(notes[row] ?? '', remaining);
        const space = ' '.repeat(Math.max(0, width - displayWidth(label + note)));
        lines.push(focused
          ? style.brand('▌') + style.activeRow(label.slice(1) + space + note)
          : label + (note ? space + style.muted(note) : ''));
      });
      if (main && status) lines.push(paintStatus(fit(status)));
      else if (main && raw) lines.push(style.muted(clipCols('↑↓ 移动  ·  ←→ 调整当前项  ·  Enter 确认  ·  m 模型  t 思考  r 仓库  q 退出', width)));
      else if (raw && !main) lines.push(style.muted(fit((window ? `${index + 1}/${items.length} · ` : '') + '↑↓ 移动 · Enter 确认 · q / Esc 返回')));
      return lines;
    };
    if (options.pick) return options.pick(items, title, {
      render, initial, cycle: main ? (index, step) => {
        if (index === 0 && bases().length > 1) {
          baseIndex = (baseIndex + step + bases().length) % bases().length;
          status = undefined;
        } else if (index === 5 && isDeepSeek()) saveModel(config.model === models[1] ? models[0] : models[1]);
        else if (index === 6) saveThinking(cycleThinking(config, step));
        else if (index === 9) switchLanguage();
        else return false;
        return true;
      } : undefined,
    });
    write(render(initial, false, undefined, false).join('\n') + '\n');
    for (;;) {
      const answer = (await ask('请选择 [1]')).trim();
      if (/^[1-9]\d*$/.test(answer) && Number(answer) <= items.length) return Number(answer) - 1;
      const key = decodeKey(answer || '\r');
      const result = reduceSelection(0, menuKey(key, main), items.length);
      if (result.cancelled || result.confirmed !== undefined) return result.confirmed;
    }
  };
  const readRef = (root: string, ref: string, symbolic = false) =>
    git(root, [
      'rev-parse', ...(symbolic ? ['--symbolic-full-name'] : []), '--verify', '--end-of-options',
      symbolic ? ref : `${ref}^{commit}`,
    ], signal)
      .then(text => text.trim()).catch(() => '');
  const compare = async (root: string, ref: string, title: string, candidates: RepoSummary['bases']) => {
    const items = candidates.map(base => `相对 ${base.name}（领先 ${base.ahead} 提交）`);
    if (ref !== 'HEAD') items.push(latest);
    const index = await pick([...items, manualBase], `选择 ${title.replace(/^分支 /, '')} 对比基线`);
    if (index === undefined || signal?.aborted) return;
    if (index < candidates.length) return chooseBase(candidates[index], ref, title);
    if (ref !== 'HEAD' && index === candidates.length) return review(`--commit=${ref}`, `审查${title} 最新提交`);
    const name = (await ask('输入基线分支或 SHA（回车返回）')).trim();
    if (!name) return;
    const base = await readRef(root, name);
    const match = base && await compareBase(root, base, ref, signal).catch(() => undefined);
    if (match) return chooseBase({ name, ...match }, ref, title);
    warn('无法解析基线或找不到共同祖先，请检查基线分支或 SHA。');
  };
  const otherBranch = async ({ branches, root }: RepoSummary) => {
    const index = await pick([...branches.map(b => b.name), '手动输入分支名…'], '审查其他分支（免切分支）', { meta: () => branches.map(b => b.subject) });
    if (index === undefined || signal?.aborted) return;
    let target = branches[index];
    if (!target) {
      const name = (await ask('输入本地或远端分支名（回车返回）')).trim();
      if (!name) return;
      const ref = await readRef(root, name, true);
      if (!/^refs\/(heads|remotes)\//.test(ref) || !await readRef(root, ref)) {
        return warn('无法解析分支，请检查本地或远端分支名。');
      }
      target = { name, ref, subject: '' };
    }
    const candidates = await probeBases(root, target.name, signal, target.ref).catch(() => []);
    if (!signal?.aborted) return compare(root, target.ref, `分支 ${target.name}`, candidates);
  };
  const selectModel = async () => {
    const modelIndex = models.slice(0, 2).indexOf(config.model ?? models[0]);
    const custom = config.provider === 'openai';
    const index = await pick(models, menu[5], { meta: () => marked(['推荐 · 快速经济', '旗舰深度推理', '',
      custom ? '自定义端点' : 'OpenAI / Ollama / OpenRouter'], custom ? 3 : modelIndex < 0 ? 2 : modelIndex) });
    if (index === undefined) return;
    if (index === 3) {
      const baseUrl = (await ask('Base URL（回车使用 https://api.openai.com/v1）')).trim() || 'https://api.openai.com/v1';
      let endpoint: URL;
      try { endpoint = safeEndpoint(baseUrl); } catch { return warn('Base URL 无效，请检查端点地址。'); }
      const model = (await ask('Model（必填）')).trim();
      if (!validInput(model)) return warn('请输入有效的模型名称。');
      const local = isLoopbackEndpoint(endpoint);
      const apiKey = (await ask(local ? 'API Key（输入隐藏，回车留空）' : 'API Key（输入隐藏，必填）', true)).trim();
      if ((apiKey || !local) && !validInput(apiKey)) return warn('请输入有效的 API Key。');
      update({ KWCR_PROVIDER: 'openai', KWCR_BASE_URL: baseUrl, KWCR_MODEL: model, KWCR_API_KEY: apiKey || undefined },
        { provider: 'openai', baseUrl, model, apiKey });
      balance = await options.loadBalance?.(config);
      notify('✓ OpenAI-compatible 配置已保存');
      return;
    }
    const model = index === 2 ? (await ask('输入模型名称（回车取消）')).trim() : models[index];
    if (!validInput(model)) return;
    saveModel(model);
    balance = await options.loadBalance?.(config);
  };
  const selectThinking = async () => {
    const index = await pick(depths, menu[6], { meta: () => marked(['推荐 · 精度与速度平衡', '复杂大改动深度推理', '低延迟快审', '直接输出'],
      depthOrder.indexOf(activeThinking(config))) });
    if (index !== undefined) saveThinking(depthOrder[index]);
  };
  const settings = [selectModel, selectThinking, switchRepo, () => keyPrompt(false), switchLanguage];

  if (!config.apiKey.trim() && !allowsKeyless(config)) await keyPrompt(true);
  while (!signal?.aborted) {
    const commits = repo?.commits.slice(0, 5) ?? [];
    const meta = () => {
      const base = bases()[baseIndex];
      const changes = repo?.isGit ? [
        `工作区 ${repo.workingCount} 文件`, `暂存区 ${repo.stagedCount} 文件`,
        commits[0] ? commitLabel(commits[0]) : '无提交',
        repo.branches.length ? `${repo.branches.length} 个其他分支 / 提交` : '提交 / 手动输入',
      ] : Array<string>(4).fill('需指定仓库');
      return [
        base ? `相对 ${base.name} · ${base.ahead} 提交` : '无对比基线',
        ...changes,
        config.model ?? models[0], formatThinking(config), repo?.isGit ? repo.name : '未指定', !config.apiKey.trim() && allowsKeyless(config) ? '本地免密钥' : maskKey(config.apiKey),
        config.lang === 'en' ? 'English' : '中文',
      ];
    };
    const choice = await pick(menu, '选择操作', { main: true, initial: selected, meta });
    if (choice === undefined || signal?.aborted) return;
    status = undefined;
    const setting = settings[choice - 5];
    if (setting) {
      await setting();
      continue;
    }
    if (repo && !repo.isGit && !await switchRepo()) continue;
    if (signal?.aborted) return;
    if (choice > 0 && choice < 4) return review(['--working', '--staged', '--commit=HEAD'][choice - 1], menu[choice]);
    if (choice === 0 && bases()[baseIndex]) {
      const action = chooseBase(bases()[baseIndex]);
      if (action) return action;
      continue;
    }
    if (choice === 4) {
      const modes = ['审查其他分支（免切分支）', '对比当前分支与指定基线', '选择当前分支最近提交', '手动输入提交或范围'];
      const mode = await pick(modes, menu[4], { meta: () => [repo?.branches.length ? `${repo.branches.length} 个最近分支` : '手动输入分支名'] });
      if (mode === 0 || mode === 1) {
        const current = repo ?? await probe(process.cwd(), signal);
        const action = mode === 0 ? await otherBranch(current) : await compare(current.root, 'HEAD', '当前分支', current.bases);
        if (action) return action;
      } else if (mode === 2 && commits.length) {
        const index = await pick(commits.map(commitLabel), modes[2]);
        if (index !== undefined) return review(`--commit=${commits[index].sha}`, modes[2]);
      } else if (mode === 2) warn('当前分支没有可选的最近提交。');
      if (mode !== 3) continue;
    }
    const target = (await ask(choice === 0 ? '输入范围 BASE..HEAD（回车返回）' : '输入提交引用或范围 BASE..HEAD（回车返回）')).trim();
    if (target) {
      if (choice === 0 && !target.includes('..')) warn('请输入 BASE..HEAD 范围。');
      else return review(target.includes('..') ? `--range=${target}` : `--commit=${target}`, menu[choice]);
    }
  }
}
type ReviewAction = { args: string[]; label: string; repoDir: string };
export async function interactive(
  signal: AbortSignal, stdin = process.stdin, stdout = process.stdout, activeRepoDir = process.cwd(),
): Promise<ReviewAction | undefined> {
  const terminal = Boolean(stdin.isTTY && stdout.isTTY && typeof stdin.setRawMode === 'function');
  const raw = terminal && process.env.TERM !== 'dumb';
  const screen = createScreen(stdout);
  const color = useColor(stdout);
  const columns = stdout.columns || 80;
  const rows = stdout.rows || 40;
  const cancelled = new AbortController();
  const interrupt = () => cancelled.abort();
  const inputSignal = AbortSignal.any([signal, cancelled.signal]);
  const prompt = createPrompt({ stdin, stdout, terminal, signal: inputSignal, interrupt, screen: raw ? screen : undefined });
  let label = '';
  try {
    const initialConfig = loadConfig();
    const [repo, balance] = await Promise.all([probeRepo(activeRepoDir, inputSignal), fetchBalance(initialConfig, inputSignal)]);
    const args = await selectAction(initialConfig, (text, secret) => prompt.ask(clipCols(displayText(text, ''), columns - 1), secret), saveConfig, {
      repo, balance, signal: inputSignal, reload: loadConfig, columns, rows, color,
      loadBalance: config => fetchBalance(config, inputSignal),
      onReview: text => { label = text; },
      write: text => stdout.write(text),
      pick: raw ? (items, title, frame) => pickRaw(items, {
        stdin, stdout, color, columns, rows, signal: inputSignal, title, frame, screen, interrupt,
      }) : undefined,
    });
    if (!args || inputSignal.aborted) return;
    const path = args.find(arg => arg.startsWith('--repo='));
    const repoDir = path?.slice('--repo='.length) ?? repo.root;
    if (!path) args.splice(1, 0, `--repo=${repoDir}`);
    screen.clear();
    return { args, label, repoDir };
  } catch (error) {
    if (!inputSignal.aborted && !(error instanceof Error && error.name === 'AbortError')) throw error;
  } finally {
    prompt.close();
  }
}

import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { findPreviousReport, resolveReportRoot, saveReviewReport, validateReportRoot } from './archive.js';
import { canResume } from './checkpoint.js';
import { checkpointModel, configuredModel, configLanguage, loadConfig } from './config.js';
import { applySuppression, prepareReviewInputs, resolveReReview } from './policy.js';
import { platformCommand, platformHelp } from './platform/cli.js';
import { git } from './repo/git.js';
import { runStaticChecks } from './repo/oracle.js';
import { createSource } from './repo/view.js';
import { review } from './review/loop.js';
import { interactive, waitNextAction } from './interactive.js';
import { displayReport, inspectReport, summarizeDiff, formatReport, formatSavedPath, formatStatus, SCHEMA_VERSION } from './report.js';
import { formatSarif } from './sarif.js';
import { configSecrets, envSecrets, hash, redactPayload } from './security/guard.js';
import { createProgress, createTrace } from './trace.js';
import type { Language, ReviewResult } from './types.js';
import { createPrompt } from './terminal.js';
import { feedback, reportCliError } from './telemetry.js';
import { appVersion, wrapCols, formatThinking, displayText, formatErrorHint, palette, useColor } from './ui.js';
const feedbackHelp = 'kwcr feedback [--category bug|feature|ux|other] [--message TEXT] [--contact TEXT] [--json]';
const common = { help: { type: 'boolean', short: 'h' }, lang: { type: 'string' } } as const;
const usage = (lang: Language) => lang === 'en' ? 'Usage: ' : '用法：';
const checkHelp = (lang: Language) => [
  usage(lang) + 'kwcr check [--repo DIR] [--range BASE..HEAD | --commit SHA [--parent N] | --staged | --working]',
  ...[
    ['--context FILE', '提供可信审查背景', 'Add trusted review context'],
    ['--config FILE', '指定可信策略文件（默认读取 base 侧 .kwcr.json）', 'Use a trusted policy (default: base .kwcr.json)'],
    ['--baseline FILE', '用基线或历史报告抑制已知非密钥问题', 'Suppress known non-secret findings from a baseline or report'],
    ['--previous FILE|auto', '复核旧 P0/P1，与 --baseline 互斥', 'Recheck prior P0/P1 findings. Excludes --baseline'],
    ['--diagnostics FILE', '注入可信静态诊断（如 tsc/eslint）', 'Add trusted diagnostics (tsc, eslint)'],
    ['--checks', '在可信工作树运行本地 tsc、ruff、go vet（默认关闭）', 'Run local tsc, ruff and go vet in a trusted worktree (default: off)'],
    ['--fail-on p0|p1', '阻断级别（默认 p0）', 'Block at this severity (default: p0)'],
    ['--max-steps N', '探索轮数上限（1..200，另有收尾及最多三轮纠错）', 'Exploration turns (1..200), plus closing and up to three repairs'],
    ['--max-tokens N', '跨分片总 Token 预算（>=20000）', 'Global token limit across shards (>=20000)'],
    ['--max-duration N', '最大耗时秒数（10..86400，默认不限时）', 'Time limit in seconds (10..86400, no default limit)'],
    ['--resume', '复用同一变更已完成的分片，继续审查', 'Resume completed units for the same changes'],
    ['--deep', '跳过代码快速批筛，直接深审', 'Bypass fast code screening and review active code in depth'],
    ['--no-shard', '禁用大变更自动分片', 'Disable automatic sharding'],
    ['--explain', '向标准错误输出审查时间线', 'Print the review timeline to stderr'],
    ['--trace FILE', '在目标仓库外创建脱敏 JSONL', 'Write redacted JSONL outside the repository'],
    ['--lang zh|en', '指定输出语言（默认中文，可用 KWCR_LANG 设置） / English: --lang en', 'Set output language (KWCR_LANG, default: zh)'],
    ['--json', '输出完整脱敏 JSON', 'Print a redacted JSON report'],
    ['--sarif', '输出脱敏 SARIF 2.1.0 JSON', 'Print redacted SARIF 2.1.0 JSON'],
    ['--out DIR', '指定报告归档目录（默认 ~/.kwcr/reports）', 'Set report directory (default: ~/.kwcr/reports)'],
    ['--no-save', '跳过保存报告文件', 'Skip report files'],
  ].map(([flag, zh, en]) => '  ' + flag.padEnd(22) + (lang === 'en' ? en : zh)),
  lang === 'en' ? '  Reviews staged changes by default.' : '  默认审查暂存区',
].join('\n');
const evalHelp = (lang: Language) => usage(lang) + 'kwcr eval [--suite dev|holdout|rereview|all] [--dry-run] [--cases case-01,case-02] [--runs K] [--lang zh|en]';
function parseIntFlag(raw: string | undefined, flag: string, min: number, max: number, t: (zh: string, en: string) => string) {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  const value = Number(trimmed);
  if (!/^\d+$/.test(trimmed) || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(t(`${flag} 须为 ${min} 到 ${max} 之间的整数。`, `${flag} must be an integer between ${min} and ${max}`));
  }
  return value;
}

async function preview(root: string, arg: string, signal: AbortSignal) {
  const target = arg.slice(arg.indexOf('=') + 1);
  const [base, head, extra] = target.split('..');
  if (arg.startsWith('--range=') && (!base || !head || head.startsWith('.') || extra !== undefined)) throw new Error('Invalid range');
  const source = await createSource(root, arg.startsWith('--range=') ? { mode: 'range', base, head }
    : arg.startsWith('--commit=') ? { mode: 'commit', commit: target } : { mode: arg === '--working' ? 'working' : 'staged' }, signal);
  const prepared = await prepareReviewInputs({ source, signal });
  return summarizeDiff(await prepared.source.diff(signal));
}
async function session(): Promise<number> {
  let repoDir = process.cwd(), animate = true;
  let action: Awaited<ReturnType<typeof interactive>>;
  let last: NonNullable<Parameters<typeof interactive>[4]>['last'];
  const raw = process.env.TERM !== 'dumb' && typeof process.stdin.setRawMode === 'function';
  while (!controller.signal.aborted) {
    action ??= await interactive(controller.signal, process.stdin, process.stdout, repoDir, { preview, last, animate });
    animate = false;
    if (!action || controller.signal.aborted) break;
    repoDir = action.repoDir;
    const label = displayText(action.label, outputSecrets()), root = action.repoDir, arg = action.args.filter(item => item !== '--checks').at(-1)!;
    currentReview = new AbortController();
    const signal = AbortSignal.any([controller.signal, currentReview.signal]);
    let show: ((nested: boolean) => ReturnType<typeof inspectReport>) | undefined;
    const stopInput = (key: Buffer) => { if (key.toString() === '\x1b' || key.includes(3)) currentReview?.abort(); };
    const wasRaw = process.stdin.isRaw;
    try {
      if (raw) { process.stdin.setRawMode(true); process.stdin.on('data', stopInput).resume(); }
      const title = wrapCols(`◆ KWCR · ${label}`,Math.max(2,(process.stdout.columns || 80)-1),true).join('\n');
      console.log(`\n${palette(useColor(process.stdout)).brand(title)}\n`);
      await main(action.args, signal, label, (result, lang, model, depth, elapsed, notes) => {
        show = nested => inspectReport(result, label, lang, controller.signal, nested, elapsed,notes);
        last = { root, arg, label, model, depth, show: async () => { await show!(true); } };
      });
    } catch (error) {
      printError(error, signal.aborted, action.args);
    } finally {
      if (raw) { process.stdin.off('data', stopInput).pause(); process.stdin.setRawMode(Boolean(wasRaw)); }
      currentReview = undefined;
    }
    const choice = raw && show ? await show(false) : 'report';
    const next = choice === 'report' ? await waitNextAction(controller.signal) : choice;
    if (next === 'exit') break;
    if (next === 'menu') action = undefined;
  }
  return 0;
}

function forTerminal(text: string, stream: NodeJS.WriteStream = process.stdout) {
  return stream.isTTY ? text.split('\n').flatMap(line => wrapCols(line,Math.max(2,(stream.columns || 80)-1),true)).join('\n') : text;
}
async function main(input: string[], signal: AbortSignal, label?: string,
  onReport?: (result: ReviewResult, lang: Language, model: string, depth: string, elapsed: number, notes: string[]) => void): Promise<number> {
  const [command, ...args] = input;
  if (command === '-v' || command === '--version') {
    console.log(`kwcr v${appVersion}`);
    return 0;
  }
  // Preserve existing machine-readable error strings when no language was selected.
  const t = (zh: string, en: string, fallback?: Language) => outputLanguage(input, fallback) === 'en' ? en : zh;
  const validateLang = (value?: string) => {
    if (value !== undefined && value !== 'en' && value !== 'zh') throw new Error(t('--lang 仅支持 zh 或 en。', 'Invalid --lang. Expected zh or en.'));
  };
  const load = (lang?: string) => loadConfig(undefined, lang ? { ...process.env, KWCR_LANG: lang } : process.env, true);
  if (!command || command === '-h' || command === '--help' || command === '--lang' || command.startsWith('--lang=')) {
    const { values } = parseArgs({ args: input, options: common });
    validateLang(values.lang);
    const lang = outputLanguage(input);
    console.log(forTerminal(checkHelp(lang) + '\n' + evalHelp(lang) + '\n' + platformHelp + '\n' + feedbackHelp));
    return 0;
  }
  if (command === 'feedback') {
    const { values } = parseArgs({ args, options: { ...common, category: { type: 'string' },
      message: { type: 'string' }, contact: { type: 'string' }, json: { type: 'boolean' } } });
    validateLang(values.lang);
    if (values.help) { console.log(forTerminal(feedbackHelp)); return 0; }
    const prompt = process.stdin.isTTY && process.stdout.isTTY && values.message === undefined
      ? createPrompt({ stdin: process.stdin, stdout: values.json ? process.stderr : process.stdout, terminal: true, signal, interrupt: stop }) : undefined;
    try {
      const message = await feedback(loadConfig(), values, t, signal, prompt?.ask);
      if (message) console.log(values.json ? JSON.stringify({ ok: true, message }) : message);
      return 0;
    } finally { prompt?.close(); }
  }
  if (command === 'platform' || command === 'serve') return platformCommand(command, args, signal);
  if (command === 'eval') {
    const { values } = parseArgs({ args, options: {
      ...common, 'dry-run': { type: 'boolean' }, suite: { type: 'string' }, cases: { type: 'string' }, runs: { type: 'string' },
    } });
    validateLang(values.lang);
    if (values.help) {
      console.log(forTerminal(evalHelp(outputLanguage(input))));
      return 0;
    }
    const suite = values.suite ?? 'dev';
    if (suite !== 'dev' && suite !== 'holdout' && suite !== 'rereview' && suite !== 'all') {
      throw new Error(t('--suite 仅支持 dev、holdout、rereview 或 all。', 'Invalid --suite', 'en'));
    }
    const runs = parseIntFlag(values.runs, '--runs', 1, 50, t) ?? 1;
    const evaluationModule = new URL('../eval/runner.js', import.meta.url);
    const { runEvaluation } = await import(evaluationModule.href).catch((error: NodeJS.ErrnoException & { url?: string }) => {
      if (error.code !== 'ERR_MODULE_NOT_FOUND' || error.url !== evaluationModule.href) throw error;
      throw new Error(t('请在源码目录运行 pnpm exec tsx src/cli.ts eval。', 'Evaluation suites run from a source checkout via: pnpm exec tsx src/cli.ts eval', 'en'));
    });
    const settings = values['dry-run'] ? undefined : load(values.lang);
    const result = await runEvaluation({ suite, ids: values.cases?.split(','), runs,
      model: settings ? configuredModel(settings) : undefined, signal });
    console.log(JSON.stringify(redactPayload(result, outputSecrets(settings), true), null, 2));
    return signal.aborted ? 2 : result.passed ? 0 : 1;
  }
  if (command !== 'check') throw new Error(t('未知命令，请查看 --help。', 'Unknown command. See --help.'));
  const { values } = parseArgs({ args, options: {
    ...common, repo: { type: 'string' }, range: { type: 'string' }, commit: { type: 'string', multiple: true },
    parent: { type: 'string' }, staged: { type: 'boolean' }, working: { type: 'boolean' }, checks: { type: 'boolean', default: false },
    context: { type: 'string' }, config: { type: 'string' }, baseline: { type: 'string' }, diagnostics: { type: 'string' },
    'fail-on': { type: 'string' }, 'max-steps': { type: 'string' }, 'max-tokens': { type: 'string' },
    'max-duration': { type: 'string' }, 'no-shard': { type: 'boolean' }, deep: { type: 'boolean' }, resume: { type: 'boolean' },
    explain: { type: 'boolean' }, trace: { type: 'string' }, json: { type: 'boolean' }, sarif: { type: 'boolean' },
    previous: { type: 'string' }, out: { type: 'string' }, 'no-save': { type: 'boolean' },
  } });
  validateLang(values.lang);
  const commit = values.commit?.[0];
  if (values.commit && (values.commit.length !== 1 || !commit?.trim())) {
    throw new Error(t('--commit 需要一个有效的提交引用。', 'Invalid --commit. Specify one commit.'));
  }
  if (values.help) {
    console.log(forTerminal(checkHelp(outputLanguage(input))));
    return 0;
  }
  if ([values.range, commit, values.staged, values.working].filter(value => value !== undefined).length > 1 ||
      (values.parent !== undefined && !commit)) {
    throw new Error(t('请选择一种审查模式，--parent 需配合 --commit。', 'Choose one review mode. --parent requires --commit.'));
  }
  const conflict = (a: string, b: string) => new Error(t(`${a} 与 ${b} 不能同时使用。`, `Cannot combine ${a} and ${b}`, 'en'));
  if (values.previous !== undefined && values.baseline !== undefined) throw conflict('--previous', '--baseline');
  if (values.json && values.sarif) throw conflict('--json', '--sarif');
  if (values.out !== undefined && !values.out.trim()) throw new Error(t('--out 不能为空。', 'Invalid --out', values.json ? 'en' : 'zh'));
  if (values.out !== undefined && values['no-save']) throw conflict('--out', '--no-save');
  const failOn = values['fail-on'];
  if (failOn !== undefined && failOn !== 'p0' && failOn !== 'p1') throw new Error(t('--fail-on 仅支持 p0 或 p1。', 'Invalid --fail-on. Expected p0 or p1.'));
  const maxSteps = parseIntFlag(values['max-steps'], '--max-steps', 1, 200, t);
  const maxTokens = parseIntFlag(values['max-tokens'], '--max-tokens', 20_000, Number.MAX_SAFE_INTEGER, t);
  const maxDurationSec = parseIntFlag(values['max-duration'], '--max-duration', 10, 86_400, t);
  const parent = parseIntFlag(values.parent, '--parent', 1, Number.MAX_SAFE_INTEGER, t);
  const maxDurationMs = maxDurationSec === undefined ? undefined : maxDurationSec * 1000;
  const range = values.range?.split('..');
  if (range && (range.length !== 2 || range.some(ref => !ref.trim() || ref.startsWith('.')))) throw new Error(t('--range 格式应为 BASE..HEAD。', 'Expected BASE..HEAD'));
  const config = load(values.lang);
  const { lang } = config;
  const secrets = outputSecrets(config);
  const progress = createProgress({ session: label ? { label, model: config.model ?? 'deepseek-flash', effort: formatThinking(config, lang) } : undefined, color: useColor(process.stderr), lang, apiKey: secrets,
    enabled: !values.json && !values.sarif && !values.explain && Boolean(process.stderr.isTTY) && process.env.TERM !== 'dumb' });
  let trace: ReturnType<typeof createTrace> | undefined;
  try {
    const started = Date.now(), repo = values.repo ?? '.';
    const rawSource = await createSource(repo, range ? { mode: 'range', base: range[0], head: range[1] }
      : commit ? { mode: 'commit', commit, parent } : { mode: values.working ? 'working' : 'staged' }, signal);
    const revParse = async (arg: string) => (await git(repo, ['rev-parse', '--path-format=absolute', arg], signal)).replace(/\r?\n$/, '');
    const branch = async () => (await git(repo, ['symbolic-ref', '--short', '-q', 'HEAD'], signal, true)).trim()
      || (await git(repo, ['rev-parse', '--short', '--verify', '--quiet', 'HEAD'], signal, true)).trim() || 'worktree';
    const dirs = Promise.all(['--show-toplevel', '--absolute-git-dir', '--git-common-dir'].map(revParse));
    const [protectedDirs, targetLabel] = await Promise.all([dirs, values.range ?? commit ?? branch()]);
    const reportTarget = resolveReportRoot(values.out);
    const save = !values['no-save'] && validateReportRoot(reportTarget, protectedDirs) === 'ok';
    trace = createTrace({ path: values.trace, explain: values.explain, protectedDirs, secrets });
    progress.phase('policy');
    const prepared = await prepareReviewInputs({ source: rawSource, configPath: values.config, baselinePath: values.baseline,
      contextPath: values.context, cliFailOn: failOn, signal, diagnosticsPath: values.diagnostics,
      collectDiagnostics: values.checks ? async (paths, includeLine) => {
        progress.phase('oracle');
        const { rawText, summary } = await runStaticChecks(protectedDirs[0], paths, signal, { includeLine });
        trace?.emit({ stage: 'oracle', detail: { tools: summary, bytes: Buffer.byteLength(rawText) } });
        return rawText;
      } : undefined,
    });
    prepared.source.listPaths = rawSource.listPaths?.bind(rawSource);
    prepared.source.searchBatch = rawSource.searchBatch?.bind(rawSource);
    const meta = { ...rawSource.meta!, repoHash: hash(realpathSync.native(protectedDirs[0])).slice(0, 16), policyHash: prepared.policyHash };
    let previous = values.previous, historySource = prepared.source;
    if (previous !== undefined) progress.phase('history');
    if (previous === 'auto') {
      previous = undefined;
      const inspect = prepared.source.inspectDelta;
      if (meta.mode === 'range' && meta.headSha && inspect) {
        const deltas = new Map<string, ReturnType<typeof inspect>>();
        const cached = (sha: string) => {
          const key = sha.toLowerCase();
          if (!deltas.has(key)) deltas.set(key, inspect(key, signal));
          return deltas.get(key)!;
        };
        historySource = { ...prepared.source, inspectDelta: cached };
        previous = await findPreviousReport(reportTarget.root, protectedDirs[0], protectedDirs, meta, secrets, async sha => (await cached(sha)).ancestor);
        signal.throwIfAborted();
      }
    }
    const reReview = values.previous === undefined ? undefined : await resolveReReview(previous, meta, historySource, signal);
    progress.phase('analyze');
    const rawResult = await review(prepared.source, configuredModel(config), {
      deep: values.deep, routing: config.routing, resume: values.resume, diagnostics: prepared.diagnostics,
      modelDefaults: { model: config.model ?? 'deepseek-flash', thinking: config.thinking,
        effort: config.effort ?? (config.provider === 'openai' ? undefined : 'high') },
      ...((!values['no-save'] || values.resume || process.env.KWCR_CHECKPOINT_DIR?.trim()) && {
        checkpoint: { repoHash: meta.repoHash, policyHash: meta.policyHash, protectedDirs, secrets,
          model: checkpointModel(config) },
      }),
      lang, reReview, failOn: prepared.failOn, context: prepared.context, maxSteps, maxTokens, maxDurationMs, ...(values['no-shard'] ? { shard: false } : {}),
    }, event => {
      trace?.emit(event);
      progress.update(event);
      if (!process.stderr.isTTY && !values.json && !values.sarif && !values.explain && event.stage === 'shard') {
        const { completed, total, status, verifiedFindings } = event.detail as {
          completed: number; total: number; status: string; verifiedFindings: { severity: string; title: string; path: string; line: number }[];
        };
        console.error(t('分片', 'Shard') + ' ' + completed + '/' + total + ' ' + status);
        for (const f of verifiedFindings) console.error(displayText(`[${f.severity}] ${f.title} · ${f.path}:${f.line}`, secrets));
      }
    }, signal);
    progress.stop();
    const result = applySuppression(rawResult, prepared.ignoreIds, prepared.failOn);
    result.meta = meta;
    const elapsedMs = Date.now() - started;
    if (values.sarif && result.status === 'FAILED') {
      const message = redactPayload(result.limitations, secrets, true).join('\n');
      console.error([formatStatus(result.status, result.exitCode, lang), message, formatErrorHint(message, lang)].filter(Boolean).join('\n'));
    }
    console.log(values.sarif ? formatSarif(result, secrets)
      : formatReport(result, elapsedMs, values.json ?? false, secrets, useColor(process.stdout), process.stdout.columns || 80, lang));
    const notes: string[] = [];
    if (save) {
      const saved = saveReviewReport({ ...reportTarget, repoRoot: protectedDirs[0], targetLabel, mode: meta.mode,
        model: config.model ?? 'deepseek-flash', result, elapsedMs, apiKey: secrets, protectedDirs, lang });
      if ('skipped' in saved) {
        if (saved.warning) { notes.push(displayText(saved.warning, secrets)); console.error(notes.at(-1)); }
      } else if (!values.json && !values.sarif) {
        const subpath = relative(homedir(), join(reportTarget.root, basename(dirname(saved.dir)), basename(saved.dir)));
        const path = isAbsolute(subpath) || subpath === '..' || subpath.startsWith('..' + sep) ? saved.dir : '~/' + subpath;
        notes.push(formatSavedPath(join(path, 'report.md'), secrets, lang, false, 80));
        console.log(formatSavedPath(path, secrets, lang, useColor(process.stdout), process.stdout.columns || 80));
      }
    }
    if (canResume(rawResult) && !values.json && !values.sarif) {
      const replay = args.filter((arg, i) => arg !== '--resume' && arg !== '--trace' && !arg.startsWith('--trace=') && args[i - 1] !== '--trace');
      const quoted = replay.map(arg => /^[a-zA-Z0-9./_:@=-]+$/.test(arg) ? arg : "'" + arg.replaceAll("'", "'\\''") + "'");
      const command = ['kwcr', 'check', ...quoted, '--resume'].join(' ');
      notes.push(t('继续审查请运行 ', 'Resume with ') + redactPayload(command, secrets, true).replace(/[\n\r]/g, ' '));
      console.log(notes.at(-1));
    }
    onReport?.(displayReport(result, secrets, lang), lang, config.model ?? 'deepseek-flash', config.thinking === false ? 'off' : config.effort ?? 'high',elapsedMs,notes);
    return result.exitCode;
  } finally { progress.stop(); trace?.close(); }
}

function outputLanguage(args: string[], fallback: Language = 'zh'): Language {
  const flag = args.findLastIndex(arg => arg === '--lang' || arg.startsWith('--lang='));
  const value = flag < 0 ? undefined : args[flag] === '--lang' ? args[flag + 1] : args[flag].slice(7);
  return value === 'en' || value === 'zh' ? value : configLanguage() ?? fallback;
}

function outputSecrets(config?: ReturnType<typeof loadConfig>) {
  const keys = envSecrets().map(key => key.trim());
  try { keys.push(...configSecrets(config ?? loadConfig())); }
  catch { return keys; }
  return [...new Set(keys.filter(Boolean))];
}

function printError(error: unknown, aborted: boolean, args: string[]): number {
  const interrupted = aborted || (error instanceof Error && error.name === 'AbortError');
  const status = interrupted ? 'PARTIAL' : 'FAILED';
  const exitCode = status === 'PARTIAL' ? 2 : 3;
  const lang = outputLanguage(args);
  const message = error instanceof Error && error.name !== 'TypeError' ? error.message
    : lang === 'en' ? 'Invalid configuration or arguments. See --help.' : '配置或参数无效，请查看 --help。';
  const payload = { schemaVersion: SCHEMA_VERSION, status, exitCode, message };
  const clean = redactPayload(payload, outputSecrets(), true, args[0] === 'serve' || args[0] === 'platform');
  if (args[0] === 'eval' || args.includes('--json')) console.error(JSON.stringify(clean));
  else {
    console.error(forTerminal([formatStatus(status, exitCode, lang), clean.message, formatErrorHint(clean.message, lang)].filter(Boolean).join('\n'), process.stderr));
  }
  return exitCode;
}
const controller = new AbortController();
let currentReview: AbortController | undefined;
const stop = () => (currentReview ?? controller).abort();
const terminate = () => controller.abort();
const input = process.argv.slice(2);
const interactiveSession = !input.length && process.stdin.isTTY && process.stdout.isTTY;
if (interactiveSession || ['check', 'eval', 'serve', 'platform'].includes(input[0])) {
  process.on('SIGINT', stop);
  process.on('SIGTERM', terminate);
}
try {
  process.exitCode = interactiveSession ? await session() : await main(input, controller.signal);
} catch (error) {
  process.exitCode = interactiveSession && controller.signal.aborted ? 0 : printError(error, controller.signal.aborted, input);
  if (process.exitCode === 3 && input[0] !== 'feedback') {
    try { reportCliError(error, { command: interactiveSession ? 'interactive' : input[0], detached: true }, loadConfig()); } catch {}
  }
} finally {
  process.off('SIGINT', stop);
  process.off('SIGTERM', terminate);
}

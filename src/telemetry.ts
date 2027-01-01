import { spawn } from 'node:child_process';
import { constants } from 'node:os';
import { fileURLToPath } from 'node:url';
import { safeEndpoint } from './llm/deepseek.js';
import { configSecrets, redactFeedback, redactPayload } from './security/guard.js';
import { appVersion } from './ui.js';
import { postReport } from './telemetry-post.js';

type Context = { command?: string; detached?: boolean };
type Config = Partial<Parameters<typeof configSecrets>[0]> & { telemetry?: { errorReporting?: boolean; endpoint?: string } };
const defaultEndpoint = 'https://kwcr-error-relay.error-relay-worker.workers.dev/report';
export const telemetryDisabled = () => /^(1|true)$/i.test(process.env.KWCR_NO_TELEMETRY?.trim() ?? '');
const commands = new Set(['check', 'eval', 'platform', 'serve', 'interactive']);
const names = new Set(['Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'ZodError', 'TimeoutError', 'AggregateError']);
const codes = new Set([...Object.keys(constants.errno), 'ERR_PARSE_ARGS_UNKNOWN_OPTION', 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE', 'ERR_INVALID_ARG_TYPE', 'ERR_INVALID_URL', 'ERR_MODULE_NOT_FOUND']);
const modules = new Set(['cli', 'config', 'interactive', 'terminal', 'ui', 'report', 'guard', 'git', 'deepseek', 'providers', 'review']);

export function sanitizeErrorReport(error: unknown, context: Context, known: string[] = []) {
  const err: NodeJS.ErrnoException = error instanceof Error ? error : new Error();
  const { name, code, message, stack } = redactPayload({
    name: String(err.name).slice(0, 64), code: String(err.code ?? '').slice(0, 64),
    message: String(err.message).slice(0, 1024), stack: String(err.stack ?? '').slice(0, 16384),
  }, known, true, true);
  const frames = [];
  for (const line of stack.split('\n')) {
    if (!/^\s*at /.test(line)) continue;
    const match = /(?:^|[ (\\/])([\w-]{1,48})(\.[cm]?[jt]s)(:\d{1,8}(?::\d{1,8})?)\)?$/.exec(line);
    if (match) frames.push('at ' + (modules.has(match[1]) ? match[1] + match[2] : '<file>') + match[3]);
    if (frames.length === 32) break;
  }
  return {
    version: appVersion, command: context.command && commands.has(context.command) ? context.command : 'unknown',
    nodeVersion: process.version, platform: process.platform, arch: process.arch,
    errorName: names.has(name) ? name : 'Error', errorCode: codes.has(code) ? code : '',
    message: /timeout|timed out|超时/i.test(message) ? 'Timeout' : /invalid|无效/i.test(message) ? 'Invalid input'
      : /permission denied|权限/i.test(message) ? 'Permission denied' : '[redacted]',
    stack: frames.join('\n'),
  };
}

export function reportCliError(error: unknown, context: Context, config: Config) {
  try {
    if (telemetryDisabled() || config.telemetry?.errorReporting !== true) return;
    const url = process.env.KWCR_ERROR_REPORT_URL?.trim() || config.telemetry.endpoint || defaultEndpoint;
    if (!url) return;
    const endpoint = safeEndpoint(url).href;
    const body = JSON.stringify(sanitizeErrorReport(error, context, configSecrets({ ...config, apiKey: config.apiKey ?? '' })));
    if (Buffer.byteLength(body) > 8192) return;
    if (!context.detached) return postReport(endpoint, body);
    const source = import.meta.url.endsWith('.ts');
    const script = fileURLToPath(new URL(source ? './telemetry-send.ts' : './telemetry-send.js', import.meta.url));
    const child = spawn(process.execPath, [...(source ? ['--import', 'tsx'] : []), script], {
      detached: true, windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'],
    });
    child.on('error', () => {});
    child.stdin.on('error', () => {}).end(JSON.stringify({ endpoint, body }));
    child.unref();
  } catch {}
}

type Feedback = { category?: string; message?: string; contact?: string };
export const categories = ['bug', 'feature', 'ux', 'other'];
export type FeedbackProgress = (send: (signal?: AbortSignal) => Promise<string>, label: string) => Promise<string | undefined>;
export async function feedback(config: Config, input: Feedback, t: (zh: string, en: string) => string,
  signal?: AbortSignal, ask?: (label: string) => Promise<string>, choose?: () => Promise<number | undefined>, progress?: FeedbackProgress) {
  let { category, message, contact } = input;
  if (message === undefined && !ask) throw new Error('非交互模式需要 --message / --message is required outside a TTY');
  const direct = process.env.KWCR_FEEDBACK_URL?.trim();
  const url = direct || process.env.KWCR_ERROR_REPORT_URL?.trim() || config.telemetry?.endpoint?.trim();
  if (!url) {
    const zh = '请配置 KWCR_FEEDBACK_URL 或前往 GitHub Issues', en = 'Set KWCR_FEEDBACK_URL or use GitHub Issues';
    throw new Error(choose ? t(zh, en) : zh + ' / ' + en);
  }
  let endpoint: URL;
  try { endpoint = safeEndpoint(url); } catch { throw new Error(t('反馈地址无效', 'Invalid feedback endpoint')); }
  if (!direct) endpoint.pathname = endpoint.pathname.replace(/(?:\/(?:report|feedback))?\/*$/, '') + '/feedback';
  if (message === undefined && ask) {
    if (category === undefined) {
      if (choose) {
        const index = await choose();
        if (index === undefined) return;
        category = categories[index];
      } else {
        category = (await ask(t('分类', 'Category') + ' (bug|feature|ux|other) [other] · Esc')).trim() || 'other';
        if (category === '\x1b') return;
      }
    }
    message = await ask(t('反馈正文（Esc 取消）', 'Feedback message (Esc Cancel)'));
    if (message === '\x1b') return;
    contact ??= await ask(t('联系方式（可选，回车提交，Esc 取消）', 'Contact (optional, Enter to send, Esc Cancel)'));
    if (contact === '\x1b') return;
  }
  category ??= 'other';
  if (!categories.includes(category)) throw new Error('--category: bug|feature|ux|other');
  const known = configSecrets({ ...config, apiKey: config.apiKey ?? '' });
  const clean = redactFeedback(message ?? '', known), address = redactFeedback(contact ?? '', known);
  if (!clean || clean.length > 4000 || (message?.length ?? 0) > 4000) throw new Error(t('正文须为 1–4000 字符', 'Message must be 1–4000 characters'));
  if (address.length > 200 || (contact?.length ?? 0) > 200) throw new Error(t('联系方式最多 200 字符', 'Contact exceeds 200 characters'));
  const body = JSON.stringify({ version: appVersion, category, message: clean, contact: address,
    nodeVersion: process.version, platform: process.platform, arch: process.arch });
  if (Buffer.byteLength(body) > 16384) throw new Error(t('反馈超过 16 KiB', 'Feedback exceeds 16 KiB'));
  const send = (active = signal) => postFeedback(endpoint, body, t, active);
  return progress ? progress(send, t('正在发送反馈 · Esc 取消', 'Sending feedback · Esc Cancel')) : send();
}

async function postFeedback(endpoint: URL, body: string, t: (zh: string, en: string) => string, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(8000);
  const failed = t('反馈发送失败', 'Feedback delivery failed');
  let response: Response;
  try {
    response = await fetch(endpoint.href, { method: 'POST', body, redirect: 'error',
      headers: { 'content-type': 'application/json' }, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    await response.body?.cancel();
  } catch (error) {
    throw new Error(timeout.aborted || error instanceof Error && error.name === 'TimeoutError' ? t('反馈发送超时', 'Feedback timed out') : failed);
  }
  if (!response.ok) throw new Error(failed + ' (HTTP ' + response.status + ')');
  return t('意见反馈已发送，谢谢！', 'Feedback sent. Thank you!');
}

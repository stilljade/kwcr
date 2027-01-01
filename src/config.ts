import { z } from 'zod';
import { platformSecrets, redactPayload, retainKey } from './security/guard.js';
import { randomBytes } from 'node:crypto';
import {
  constants, closeSync, fchmodSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import type { Stats } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { Effort, Language, ModelClient, ModelRouting } from './types.js';
import { deepseek, isLoopbackEndpoint, priceSchema, safeEndpoint, type ClientConfig, type ProviderName } from './llm/deepseek.js';
import { anthropicClient, customModels, openaiClient, validInput } from './llm/providers.js';

const isWin = process.platform === 'win32';
const noFollow = isWin ? 0 : (constants.O_NOFOLLOW ?? 0);
const nonBlock = isWin ? 0 : (constants.O_NONBLOCK ?? 0);
const configKeys = [
  'KWCR_ERROR_REPORTING', 'KWCR_ERROR_REPORT_URL',
  'DEEPSEEK_API_KEY', 'DEEPSEEK_MODEL', 'DEEPSEEK_BASE_URL', 'DEEPSEEK_THINKING',
  'DEEPSEEK_REASONING_EFFORT', 'DEEPSEEK_FAST_MODEL', 'DEEPSEEK_FAST_EFFORT',
  'DEEPSEEK_DEEP_MODEL', 'DEEPSEEK_DEEP_EFFORT', 'DEEPSEEK_PRICES',
  'KWCR_PROVIDER', 'KWCR_API_KEY', 'KWCR_MODEL', 'KWCR_BASE_URL', 'KWCR_THINKING', 'KWCR_REASONING_EFFORT',
  'KWCR_FAST_MODEL', 'KWCR_FAST_EFFORT', 'KWCR_DEEP_MODEL', 'KWCR_DEEP_EFFORT',
  'KWCR_GITLAB_HOST', 'KWCR_GITLAB_TOKEN', 'KWCR_GITLAB_WEBHOOK_SECRET', 'KWCR_GITLAB_ALLOWED_PROJECTS', 'KWCR_GITLAB_ALLOWED_GROUPS', 'KWCR_GITLAB_DRY_RUN',
  'KWCR_GITHUB_HOST', 'KWCR_GITHUB_TOKEN', 'KWCR_GITHUB_WEBHOOK_SECRET', 'KWCR_GITHUB_ALLOWED_REPOS', 'KWCR_GITHUB_DRY_RUN', 'KWCR_SERVE',
  'KWCR_CUSTOM_PROFILE', 'KWCR_CUSTOM_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'KWCR_LANG', 'KWCR_CHECKS',
] as const;
type ConfigKey = typeof configKeys[number];
type Entries = Partial<Record<ConfigKey, string>>;
const configPath = () => join(homedir(), '.kwcr.env');
const legacyPath = () => join(homedir(), '.kw-review.env');
const owner = () => process.getuid?.();
const isKey = (key: string): key is ConfigKey => configKeys.some(allowed => allowed === key);

function messages(lang?: string) {
  const t = (zh: string, en: string) => lang === 'en' ? en : zh;
  return {
    unsafe: t('无法安全读取配置文件。', 'Cannot read the configuration file safely.'),
    permissions: t('配置文件须为本人所有的普通文件，权限为 0600（chmod 600）。', 'You must own the configuration file. Set mode 0600 (chmod 600).'),
    size: t('配置文件超过大小上限。', 'Configuration file exceeds the size limit.'),
    entry: t('配置文件含无效条目。', 'Invalid configuration entry.'),
    directory: t('配置目录的所有者、权限或路径不安全。', 'Unsafe configuration directory path, owner or permissions.'),
    update: t('配置更新含无效条目。', 'Invalid configuration update.'),
    key: t('API Key 格式无效。', 'Invalid API key format.'),
    changed: t('配置已变化，请重试。', 'Configuration changed. Please retry.'),
    endpoint: t('模型端点 URL 无效，远程端点须使用 HTTPS。', 'Invalid model endpoint URL.'),
    write: t('无法保存配置，请检查目录和权限。', 'Cannot save configuration. Check the directory and permissions.'),
  };
}
type Messages = ReturnType<typeof messages>;

function privateFile(stat: Stats): boolean {
  return stat.isFile() && (isWin || ((stat.mode & 0o7777) === 0o600 && (owner() === undefined || stat.uid === owner())));
}

function configEntry(file: string, m: Messages) {
  const entry = lstatSync(file, { throwIfNoEntry: false });
  if (entry && !entry.isFile()) throw new Error(m.unsafe);
  return entry;
}

function readConfig(file: string, m: Messages): Entries | undefined {
  let fd: number | undefined;
  try {
    const entry = configEntry(file, m);
    if (!entry) return undefined;
    fd = openSync(file, constants.O_RDONLY | noFollow | nonBlock);
    const stat = fstatSync(fd);
    if (stat.dev !== entry.dev || stat.ino !== entry.ino) throw new Error(m.unsafe);
    if (!privateFile(stat)) throw new Error(m.permissions);
    if (stat.size > 65_536) throw new Error(m.size);
    const values: Entries = {};
    for (const raw of readFileSync(fd, 'utf8').split(/\r?\n/)) {
      const row = raw.trim();
      if (!row || row.startsWith('#')) continue;
      const match = /^([A-Z_][A-Z0-9_]*)\s*=\s*(.*)$/.exec(row);
      if (!match) throw new Error(m.entry);
      if (isKey(match[1])) values[match[1]] = match[2].replace(/^(['"])(.*)\1$/, '$2');
    }
    return values;
  } catch (error) {
    if (fd === undefined || (error as NodeJS.ErrnoException).code) throw new Error(m.unsafe);
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

const officialHosts = { deepseek: 'api.deepseek.com', openai: 'api.openai.com', anthropic: 'api.anthropic.com' } as const;
const vendorKeys = { deepseek: 'DEEPSEEK_API_KEY', openai: 'OPENAI_API_KEY', anthropic: 'ANTHROPIC_API_KEY' } as const;
export function allowsKeyless(config: Pick<ClientConfig, 'provider' | 'baseUrl'>): boolean {
  if ((config.provider !== 'openai' && config.provider !== 'anthropic') || !config.baseUrl) return false;
  try { return isLoopbackEndpoint(safeEndpoint(config.baseUrl)); } catch { return false; }
}

const credential = z.string().regex(/^[\x21-\x7e]*$/).default('');
export const projectKey = z.string().max(1024).regex(/^[\w.-]+(?:\/[\w.-]+)*$/)
  .refine(value => value.split('/').every(part => part !== '.' && part !== '..'));
const allowList = z.array(projectKey).default(() => []);
export const platformHost = z.string().transform(value => value.includes('://') ? value : 'https://' + value)
  .refine(value => {
    try {
      const url = new URL(value);
      return !url.username && !url.password && !url.search && !url.hash && !/[\\\s?#@]/.test(value)
        && (url.protocol === 'https:' || url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname));
    } catch { return false; }
  }).transform(value => new URL(value).href.replace(/\/+$/, ''));
const connection = { token: credential, webhookSecret: credential, dryRun: z.boolean().default(true) };
const conceal = <T extends { token: string; webhookSecret: string }>(value: T) => {
  for (const key of ['token', 'webhookSecret']) Object.defineProperty(value, key, { enumerable: false });
  return value;
};
export const platformSchema = z.strictObject({
  gitlab: z.strictObject({ ...connection, host: platformHost.prefault('https://gitlab.com'),
    allowedProjects: allowList, allowedGroups: allowList }).prefault({}).transform(conceal),
  github: z.strictObject({ ...connection, host: platformHost.prefault('https://github.com'),
    allowedRepos: allowList }).prefault({}).transform(conceal),
});
export const serveSchema = z.strictObject({
  host: z.string().min(1).default('127.0.0.1'), port: z.int().min(1).max(65535).default(8787),
  concurrency: z.int().positive().default(3), maxDailyReviews: z.int().nonnegative().default(0),
  skipDraft: z.boolean().default(true), maxRetries: z.int().nonnegative().default(3),
  retryDelayMs: z.int().positive().default(1000), failureThreshold: z.int().positive().default(5),
  cooldownMs: z.int().positive().default(300000),
});
export type Platforms = z.infer<typeof platformSchema>;
export type ServeSettings = z.infer<typeof serveSchema>;
function platformSettings(get: (key: ConfigKey) => string | undefined, locale?: string) {
  const json = (key: ConfigKey) => {
    const raw = get(key);
    return raw === undefined ? undefined : JSON.parse(raw);
  };
  try {
    const platforms = platformSchema.parse({
      gitlab: { host: get('KWCR_GITLAB_HOST'), token: get('KWCR_GITLAB_TOKEN'), webhookSecret: get('KWCR_GITLAB_WEBHOOK_SECRET'),
        allowedProjects: json('KWCR_GITLAB_ALLOWED_PROJECTS'), allowedGroups: json('KWCR_GITLAB_ALLOWED_GROUPS'), dryRun: json('KWCR_GITLAB_DRY_RUN') },
      github: { host: get('KWCR_GITHUB_HOST'), token: get('KWCR_GITHUB_TOKEN'), webhookSecret: get('KWCR_GITHUB_WEBHOOK_SECRET'),
        allowedRepos: json('KWCR_GITHUB_ALLOWED_REPOS'), dryRun: json('KWCR_GITHUB_DRY_RUN') },
    });
    return { platforms, serve: serveSchema.parse(json('KWCR_SERVE') ?? {}) };
  } catch { throw new Error(locale === 'en' ? 'Invalid platform or server settings.' : '平台或服务配置无效。'); }
}

const effortSchema = z.enum(['low', 'medium', 'high', 'max']);
const modelName = z.string().refine(validInput);
const customProfile = z.strictObject({
  provider: z.enum(['openai', 'anthropic']), baseUrl: z.string().min(1).optional(), model: modelName.optional(),
  thinking: z.boolean().optional(), effort: effortSchema.optional(),
  fastModel: modelName.optional(), fastEffort: effortSchema.or(z.literal('off')).optional(),
  deepModel: modelName.optional(), deepEffort: effortSchema.optional(),
});
export type SavedCustomProfile = z.infer<typeof customProfile>;
export type SavedDeepSeekProfile = Omit<SavedCustomProfile, 'provider' | 'baseUrl'>;

const telemetrySchema = z.strictObject({
  errorReporting: z.enum(['true', 'false']).transform(value => value === 'true').optional(),
  endpoint: z.string().trim().max(2048).optional(),
});

function settings(get: (key: ConfigKey) => string | undefined, validateEndpoint: boolean, locale = get('KWCR_LANG')): ClientConfig & ReturnType<typeof platformSettings> & { telemetry?: z.infer<typeof telemetrySchema>; lang: Language; checks: boolean; routing?: ModelRouting; savedCustom?: SavedCustomProfile; savedDeepSeek?: SavedDeepSeekProfile } {
  const lang = get('KWCR_LANG') ?? 'zh';
  const invalid = (key: ConfigKey) => new Error(locale === 'en' ? `Invalid ${key}.` : `${key} 无效。`);
  if (lang !== 'zh' && lang !== 'en') throw invalid('KWCR_LANG');
  const telemetry = telemetrySchema.safeParse({ errorReporting: get('KWCR_ERROR_REPORTING'), endpoint: get('KWCR_ERROR_REPORT_URL') });
  if (!telemetry.success) throw invalid(telemetry.error.issues[0].path[0] === 'endpoint' ? 'KWCR_ERROR_REPORT_URL' : 'KWCR_ERROR_REPORTING');
  const profile = get('KWCR_CUSTOM_PROFILE');
  let savedCustom: SavedCustomProfile | undefined;
  if (profile !== undefined) {
    try {
      savedCustom = customProfile.parse(JSON.parse(profile));
      if (validateEndpoint && savedCustom.baseUrl) safeEndpoint(savedCustom.baseUrl);
      retainKey(savedCustom, get('KWCR_CUSTOM_API_KEY'));
    } catch { throw invalid('KWCR_CUSTOM_PROFILE'); }
  }
  const rawProvider = get('KWCR_PROVIDER');
  if (rawProvider !== undefined && rawProvider !== 'deepseek' && rawProvider !== 'openai' && rawProvider !== 'anthropic') {
    throw invalid('KWCR_PROVIDER');
  }
  const provider: ProviderName = rawProvider ?? 'deepseek';
  const dsThinking = get('DEEPSEEK_THINKING');
  const thinking = get('KWCR_THINKING') ?? dsThinking;
  const readEffort = (key: ConfigKey): Effort | undefined => {
    const value = get(key);
    if (value === undefined || value === 'low' || value === 'high' || value === 'max'
        || (value === 'medium' && !key.startsWith('DEEPSEEK_'))) return value;
    throw invalid(key);
  };
  const readModel = (key: 'DEEPSEEK_FAST_MODEL' | 'DEEPSEEK_DEEP_MODEL') => {
    const value = get(key);
    if (value !== undefined && !validInput(value)) throw invalid(key);
    return value;
  };
  const readFast = (key: 'DEEPSEEK_FAST_EFFORT' | 'KWCR_FAST_EFFORT') => get(key) === 'off' ? 'off' : readEffort(key);
  const native: SavedDeepSeekProfile = {
    model: get('DEEPSEEK_MODEL'), thinking: dsThinking === undefined ? undefined : dsThinking !== 'disabled',
    effort: readEffort('DEEPSEEK_REASONING_EFFORT'),
    fastModel: readModel('DEEPSEEK_FAST_MODEL'), fastEffort: readFast('DEEPSEEK_FAST_EFFORT'),
    deepModel: readModel('DEEPSEEK_DEEP_MODEL'), deepEffort: readEffort('DEEPSEEK_DEEP_EFFORT'),
  };
  const active = provider === 'deepseek' ? native : undefined;
  const effort = readEffort('KWCR_REASONING_EFFORT') ?? native.effort;
  const fastModel = get('KWCR_FAST_MODEL') ?? active?.fastModel, deepModel = get('KWCR_DEEP_MODEL') ?? active?.deepModel;
  const fastEffort = readFast('KWCR_FAST_EFFORT') ?? active?.fastEffort;
  const deepEffort = readEffort('KWCR_DEEP_EFFORT') ?? active?.deepEffort;
  const rawPrices = get('DEEPSEEK_PRICES');
  if (thinking !== undefined && thinking !== 'enabled' && thinking !== 'disabled') {
    throw invalid(get('KWCR_THINKING') !== undefined ? 'KWCR_THINKING' : 'DEEPSEEK_THINKING');
  }
  let prices;
  try {
    prices = rawPrices ? priceSchema.parse(JSON.parse(rawPrices)) : undefined;
  } catch {
    throw invalid('DEEPSEEK_PRICES');
  }
  const model = get('KWCR_MODEL') ?? (provider === 'deepseek' ? get('DEEPSEEK_MODEL') : customModels[provider]);
  const rawChecks = get('KWCR_CHECKS');
  if (rawChecks !== undefined && rawChecks !== 'enabled' && rawChecks !== 'disabled') throw invalid('KWCR_CHECKS');
  const routing: ModelRouting = {};
  if (fastModel || fastEffort) {
    routing.fast = { ...(fastModel && { model: fastModel }),
      ...(fastEffort && fastEffort !== 'off' ? { thinking: true, effort: fastEffort } : { thinking: false }) };
  }
  if (deepModel || deepEffort) {
    routing.deep = { ...(deepModel && { model: deepModel }), thinking: true, ...(deepEffort && { effort: deepEffort }) };
  }
  if (routing.fast || routing.deep) {
    routing.standard = { ...(model && { model }), thinking: thinking !== 'disabled', ...(effort && { effort }) };
  }
  const baseUrl = get('KWCR_BASE_URL') ?? (provider === 'deepseek' ? get('DEEPSEEK_BASE_URL') : undefined);
  let official = baseUrl === undefined;
  if (baseUrl !== undefined) {
    try { official = safeEndpoint(baseUrl).origin === 'https://' + officialHosts[provider]; }
    catch { if (validateEndpoint) throw new Error(messages(locale).endpoint); }
  }
  return {
    ...platformSettings(get, locale),
    ...(Object.values(telemetry.data).some(value => value !== undefined) && { telemetry: telemetry.data }),
    ...(savedCustom && { savedCustom }),
    ...(!active && Object.values(native).some(value => value !== undefined)
      && { savedDeepSeek: retainKey(native, get('DEEPSEEK_API_KEY')) }),
    ...(routing.standard && { routing }),
    ...(rawProvider ? { provider } : {}),
    lang, checks: rawChecks === 'enabled', apiKey: get('KWCR_API_KEY') ?? (official ? get(vendorKeys[provider]) : undefined) ?? '', model, baseUrl, thinking: thinking !== 'disabled', effort, prices,
  };
}

export function settingsFromValues(values: Entries, locale?: string) {
  return settings(key => values[key], true, locale);
}

function readDefaults(m: Messages) {
  return readConfig(configPath(), m) ?? readConfig(legacyPath(), m);
}

export function configLanguage(): Language | undefined {
  try {
    const lang = (process.env.KWCR_LANG ?? readDefaults(messages())?.KWCR_LANG)?.trim();
    return lang === 'en' || lang === 'zh' ? lang : undefined;
  } catch { return undefined; }
}

export function loadConfig(file?: string, env = process.env, validateEndpoint = false) {
  const m = messages(env.KWCR_LANG?.trim());
  const values = file === undefined ? readDefaults(m) : readConfig(file, m);
  for (const provider of ['GITLAB', 'GITHUB'] as const) {
    const host = `KWCR_${provider}_HOST` as const;
    if (!env[host]?.trim() || !values || platformHost.safeParse(env[host]?.trim()).data === platformHost.safeParse(values[host] ?? provider.toLowerCase() + '.com').data) continue;
    for (const key of configKeys) if (key.startsWith('KWCR_' + provider + '_')) delete values[key];
  }
  return settings(key => key === 'KWCR_LANG' ? (env[key] ?? values?.[key])?.trim() : (env[key]?.trim() || undefined) ?? (values?.[key]?.trim() || undefined), validateEndpoint);
}

function verifyDirectory(directory: string, m: Messages): void {
  for (let path = directory, direct = true;; direct = false, path = dirname(path)) {
    let stat = lstatSync(path);
    if (!isWin && process.platform === 'darwin' && stat.isSymbolicLink() && stat.uid === 0
        && (path === '/tmp' || path === '/var') && realpathSync.native(path) === '/private' + path) {
      path = '/private' + path;
      stat = lstatSync(path);
    }
    const trustedOwner = isWin || owner() === undefined || stat.uid === owner() || (!direct && stat.uid === 0);
    const safeMode = isWin || !(stat.mode & 0o022) || (!direct && !!(stat.mode & 0o1000));
    if (!stat.isDirectory() || !trustedOwner || !safeMode) throw new Error(m.directory);
    if (dirname(path) === path) break;
  }
}

export function saveConfig(updates: Readonly<Record<string, string | undefined>>, file = configPath()): void {
  const m = messages(updates.KWCR_LANG ?? process.env.KWCR_LANG?.trim());
  try { writeConfig(updates, file, m); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code) throw new Error(m.write);
    throw error;
  }
}

function writeConfig(updates: Readonly<Record<string, string | undefined>>, file: string, m: Messages): void {
  const target = resolve(file);
  const parent = dirname(target);
  verifyDirectory(parent, m);
  const existing = readConfig(target, m);
  const values = { ...(existing ?? (target === configPath() ? readConfig(legacyPath(), m) : undefined)) };
  for (const provider of ['GITLAB', 'GITHUB'] as const) {
    const prefix = 'KWCR_' + provider + '_', host = `KWCR_${provider}_HOST` as const;
    if (!Object.keys(updates).some(k => k.startsWith(prefix))) continue;
    const old = platformHost.safeParse(values[host] ?? provider.toLowerCase() + '.com').data;
    if (Object.hasOwn(updates, host)) {
      if (old !== platformHost.safeParse(updates[host] ?? provider.toLowerCase() + '.com').data) {
        for (const key of configKeys) if (key.startsWith(prefix)) delete values[key];
      }
    } else if (target === configPath() && process.env[host]?.trim()) {
      const active = platformHost.safeParse(process.env[host]?.trim()).data;
      if (old !== active && Object.keys(values).some(k => k.startsWith(prefix))) throw new Error(m.changed);
      if (!active) throw new Error(m.update);
      values[host] = active;
    }
  }
  if (updates.DEEPSEEK_MODEL && Object.hasOwn(updates, 'KWCR_PROVIDER') && updates.KWCR_PROVIDER === undefined
      && (values.KWCR_PROVIDER === 'openai' || values.KWCR_PROVIDER === 'anthropic')) {
    if (!Object.hasOwn(updates, 'KWCR_CUSTOM_PROFILE')) {
      let baseUrl = values.KWCR_BASE_URL || undefined;
      try { if (baseUrl) safeEndpoint(baseUrl); } catch { baseUrl = undefined; }
      const thinking = values.KWCR_THINKING;
      const fields = customProfile.shape;
      values.KWCR_CUSTOM_PROFILE = JSON.stringify({
        provider: values.KWCR_PROVIDER, baseUrl, model: fields.model.safeParse(values.KWCR_MODEL).data,
        thinking: thinking === 'enabled' ? true : thinking === 'disabled' ? false : undefined,
        effort: fields.effort.safeParse(values.KWCR_REASONING_EFFORT).data,
        fastModel: fields.fastModel.safeParse(values.KWCR_FAST_MODEL).data,
        fastEffort: fields.fastEffort.safeParse(values.KWCR_FAST_EFFORT).data,
        deepModel: fields.deepModel.safeParse(values.KWCR_DEEP_MODEL).data,
        deepEffort: fields.deepEffort.safeParse(values.KWCR_DEEP_EFFORT).data,
      });
    }
    if (!Object.hasOwn(updates, 'KWCR_CUSTOM_API_KEY')) {
      if (values.KWCR_API_KEY) values.KWCR_CUSTOM_API_KEY = values.KWCR_API_KEY;
      else delete values.KWCR_CUSTOM_API_KEY;
    }
    for (const key of ['KWCR_BASE_URL', 'KWCR_API_KEY', 'KWCR_MODEL', 'KWCR_THINKING', 'KWCR_REASONING_EFFORT', 'KWCR_FAST_MODEL', 'KWCR_FAST_EFFORT', 'KWCR_DEEP_MODEL', 'KWCR_DEEP_EFFORT'] as const) {
      delete values[key];
    }
  }
  for (const [key, raw] of Object.entries(updates)) {
    if (!isKey(key)) throw new Error(m.update);
    if (raw === undefined) {
      delete values[key];
      continue;
    }
    if (typeof raw !== 'string' || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(raw)
        || raw !== raw.trim() || /^(['"]).*\1$/.test(raw)) throw new Error(m.update);
    if (key.endsWith('_API_KEY') && (!raw || /\s/.test(raw))) throw new Error(m.key);
    values[key] = raw;
  }
  settingsFromValues(values, updates.KWCR_LANG ?? process.env.KWCR_LANG?.trim());
  const content = configKeys.filter(key => values[key] !== undefined).map(key => `${key}=${values[key]}`).join('\n') + '\n';
  if (Buffer.byteLength(content) > 65_536) throw new Error(m.size);

  const temp = join(parent, `.kwcr-${randomBytes(12).toString('hex')}.tmp`);
  let created = false;
  try {
    const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow, 0o600);
    created = true;
    try {
      if (!isWin) fchmodSync(fd, 0o600);
      writeFileSync(fd, content, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    verifyDirectory(parent, m);
    if (JSON.stringify(existing) !== JSON.stringify(readConfig(target, m))) throw new Error(m.changed);
    configEntry(target, m);
    renameSync(temp, target);
    created = false;
  } finally {
    if (created) unlinkSync(temp);
  }
}

export function checkpointModel(config: ReturnType<typeof loadConfig>): string {
  const { provider, model, baseUrl, thinking, effort, routing } = config;
  return JSON.stringify([provider ?? 'deepseek', model ?? 'deepseek-flash', baseUrl, thinking, effort, ...(routing ? [routing] : [])]);
}

export function configuredModel({ platforms, ...config }: ClientConfig & { platforms?: Platforms }): ModelClient {
  let model: ModelClient | undefined;
  const keys = platformSecrets(platforms);
  const create = () => config.provider === 'openai' ? openaiClient(config)
    : config.provider === 'anthropic' ? anthropicClient(config) : deepseek(config);
  // Share the provider's rate limiter across shards. Overrides belong to individual calls.
  return {
    complete(...args) {
      model ??= create();
      if (keys.length) args[0] = args[0].map(message => {
        const clean = redactPayload(message, keys, false, true);
        return JSON.stringify(clean) === JSON.stringify(message) ? message : clean;
      });
      return model.complete(...args);
    },
  };
}

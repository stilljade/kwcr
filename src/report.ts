import { stripVTControlCharacters } from 'node:util';
import { displayText, hash, redactPayload, sanitizeOutput, toSecrets, type SecretInput } from './security/guard.js';
import { hasCoverageGap, type CodeAnchor, type CoverageStatus, type Language, type ReviewResult, type Usage } from './types.js';
import { createScreen, pickRaw, type Frame } from './terminal.js';
import type { FileDiff } from './types.js';
import { canvas, createPager, pageTarget, wrapCols, displayWidth, palette, useColor } from './ui.js';
export const SCHEMA_VERSION = '1.4';
const statusLabels = {
  COMPLETE: '审查完成', PARTIAL: '审查未完成', STALE: '工作区在审查期间发生变化', FAILED: '审查失败',
};
const exitLabels = ['无达到阈值的阻断项', '有达到阈值的已核验阻断项', '结果不完整，不可作为放行依据', '配置、Git 或协议错误'];
const attribution = { introduced: '本次引入', worsened: '本次恶化', pre_existing: '已有问题', unknown: '归因未确定' };
export const coverageLabels = {
  checked: '已审查', skipped_binary: '已跳过二进制', skipped_generated: '已跳过生成代码',
  skipped_lockfile: '已跳过锁文件', skipped_budget: '超出预算', skipped_sensitive: '已跳过敏感文件',
  unsupported_lfs: '不支持 LFS 指针', unsupported_submodule: '不支持子模块',
};

const englishCoverage = {
  checked: 'Reviewed', skipped_binary: 'Binary skipped', skipped_generated: 'Generated code skipped', skipped_lockfile: 'Lockfile skipped',
  skipped_budget: 'Budget exceeded', skipped_sensitive: 'Sensitive file skipped', unsupported_lfs: 'Unsupported LFS pointer', unsupported_submodule: 'Unsupported submodule',
};
const englishAttribution = { introduced: 'Introduced', worsened: 'Worsened', pre_existing: 'Pre-existing', unknown: 'Attribution undetermined' };
const englishFiles = (count: number) => `${count} ${count === 1 ? 'file' : 'files'}`;
const translate = (lang: Language) => (zh: string, en: string) => lang === 'en' ? en : zh;

function formatCost({ unknownBilling, estimatedCostCny: cny, estimatedCostUsd: usd, knownCostCny, knownCostUsd }: Usage, lang: Language): string {
  const unknown = lang === 'en' ? 'Unknown' : '未知';
  if (unknownBilling) {
    const value = knownCostCny ?? knownCostUsd;
    if (value == null || value <= 0 || (knownCostCny != null && knownCostUsd != null)) return unknown;
    const precision = knownCostCny != null && value >= 0.0001 ? 4 : 6;
    const truncated = Math.floor(value * 10 ** precision) / 10 ** precision;
    const amount = (knownCostCny != null ? '¥' : 'USD ') + (truncated > 0 ? truncated.toFixed(precision) : String(value));
    return translate(lang)(`未知（已记账 ≥ ${amount}，含重试或中断请求）`, `Unknown (billed >= ${amount}; includes retry/interrupted requests)`);
  }
  if (cny !== null) return `¥${cny.toFixed(cny > 0 && cny < 0.0001 ? 6 : 4)}`;
  return usd === null ? unknown : `USD ${usd.toFixed(6)}`;
}

export function formatStatus(status: ReviewResult['status'], exitCode: ReviewResult['exitCode'], lang: Language = 'zh'): string {
  if (lang === 'en') {
    const labels = { COMPLETE: 'Review complete', PARTIAL: 'Review incomplete', STALE: 'Worktree changed during review', FAILED: 'Review failed' };
    const exits = ['No verified blockers at the threshold', 'Verified blockers at the threshold',
      'Incomplete result. Do not use for approval', 'Configuration, Git, or protocol error'];
    return `${labels[status]} (${status}, exit code ${exitCode}: ${exits[exitCode]})`;
  }
  return `${statusLabels[status]}（${status}，退出码 ${exitCode}：${exitLabels[exitCode]}）`;
}
type FindingSeverity = ReviewResult['findings'][number]['severity'];
const singleLine = (text: string) => text.replace(/\s+/g, ' ').trim();
const messages = new Map([
  ['The diff adds recognizable credential material.', '本次变更新增了可识别的凭据内容。'],
  ['Detected locally from the added line.', '已在本地从新增行中识别。'],
  ['Credential material added', '新增疑似密钥凭据'],
  ['An authorized reader receives this change.', '有仓库读取权限的人可以看到这次变更。'],
  ['A credential may be exposed to repository readers.', '凭据可能泄露给仓库的其他读者。'],
  ['The added line introduces this exposure relative to the base.', '相对基线，本次新增代码行引入了该密钥暴露风险。'],
  ['Remove the credential material and rotate it if it was issued.', '请立即移除该凭据；若已签发或外泄，请尽快轮换吊销。'],
  ['Git patch exceeded the output or execution budget.', 'Git 补丁体积或执行时间超出预算，部分文件未完整展开。'],
  ['Some changed files were unavailable for full review.', '部分变更文件未能完成完整审查。'],
  ['Review interrupted or time budget expired.', '审查已中断或达到耗时上限。'],
  ['Model network failure', '模型网络请求失败。'],
  ['Invalid model response schema', '模型响应结构不符合约定。'],
  ['Model stream interrupted', '模型响应流中断。'],
  ['Malformed JSON response', '模型返回的 JSON 不完整或格式错误。'],
  ['Model response exceeded size limit', '模型响应体积超过安全上限。'],
  ['Model request timed out', '模型请求超时。'],
  ['Model request interrupted', '模型请求已中断。'],
  ['Model retry interrupted', '模型请求重试已中断。'],
  ['Model attempts exhausted', '模型请求已达到重试上限。'],
  ['Missing assistant reasoning content', '模型响应缺少推理内容。'],
  ['Review ended without a validated submission.', '审查结束时未收到通过校验的审查结果。'],
  ['Token budget could not fund a submission request.', '剩余令牌预算不足以提交审查结果。'],
  ['Workspace changed during review.', '审查期间工作区发生变化。'],
  ['Could not confirm workspace freshness.', '无法确认工作区是否仍与审查时一致。'],
  ['Model paused without tool calls (pause_turn). Review incomplete.', '模型暂停且未调用工具，审查未完成。'],
  ['Model stopped: content_filter', '模型因内容过滤停止响应。'],
  ['Model stopped: insufficient_system_resource', '模型因系统资源不足停止响应。'],
  ['Model stopped: aborted', '模型已中止响应。'],
  ['Missing or duplicate tool_call_id', '工具调用标识缺失或重复。'],
  ['Expected assistant message', '模型响应的消息角色错误。'],
  ['Tool calls conflict with model finish reason', '工具调用与模型结束原因不一致。'],
  ['Some content changes had no matching Git text patch.', '部分内容变更未匹配到 Git 文本补丁。'],
  ['Generated marker newly added to existing file; reviewed anyway.', '已有文件新增了生成代码标记，仍已纳入审查。'],
  ['Root commit compared with the empty tree.', '根提交已与空树进行对比。'],
]);
export function displayReport(result: ReviewResult, key: SecretInput, lang: Language): ReviewResult {
  const clean = redactPayload(result, key, true);
  if (lang === 'en') return clean;
  for (const item of clean.findings) {
    item.guardCheck.note = messages.get(item.guardCheck.note) ?? item.guardCheck.note;
    for (const field of ['title', 'regression', 'recommendation', 'trigger', 'impact', 'change'] as const) item[field] = messages.get(item[field]) ?? item[field];
  }
  clean.limitations = clean.limitations.map(text => messages.get(text) ?? text
    .replace(/^Model HTTP (\d+)$/, '模型服务返回 HTTP $1 错误。')
    .replace(/^Unverified prior blocking finding\(s\): (\d+)\.$/, '上轮仍有 $1 个阻断项未核验。')
    .replace(/^Automatic sharding stopped at (\d+) shards\. Lower-priority files were skipped\.$/, '自动分片已达 $1 片上限，其余低优先级文件已跳过。')
    .replace(/^Excluded by policy: (\d+) file\(s\)\.$/, '已按策略排除 $1 个文件。')
    .replace(/^Merge commit compared with parent (\d+)\.$/, '合并提交已与第 $1 个父提交对比。'));
  return clean;
}

export function formatSavedPath(path: string, key: SecretInput, lang: Language, color: boolean, columns: number): string {
  const text = displayText(translate(lang)('报告已保存', 'Report saved') + ' ' + path, key);
  return color ? palette(true).muted(wrapCols(text, Math.max(1, columns - 1)).join('\n')) : text;
}

function reportSummary(text: string) {
  const noise = /^(?:findings\s*[:：]?\s*)?\[\s*\][.。]?$/i;
  const parts = text.split(/[；;\n]/);
  return parts.some(s => noise.test(s.trim())) ? parts.filter(s => !noise.test(s.trim())).join('\n') : text;
}
function coverageCounts(files: ReviewResult['coverage']) {
  const counts = new Map<CoverageStatus, number>();
  for (const { status } of files) counts.set(status, (counts.get(status) ?? 0) + 1);
  return counts;
}
function comparison(review: ReviewResult['reReview'], lang: Language, escape = singleLine): string[] {
  if (!review) return [];
  const { strategy, previousHeadSha, fallbackReason, recheckedFiles, carriedOverFiles, resolutions, newFindingIds } = review;
  const count = (status: typeof resolutions[number]['status']) => resolutions.filter(r => r.status === status).length;
  if (lang === 'en') {
    const stats = `Files rechecked: ${recheckedFiles} / carried over: ${carriedOverFiles}`;
    const label = strategy === 'full_with_prior' ? 'Full review with prior findings' : 'Full review';
    const totals = `Fixed: ${count('fixed')} · Still open: ${count('still_open')} · Worsened: ${count('worsened')}`;
    return [
      strategy === 'incremental' ? `Incremental re-review (baseline ${escape(previousHeadSha?.slice(0, 7) ?? 'unknown')} · ${stats})`
        : `Re-review fallback: ${label} (reason: ${escape(fallbackReason ?? 'unavailable')} · ${stats})`,
      `${totals} · Unverified: ${count('unverified')} · New: ${newFindingIds.length}`,
      ...resolutions.map(r => `[${r.status.toUpperCase()}] ${r.severity} ${escape(r.symbolOrKey)} · ${escape(r.note)}`),
    ];
  }
  const stats = `重审 ${recheckedFiles} / 沿用 ${carriedOverFiles} 文件`;
  const label = strategy === 'full_with_prior' ? '全量审查并核验旧问题' : '全量审查';
  return [
    strategy === 'incremental' ? `复审对比  增量复审（基准 ${escape(previousHeadSha?.slice(0, 7) ?? '未知')} · ${stats}）`
      : `复审回退  ${label}（原因：${escape(fallbackReason ?? '未提供')} · ${stats}）`,
    `已修复 ${count('fixed')} · 仍未解决 ${count('still_open')} · 恶化 ${count('worsened')} · 待核验 ${count('unverified')} · 本次新增 ${newFindingIds.length}`,
    ...resolutions.map(r => `[${r.status.toUpperCase()}] ${r.severity} ${escape(r.symbolOrKey)} · ${escape(r.note)}`),
  ];
}
function anchor(location: CodeAnchor, lang: Language): string {
  const { path, side, startLine, endLine } = location;
  const span = `${singleLine(path)}:${startLine}${endLine === startLine ? '' : `-${endLine}`}`;
  return lang === 'en' ? `${span} (${side})` : `${span}（${side}）`;
}

export function serializeReportJson(result: ReviewResult, key: SecretInput = ''): string {
  const clean = redactPayload(result, key, true);
  return JSON.stringify({ schemaVersion: SCHEMA_VERSION, ...clean }, null, 2);
}

export function formatReport(result: ReviewResult, elapsedMs: number, json: boolean, key: SecretInput = '', color = false, columns = 80, lang: Language = 'zh'): string {
  if (json) return serializeReportJson(result, key);
  const t = translate(lang);
  const coverageNames = lang === 'en' ? englishCoverage : coverageLabels;
  const attributionNames = lang === 'en' ? englishAttribution : attribution;
  const clean = redactPayload(result, key, true);
  const { status, exitCode, findings, coverage, limitations, summary, usage } = displayReport(clean, key, lang);
  const verified = findings.filter(item => item.status === 'verified');
  const details = verified.filter(item => item.severity !== 'P2');
  color &&= useColor({ isTTY: true });
  const style = palette(color);
  const wrap = (text: string, label = '', border = '') => {
    if (!color) return label + text;
    const indent = ' '.repeat(displayWidth(stripVTControlCharacters(label)));
    const width = columns - 1 - indent.length - displayWidth(stripVTControlCharacters(border));
    return border + label + wrapCols(text, width).join('\n' + border + indent);
  };
  const bar = color ? style.border('  │ ') : '';
  const rail = (label: string, value: string) => wrap(value, (color ? '' : '    ') + label + '  ', bar);
  const tagged = (severity: FindingSeverity, text: string) => color
    ? wrap(text, style.pill({ P0: 160, P1: 130, P2: 239 }[severity], severity) + ' ', bar)
    : `  [${severity}] ${text}`;
  const explanation = (f: ReviewResult['findings'][number]) => [
    rail(t('变更', 'Change'), singleLine(f.change)), rail(t('触发条件', 'Trigger'), singleLine(f.trigger)),
    rail(t('影响', 'Impact'), singleLine(f.impact)), rail(t('防护检查', 'Guard check'), singleLine(f.guardCheck.note)),
  ];
  const verdict = formatStatus(status, exitCode, lang);
  const badge = status === 'COMPLETE' ? (exitCode === 0 ? 'PASS' : 'BLOCK') : status;
  const headline = status === 'COMPLETE' ? exitCode === 0 ? t('✓ 通过', '✓ Pass') : t('✗ 阻断', '✗ Block')
    : status === 'FAILED' ? t('✗ 失败', '✗ Failed') : status === 'STALE' ? t('⚠ 已过期', '⚠ Stale') : t('⚠ 未完整', '⚠ Incomplete');
  const lines = [color ? wrap(verdict, style.pill(exitCode === 0 ? 28 : exitCode === 2 ? 130 : 160, badge) + ' ')
    : `${headline} · ${verdict}`];
  for (const line of comparison(clean.reReview, lang)) lines.push(wrap(line));
  const empty = status === 'COMPLETE' && !coverage.length && !findings.length;
  if (empty) lines.push('', t('当前没有需要审查的改动（0 个文件）。', 'No changes to review (0 files).'));
  const readable = reportSummary(summary);
  if (readable) for (const line of readable.split('\n')) lines.push(wrap(line.replace(/\t/g, '    ')));
  if (details.length) lines.push('', t(`已核验 P0/P1  ${details.length} 项`, `Verified P0/P1 findings: ${details.length}`));
  for (const finding of details) {
    const source = attributionNames[finding.attribution];
    lines.push(tagged(finding.severity, singleLine(finding.title) + t(`（${source}）`, ` (${source})`)),
      rail(t('触发锚点', 'Trigger anchor'), anchor(finding.triggerAnchor, lang)),
      rail(t('影响锚点', 'Impact anchor'), anchor(finding.impactAnchor, lang)),
      ...explanation(finding), rail(t('回归归因', 'Regression'), singleLine(finding.regression)),
      rail(t('修复建议', 'Recommendation'), singleLine(finding.recommendation)));
  }
  const reference = verified.filter(item => item.severity === 'P2');
  const suspected = findings.filter(item => item.status === 'suspected');
  if (reference.length || suspected.length) lines.push('', t(`非阻断参考  已核验 P2 ${reference.length} 项 · 待核验 ${suspected.length} 项`,
    `Non-blocking findings  Verified P2: ${reference.length} · Pending verification: ${suspected.length}`));
  for (const finding of reference) {
    lines.push(tagged('P2', `${singleLine(finding.title)} · ${anchor(finding.triggerAnchor, lang)}`), rail(t('建议', 'Recommendation'), singleLine(finding.recommendation)),
      rail(t('影响锚点','Impact anchor'),anchor(finding.impactAnchor,lang)), ...explanation(finding),rail(t('回归归因','Regression'),singleLine(finding.regression)));
  }
  for (const finding of suspected) {
    const impact = t('（待人工核验，不阻断） · 影响 ', ' (pending manual verification, non-blocking) · Impact ');
    lines.push(tagged(finding.severity, singleLine(finding.title) + impact + anchor(finding.impactAnchor, lang)),
      rail(t('建议', 'Recommendation'), singleLine(finding.recommendation)),
      rail(t('触发锚点','Trigger anchor'),anchor(finding.triggerAnchor,lang)), ...explanation(finding),rail(t('回归归因','Regression'),singleLine(finding.regression)));
  }
  const gaps = coverage.filter(hasCoverageGap);
  if (gaps.length) {
    lines.push('', style.warn(t(`覆盖缺口  ${gaps.length} 项`, `Coverage gaps: ${gaps.length}`)));
    gaps.sort((a,b) => Number(a.status === 'skipped_budget') - Number(b.status === 'skipped_budget'));
    for (const { path, status } of gaps) lines.push(wrap(singleLine(path), `  ${coverageNames[status]}  `));
  }
  const counts = coverageCounts(coverage);
  const benign = (['checked', 'skipped_binary', 'skipped_generated', 'skipped_lockfile'] as const)
    .filter(status => counts.has(status)).map(status => `${coverageNames[status]} ${counts.get(status)}`);
  lines.push('', wrap(t(`文件覆盖  ${coverage.length} 个文件${benign.length ? `（${benign.join(' · ')}）` : ''}`, `File coverage  ${englishFiles(coverage.length)}${benign.length ? ` (${benign.join(' · ')})` : ''}`)));
  for (const limitation of limitations) lines.push(wrap(singleLine(limitation), t('  限制  ', '  Limitation  ')));
  if (clean.suppressedCount) lines.push(t(`  基线  已按基线抑制 ${clean.suppressedCount} 项已知条目`, `  Baseline  Suppressed ${clean.suppressedCount} known findings`));
  const cache = usage.promptTokens ? `${(100 * usage.cacheHitTokens / usage.promptTokens).toFixed(1)}%` : t('无数据', 'N/A');
  const cost = formatCost(usage, lang);
  const ratio = `${counts.get('checked') ?? 0}/${coverage.length}`, elapsed = (elapsedMs / 1000).toFixed(2);
  const footer = t(`覆盖 ${ratio} 文件 · 耗时 ${elapsed} 秒 · 缓存命中率 ${cache} · 估算费用 ${cost}`,
    `Reviewed ${ratio} files · ${elapsed}s elapsed · Cache hit rate ${cache} · Estimated cost ${cost}`);
  lines.push('', style.muted(wrap(footer)));
  return lines.join('\n');
}

export function formatArchiveMarkdown(result: ReviewResult, metadata: {
  repo: string; mode: string; target: string; model: string; verdict: string; now: Date; elapsedMs: number;
}, key: SecretInput, lang: Language = 'zh'): string {
  const t = translate(lang);
  const coverageNames = lang === 'en' ? englishCoverage : coverageLabels;
  const attributionNames = lang === 'en' ? englishAttribution : attribution;
  const { status, exitCode, findings, coverage, limitations, summary, usage, reReview } = displayReport(result, key, lang);
  const { now, ...details } = metadata;
  const { repo, mode, target, model, verdict, elapsedMs } = redactPayload(details, key, true);
  const md = (text: string) => singleLine(text).replace(/[\\`*_{}\[\]<>|!&#~]/g, '\\$&');
  const cache = usage.promptTokens ? (100 * usage.cacheHitTokens / usage.promptTokens).toFixed(1) + '%' : t('无数据', 'N/A');
  const cost = formatCost(usage, lang);
  const lines = [t('# KWCR 审查报告', '# KWCR Review Report'), '', t('| 项目 | 值 |', '| Field | Value |'), '| --- | --- |'];
  const fields = [
    [t('仓库', 'Repository'), repo], [t('模式', 'Mode'), mode], [t('目标', 'Target'), target], [t('模型', 'Model'), model],
    [t('结论', 'Verdict'), verdict + ' · ' + formatStatus(status, exitCode, lang)], [t('生成时间', 'Generated at'), now.toISOString()],
    [t('耗时', 'Elapsed'), (elapsedMs / 1000).toFixed(2) + t(' 秒', ' s')], [t('缓存命中率', 'Cache hit rate'), cache], [t('估算费用', 'Estimated cost'), cost],
  ];
  for (const [name, value] of fields) lines.push(`| ${name} | ${md(value)} |`);
  if (reReview) lines.push('', t('## 复审对比账单', '## Re-review comparison'), '', ...comparison(reReview, lang, md).map(line => '- ' + line));
  lines.push('', t('## 审查摘要', '## Summary'), '', md(summary) || t('无摘要。', 'No summary.'));
  if (result.suppressedCount) lines.push('', t(`已按基线抑制 ${result.suppressedCount} 项已知条目。`, `Baseline suppressed ${result.suppressedCount} known findings.`));
  lines.push('', t('## 已核验 P0/P1', '## Verified P0/P1 findings'));
  const blockers = findings.filter(item => item.status === 'verified' && item.severity !== 'P2');
  if (!blockers.length) lines.push('', t('无。', 'None.'));
  for (const item of blockers) {
    lines.push('', `### [${item.severity}] ${md(item.title)}`, '', `- ${t('回归归因：', 'Regression: ')}${attributionNames[item.attribution]} · ${md(item.regression)}`,
      `- ${t('修复建议：', 'Recommendation: ')}${md(item.recommendation)}`);
    for (const [label, location, detail] of [[t('触发锚点', 'Trigger anchor'), item.triggerAnchor, item.trigger], [t('影响锚点', 'Impact anchor'), item.impactAnchor, item.impact]] as const) {
      const fence = '~'.repeat(1 + (location.code.match(/~+/g) ?? []).reduce((max, run) => Math.max(max, run.length), 2));
      lines.push('', `**${label}** ${md(anchor(location, lang))} · ${md(detail)}`, '', fence, location.code, fence);
    }
  }
  for (const [heading, items] of [
    [t('非阻断已核验 P2', 'Non-blocking verified P2 findings'), findings.filter(item => item.status === 'verified' && item.severity === 'P2')],
    [t('待人工核验', 'Pending manual verification'), findings.filter(item => item.status === 'suspected')],
  ] as const) {
    lines.push('', '## ' + heading, '');
    lines.push(...(items.length ? items.map(item => `- [${item.severity}] ${md(item.title)} · ${md(anchor(item.impactAnchor, lang))} · ${md(item.recommendation)}`) : [t('无。', 'None.')]));
  }
  const gaps = coverage.filter(hasCoverageGap);
  lines.push('', t('## 覆盖缺口', '## Coverage gaps'), '', ...(gaps.length ? gaps.map(file => `- ${coverageNames[file.status]} · ${md(file.path)}`) : [t('无。', 'None.')]),
    '', t('## 文件覆盖统计', '## File coverage'), '', t(`共 ${coverage.length} 个文件`, `${englishFiles(coverage.length)} total`));
  for (const [fileStatus, count] of coverageCounts(coverage)) lines.push(`- ${coverageNames[fileStatus]} · ${count}`);
  lines.push('', t('## 限制说明', '## Limitations'), '', ...(limitations.length ? limitations.map(item => '- ' + md(item)) : [t('无。', 'None.')]), '');
  return lines.join('\n');
}

export type Preview = {
  files: FileDiff[]; plus?: number; minus?: number; partial?: boolean; error?: boolean;
  index?: number; offset?: number; expanded?: boolean; page?: number; shown?: number;
  layout?: { redaction: string; width: number; pinned: boolean; rows: { line: number; part: number; text: string }[] };
};
export function summarizeDiff(files: FileDiff[]): Preview {
  let plus = 0, minus = 0, partial = false;
  for (const file of files) {
    if (file.status !== 'checked') { partial = true; continue; }
    for (const row of file.lines) {
      if (row.kind === '+') plus++;
      if (row.kind === '-') minus++;
    }
  }
  return { files, plus, minus, partial };
}
export function browse(view: Preview, key: string | null, dir: number) {
  if (key === 'space' || key === 'cancel' && !view.expanded) return false;
  const i = view.index ?? 0, n = view.files.length;
  if (key === 'enter' || key === 'cancel') view.expanded = !view.expanded;
  else if (view.expanded && key !== 'left' && key !== 'right') {
    const offset = view.offset ?? 0, page = view.page ?? 1, max = Math.max(0,(view.layout?.rows.length ?? 0) - page);
    view.offset = pageTarget(key, offset, page, max) ?? Math.max(0,Math.min(max,offset + dir));
  } else if (n) {
    const next = pageTarget(key, i, view.shown ?? 1, n - 1) ?? (i + dir + n) % n;
    if (i !== next) { view.index = next; view.offset = view.layout = undefined; }
  }
  return true;
}
export function previewFrame(view: Preview, secret: SecretInput, lang: Language, c: ReturnType<typeof canvas>, height: number) {
  const { w,p,apart,finish,rule } = c, t = translate(lang), i = view.index ?? 0, file = view.files[i];
  const lines = [apart(p.brand('KWCR') + ' / ' + p.bold(t('变更预览','Preview')), file ? p.accent(`${i+1} / ${view.files.length}`) : ''), rule()];
  if (!file) return finish([...lines, '', view.error ? p.warn(t('无法读取变更，请检查范围','Cannot load changes. Check scope.')) : t('没有变更','No changes'), '', 'Esc ' + t('返回','Back')]);
  const rows = Math.max(1,height - 1), shown = view.shown = Math.min(view.files.length,Math.max(1,Math.floor(rows / 4)));
  const first = Math.max(0, Math.min(i - Math.floor(shown / 2), view.files.length - shown));
  const clean = (text: string) => redactPayload(sanitizeOutput(text), secret, true).replace(/\t/g,'    ').replace(/\n/g,' ');
  const stats = (f: FileDiff) => {
    const { plus,minus,partial } = summarizeDiff([f]);
    return partial ? (lang === 'en' ? englishCoverage : coverageLabels)[f.status] : `+${plus}  −${minus}`;
  };
  if (!view.expanded) {
    const files = view.files.slice(first,first+shown).map(f => {
      const path = clean(f.path), slash = path.lastIndexOf('/');
      return { name: path.slice(slash+1), dir: path.slice(0,Math.max(0,slash)), note: stats(f) };
    });
    const col = Math.min(Math.floor(w * .55),Math.max(...files.map(f => displayWidth(f.name))) + 2);
    const groups = files.map(({name,dir,note}, j) => {
      const room = Math.max(0,w - displayWidth(note) - 5);
      const chunks = wrapCols(name,Math.max(2,room),true);
      const peers = files.filter(f => f.name === name && f.dir !== dir), parts = dir.split('/');
      const unique = peers.length && parts.find((v,k) => peers.every(f => f.dir.split('/')[k] !== v));
      const folder = displayWidth(dir) <= room-col ? dir : unique || parts.at(-1)!;
      const suffix = folder && displayWidth(name) < col && displayWidth(folder) <= room-col ? ' '.repeat(col-displayWidth(name)) + folder : '';
      return chunks.map((chunk,k) => {
        const row = apart('  ' + chunk + (i === first+j || !suffix ? suffix : p.muted(suffix)), k ? '' : note + ' ').slice(1);
        return i === first+j ? p.brand('▌') + p.activeRow(row) : ' ' + row;
      });
    });
    let focus = i-first;
    while (groups.length > 1 && groups.flat().length > Math.max(1,rows-10)) {
      if (focus > (groups.length-1)/2) { groups.shift(); focus--; } else groups.pop();
    }
    view.shown = groups.length;
    lines.push(...groups.flat().slice(0,Math.max(1,rows-7)),rule());
  }
  const path = clean(file.path), note = stats(file), room = Math.max(2,w-2);
  const title = wrapCols(path,room,true);
  const pinned = title.length <= Math.max(1,rows-lines.length-6);
  if (pinned) lines.push(...title.map((v,k) => p.accent(k !== title.length-1 || !view.expanded || displayWidth(v+note)+3 > w ? v : apart(v,note))));
  const diff = file.status === 'checked' ? file.lines : [];
  const digits = Math.max(5, String(Math.max(diff.at(-1)?.head ?? 0,diff.at(-1)?.base ?? 0)).length);
  const gutter = Math.min(digits+4,Math.max(0,w-2)), width = w-gutter;
  const old = view.layout?.rows[view.offset ?? 0];
  const redaction = hash(JSON.stringify(toSecrets(secret)));
  if (!view.layout || view.layout.redaction !== redaction || view.layout.width !== w || view.layout.pinned !== pinned) {
    const data: NonNullable<Preview['layout']>['rows'] = [];
    if (!pinned) title.forEach((v,part) => data.push({line:-1,part,text:p.accent(v)}));
    for (const [line,row] of diff.entries()) {
      const text = clean(row.text), sign = row.kind, paint = sign === '+' ? p.ok : sign === '-' ? p.err : p.muted;
      const prefix = String(row.head ?? row.base ?? '').padStart(digits) + '  ' + (sign === '=' ? ' ' : sign) + ' ';
      const parts = wrapCols(text, Math.max(2,width),true);
      let part = 0;
      for (const body of parts) {
        const lead = (part ? '↳ '.padStart(gutter) : prefix).slice(-gutter);
        data.push({ line,part,text: paint((gutter ? lead : '') + body) });
        part += body.length;
      }
    }
    view.layout = { redaction, width: w, pinned, rows: data };
    const anchor = old?.line ?? (pinned ? Math.max(0,diff.findIndex(row => row.kind !== '=') - 1) : -1);
    view.offset = Math.max(0,data.findLastIndex(row => row.line === anchor && row.part <= (old?.part ?? 0)));
  }
  const data = view.layout.rows, page = view.page = Math.max(1,rows-lines.length-3);
  const start = view.offset = Math.min(view.offset ?? 0,Math.max(0,data.length-page));
  const pos = data.length ? `${start+1}–${Math.min(start+page,data.length)} / ${data.length}` : '';
  lines.push(apart(p.muted(t('变更片段','Changes')),p.muted(pos)));
  lines.push(...data.slice(start,start+page).map(row => row.text));
  if (!data.length) lines.push(p.muted(t('没有可展示的文本差异','No text diff available')));
  const keys = view.expanded ? t('↑↓ 滚动   ←→ 文件','↑↓ Scroll   ←→ File') : t('↑↓ 切换文件   Enter 展开','↑↓ Files   Enter Expand');
  const paging = w >= 60 ? '   PgUp/PgDn ' + t('翻页','Page') : '';
  return finish([...lines, ...Array(Math.max(0,rows-lines.length-2)).fill(''), rule(), p.brand(keys + paging + t('   Esc 返回','   Esc Back'))]);
}

export function resultFrame(result: ReviewResult, label: string, lang: Language, color: boolean, nested: boolean, elapsedMs: number, notes: string[]): Frame {
  const t = translate(lang), list = result.findings, overview = createPager(), evidence = createPager(), report = createPager();
  let detail = false, full = false, selected = 0, firstItem = 0, text: string[] | undefined;
  const active = () => full ? report : detail ? evidence : overview;
  return {
    action(key) {
      if (key === 'space') { full = !full; return 'draw'; }
      if (key === 'cancel' && (full || detail)) {
        if (full) full = false;
        else detail = false;
        return 'draw';
      }
      if (key === 'enter' && list.length && !full) {
        if (!detail) evidence.reset();
        detail = !detail;
        return 'draw';
      }
      if (key === 'enter' || key === 'tab') return 0;
      if (key === 'r' && !nested && !detail) return 1;
      if (key === 'cancel') return 0;
      if (key === 'quit') return nested ? 'draw' : 'exit';
      if (detail || full || !list.length) active().move(key,true);
      else if (key === 'home' || key === 'end') {
        selected = key === 'home' ? 0 : list.length-1;
        overview.reset();
        if (key === 'home') overview.move('home');
      } else if (key === 'up' || key === 'down') {
        selected = (selected + (key === 'up' ? -1 : 1) + list.length) % list.length;
        overview.reset();
      } else if (overview.move(key)) {
        const visible = overview.visible().filter(row => row >= firstItem);
        const next = visible.find(row => (row-firstItem)%3 === 0) ?? visible[0];
        if (next !== undefined) selected = Math.min(list.length-1,Math.floor((next-firstItem)/3));
      }
      return 'draw';
    },
    render(_i, _moved, _, size) {
      const {p,apart,finish,rule,center} = canvas(size!.columns,size!.rows,color,'reader');
      const f = list[selected], name = full ? t('完整报告','Report') : detail ? t('问题定位','Evidence') : t('审查结果','Results');
      const count = f && !full ? p.accent(`${selected+1} / ${list.length}`) : '';
      const lines = [apart(p.brand('KWCR') + ' / ' + p.bold(name),count),label,rule()];
      const paint = result.status !== 'COMPLETE' ? p.warn : result.exitCode ? p.err : p.ok;
      const where = (a: CodeAnchor) => lang === 'en' ? anchor(a,lang) : anchor(a,lang).replace(/（(base|head)）$/,a.side === 'head' ? '（变更后）' : '（变更前）');
      const badge = (item: typeof f) => item.severity + '  ' + (item.status === 'verified' ? t('已核验','Verified') : t('待核验','Suspected'));
      let focus: number | undefined;
      let keys = full ? t('↑↓ 滚动   Home/End 首尾   Esc 返回','↑↓ Scroll   Home/End   Esc Back')
        : t('↑↓ 滚动   Space 完整报告   Esc 返回','↑↓ Scroll   Space Report   Esc Back');
      if (full) {
        text ??= [...notes, formatReport(result,elapsedMs,false,'',false,80,lang), '', t('文件清单','Files'),
          ...result.coverage.map(file => (lang === 'en' ? englishCoverage : coverageLabels)[file.status] + '  ' + file.path)];
        lines.push(...text);
      } else if (detail) {
        const check = f.guardCheck, source = (lang === 'en' ? englishAttribution : attribution)[f.attribution];
        const item = (title: string, value: string) => p.brand(title + '  ') + (value || '—');
        lines.push(p.bold(badge(f) + '  ' + f.title), '', item(t('变更','Change'), f.change),
          '', item(t('触发','Trigger'),where(f.triggerAnchor)), f.triggerAnchor.code, f.trigger,
          '', item(t('影响','Impact'),where(f.impactAnchor)), f.impactAnchor.code, f.impact,
          '', item(t('归因','Regression'),source + ' · ' + f.regression), item(t('建议','Fix'),f.recommendation),
          '', item(t('核验','Guard'),check.checked ? t('已检查','Checked') : t('未检查','Unchecked')), check.note,
          item(t('核验证据','Guard evidence'),check.evidenceIds.join(', ')), item(t('证据','Evidence'),f.evidenceIds.join(', ')),
          item(t('标识','Identity'),[f.id,f.category,f.symbolOrKey].join(' · ')));
      } else {
        lines.push(paint(formatStatus(result.status,result.exitCode,lang)), ...notes.map(line => p.accent(line)), '');
        if (f) {
          firstItem = lines.length;
          if (selected) focus = firstItem + selected*3;
          list.forEach((item,j) => {
            const title = ' ' + badge(item) + '  ' + item.title;
            lines.push(j === selected ? p.brand('▌') + p.activeRow(title) : ' ' + title,
              (j === selected ? p.brand : p.muted)('    ' + where(item.triggerAnchor)), '    ' + item.impact);
          });
        } else {
          const checked = result.coverage.filter(file => file.status === 'checked').length;
          const count = t(`已检查 ${checked} / ${result.coverage.length} 个文件`, `Checked ${checked} / ${result.coverage.length} files`);
          lines.push(center(p.bold(result.status === 'COMPLETE' ? t('未报告问题','No findings reported') : result.status)),
            center(count + '  ·  ' + formatCost(result.usage,lang)), '', reportSummary(result.summary), ...result.limitations.map(v => p.warn(v)), '',
            center(p.primary('  Esc  ') + p.activeRow(t('  返回首页  ›  ','  Back to home  ›  '))));
        }
        keys = (f ? t('↑↓ 问题   Enter 详情   ','↑↓ Move  Enter View  ') : t('↑↓ 滚动   ','↑↓ Scroll   ')) + t('Space 完整报告','Space Report') +
          (nested ? t('   Esc 返回','   Esc Back') : t('   r 重审   Esc 返回   q 退出','   r Retry   Esc Back   q Quit'));
      }
      return finish([...lines,rule(),p.brand(keys)],active(),focus);
    },
  };
}
export async function inspectReport(result: ReviewResult, label: string, lang: Language, signal: AbortSignal, nested = false, elapsedMs = 0, notes: string[] = []) {
  const stdin = process.stdin, stdout = process.stdout, screen = createScreen(stdout,true);
  const frame = resultFrame(result,label,lang,useColor(stdout),nested,elapsedMs,notes);
  if (!nested) stdout.write('\x1b[?1049h');
  try {
    const selection = await pickRaw(['report'], {stdin,stdout,signal,screen,frame});
    return selection === 1 ? 'retry' : selection === 0 ? 'menu' : 'exit';
  } finally { if (!nested) stdout.write('\x1b[?1049l\x1b[?25h'); }
}

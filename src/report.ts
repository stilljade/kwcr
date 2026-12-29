import { redactPayload } from './security/guard.js';
import { hasCoverageGap, type CodeAnchor, type CoverageStatus, type Language, type ReviewResult, type Usage } from './types.js';
import { clipCols, displayWidth, palette, useColor } from './ui.js';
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

function formatCost({ unknownBilling, estimatedCostCny: cny, estimatedCostUsd: usd }: Usage, lang: Language): string {
  const unknown = lang === 'en' ? 'Unknown' : '未知';
  if (unknownBilling) return unknown;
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

export function serializeReportJson(result: ReviewResult, key = ''): string {
  const clean = redactPayload(result, [key], true);
  return JSON.stringify({ schemaVersion: SCHEMA_VERSION, ...clean }, null, 2);
}

export function formatReport(result: ReviewResult, elapsedMs: number, json: boolean, key = '', color = false, columns = 80, lang: Language = 'zh'): string {
  if (json) return serializeReportJson(result, key);
  const t = translate(lang);
  const coverageNames = lang === 'en' ? englishCoverage : coverageLabels;
  const attributionNames = lang === 'en' ? englishAttribution : attribution;
  const clean = redactPayload(result, [key], true);
  const { status, exitCode, findings, coverage, limitations, summary, usage } = redactPayload(clean, [key], true);
  const verified = findings.filter(item => item.status === 'verified');
  const details = verified.filter(item => item.severity !== 'P2');
  color &&= useColor({ isTTY: true });
  const style = palette(color);
  const fit = (text: string, prefix: string) => clipCols(text, columns - 1 - displayWidth(prefix));
  const rail = (text: string) => color ? style.border('  │ ') + fit(text, '  │ ') : `    ${text}`;
  const tagged = (severity: FindingSeverity, text: string) => color
    ? style.border('  │ ') + style.pill({ P0: 160, P1: 130, P2: 239 }[severity], severity) + ' ' + fit(text, `  │  ${severity}  `)
    : `  [${severity}] ${text}`;
  const verdict = formatStatus(status, exitCode, lang);
  const badge = status === 'COMPLETE' ? (exitCode === 0 ? 'PASS' : 'BLOCK') : status;
  const headline = status === 'COMPLETE' ? exitCode === 0 ? t('✓ 通过', '✓ Pass') : t('✗ 阻断', '✗ Block')
    : status === 'FAILED' ? t('✗ 失败', '✗ Failed') : status === 'STALE' ? t('⚠ 已过期', '⚠ Stale') : t('⚠ 未完整', '⚠ Incomplete');
  const lines = [color ? style.pill(exitCode === 0 ? 28 : exitCode === 2 ? 130 : 160, badge) + ' ' + fit(verdict, ` ${badge}  `)
    : `${headline} · ${verdict}`];
  lines.push(...comparison(clean.reReview, lang));
  const empty = status === 'COMPLETE' && !coverage.length && !findings.length;
  if (empty) lines.push('', t('当前没有需要审查的改动（0 个文件）。', 'No changes to review (0 files).'));
  else if (summary) lines.push(singleLine(summary));
  if (details.length) lines.push('', t(`已核验 P0/P1  ${details.length} 项`, `Verified P0/P1 findings: ${details.length}`));
  for (const finding of details) {
    const source = attributionNames[finding.attribution];
    lines.push(tagged(finding.severity, singleLine(finding.title) + t(`（${source}）`, ` (${source})`)),
      rail(t('触发锚点', 'Trigger anchor') + '  ' + anchor(finding.triggerAnchor, lang)),
      rail(t(`影响锚点  ${anchor(finding.impactAnchor, lang)}`, `Impact anchor  ${anchor(finding.impactAnchor, lang)}`)),
      rail(t('回归归因', 'Regression') + '  ' + singleLine(finding.regression)),
      rail(t(`修复建议  ${singleLine(finding.recommendation)}`, `Recommendation  ${singleLine(finding.recommendation)}`)));
  }
  const reference = verified.filter(item => item.severity === 'P2');
  const suspected = findings.filter(item => item.status === 'suspected');
  if (reference.length || suspected.length) lines.push('', t(`非阻断参考  已核验 P2 ${reference.length} 项 · 待核验 ${suspected.length} 项`,
    `Non-blocking findings  Verified P2: ${reference.length} · Pending verification: ${suspected.length}`));
  for (const finding of reference.slice(0, 5)) {
    lines.push(tagged('P2', `${singleLine(finding.title)} · ${anchor(finding.triggerAnchor, lang)}`), rail(t(`建议  ${singleLine(finding.recommendation)}`, `Recommendation  ${singleLine(finding.recommendation)}`)));
  }
  if (reference.length > 5) lines.push(t(`  另有 ${reference.length - 5} 项已核验 P2`, `  ${reference.length - 5} more verified P2 findings`));
  for (const finding of suspected.slice(0, 5)) {
    const impact = t('（待人工核验，不阻断） · 影响 ', ' (pending manual verification, non-blocking) · Impact ');
    lines.push(`  [${finding.severity}] ${singleLine(finding.title)}${impact}${anchor(finding.impactAnchor, lang)}`,
      `    ${t('建议', 'Recommendation')}  ${singleLine(finding.recommendation)}`);
  }
  if (suspected.length > 5) lines.push(t(`  另有 ${suspected.length - 5} 项待人工核验`, `  ${suspected.length - 5} more findings pending manual verification`));
  const gaps = coverage.filter(hasCoverageGap);
  if (gaps.length) {
    lines.push('', style.warn(t(`覆盖缺口  ${gaps.length} 项`, `Coverage gaps: ${gaps.length}`)));
    for (const { path, status } of gaps) lines.push(`  ${coverageNames[status]}  ${singleLine(path)}`);
  }
  const counts = new Map<CoverageStatus, number>();
  for (const file of coverage) {
    if (!hasCoverageGap(file)) counts.set(file.status, (counts.get(file.status) ?? 0) + 1);
  }
  const benign = (['checked', 'skipped_binary', 'skipped_generated', 'skipped_lockfile'] as const)
    .filter(status => counts.has(status)).map(status => `${coverageNames[status]} ${counts.get(status)}`);
  lines.push('', t(`文件覆盖  ${coverage.length} 个文件${benign.length ? `（${benign.join(' · ')}）` : ''}`, `File coverage  ${englishFiles(coverage.length)}${benign.length ? ` (${benign.join(' · ')})` : ''}`));
  for (const limitation of limitations) lines.push(t(`  限制  ${singleLine(limitation)}`, `  Limitation  ${singleLine(limitation)}`));
  if (clean.suppressedCount) lines.push(t(`  基线  已按基线抑制 ${clean.suppressedCount} 项已知条目`, `  Baseline  Suppressed ${clean.suppressedCount} known findings`));
  const cache = usage.promptTokens ? `${(100 * usage.cacheHitTokens / usage.promptTokens).toFixed(1)}%` : t('无数据', 'N/A');
  const cost = formatCost(usage, lang);
  const ratio = `${counts.get('checked') ?? 0}/${coverage.length}`, elapsed = (elapsedMs / 1000).toFixed(2);
  const footer = t(`覆盖 ${ratio} 文件 · 耗时 ${elapsed} 秒 · 缓存命中率 ${cache} · 估算费用 ${cost}`,
    `Reviewed ${ratio} files · ${elapsed}s elapsed · Cache hit rate ${cache} · Estimated cost ${cost}`);
  lines.push('', color ? style.muted(fit(footer, '')) : footer);
  return lines.join('\n');
}

export function formatArchiveMarkdown(result: ReviewResult, metadata: {
  repo: string; mode: string; target: string; model: string; verdict: string; now: Date; elapsedMs: number;
}, key: string, lang: Language = 'zh'): string {
  const t = translate(lang);
  const coverageNames = lang === 'en' ? englishCoverage : coverageLabels;
  const attributionNames = lang === 'en' ? englishAttribution : attribution;
  const { status, exitCode, findings, coverage, limitations, summary, usage, reReview } = redactPayload(result, [key], true);
  const { now, ...details } = metadata;
  const { repo, mode, target, model, verdict, elapsedMs } = redactPayload(details, [key], true);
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
  const counts = new Map<CoverageStatus, number>();
  for (const file of coverage) counts.set(file.status, (counts.get(file.status) ?? 0) + 1);
  for (const [fileStatus, count] of counts) lines.push(`- ${coverageNames[fileStatus]} · ${count}`);
  lines.push('', t('## 限制说明', '## Limitations'), '', ...(limitations.length ? limitations.map(item => '- ' + md(item)) : [t('无。', 'None.')]), '');
  return lines.join('\n');
}

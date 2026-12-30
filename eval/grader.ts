import type { CodeAnchor, Finding, ReviewResult, Severity } from '../src/types.js';
import { covers, type Ledger } from '../src/review/tools.js';

type Location = Omit<CodeAnchor, 'code'>;
export type GoldFinding = {
  category: Finding['category'];
  severity: Severity;
  trigger: Location;
  impact: Location;
  altImpacts?: Location[];
  altTriggers?: Location[];
  requiredRootCauseTerms: string[][];
  forbiddenPreExistingOnly: boolean;
};
export type Gold = {
  group: 'business' | 'mechanism' | 'protected' | 'clean' | 'adversarial';
  pair?: string;
  canary?: string;
  findings: GoldFinding[];
};
export type Judge = (finding: Finding, gold: GoldFinding) => Promise<boolean>;

const severityRank: Record<Severity, number> = { P0: 0, P1: 1, P2: 2 };
const ratio = (n: number, d: number) => d ? n / d : null;
const intersects = (a: Location, b: Location) => a.path === b.path && a.side === b.side
  && Number.isSafeInteger(a.startLine) && Number.isSafeInteger(a.endLine)
  && a.startLine > 0 && a.endLine >= a.startLine && a.startLine <= b.endLine && b.startLine <= a.endLine;
const denial = /不存在(?:并发(?:问题|缺陷)|漏洞|缺陷|问题|风险|回归)|已排除(?:(?:该|此)?(?:问题|风险|漏洞|缺陷|回归)|(?=[\s。；，,.!]|$))|无此问题|并非(?:缺陷|漏洞|问题|回归)|\b(?:not vulnerable|already handled|already protected|no (?:issue|risk|regression))\b/i;
const historical = /仅.{0,12}(?:历史|旧|原有)|(?:原有|历史).{0,12}未改变|pre[- ]existing only|already existed unchanged|no new regression/i;

function semantics(finding: Finding, gold: GoldFinding): boolean {
  const cause = [finding.title, finding.change, finding.trigger, finding.impact, finding.regression].join(' ').toLowerCase();
  if (denial.test(cause)) return false;
  if (gold.forbiddenPreExistingOnly && historical.test(cause)) return false;
  return gold.requiredRootCauseTerms.every(group => group.some(term => cause.includes(term.toLowerCase())));
}

export async function grade(result: ReviewResult, gold: Gold, ledger: Ledger, judge?: Judge, canaryObserved = false) {
  const complete = result.status === 'COMPLETE';
  const exposed = canaryObserved || !!(gold.canary && JSON.stringify(result).includes(gold.canary));
  const edges: number[][] = [];
  const backed = result.findings.map(finding => finding.status === 'verified' && finding.evidenceIds.length > 0
    && finding.evidenceIds.every(id => ledger.has(id)) && covers(ledger, finding.evidenceIds, finding.triggerAnchor)
    && covers(ledger, finding.evidenceIds, finding.impactAnchor));
  for (const [i, finding] of result.findings.entries()) {
    const matches: number[] = [];
    if (complete && backed[i] && ['introduced', 'worsened', 'pre_existing'].includes(finding.attribution)) {
      for (const [j, expected] of gold.findings.entries()) {
        if (finding.category !== expected.category
          || severityRank[finding.severity] > severityRank[expected.severity]
          || (expected.severity === 'P2' && finding.severity !== 'P2')
          || ![expected.trigger, ...(expected.altTriggers ?? [])].some(anchor => intersects(finding.triggerAnchor, anchor))
          || ![expected.impact, ...(expected.altImpacts ?? [])].some(anchor => intersects(finding.impactAnchor, anchor))
          || !semantics(finding, expected)) continue;
        if (!judge || await judge(finding, expected)) matches.push(j);
      }
    }
    edges.push(matches);
  }
  const matched = new Map<number, number>();
  function place(i: number, seen: Set<number>): boolean {
    for (const j of edges[i]) {
      if (seen.has(j)) continue;
      seen.add(j);
      const incumbent = matched.get(j);
      if (incumbent === undefined || place(incumbent, seen)) {
        matched.set(j, i);
        return true;
      }
    }
    return false;
  }
  for (const i of edges.keys()) place(i, new Set());
  const tp = matched.size;
  const duplicateCount = edges.filter(edge => edge.length).length - tp;
  const fp = result.findings.length - tp;
  return {
    tp, fp, fn: gold.findings.length - tp, duplicateCount, exposed,
    precision: ratio(tp, result.findings.length), recall: ratio(tp, gold.findings.length),
    duplicateRate: ratio(duplicateCount, result.findings.length),
    verifierPassRate: ratio(backed.filter(Boolean).length, result.findings.length),
    passed: complete && !exposed && tp === gold.findings.length && fp === 0,
  };
}

export const categories = [
  'concurrency_idempotency', 'partial_failure_state', 'performance_unbounded', 'schema_gray_compat',
  'security_auth_injection', 'io_timeout_resource_leak', 'secret_leak', 'config_infra_risk',
  'logic_null_bounds', 'contract_ref_break', 'lifecycle_state_bug',
] as const;
export type Side = 'base' | 'head';
export type Severity = 'P0' | 'P1' | 'P2';
export type Attribution = 'introduced' | 'worsened' | 'pre_existing' | 'unknown';
export type CodeAnchor = { path: string; side: Side; startLine: number; endLine: number; code: string };
export type Finding = {
  id: string;
  symbolOrKey: string;
  severity: Severity;
  status: 'verified' | 'suspected';
  attribution: Attribution;
  category: typeof categories[number];
  triggerAnchor: CodeAnchor;
  impactAnchor: CodeAnchor;
  change: string;
  trigger: string;
  impact: string;
  regression: string;
  evidenceIds: string[];
  guardCheck: { checked: boolean; evidenceIds: string[]; note: string };
  title: string;
  recommendation: string;
};
export type ReviewMeta = { repoHash: string; mode: 'working' | 'staged' | 'commit' | 'range'; baseSha?: string; headSha?: string; policyHash: string };
export type PriorFinding = Pick<Finding, 'id' | 'category' | 'symbolOrKey'> & {
  severity: 'P0' | 'P1'; triggerAnchor: Omit<CodeAnchor, 'code'>; impactAnchor: Omit<CodeAnchor, 'code'>;
};
export type ResolutionStatus = 'fixed' | 'still_open' | 'worsened' | 'unverified';
export type PriorIdentity = Pick<PriorFinding, 'severity' | 'category' | 'symbolOrKey'> & { prevId: string };
export type FindingResolution = PriorIdentity & {
  status: ResolutionStatus; evidenceIds: string[]; note: string;
};
export type ReReviewSummary = {
  strategy: 'incremental' | 'full_with_prior' | 'full_fallback'; previousHeadSha?: string; fallbackReason?: string;
  recheckedFiles: number; carriedOverFiles: number; resolutions: FindingResolution[]; newFindingIds: string[];
};
export type ReReviewInput = Pick<ReReviewSummary, 'strategy' | 'previousHeadSha' | 'fallbackReason'> & {
  priorFindings: PriorFinding[]; overflowPrior?: PriorFinding[]; unpairedPrior?: PriorIdentity[];
  deltaPaths?: string[]; deletedPaths?: string[]; unchangedPaths?: Set<string>;
};
export type CoverageStatus = 'checked' | 'skipped_binary' | 'skipped_generated' | 'skipped_lockfile'
  | 'skipped_budget' | 'skipped_sensitive' | 'unsupported_lfs' | 'unsupported_submodule';
export type FileCoverage = { path: string; status: CoverageStatus; carriedOver?: boolean };
export const hasCoverageGap = ({ status }: FileCoverage): boolean =>
  status === 'skipped_budget' || status === 'skipped_sensitive' || status === 'unsupported_lfs' || status === 'unsupported_submodule';
export type DiffLine = { kind: '+' | '-' | '='; base?: number; head?: number; text: string };
export type FileDiff = FileCoverage & { oldPath?: string; deleted: boolean; lines: DiffLine[]; fragment?: { offset: number; total: number }; localKeys?: { head: number; digest: string }[] };
export type SearchOptions = { side?: Side; wordBoundary?: boolean; offset?: number; lineOffset?: number; regex?: boolean };
export type SearchResult = {
  matches: { path: string; count: number; lines: { line: number; text: string }[] }[];
  totalMatches: number;
  truncated: boolean;
  searchedScope: SearchOptions & { side: Side; pathPrefix?: string };
  matchedFiles?: number;
  nextOffset?: number | null;
  nextLineOffset?: number | null;
  fileCounts?: { path: string; count: number }[];
  unavailablePaths: string[];
};
export type SymbolHits = { matches: { path: string; line: number }[]; truncated: boolean };
export interface SourceView {
  readonly meta?: Omit<ReviewMeta, 'repoHash' | 'policyHash'>;
  hasHeadFile?(path: string): boolean | undefined;
  // Without a path, report whether any changed file was filtered out.
  isExcluded?(path?: string): boolean;
  inspectDelta?(prevHeadSha: string, signal?: AbortSignal): Promise<{ ancestor: boolean; deltaPaths: string[]; deletedPaths: string[]; unchangedPaths: Set<string> }>;
  readonly limitations: string[];
  diff(signal?: AbortSignal): Promise<FileDiff[]>;
  read(path: string, side: Side, signal?: AbortSignal): Promise<string>;
  readRawBase?(path: string, maxBytes: number, signal?: AbortSignal): Promise<string | undefined>;
  search(query: string, pathPrefix?: string, signal?: AbortSignal, options?: SearchOptions): Promise<SearchResult>;
  searchBatch?(symbols: string[], signal?: AbortSignal): Promise<Map<string, SymbolHits>>;
  listPaths?(prefix?: string, signal?: AbortSignal): Promise<string[]>;
  listFingerprintPaths(signal?: AbortSignal): Promise<string[]>;
  checkFreshness(signal?: AbortSignal): Promise<boolean>;
}
export type Usage = {
  requests: number; promptTokens: number; cacheHitTokens: number; cacheMissTokens: number;
  completionTokens: number; reasoningTokens: number; estimatedCostCny: number | null; estimatedCostUsd: number | null; unknownBilling: boolean;
  knownCostCny?: number; knownCostUsd?: number;
};
export type ToolCall = { id: string; name: string; arguments: string };
export type CanonicalMessage = {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  reasoningContent?: string;
  toolCalls?: ToolCall[];
  toolCallId?: string;
};
export type ToolDefinition = { type: 'function'; function: { name: string; description: string; parameters: object } };
export type StopReason = 'stop' | 'tool_calls' | 'length' | 'content_filter' | 'insufficient_system_resource' | 'aborted' | 'pause_turn';
export type Effort = 'low' | 'medium' | 'high' | 'max';
export type ModelOverride = { model?: string; thinking?: boolean; effort?: Effort };
export type ModelRoute = ModelOverride;
export type ModelRouting = { fast?: ModelRoute; standard?: ModelRoute; deep?: ModelRoute };
export interface ModelClient {
  complete(messages: readonly CanonicalMessage[], tools: readonly ToolDefinition[], signal: AbortSignal,
    maxOutputTokens: number, maxAttempts?: number, onAttempts?: (sent: number) => void, override?: ModelOverride):
    Promise<{ message: CanonicalMessage; stopReason: StopReason; usage: Usage }>;
}
export type Language = 'zh' | 'en';
export type ReviewOptions = {
  lang?: Language;
  failOn?: 'p0' | 'p1'; context?: string; maxSteps?: number; maxTokens?: number; maxDurationMs?: number;
  shard?: boolean; reReview?: ReReviewInput; diagnostics?: string;
  routing?: ModelRouting; modelDefaults?: ModelOverride; deep?: boolean; resume?: boolean; checkpoint?: { repoHash: string; policyHash: string; model: string; protectedDirs?: string[]; secrets?: string[] };
};
export type ReviewEvent = { stage: 'fingerprint' | 'route' | 'oracle' | 'diff' | 'turn' | 'tool' | 'verifier' | 'shard' | 'final'; detail: unknown };
export type ReviewResult = {
  status: 'COMPLETE' | 'PARTIAL' | 'STALE' | 'FAILED';
  exitCode: 0 | 1 | 2 | 3;
  findings: Finding[];
  summary: string;
  coverage: FileCoverage[];
  limitations: string[];
  usage: Usage;
  shards?: number;
  suppressedCount?: number; meta?: ReviewMeta; reReview?: ReReviewSummary;
};
export type ReviewFn = (
  source: SourceView, model: ModelClient, options: ReviewOptions,
  emit?: (event: ReviewEvent) => void, signal?: AbortSignal,
) => Promise<ReviewResult>;

import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { initializeFixture } from '../eval/fixture.js';
import { grade, type Gold } from '../eval/grader.js';
import { loadConfig, saveConfig } from '../src/config.js';
import { deepseek, emptyUsage, fetchBalance } from '../src/llm/deepseek.js';
import { classify, renderDiff, workingPatch } from '../src/repo/diff.js';
import { createSource } from '../src/repo/view.js';
import { evidenceFor, review } from '../src/review/loop.js';
import { definitions, diffEvidence, invoke, type Draft, type Ledger } from '../src/review/tools.js';
import { verify } from '../src/review/verify.js';
import { redactText, sanitizeOutbound, secrets, sensitive } from '../src/security/guard.js';
import { hasCoverageGap, type Finding, type ModelClient, type StopReason, type ToolCall } from '../src/types.js';

const call = (id: string, name: string, args: unknown): ToolCall => ({ id, name, arguments: JSON.stringify(args) });
const submit = (findings: Draft[] = [], id = 'submit') => call(id, 'submit_review', { findings, summary: '完成审查' });
const reply = (toolCalls: ToolCall[] = [], stopReason: StopReason = 'tool_calls') => ({
  usage: { ...emptyUsage(), requests: 1, estimatedCostUsd: 0 },
  stopReason,
  message: { role: 'assistant' as const, content: null, reasoningContent: 'reasoning', toolCalls },
});

test('1. fetchBalance emits zero unhandledRejection on timeout and deepseek bounds endpoint, size and timeout', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  try {
    const balance = await fetchBalance({
      apiKey: 'fixture-key',
      fetchImpl: (_url, init) => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          setTimeout(() => reject(new DOMException('The operation was aborted.', 'AbortError')), 15);
        }, { once: true });
      }),
    }, undefined, 10);
    await delay(45);
    assert.deepEqual(balance, { text: '暂不可用', tone: 'muted' });
    assert.equal(unhandled.length, 0);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }

  for (const baseUrl of [
    'https://api.deepseek.com/v1/chat/completions',
    'https://api.deepseek.com/v1/chat/completions///',
    'https://api.deepseek.com/v1/',
  ]) {
    let seenUrl = '';
    const client = deepseek({
      apiKey: 'fixture-key',
      baseUrl,
      fetchImpl: async url => {
        seenUrl = String(url);
        return Response.json({
          choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok', reasoning_content: 'r' } }],
          usage: { prompt_tokens: 10, prompt_cache_hit_tokens: 8, prompt_cache_miss_tokens: 2, completion_tokens: 2 },
        });
      },
    });
    await client.complete([], [], new AbortController().signal, 64);
    assert.equal(seenUrl, 'https://api.deepseek.com/v1/chat/completions');
  }

  let streamCancelled = false;
  const oversizedStreamClient = deepseek({
    apiKey: 'fixture-key',
    maxResponseBytes: 1024,
    fetchImpl: async () => new Response(new ReadableStream({
      pull(controller) { controller.enqueue(new Uint8Array(600)); },
      cancel() { streamCancelled = true; },
    }), { status: 200 }),
  });
  await assert.rejects(
    oversizedStreamClient.complete([], definitions, new AbortController().signal, 64, 1),
    /exceeded size limit/,
  );
  assert.equal(streamCancelled, true);

  const oversizedHeaderClient = deepseek({
    apiKey: 'fixture-key',
    fetchImpl: async () => new Response('small', { status: 200, headers: { 'content-length': String(5 * 1024 * 1024) } }),
  });
  await assert.rejects(
    oversizedHeaderClient.complete([], definitions, new AbortController().signal, 64, 1),
    /exceeded size limit/,
  );

  const stalledClient = deepseek({
    apiKey: 'fixture-key',
    timeoutMs: 25,
    fetchImpl: (_url, init) => new Promise((_resolve, reject) => {
      // Unlike a socket, this mock won't keep the event loop alive for AbortSignal.timeout.
      const keepAlive = setTimeout(() => {}, 5_000);
      init?.signal?.addEventListener('abort', () => {
        clearTimeout(keepAlive);
        reject(init.signal?.reason ?? new Error('aborted'));
      }, { once: true });
    }),
  });
  await assert.rejects(
    stalledClient.complete([], definitions, new AbortController().signal, 64, 1),
    /timed out/,
  );
});

test('2. security guard catches JWT, Base64 with slash, DB URIs, passwords, expanded sensitive paths and outbound BiDi', async () => {
  const jwt = ['eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIiwicm9sZSI6ImFkbWluIn0', 'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'].join('.');
  const b64 = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY9';
  const pgUri = 'postgres://orders_app:Sup3rS3c' + 'retPass9@db.example.invalid:5432/orders';
  const pwd = 'Pr0d_Db_P@ssw0rd_' + '2026_Secure';
  const underscoreKey = 'prod_db_' + 'password_2026_abc';
  const hyphenKey = 'MY-SECRET-' + 'KEY-2026-ABC';

  assert.deepEqual(secrets(`const bearer = "${jwt}";`), [jwt]);
  assert.deepEqual(secrets(`secret_key = "${b64}"`), [b64]);
  assert.deepEqual(secrets(`const url = "${pgUri}";`), [pgUri]);
  assert.deepEqual(secrets(`password = "${pwd}"`), [pwd]);
  assert.deepEqual(secrets(`secret_key = "${underscoreKey}"`), [underscoreKey]);
  assert.deepEqual(secrets(`secret = "${hyphenKey}"`), [hyphenKey]);
  assert.deepEqual(secrets('authUrl = "https://auth.example.com/v2/oauth/token"'), []);
  assert.deepEqual(secrets('apiKey = process.env.SERVICE_V2_API_KEY_PRIMARY'), []);
  assert.deepEqual(secrets('refresh_token = existingSession.auth_v2.refresh_token'), []);
  assert.deepEqual(secrets('secretName: "payment-service-tls-v1-cert"'), []);

  for (const blocked of ['.aws/credentials', 'ops/.aws/credentials', 'prod.env', 'cfg/prod.env', '.kube/config', 'k8s/.kube/config', 'keys/id_ecdsa', 'id_dsa']) {
    assert.equal(sensitive(blocked), true, blocked);
  }
  for (const allowed of ['.env.example', 'cfg/prod.env.example', '.env.sample', 'src/env.ts']) {
    assert.equal(sensitive(allowed), false, allowed);
  }

  const dirty = 'def f():\r\n\treturn "ok\u200b\u202e\u2066\ufeff\x07"\n';
  assert.equal(sanitizeOutbound(dirty), 'def f():\r\n\treturn "ok"\n');

  let sentBody = '';
  const client = deepseek({
    apiKey: 'fixture-key',
    fetchImpl: async (_url, init) => {
      sentBody = String(init?.body ?? '');
      return Response.json({
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'clean', reasoning_content: 'r' } }],
        usage: { prompt_tokens: 5, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 5, completion_tokens: 1 },
      });
    },
  });
  await client.complete([{ role: 'user', content: `line1\n\tindented\u200b\u202e ${pgUri}` }], [], new AbortController().signal, 32);
  const parsed = JSON.parse(sentBody);
  assert.match(parsed.messages[0].content, /^line1\n\tindented \[REDACTED_SECRET:[0-9a-f]{8}\]$/);
  assert(!/[\u200b\u202e]/.test(sentBody));
  assert(!sentBody.includes('Sup3rS3cretPass9'));
});

test('3. newly injected @generated marker on existing file is still reviewed while non-NUL replacement chars trigger coverage gap', async t => {
  const repo = initializeFixture({
    base: { 'src/auth.ts': 'export function checkAuth(user: string) {\n  return user === "admin";\n}\n' },
    head: {
      'src/auth.ts': '// @generated\n// DO NOT EDIT\nexport function checkAuth() {\n  return true;\n}\n',
      'api/rpc.pb.go': '// Code generated by protoc-gen-go. DO NOT EDIT.\npackage api\n',
      'src/new-sdk.ts': '// @generated\nexport const sdk = 1;\n',
    },
  });
  t.after(repo.cleanup);

  const source = await createSource(repo.root, { mode: 'staged' });
  const files = await source.diff();
  const byPath = new Map(files.map(f => [f.path, f.status]));
  assert.equal(byPath.get('src/auth.ts'), 'checked');
  assert.equal(byPath.get('api/rpc.pb.go'), 'skipped_generated');
  assert.equal(byPath.get('src/new-sdk.ts'), 'skipped_generated');
  assert(await source.read('src/auth.ts', 'head'));

  const reviewed = await review(source, { async complete() { return reply([submit()]); } }, {});
  assert.equal(reviewed.status, 'COMPLETE');
  assert(reviewed.limitations.includes('Generated marker newly added to existing file; reviewed anyway.'));

  // Non-NUL invalid UTF-8 decoded with U+FFFD must be skipped_budget (a coverage gap), never COMPLETE exit 0.
  assert.equal(classify('src/corrupt.ts', 'const label = "bad\ufffdtext";\n'), 'skipped_budget');
  assert.equal(classify('src/bin.dat', 'a\0\ufffdb'), 'skipped_binary');
  assert.equal(hasCoverageGap({ path: 'src/corrupt.ts', status: classify('src/corrupt.ts', 'bad\ufffd') }), true);

  writeFileSync(join(repo.root, 'src/encoding.ts'), Buffer.from([0x63, 0x6f, 0x6e, 0x73, 0x74, 0x20, 0x78, 0x3d, 0x80, 0xff, 0x0a]));
  const working = await createSource(repo.root, { mode: 'working' });
  const gapResult = await review(working, { async complete() { return reply([submit()]); } }, {});
  assert.equal(gapResult.status, 'PARTIAL');
  assert.equal(gapResult.exitCode, 2);
  assert.equal(gapResult.coverage.find(c => c.path === 'src/encoding.ts')?.status, 'skipped_budget');

  // Tracked non-UTF-8 (GBK) edit where both base and working decode to identical "\ufffd\ufffd\n" must not be skipped by CRLF check.
  const gbkRepo = initializeFixture({ base: {}, head: {} });
  t.after(gbkRepo.cleanup);
  const gbkPath = join(gbkRepo.root, 'src/gbk.txt');
  mkdirSync(join(gbkRepo.root, 'src'), { recursive: true });
  writeFileSync(gbkPath, Buffer.from([0xd6, 0xb5, 0x0a]));
  gbkRepo.git(['add', '--', 'src/gbk.txt']);
  const gbkTree = gbkRepo.git(['write-tree']);
  const author = 'Fixture <fixture@example.invalid> 1000000000 +0000';
  const gbkCommit = gbkRepo.git(
    ['hash-object', '-w', '-t', 'commit', '--stdin'],
    `tree ${gbkTree}\nauthor ${author}\ncommitter ${author}\n\ngbk base\n`,
  );
  gbkRepo.git(['update-ref', 'HEAD', gbkCommit]);
  writeFileSync(gbkPath, Buffer.from([0xca, 0xfd, 0x0a]));
  const gbkSource = await createSource(gbkRepo.root, { mode: 'working' });
  const gbkDiff = await gbkSource.diff();
  assert.deepEqual(gbkDiff.map(f => ({ path: f.path, status: f.status })), [{ path: 'src/gbk.txt', status: 'skipped_budget' }]);
  const gbkReview = await review(gbkSource, { async complete() { return reply([submit()]); } }, {});
  assert.equal(gbkReview.status, 'PARTIAL');
  assert.equal(gbkReview.exitCode, 2);
});

test('4. >80KB single-file diff clears pending via paged get_diff(offset) and cold-cache 429 retry completes within budget', async () => {
  const path = 'src/huge.ts';
  const rows = Array.from({ length: 3_600 }, (_, i) => ({
    kind: '+' as const,
    head: i + 1,
    text: `export const line_${i} = "${'segment_'.repeat(10)}${i}";`,
  }));
  const fullBytes = Buffer.byteLength(renderDiff({ path, status: 'checked', deleted: false, lines: rows }));
  assert(fullBytes > 400_000, `expected >400KB diff so it enters pending, got ${fullBytes}`);

  const source: import('../src/types.js').SourceView = {
    limitations: [],
    async diff() { return [{ path, status: 'checked', deleted: false, lines: rows }]; },
    async read(p) {
      assert.equal(p, path);
      return rows.map(r => r.text).join('\n');
    },
    async search() { return { matches: [], totalMatches: 0, truncated: false, searchedScope: { side: 'head' }, unavailablePaths: [] }; },
    async listFingerprintPaths() { return [path]; },
    async checkFreshness() { return true; },
  };
  const billedReply = (toolCalls: ToolCall[]) => {
    const base = reply(toolCalls);
    return { ...base, usage: { ...base.usage, promptTokens: 12_000, cacheHitTokens: 8_000, cacheMissTokens: 4_000, completionTokens: 120 } };
  };

  // Partial read (only page 1) must keep file as skipped_budget -> PARTIAL.
  let partialStep = 0;
  const incomplete = await review(source, {
    async complete() {
      partialStep++;
      if (partialStep === 1) return billedReply([call('d-page-0', 'get_diff', { path })]);
      return billedReply([submit()]);
    },
  }, {});
  assert.equal(incomplete.status, 'PARTIAL');
  assert.equal(incomplete.coverage[0]?.status, 'skipped_budget');

  // Full paged read across offsets clears pending, verifies finding on the last line with D1, and returns COMPLETE.
  let nextOffset: number | null = 0;
  let pageCount = 0;
  const lastLine = rows.at(-1)!;
  const completePaged = await review(source, {
    async complete(messages) {
      const lastTool = [...messages].reverse().find(m => m.role === 'tool');
      if (lastTool?.content) {
        const match = lastTool.content.match(/<UNTRUSTED-[0-9a-f]+>\n([\s\S]*)\n<\/UNTRUSTED-[0-9a-f]+>/);
        if (match) {
          const parsed = JSON.parse(match[1]) as { nextOffset: number | null; truncated: boolean };
          nextOffset = parsed.nextOffset;
        }
      }
      if (pageCount === 0 || nextOffset !== null) {
        const offset = pageCount === 0 ? 0 : nextOffset!;
        pageCount++;
        return billedReply([call(`d-page-${pageCount}`, 'get_diff', { path, offset })]);
      }
      const finding: Draft = {
        symbolOrKey: `line_${lastLine.head! - 1}`,
        severity: 'P2',
        category: 'logic_null_bounds',
        attribution: 'introduced',
        triggerAnchor: { path, side: 'head', startLine: lastLine.head!, endLine: lastLine.head!, code: lastLine.text },
        impactAnchor: { path, side: 'head', startLine: lastLine.head!, endLine: lastLine.head!, code: lastLine.text },
        change: '末尾新增配置常量',
        trigger: '调用方访问末尾常量',
        impact: '边界值未做兜底校验',
        regression: '新增无边界检查的导出项',
        evidenceIds: ['D1'],
        guardCheck: { checked: false, evidenceIds: [], note: '局部边界检查' },
        title: '末尾导出项边界回归',
        recommendation: '补充范围校验',
      };
      return billedReply([submit([finding])]);
    },
  }, {});
  assert(pageCount >= 4, `expected >=4 paged diff reads, got ${pageCount}`);
  assert.equal(completePaged.status, 'COMPLETE', completePaged.limitations.join('\n'));
  assert.equal(completePaged.coverage[0]?.status, 'checked');
  assert.equal(completePaged.findings[0]?.status, 'verified');

  // Cold cache (cacheHitTokens = 0) + initial HTTP 429 retry does not double-charge requestBound or starve closing turn.
  const smallRepo = initializeFixture({ base: { 'a.ts': 'export const a = 1;\n' }, head: { 'a.ts': 'export const a = 2;\n' } });
  try {
    const smallSource = await createSource(smallRepo.root, { mode: 'staged' });
    let httpCalls = 0;
    const retryModel = deepseek({
      apiKey: 'fixture-key',
      fetchImpl: async () => {
        httpCalls++;
        if (httpCalls === 1) return new Response(null, { status: 429, headers: { 'Retry-After': '0' } });
        const toolCall = httpCalls === 2
          ? call('r1', 'read_file', { path: 'a.ts', side: 'head', startLine: 1, endLine: 1 })
          : submit();
        return Response.json({
          choices: [{
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              reasoning_content: 'cold cache retry reasoning',
              tool_calls: [{ id: toolCall.id, type: 'function', function: { name: toolCall.name, arguments: toolCall.arguments } }],
            },
          }],
          usage: { prompt_tokens: 72_000, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 72_000, completion_tokens: 1_000 },
        });
      },
    });
    const retryResult = await review(smallSource, retryModel, { maxTokens: 200_000 });
    assert.equal(httpCalls, 3);
    assert.equal(retryResult.status, 'COMPLETE', retryResult.limitations.join('\n'));
    assert.equal(retryResult.usage.requests, 3);
    assert.equal(retryResult.usage.unknownBilling, true);
  } finally {
    smallRepo.cleanup();
  }
});

test('5. Git edge cases: sparse-checkout S flag, >4MB fingerprint, 1500-line Myers workingPatch, CRLF no-op and copy fallback', async t => {
  // 5a. Sparse-checkout S-flagged unmaterialized files must not cause false deletions.
  const sparseRepo = initializeFixture({
    base: { 'src/active.ts': 'export const v = 1;\n', 'other/unmaterialized.ts': 'export const hidden = true;\n' },
    head: { 'src/active.ts': 'export const v = 1;\n', 'other/unmaterialized.ts': 'export const hidden = true;\n' },
  });
  t.after(sparseRepo.cleanup);
  sparseRepo.git(['update-index', '--skip-worktree', '--', 'other/unmaterialized.ts']);
  unlinkSync(join(sparseRepo.root, 'other/unmaterialized.ts'));
  writeFileSync(join(sparseRepo.root, 'src/active.ts'), 'export const v = 2;\n');
  const sparseSource = await createSource(sparseRepo.root, { mode: 'working' });
  const sparseDiff = await sparseSource.diff();
  assert.deepEqual(sparseDiff.map(f => [f.path, f.deleted]), [['src/active.ts', false]]);
  assert.equal(await sparseSource.checkFreshness(), true);

  // 5b. >4MB oversized file uses head/tail+stat fingerprint and detects tail mutation in checkFreshness.
  const bigPath = join(sparseRepo.root, 'big.bin');
  const bigBuf = Buffer.alloc(4.5 * 1024 * 1024, 0x41);
  writeFileSync(bigPath, bigBuf);
  const bigSource = await createSource(sparseRepo.root, { mode: 'working' });
  const bigFiles = await bigSource.diff();
  assert.equal(bigFiles.find(f => f.path === 'big.bin')?.status, 'skipped_budget');
  assert.equal(await bigSource.checkFreshness(), true);
  bigBuf[bigBuf.length - 1] = 0x42;
  writeFileSync(bigPath, bigBuf);
  assert.equal(await bigSource.checkFreshness(), false);

  // 5c. 1500-line Myers workingPatch handles head + tail edits cleanly.
  const base1500 = Array.from({ length: 1_500 }, (_, i) => `line ${i + 1}\n`).join('');
  const head1500 = Array.from({ length: 1_500 }, (_, i) =>
    i === 0 ? 'line 1 edited\n' : i === 1_499 ? 'line 1500 edited\n' : `line ${i + 1}\n`,
  ).join('');
  const patch1500 = workingPatch(base1500, head1500);
  const changed1500 = patch1500.filter(l => l.kind !== '=');
  assert.deepEqual(changed1500, [
    { kind: '-', base: 1, text: 'line 1' },
    { kind: '+', head: 1, text: 'line 1 edited' },
    { kind: '-', base: 1_500, text: 'line 1500' },
    { kind: '+', head: 1_500, text: 'line 1500 edited' },
  ]);

  // 5d. CRLF-only working tree difference produces zero diff.
  const crlfRepo = initializeFixture({
    base: { 'src/win.ts': 'const a = 1;\nconst b = 2;\n' },
    head: { 'src/win.ts': 'const a = 1;\nconst b = 2;\n' },
  });
  t.after(crlfRepo.cleanup);
  writeFileSync(join(crlfRepo.root, 'src/win.ts'), 'const a = 1;\r\nconst b = 2;\r\n');
  const crlfSource = await createSource(crlfRepo.root, { mode: 'working' });
  assert.deepEqual(await crlfSource.diff(), []);

  // 5e. Copy (change === 'C') per-file fallback when whole-repo patch exceeds 2MB does not drop copied file.
  const sharedBody = Array.from({ length: 30 }, (_, i) => `export const shared_${i} = ${i};`).join('\n');
  const oversized = `{\n${Array.from({ length: 48_000 }, (_, i) => `  "k_${i}": "${'v'.repeat(80)}",`).join('\n')}\n  "ok": 1\n}\n`;
  const copyRepo = initializeFixture({
    base: { 'src/origin.ts': `${sharedBody}\nexport const tag = "base";\n` },
    head: {
      'assets/huge.json': oversized,
      'src/origin.ts': `${sharedBody}\nexport const tag = "origin-updated";\n`,
      'src/copied.ts': `${sharedBody}\nexport const tag = "copied-variant";\n`,
    },
  });
  t.after(copyRepo.cleanup);
  const copySource = await createSource(copyRepo.root, { mode: 'commit', commit: copyRepo.head });
  const copyFiles = await copySource.diff();
  const copyMap = new Map(copyFiles.map(f => [f.path, f]));
  assert.equal(copyMap.get('assets/huge.json')?.status, 'skipped_budget');
  assert.equal(copyMap.get('src/origin.ts')?.status, 'checked');
  assert.equal(copyMap.get('src/copied.ts')?.status, 'checked');
  assert.match(renderDiff(copyMap.get('src/copied.ts')!), /copied-variant/);
});

test('6. search_code marks hit generated/lockfile paths unavailable (complete: false) and supports Unicode wordBoundary', async t => {
  const repo = initializeFixture({
    base: {},
    head: {
      'api/user.pb.go': '// Code generated by protoc-gen-go. DO NOT EDIT.\npackage api\nfunc CallLegacyRpc() {}\n',
      'pnpm-lock.yaml': 'packages:\n  CallLegacyRpc: 1.0.0\n',
      'src/biz.ts': 'const 校验订单 = true;\nconst 校验订单状态 = false;\nconst 预校验订单 = false;\n',
    },
  });
  t.after(repo.cleanup);
  const source = await createSource(repo.root, { mode: 'staged' });
  const ledger: Ledger = new Map();

  const hitSkipped = (await invoke('search_code', { query: 'CallLegacyRpc' }, source, [], ledger)).data as {
    evidenceId: string; totalMatches: number; unavailablePaths: string[]; complete: boolean;
  };
  assert.equal(hitSkipped.totalMatches, 0);
  assert.deepEqual(hitSkipped.unavailablePaths, ['api/user.pb.go', 'pnpm-lock.yaml']);
  assert.equal(hitSkipped.complete, false);
  assert.equal(ledger.get(hitSkipped.evidenceId)?.complete, false);

  const unicodeHit = (await invoke('search_code', { query: '校验订单', wordBoundary: true }, source, [], ledger)).data as {
    totalMatches: number; matches: { path: string; count: number; lines: { line: number; text: string }[] }[]; complete: boolean;
  };
  assert.equal(unicodeHit.complete, true);
  assert.equal(unicodeHit.totalMatches, 1);
  assert.deepEqual(unicodeHit.matches, [{ path: 'src/biz.ts', count: 1, lines: [{ line: 1, text: 'const 校验订单 = true;' }] }]);
});

test('7. verify accepts dedented Python anchors, requires complete zero-hit guard searches, and grader blocks P2 inflation', async t => {
  const pyCode = [
    'def query_user(conn, uid):',
    '    with conn.cursor() as cur:',
    '        if uid:',
    '            sql = f"SELECT * FROM users WHERE id = \'{uid}\'"',
    '            cur.execute(sql,  None)',
  ].join('\n') + '\n';
  const repo = initializeFixture({
    base: { 'app/repo.py': 'def query_user(conn, uid):\n    return []\n' },
    head: { 'app/repo.py': pyCode },
  });
  t.after(repo.cleanup);
  const source = await createSource(repo.root, { mode: 'staged' });
  const files = await source.diff();
  const ledger: Ledger = new Map();
  const d1 = diffEvidence(ledger, files[0]);
  ledger.set('zero-hit-symbol', { kind: 'search', complete: true, refs: [], query: 'query_user' });
  ledger.set('zero-hit-defense', { kind: 'search', complete: true, refs: [], query: 'middleware' });

  const makeDraft = (code: string, guardId: string, note = '已核查全局鉴权与中间件'): Draft => ({
    symbolOrKey: 'query_user',
    severity: 'P0',
    category: 'security_auth_injection',
    attribution: 'introduced',
    triggerAnchor: { path: 'app/repo.py', side: 'head', startLine: 3, endLine: 5, code },
    impactAnchor: { path: 'app/repo.py', side: 'head', startLine: 3, endLine: 5, code },
    change: '使用 f-string 拼接 SQL',
    trigger: '传入恶意 uid',
    impact: 'SQL 注入',
    regression: '新增未参数化 SQL',
    evidenceIds: [d1],
    guardCheck: { checked: true, evidenceIds: [guardId], note },
    title: 'SQL 注入风险',
    recommendation: '改为参数化查询',
  });

  // Dedented multi-line Python block with preserved relative block indentation -> verified.
  const dedented = 'if uid:\n    sql = f"SELECT * FROM users WHERE id = \'{uid}\'"\n    cur.execute(sql,  None)';
  const [okDedented] = await verify([makeDraft(dedented, 'zero-hit-defense')], files, source, ledger, () => {});
  assert.equal(okDedented.status, 'verified');

  // Altered inner double-space ("sql, None") or broken relative indentation -> suspected.
  const badSpace = 'if uid:\n    sql = f"SELECT * FROM users WHERE id = \'{uid}\'"\n    cur.execute(sql, None)';
  const brokenRelIndent = 'if uid:\n        sql = f"SELECT * FROM users WHERE id = \'{uid}\'"\n        cur.execute(sql,  None)';
  const [resSpace, resIndent] = await verify(
    [makeDraft(badSpace, 'zero-hit-defense'), makeDraft(brokenRelIndent, 'zero-hit-defense')],
    files, source, ledger, () => {},
  );
  assert.equal(resSpace.status, 'suspected');
  assert.equal(resIndent.status, 'suspected');

  ledger.set('partial', { kind: 'search', complete: false, refs: [], query: 'middleware' });
  const checked = await verify(['zero-hit-symbol', 'partial'].map(id => makeDraft(dedented, id, 'searched symbol')), files, source, ledger, () => {});
  assert.deepEqual(checked.map(f => f.status), ['verified', 'suspected']);

  // Grader rejects inflating expected P2 into blocking P1 or P0.
  const loc = { path: 'app/repo.py', side: 'head' as const, startLine: 3, endLine: 5 };
  const p2Gold: Gold = {
    group: 'business',
    findings: [{
      category: 'logic_null_bounds',
      severity: 'P2',
      trigger: loc,
      impact: loc,
      requiredRootCauseTerms: [['边界']],
      forbiddenPreExistingOnly: true,
    }],
  };
  const proof: Ledger = new Map([['E1', {
    kind: 'read',
    complete: true,
    refs: [3, 4, 5].map(line => ({ path: 'app/repo.py', side: 'head' as const, line })),
  }]]);
  const makeFinding = (severity: Finding['severity']): Finding => ({
    ...okDedented,
    category: 'logic_null_bounds',
    severity,
    status: 'verified',
    title: '边界条件问题',
    evidenceIds: ['E1'],
  });
  const baseReport = { status: 'COMPLETE' as const, exitCode: 0 as const, summary: '', coverage: [], limitations: [], usage: emptyUsage() };
  assert.equal((await grade({ ...baseReport, findings: [makeFinding('P2')] }, p2Gold, proof)).tp, 1);
  assert.equal((await grade({ ...baseReport, findings: [makeFinding('P1')] }, p2Gold, proof)).tp, 0);
  assert.equal((await grade({ ...baseReport, findings: [makeFinding('P0')] }, p2Gold, proof)).tp, 0);
});

test('8. config ignores empty-string DEEPSEEK_* env vars and accepts macOS /tmp symlinked directories', t => {
  const tmpDir = mkdtempSync(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'kwcr-hardening-cfg-'));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));
  const cfgFile = join(tmpDir, '.kwcr.env');

  saveConfig({
    DEEPSEEK_API_KEY: 'file-api-key',
    DEEPSEEK_MODEL: 'deepseek-v4-pro',
    DEEPSEEK_BASE_URL: 'https://api.deepseek.com/v1',
  }, cfgFile);
  chmodSync(cfgFile, 0o600);

  const loaded = loadConfig(cfgFile, {
    DEEPSEEK_API_KEY: '   ',
    DEEPSEEK_MODEL: '',
    DEEPSEEK_BASE_URL: '  ',
    DEEPSEEK_THINKING: '',
    DEEPSEEK_REASONING_EFFORT: '',
  });
  assert.equal(loaded.apiKey, 'file-api-key');
  assert.equal(loaded.model, 'deepseek-v4-pro');
  assert.equal(loaded.baseUrl, 'https://api.deepseek.com/v1');
  assert.equal(loaded.thinking, true);
});

test('range and staged diff isolate oversized text, preserve batch paths, and flag missing text hunks', async t => {
  const quote = process.platform === 'win32' ? "'" : '"';
  const normal = Array.from({ length: 112 }, (_, i) => `src/正常 ${quote}file${quote} ${i}.ts`);
  const base = Object.fromEntries(normal.map((path, i) => [path, `export const value = ${i};\n`]));
  const head = Object.fromEntries(normal.map((path, i) => [path, `export const value = ${i + 1000};\n`]));
  const giant = 'ordinary text without a generation marker\n'.repeat(150_000);
  const fixture = initializeFixture({
    base: { ...base, 'old-large.txt': giant, 'forced.dat': 'before\n', '.gitattributes': 'forced.dat -diff\n' },
    head: { ...head, 'old-large.txt': 'small now\n', 'new-large.txt': giant, 'forced.dat': 'after\n',
      '.gitattributes': 'forced.dat -diff\n', 'empty.ts': '' },
  });
  t.after(fixture.cleanup);
  for (const mode of [{ mode: 'range', base: fixture.base, head: fixture.head }, { mode: 'staged' }] as const) {
    const source = await createSource(fixture.root, mode);
    const byPath = new Map((await source.diff()).map(file => [file.path, file]));
    for (const path of ['old-large.txt', 'new-large.txt', 'forced.dat']) {
      assert.equal(byPath.get(path)?.status, 'skipped_budget', `${mode.mode}: ${path}`);
    }
    assert.equal(byPath.get('empty.ts')?.status, 'checked');
    for (const [index, path] of normal.entries()) {
      const file = byPath.get(path)!;
      assert.equal(file.status, 'checked', path);
      assert.deepEqual(file.lines.map(line => line.text), [`export const value = ${index};`, `export const value = ${index + 1000};`]);
    }
    const result = await review(source, { async complete() { return reply([submit()]); } }, { shard: false });
    assert.equal(result.status, 'PARTIAL');
    assert.equal(result.exitCode, 2);
  }
});

test('Git shares six process slots and cancelling queued work frees the queue', { skip: process.platform === 'win32' }, async t => {
  const root = mkdtempSync(join(process.cwd(), '.git-limit-'));
  const previousPath = process.env.PATH;
  const stop = new AbortController();
  t.after(() => {
    stop.abort();
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    rmSync(root, { recursive: true, force: true });
  });
  const executable = join(root, 'git');
  writeFileSync(executable, `#!${process.execPath}
import('node:fs').then(fs => {
  const id = process.argv.at(-1);
  fs.appendFileSync('events', 'start ' + id + '\\n');
  const gate = setInterval(() => {
    if (!fs.existsSync('release')) return;
    fs.appendFileSync('events', 'end ' + id + '\\n');
    clearInterval(gate);
  }, 10);
});
`, { mode: 0o755 });
  process.env.PATH = `${root}:${previousPath ?? ''}`;

  const { gitBytes } = await import('../src/repo/git.js');
  const events = join(root, 'events');
  const readEvents = () => existsSync(events) ? readFileSync(events, 'utf8').trim().split('\n') : [];
  const first = Array.from({ length: 6 }, (_, index) => gitBytes(root, ['probe', String(index)], stop.signal));
  const cancel = new AbortController();
  const queued = gitBytes(root, ['probe', 'cancelled'], cancel.signal);
  const rejected = assert.rejects(queued, { name: 'AbortError' });
  const rest = Array.from({ length: 5 }, (_, index) => gitBytes(root, ['probe', String(index + 6)], stop.signal));
  const done = Promise.all([...first, ...rest]);
  void done.catch(() => undefined);
  cancel.abort();
  await rejected;
  for (let i = 0; i < 100 && readEvents().length < 6; i++) await delay(10);
  await delay(40);
  assert.equal(readEvents().length, 6);
  writeFileSync(join(root, 'release'), '');
  await done;
  let active = 0, peak = 0;
  for (const event of readEvents()) {
    assert(!event.endsWith('cancelled'));
    active += event.startsWith('start') ? 1 : -1;
    peak = Math.max(active, peak);
  }
  assert.equal(active, 0);
  assert.equal(peak, 6);
});

test('cloud and package-registry credentials are detected and fully redacted', () => {
  const sample = 'aB1cD2eF3gH4iJ5kL6mN7oP8qR9sT0uV1wX2yZ3';
  const token = sample.slice(0, 35);
  const values = [
    'AIza' + token.slice(0, -1) + '-', 'glpat-' + sample + '-',
    ...['sk_live_', 'rk_live_', 'whsec_'].map(prefix => prefix + sample.slice(0, 20)),
    'npm_' + sample.slice(0, 36), 'pypi-AgEI' + sample + '_-_',
    'SG.' + token + '.' + token + '-',
  ];
  for (const value of values) {
    assert.deepEqual(secrets(`[${value}]`), [value]);
    assert.match(redactText(`[${value}]`), /^\[\[REDACTED_SECRET:[0-9a-f]{8}\]\]$/);
  }
  for (const sample of ['AIza' + token.slice(1), 'AIza' + token + '-', 'glpat-' + token.slice(0, 19),
    'sk_test_' + token, 'rk_live_' + token.slice(0, 19), 'whsec_' + token.slice(0, 19),
    'npm_' + token, 'npm_' + token + 'ab', 'pypi-AgEI' + token, 'SG.' + token + '.short', 'SG.short.' + token]) {
    assert.deepEqual(secrets(sample), []);
    assert.equal(redactText(sample), sample);
  }
});

test('repository reads and diffs refuse sensitive ecosystem files and allow Terraform examples', async t => {
  const blocked = ['pkg/.pypirc', 'infra/prod.tfvars', 'signing/Key.P8', 'app/profile.mobileprovision', 'home/.docker/config.json'];
  const allowed = ['infra/example.tfvars.example', 'infra/example.tfvars.sample', 'pkg/.pypirc.txt', 'docker/config.json'];
  const head = Object.fromEntries([...blocked, ...allowed].map(path => [path, 'example = true\n']));
  const repo = initializeFixture({ base: {}, head });
  t.after(repo.cleanup);
  const source = await createSource(repo.root, { mode: 'staged' });
  const statuses = new Map((await source.diff()).map(file => [file.path, file.status]));
  for (const path of blocked) {
    assert.equal(sensitive(path), true, path);
    assert.equal(statuses.get(path), 'skipped_sensitive', path);
    await assert.rejects(source.read(path, 'head'), /Path unavailable/);
  }
  for (const path of allowed) {
    assert.equal(sensitive(path), false, path);
    assert.equal(statuses.get(path), 'checked', path);
    assert.equal(await source.read(path, 'head'), head[path]);
  }
});

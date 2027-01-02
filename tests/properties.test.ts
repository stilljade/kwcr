import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stripVTControlCharacters } from 'node:util';
import * as fc from 'fast-check';
import { globToRegExp } from '../src/policy.js';
import { linesOf, workingPatch } from '../src/repo/diff.js';
import { redactFeedback, redactPayload, redactText, sanitizeOutput } from '../src/security/guard.js';
import { displayWidth, wrapCols } from '../src/ui.js';
import { deduplicate, fingerprintId } from '../src/review/verify.js';
import type { CodeAnchor, DiffLine, Finding } from '../src/types.js';

const paths = ['a.ts', 'b.ts', 'dir/c.ts'] as const;
const categories = ['logic_null_bounds', 'concurrency_idempotency', 'secret_leak', 'security_auth_injection', 'contract_ref_break'] as const;
const codeArb = fc.constantFrom('alpha', 'beta', '  gamma', 'hardcoded secret leaked', 'hardcoded secret exposed');

const anchorArb: fc.Arbitrary<CodeAnchor> = fc.record({
  path: fc.constantFrom(...paths),
  side: fc.constantFrom('head', 'base'),
  startLine: fc.integer({ min: 1, max: 30 }),
  span: fc.integer({ min: 0, max: 2 }),
  code: codeArb,
}).map(({ span, ...anchor }) => ({ ...anchor, endLine: Math.min(30, anchor.startLine + span) }));

const findingArb: fc.Arbitrary<Finding> = fc.record({
  symbolOrKey: fc.constantFrom('alpha', 'beta', 'lookup x', 'gamma'),
  severity: fc.constantFrom('P0', 'P1', 'P2'),
  status: fc.constantFrom('verified', 'suspected'),
  category: fc.constantFrom(...categories),
  attribution: fc.constantFrom('introduced', 'pre_existing', 'worsened'),
  triggerAnchor: anchorArb,
  impactAnchor: anchorArb,
  title: fc.constantFrom('bounds', 'hardcoded secret exposed', 'other'),
  change: fc.constantFrom('change', 'hardcoded secret'),
  trigger: fc.constantFrom('trigger', 'exposure'),
  impact: fc.constantFrom('impact', 'leak'),
  regression: fc.constantFrom('regression', 'new exposure'),
  recommendation: fc.constantFrom('guard', 'remove secret'),
}).map(draft => {
  const finding: Finding = {
    ...draft, id: '',
    evidenceIds: ['S1-D1'], guardCheck: { checked: false, evidenceIds: [], note: '' },
  };
  return { ...finding, id: fingerprintId(finding) };
});

function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items];
  return items.flatMap((item, index) =>
    permutations([...items.slice(0, index), ...items.slice(index + 1)]).map(rest => [item, ...rest])
  );
}

test('deduplicate is permutation invariant and idempotent', () => {
  fc.assert(fc.property(fc.array(findingArb, { maxLength: 4 }), findings => {
    const all = permutations(findings);
    const baseline = deduplicate(all[0]);
    const ids = baseline.map(finding => finding.id).sort();
    for (const permutation of all.slice(1)) {
      const result = deduplicate(permutation);
      assert.equal(result.length, baseline.length);
      assert.deepEqual(result.map(finding => finding.id).sort(), ids);
    }
    assert.deepEqual(deduplicate(baseline), baseline);
  }), { numRuns: 120 });
});

function reconstruct(before: string, patch: DiffLine[]): string[] {
  const oldLines = linesOf(before);
  if (!patch.length) return oldLines;
  const out: string[] = [];
  let oldPos = 0;
  for (const line of patch) {
    if (line.base !== undefined && line.base - 1 > oldPos) {
      out.push(...oldLines.slice(oldPos, line.base - 1));
      oldPos = line.base - 1;
    }
    if (line.head !== undefined && line.head - 1 > out.length) {
      const gap = line.head - 1 - out.length;
      out.push(...oldLines.slice(oldPos, oldPos + gap));
      oldPos += gap;
    }
    if (line.kind === '-') oldPos++;
    else if (line.kind === '=') { out.push(line.text); oldPos++; }
    else out.push(line.text);
  }
  out.push(...oldLines.slice(oldPos));
  return out;
}

const textArb = fc.array(fc.oneof(
  fc.string({ maxLength: 8 }),
  fc.constantFrom('', '中文行', '😀 emoji', '  indent', '\r', 'tab\there'),
), { maxLength: 10 }).map(lines => lines.join('\n'))
  .chain(core => fc.constantFrom(core, core + '\n', core + '\r\n'));

test('workingPatch reconstructs after from before and is a no-op on identical input', () => {
  fc.assert(fc.property(textArb, textArb, (before, after) => {
    const patch = workingPatch(before, after);
    assert.deepEqual(reconstruct(before, patch), linesOf(after));
    assert.deepEqual(workingPatch(before, before), []);
  }), { numRuns: 200 });
});

const alphabetChars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-';
const patternBodyChars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';
const jwtHeader = 'e' + 'yJ';
const genericSecretArb: fc.Arbitrary<string> = fc.string({
  minLength: 8, maxLength: 24, unit: fc.constantFrom(...alphabetChars),
});
const patternSecretArb: fc.Arbitrary<string> = fc.oneof(
  fc.string({ minLength: 20, maxLength: 28, unit: fc.constantFrom(...patternBodyChars) }).map(body => 's' + 'k-' + body),
  fc.string({ minLength: 20, maxLength: 28, unit: fc.constantFrom(...patternBodyChars) }).map(body => 'gh' + 'p_' + body),
  fc.string({ minLength: 16, maxLength: 16, unit: fc.constantFrom(...'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789') }).map(body => 'AK' + 'IA' + body),
  fc.string({ minLength: 12, maxLength: 20, unit: fc.constantFrom(...patternBodyChars) }).map(a =>
    [jwtHeader + a, jwtHeader + a, a].join('.')),
);
const boundaryArb = fc.array(
  fc.constantFrom(' ', '\t', '\n', '"', "'", ':', ';', ',', '.', '/', '(', ')', '[', ']', '{', '}', '=', '+', '*', '!', '?', '@', '#', '$', '%', '^', '&', '|', '~', '<', '>'),
  { maxLength: 8 },
).map(parts => parts.join(''));
const controlsArb = fc.constantFrom('\x1b[31mred\x1b[0m', '\x1b]0;title\x07', '\u0000\u202e\u200b', '\x1b[1m\u0007');
const payloadArb = (secret: string): fc.Arbitrary<Record<string, unknown>> => fc.record({
  filler: fc.string({ maxLength: 12 }),
  extra: fc.array(fc.string({ maxLength: 8 }), { maxLength: 2 }),
}).map(({ filler, extra }) => ({
  top: secret,
  nested: [filler, [secret, ...extra], { deep: secret }],
  object: { value: secret, label: filler },
  [`${secret}-key`]: secret,
}));
const secretCaseArb = (arb: fc.Arbitrary<string>) => arb.chain(secret =>
  fc.tuple(boundaryArb, boundaryArb, payloadArb(secret)).map(([prefix, suffix, value]) => ({
    secret, prefix, suffix, value,
  })));

test('redaction never leaks synthetic secrets and is idempotent', () => {
  fc.assert(fc.property(secretCaseArb(genericSecretArb), ({ secret, prefix, suffix, value }) => {
    assert(JSON.stringify(value).includes(secret));
    const text = prefix + secret + suffix;
    assert(!JSON.stringify(redactPayload(value, [secret], true)).includes(secret));
    assert(!redactFeedback(text, [secret]).includes(secret));
  }), { numRuns: 120 });
  fc.assert(fc.property(secretCaseArb(patternSecretArb), ({ secret, prefix, suffix, value }) => {
    assert(JSON.stringify(value).includes(secret));
    const text = prefix + secret + suffix;
    assert(!JSON.stringify(redactPayload(value, [secret], true)).includes(secret));
    assert(!redactFeedback(text, [secret]).includes(secret));
    assert(!redactText(text).includes(secret));
    assert(!JSON.stringify(redactPayload(value, [], true)).includes(secret));
    assert(!redactFeedback(text, []).includes(secret));
  }), { numRuns: 120 });
  fc.assert(fc.property(
    patternSecretArb.chain(secret => fc.tuple(
      boundaryArb, boundaryArb, controlsArb, fc.string({ maxLength: 80 }),
    ).map(([prefix, suffix, controls, filler]) => ({
      secret,
      text: `${filler} ${prefix}${secret}${suffix} ${controls}`,
    }))),
    ({ secret, text }) => {
      assert(text.includes(secret));
      const once = redactText(text);
      assert.notEqual(once, text);
      assert.equal(redactText(once), once);
      const sanitized = sanitizeOutput(text);
      assert.notEqual(sanitized, text);
      assert.equal(sanitizeOutput(sanitized), sanitized);
    },
  ), { numRuns: 200 });
});

const globArb = fc.oneof(
  fc.array(fc.constantFrom('a', 'b', '/', '*', '?', '**', '.', '+', '(', ')', '[', ']', '$', '^', '\\', ' ', '-', '中'), { maxLength: 12 })
    .map(parts => parts.join('')),
  fc.string({ maxLength: 16 }),
);

test('globToRegExp safely compiles regex metacharacters and normalizes equivalent patterns', () => {
  fc.assert(fc.property(globArb, fc.string({ maxLength: 30 }), (raw, path) => {
    const matcher = globToRegExp(raw);
    assert(matcher instanceof RegExp);
    const normalized = raw.trim().replaceAll('\\', '/');
    assert.equal(globToRegExp(normalized).test(path), matcher.test(path));
    assert.equal(globToRegExp('./' + normalized).test(path), matcher.test(path));
  }), { numRuns: 200 });
});

const terminalArb = fc.array(fc.oneof(
  fc.constantFrom('a', 'b', ' ', '中', '文', '😀', '👨‍👩‍👧‍👦', 'é', 'e\u0301', '\t', '\n', '\r\n', '\r',
    '\x1b[31m', '\x1b[0m', '\x1b]0;title\x07', '\x1b(', '\u200b', '\ufeff', '█', '…', '/', '\\'),
  fc.string({ maxLength: 4 }),
), { maxLength: 30 }).map(parts => parts.join(''));

test('wrapCols never exceeds the requested display width', () => {
  fc.assert(fc.property(terminalArb, fc.integer({ min: 4, max: 120 }), (text, width) => {
    for (const line of wrapCols(text, width)) {
      assert(displayWidth(stripVTControlCharacters(line)) <= width, `${width}: ${JSON.stringify(line)}`);
    }
  }), { numRuns: 200 });
});

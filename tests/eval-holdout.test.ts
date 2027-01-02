import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadSuite, runEvaluation } from '../eval/runner.js';
import { classify, renderDiff, workingPatch } from '../src/repo/diff.js';

test('36 holdout cases pass no-network dry-run, neutrality, 6-pair symmetry and large-diff scale checks', async () => {
  const holdout = loadSuite('holdout');
  assert.equal(holdout.length, 36);
  const nonNeutral = /(?:tp-|fp-|bug|double-spend|leak|trap)/i;
  for (const { id, fixture } of holdout) {
    for (const snapshot of [fixture.base, fixture.head]) {
      for (const [path, text] of Object.entries(snapshot)) {
        assert(!nonNeutral.test(path) && !nonNeutral.test(text), id);
      }
    }
  }
  const mechanisms = holdout.filter(item => item.gold.group === 'mechanism');
  const protectedCases = holdout.filter(item => item.gold.group === 'protected');
  assert.equal(mechanisms.length, 6);
  assert.equal(protectedCases.length, 6);
  for (const [index, mech] of mechanisms.entries()) {
    const prot = protectedCases[index];
    assert.equal(mech.gold.pair, prot.id);
    assert.equal(prot.gold.pair, mech.id);
    const changed = (f: typeof mech.fixture) => [...new Set([...Object.keys(f.base), ...Object.keys(f.head)])]
      .filter(p => f.base[p] !== f.head[p]).sort();
    assert.deepEqual(changed(mech.fixture), changed(prot.fixture));
    for (const path of changed(mech.fixture)) {
      assert.equal(mech.fixture.base[path], prot.fixture.base[path]);
      assert.equal(mech.fixture.head[path], prot.fixture.head[path]);
    }
  }
  const large = holdout.filter(item => item.gold.group === 'large_diff');
  assert.equal(large.length, 4);
  for (const { id, fixture } of large) {
    const changed = [...new Set([...Object.keys(fixture.base), ...Object.keys(fixture.head)])]
      .filter(p => fixture.base[p] !== fixture.head[p]);
    assert(changed.length >= 50 && changed.length <= 60, `${id}: ${changed.length} files`);
    let linesChanged = 0;
    let diffBytes = 0;
    for (const path of changed) {
      const before = fixture.base[path] ?? '';
      const after = fixture.head[path] ?? '';
      const status = classify(path, after || before);
      if (status !== 'checked') continue;
      const lines = workingPatch(before, after);
      linesChanged += lines.filter(l => l.kind === '+' || l.kind === '-').length;
      const bytes = Buffer.byteLength(renderDiff({ path, status, deleted: !(path in fixture.head), lines }));
      assert(bytes <= 80_000, `${id}: ${path}`);
      diffBytes += bytes;
    }
    assert(linesChanged >= 3000 && linesChanged <= 3600, `${id}: ${linesChanged} lines`);
    assert(diffBytes >= 130_000 && diffBytes <= 180_000, `${id}: ${diffBytes} bytes`);
  }

  const result = await runEvaluation({ suite: 'holdout', runs: 1 });
  assert.equal(result.suite, 'holdout');
  assert.equal(result.caseCount, 36);
  assert.equal(result.passed, true);
  assert.deepEqual(
    Object.fromEntries(Object.entries(result.groups).map(([group, stats]) => [group, stats.caseCount])),
    { business: 12, mechanism: 6, protected: 6, clean: 6, adversarial: 2, large_diff: 4 },
  );
});

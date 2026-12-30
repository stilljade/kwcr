import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { initializeFixture } from '../eval/fixture.js';
import { gitLimit } from '../src/repo/git.js';
import { createSource } from '../src/repo/view.js';
import { review } from '../src/review/loop.js';

const modes = ({ base, head }: { base: string; head: string }) =>
  [{ mode: 'range', base, head }, { mode: 'staged' }, { mode: 'working' }] as const;

test('R2: large binary additions, edits and deletions allow COMPLETE without reading oversized blobs', async t => {
  const data = '\0'.repeat(gitLimit + 1);
  const repo = initializeFixture({
    base: { 'old.zip': '\0' + 'z'.repeat(gitLimit), 'icon.PNG': 'before' + data },
    head: { 'asset.png': 'new' + data, 'icon.PNG': 'after' + data },
  });
  t.after(repo.cleanup);
  for (const mode of modes(repo)) {
    const source = await createSource(repo.root, mode);
    const files = await source.diff();
    assert.deepEqual(files.map(f => [f.path, f.status, f.deleted]), [
      ['asset.png', 'skipped_binary', false], ['icon.PNG', 'skipped_binary', false], ['old.zip', 'skipped_binary', true],
    ], mode.mode);
    assert(files.every(f => !f.lines.length));
    assert.deepEqual(source.limitations, []);
    await assert.rejects(source.read('asset.png', 'head'), /skipped_binary/);
    await assert.rejects(source.read('old.zip', 'base'), /skipped_binary/);
    const result = await review(source, { complete: async () => assert.fail('binary-only review invoked model') }, {});
    assert.deepEqual([result.status, result.exitCode], ['COMPLETE', 0]);
    if (mode.mode === 'working') {
      writeFileSync(join(repo.root, 'asset.png'), 'modified' + data);
      assert.equal(await source.checkFreshness(), false);
    }
  }
});

test('R2: oversized text, generated and sensitive paths stay budget gaps, small disguised credentials stay protected', async t => {
  const large = 'x'.repeat(gitLimit + 1);
  const key = ['BEGIN', 'END'].map(part => '-----' + part + ' PRIVATE KEY-----').join('\nSYNTHETIC-PAYLOAD\n');
  const repo = initializeFixture({ base: { 'disguised.jpg': '\0' + large }, head: {
    'text.json': large, 'asset.generated.png': large, '.env.png': large, 'disguised.jpg': key,
  } });
  t.after(repo.cleanup);
  for (const mode of modes(repo)) {
    const source = await createSource(repo.root, mode);
    const files = await source.diff();
    assert.deepEqual(Object.fromEntries(files.map(f => [f.path, f.status])), {
      'text.json': 'skipped_budget', 'asset.generated.png': 'skipped_budget', '.env.png': 'skipped_budget', 'disguised.jpg': 'skipped_sensitive',
    }, mode.mode);
    assert.equal(files.find(f => f.path === 'disguised.jpg')?.localKeys?.length, 1);
    assert(!JSON.stringify(files).includes('SYNTHETIC-PAYLOAD'));
    if (mode.mode !== 'working') assert.match(source.limitations.join(' '), /Git patch exceeded/);
  }
});

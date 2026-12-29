import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, sep } from 'node:path';

const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
for (const [section, allowed] of [
  ['dependencies', ['zod']],
  ['devDependencies', ['typescript', '@types/node', 'tsx']],
  ['optionalDependencies', []], ['peerDependencies', []],
]) {
  assert(Object.keys(pkg[section] ?? {}).every(name => allowed.includes(name)), section);
}
assert(!pkg.pnpm?.overrides && !pkg.overrides && !pkg.bundleDependencies && !pkg.bundledDependencies);
const files = readdirSync('src', { recursive: true }).filter(path => path.endsWith('.ts')).map(path => path.split(sep).join('/')).sort();
const uiFiles = new Set(['ui.ts', 'interactive.ts', 'terminal.ts']);
const frozenUi = {
  'interactive.ts': 'bd638716ee647b4eb1602834524d3d489cda95c9771d5d025ed3ed3d8a0eb0b2',
  'ui.ts': 'e0d76074485781c4d8a74eaba594ee68ee01e48f8e8bd0428da6a944b8747f2c',
  'terminal.ts': 'b74ec51a04dfddfb9d19663db0f125561c54c2949afeaf371d0097a4f296d9fc',
};
const deliveryFiles = new Set(['cli.ts', 'config.ts', 'report.ts', 'archive.ts', 'trace.ts', 'policy.ts', 'sarif.ts']);
const limits = { 'Core Engine': 3300, Delivery: 1500, 'Frozen UI': 860, Total: 5800 };
const counts = { 'Core Engine': 0, Delivery: 0, 'Frozen UI': 0, Total: 0 };
const caps = { 'repo/view.ts': 580, 'repo/search.ts': 260, 'repo/symbols.ts': 160 };
assert.deepEqual(Object.keys(pkg.dependencies ?? {}), ['zod']);
for (const path of files) {
  const bytes = readFileSync(join('src', path));
  if (uiFiles.has(path)) assert.equal(createHash('sha256').update(bytes).digest('hex'), frozenUi[path], path);
  const lines = bytes.toString('utf8').split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  const fileLimit = caps[path] ?? 600;
  assert(lines.length <= fileLimit, `src/${path}: ${lines.length} / ${fileLimit} physical lines`);
  assert(lines.every(line => line.length <= 240), `Long source line in ${path}`);
  assert(!/(?:EventSource|text\/event-stream|node:sqlite|better-sqlite3|langchain|@ai-sdk|Skeptic)/i.test(lines.join('\n')), path);
  counts.Total += lines.length;
  counts[uiFiles.has(path) ? 'Frozen UI' : deliveryFiles.has(path) ? 'Delivery' : 'Core Engine'] += lines.length;
  console.log(`${lines.length}\tsrc/${path}`);
}
for (const [name, limit] of Object.entries(limits)) console.log(`${name}: ${counts[name]} / ${limit} physical lines`);
assert.equal(counts['Frozen UI'], 825, 'Frozen UI');
for (const [name, limit] of Object.entries(limits)) assert(counts[name] <= limit, name);

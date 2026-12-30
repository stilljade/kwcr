import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, sep } from 'node:path';

const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
assert.deepEqual(Object.keys(pkg.dependencies ?? {}), ['zod']);
for (const section of ['optionalDependencies', 'peerDependencies']) {
  assert.deepEqual(Object.keys(pkg[section] ?? {}), [], section);
}
for (const section of ['bundleDependencies', 'bundledDependencies']) {
  assert(!Object.hasOwn(pkg, section), section);
}
const files = readdirSync('src', { recursive: true }).filter(path => path.endsWith('.ts')).map(path => path.split(sep).join('/')).sort();
const uiFiles = new Set(['ui.ts', 'interactive.ts', 'terminal.ts']);
const deliveryFiles = new Set(['cli.ts', 'config.ts', 'report.ts', 'archive.ts', 'trace.ts', 'policy.ts', 'sarif.ts']);
const counts = { 'Core Engine': 0, Delivery: 0, UI: 0, Total: 0 };
for (const path of files) {
  const lines = readFileSync(join('src', path), 'utf8').split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  counts.Total += lines.length;
  counts[uiFiles.has(path) ? 'UI' : deliveryFiles.has(path) ? 'Delivery' : 'Core Engine'] += lines.length;
  console.log(`${lines.length}\tsrc/${path}`);
}
for (const [name, count] of Object.entries(counts)) console.log(`${name}: ${count} physical lines`);

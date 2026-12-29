#!/usr/bin/env node
try {
  await import(new URL('../dist/cli.js', import.meta.url).href);
} catch (error) {
  if (error?.code !== 'ERR_MODULE_NOT_FOUND' || error.url !== new URL('../dist/cli.js', import.meta.url).href) throw error;
  console.error('缺少编译产物，请先运行 pnpm run build。 Build output is missing. Run pnpm run build first.');
  process.exitCode = 3;
}

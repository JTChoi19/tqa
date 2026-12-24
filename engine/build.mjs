import { build } from 'esbuild';
import { copyFileSync, mkdirSync } from 'node:fs';
const out = process.env.OUT || new URL('../docs', import.meta.url).pathname;
await build({ entryPoints: ['test/parity.ts'], bundle: true, platform: 'node', format: 'esm', outfile: 'dist/parity.mjs',
  external: ['highs'], logLevel: 'warning' });
if (process.env.DEAD) await build({ entryPoints: ['test/dead.ts'], bundle: true, platform: 'node', format: 'esm', outfile: 'dist/dead.mjs',
  external: ['highs'], logLevel: 'warning' });
if (process.env.SUPPLY) await build({ entryPoints: ['test/supply.ts'], bundle: true, platform: 'node', format: 'esm', outfile: 'dist/supply.mjs',
  external: ['highs'], logLevel: 'warning' });
if (process.env.SAFETY) await build({ entryPoints: ['test/safety.ts'], bundle: true, platform: 'node', format: 'esm', outfile: 'dist/safety.mjs',
  external: ['highs'], logLevel: 'warning' });
if (!process.env.TEST_ONLY) {
  await build({ entryPoints: ['src/worker.ts'], bundle: true, platform: 'browser', format: 'esm', outfile: `${out}/engine.js`,
    minify: true, external: ['node:*'], logLevel: 'warning', target: 'es2020' });
  mkdirSync(`${out}/vendor`, { recursive: true });
  copyFileSync('node_modules/highs/build/highs.wasm', `${out}/vendor/highs.wasm`);
}

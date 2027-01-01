import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const srcArgon = path.join(rootDir, 'node_modules', 'hash-wasm', 'dist', 'argon2.umd.min.js');
const outDir = path.join(rootDir, 'public', 'vendor');
const dstArgon = path.join(outDir, 'argon2.umd.min.js');

fs.mkdirSync(outDir, { recursive: true });
if (!fs.existsSync(srcArgon)) {
  console.error(`[copy-vendor] Missing ${srcArgon}. Run "npm install" inside web/ first.`);
  process.exit(1);
}
fs.copyFileSync(srcArgon, dstArgon);
console.log(`[copy-vendor] Copied ${path.relative(rootDir, dstArgon)}`);

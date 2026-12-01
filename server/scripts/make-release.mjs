// Builds release/elyde.tar.gz: the package install.sh downloads onto users' servers.
// Run from anywhere: node server/scripts/make-release.mjs
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT_DIR = path.join(ROOT, 'release');
const OUT = path.join(OUT_DIR, 'elyde.tar.gz');

const include = [
  'app',
  'fonts',
  'favicon.svg',
  'favicon.png',
  'apple-touch-icon.png',
  'elyde-logo.svg',
  'server/server.mjs',
  'server/billing.mjs',
  'server/features.mjs',
  'server/package.json',
  'server/package-lock.json',
  'server/.env.example',
  'server/templates',
  'server/sandbox',
].filter((p) => fs.existsSync(path.join(ROOT, p)));

// Templates marked "retired" in their template.json stay on disk but are left out of the release.
const TPL = path.join(ROOT, 'server/templates');
const retired = fs.existsSync(TPL) ? fs.readdirSync(TPL).filter((d) => {
  try { return JSON.parse(fs.readFileSync(path.join(TPL, d, 'template.json'), 'utf8')).retired === true; } catch { return false; }
}) : [];
const excludes = ['--exclude=fonts/neue-montreal', ...retired.map((d) => `--exclude=server/templates/${d}`)];

fs.mkdirSync(OUT_DIR, { recursive: true });
const r = spawnSync('tar', ['-czf', OUT, ...excludes, '-C', ROOT, ...include], { stdio: 'inherit' });
if (r.status !== 0) {
  console.error('tar failed. On Windows, tar.exe ships with Windows 10+.');
  process.exit(1);
}
const kb = Math.round(fs.statSync(OUT).size / 1024);
console.log(`release/elyde.tar.gz (${kb} KB) — upload the whole site folder (with install.sh and release/) to your static host.`);

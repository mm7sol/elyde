import express from 'express';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import pty from '@homebridge/node-pty-prebuilt-multiarch';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createBilling } from './billing.mjs';
import { secp256k1 } from '@noble/curves/secp256k1';
import { keccak_256 } from '@noble/hashes/sha3';
import { installFeatures } from './features.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SERVER_DIR = path.resolve(__dirname);
const IS_WIN = process.platform === 'win32';

/* ------------------------------------------------------------------ */
/*  Config (.env next to this file, then real environment variables)  */
/* ------------------------------------------------------------------ */

function loadEnvFile(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return; }
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (!m || line.trim().startsWith('#')) continue;
    let value = m[2];
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    if (process.env[m[1]] === undefined) process.env[m[1]] = value;
  }
}
loadEnvFile(path.join(__dirname, '.env'));

const env = (key, fallback) => (process.env[key] === undefined || process.env[key] === '' ? fallback : process.env[key]);
const bool = (key, fallback) => {
  const v = env(key, null);
  if (v === null) return fallback;
  return /^(1|true|yes|on)$/i.test(v);
};

const CONFIG = {
  // hosted   = you run one server for many users (invites, billing, admin)
  // personal = installed on a user's own server: one owner, no billing
  mode: env('MODE', 'hosted') === 'personal' ? 'personal' : 'hosted',
  // One-time code printed by install.sh: required to create the first (owner) account.
  setupCode: env('SETUP_CODE', '').trim().toUpperCase() || null,
  port: Number(env('PORT', 3100)),
  host: env('HOST', '127.0.0.1'),
  dataDir: path.resolve(__dirname, env('DATA_DIR', 'data')),
  maxUsers: Number(env('MAX_USERS', 30)),
  inviteRequired: bool('INVITE_REQUIRED', true),
  startingCredits: Number(env('STARTING_CREDITS', 25)),
  adminEmails: env('ADMIN_EMAILS', '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
  allowedOrigins: env('ALLOWED_ORIGINS', '').split(',').map((s) => s.trim()).filter(Boolean),
  sandbox: env('SANDBOX', 'auto'), // auto | docker | local
  sandboxImage: env('SANDBOX_IMAGE', 'elyde-sandbox'),
  sandboxCpus: env('SANDBOX_CPUS', '2'),
  sandboxMemory: env('SANDBOX_MEMORY', '4g'),
  sandboxIdleMinutes: Number(env('SANDBOX_IDLE_MINUTES', 30)),
  allowLocalShell: bool('ALLOW_LOCAL_SHELL', false),
  chainNetwork: env('CHAIN_NETWORK', 'testnet') === 'mainnet' ? 'mainnet' : 'testnet',
  maxTerminalsPerUser: Number(env('MAX_TERMINALS_PER_USER', 6)),
};

const DATA_DIR = CONFIG.dataDir;
// Personal installs keep projects in the owner's home (~/workspace) so terminal and app share one folder.
const WORKSPACES = env('WORKSPACES_DIR', '') ? path.resolve(env('WORKSPACES_DIR', '')) : path.join(DATA_DIR, 'workspaces');
const FLAT_WORKSPACE = CONFIG.mode === 'personal' && Boolean(env('WORKSPACES_DIR', ''));
const DB_PATH = path.join(DATA_DIR, 'db.json');
const TEMPLATES_DIR = path.join(__dirname, 'templates');
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(WORKSPACES, { recursive: true });

/* ------------------------------------------------------------------ */
/*  Tiny JSON database (atomic writes)                                 */
/* ------------------------------------------------------------------ */

function loadDb() {
  let data;
  try {
    data = JSON.parse(fs.readFileSync(DB_PATH, 'utf8'));
  } catch {
    data = { secret: crypto.randomBytes(32).toString('hex'), users: {} };
  }
  data.version = 2;
  data.users ||= {};
  data.invites ||= {};
  for (const u of Object.values(data.users)) {
    u.role ||= 'user';
    u.email ??= null;
    u.password ??= null;
    u.wallet ??= null;
    u.disabled ??= false;
    u.sessionVersion ??= 1;
    u.credits ??= CONFIG.startingCredits;
  }
  return data;
}
let db = loadDb();
writeDbNow();

function writeDbNow() {
  const tmp = DB_PATH + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DB_PATH);
}
let saveTimer = null;
function saveDb() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try { writeDbNow(); } catch (err) { console.error('db write failed', err); }
  }, 50);
}

const allUsers = () => Object.values(db.users);
const findUserByEmail = (email) => allUsers().find((u) => u.email && u.email === email);
const findUserByWallet = (wallet) => allUsers().find((u) => u.wallet && u.wallet === wallet);
const hasAdmin = () => allUsers().some((u) => u.role === 'admin' && !u.disabled);

/* ------------------------------------------------------------------ */
/*  Auth helpers                                                       */
/* ------------------------------------------------------------------ */

const COOKIE = 'ctc_session';
const SESSION_MS = 30 * 24 * 60 * 60 * 1000;

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}
function verifyPassword(password, stored) {
  if (!stored) return false;
  const [salt, hash] = stored.split(':');
  if (!salt || !hash) return false;
  const candidate = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(hash, 'hex');
  return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
}
function signSession(userId, expires, version) {
  return crypto.createHmac('sha256', db.secret).update(`${userId}.${expires}.${version}`).digest('hex');
}
function makeCookie(req, user) {
  const expires = Date.now() + SESSION_MS;
  const value = `${user.id}.${expires}.${user.sessionVersion}.${signSession(user.id, expires, user.sessionVersion)}`;
  const secure = req.secure ? '; Secure' : '';
  return `${COOKIE}=${value}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${Math.floor(SESSION_MS / 1000)}${secure}`;
}
function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) {
      try { out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); } catch {}
    }
  }
  return out;
}
function userFromRequest(req) {
  const raw = parseCookies(req.headers.cookie)[COOKIE];
  if (!raw) return null;
  const [userId, expires, version, sig] = raw.split('.');
  if (!userId || !expires || !version || !sig) return null;
  if (Number(expires) < Date.now()) return null;
  const expected = signSession(userId, expires, version);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  const user = db.users[userId];
  if (!user || user.disabled || String(user.sessionVersion) !== version) return null;
  return user;
}
const publicUser = (u) => ({
  id: u.id,
  email: u.email,
  wallet: u.wallet,
  role: u.role,
  credits: u.credits,
  hasPassword: Boolean(u.password),
  createdAt: u.createdAt,
  lastLoginAt: u.lastLoginAt || null,
});

function authRequired(req, res, next) {
  const user = userFromRequest(req);
  if (!user) return res.status(401).json({ error: 'not_authenticated' });
  req.user = user;
  next();
}
function adminRequired(req, res, next) {
  const user = userFromRequest(req);
  if (!user) return res.status(401).json({ error: 'not_authenticated' });
  if (user.role !== 'admin') return res.status(403).json({ error: 'forbidden' });
  req.user = user;
  next();
}
function httpError(status, code) {
  const err = new Error(code);
  err.status = status;
  return err;
}

/* ------------------------------------------------------------------ */
/*  Rate limiting                                                      */
/* ------------------------------------------------------------------ */

const attempts = new Map();
function rateLimit(req, res, next) {
  const key = req.ip || 'unknown';
  const now = Date.now();
  const entry = attempts.get(key);
  if (!entry || now > entry.reset) {
    attempts.set(key, { count: 1, reset: now + 15 * 60 * 1000 });
    return next();
  }
  entry.count += 1;
  if (entry.count > 40) return res.status(429).json({ error: 'too_many_requests' });
  next();
}
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of attempts) if (now > v.reset) attempts.delete(k);
  for (const [k, v] of nonces) if (now > v.expires) nonces.delete(k);
}, 60 * 1000).unref();

/* ------------------------------------------------------------------ */
/*  Invites & account creation                                         */
/* ------------------------------------------------------------------ */

function newInviteCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(8);
  let code = '';
  for (let i = 0; i < 8; i++) code += alphabet[bytes[i] % alphabet.length];
  return `CTC-${code.slice(0, 4)}-${code.slice(4)}`;
}
function inviteState(invite) {
  if (invite.revoked) return 'revoked';
  if (invite.expiresAt && Date.parse(invite.expiresAt) < Date.now()) return 'expired';
  if (invite.uses >= invite.maxUses) return 'used';
  return 'active';
}
function findInvite(code) {
  const key = String(code || '').trim().toUpperCase();
  return key ? db.invites[key] || null : null;
}

/** Validates signup rules; returns the invite to consume (or null). Throws httpError. */
function checkSignupAllowed(email, inviteCode) {
  const active = allUsers().filter((u) => !u.disabled).length;
  if (active >= CONFIG.maxUsers) throw httpError(403, 'user_limit_reached');
  const bootstrap = !hasAdmin();
  if (bootstrap) {
    if (CONFIG.setupCode && String(inviteCode || '').trim().toUpperCase() !== CONFIG.setupCode) {
      throw httpError(403, inviteCode ? 'invalid_setup_code' : 'setup_code_required');
    }
    return { invite: null, role: 'admin' };
  }
  if (CONFIG.mode === 'personal') throw httpError(403, 'owner_only');
  const role = email && CONFIG.adminEmails.includes(email) ? 'admin' : 'user';
  if (!CONFIG.inviteRequired) return { invite: null, role };
  const invite = findInvite(inviteCode);
  if (!invite) throw httpError(403, inviteCode ? 'invalid_invite' : 'invite_required');
  if (inviteState(invite) !== 'active') throw httpError(403, 'invalid_invite');
  return { invite, role };
}

function createUser({ email = null, password = null, wallet = null }, inviteCode) {
  const { invite, role } = checkSignupAllowed(email, inviteCode);
  const id = crypto.randomUUID();
  const user = {
    id,
    email,
    password: password ? hashPassword(password) : null,
    wallet,
    role,
    credits: 0,
    disabled: false,
    sessionVersion: 1,
    invite: invite?.code || null,
    createdAt: new Date().toISOString(),
    lastLoginAt: new Date().toISOString(),
  };
  db.users[id] = user;
  if (CONFIG.startingCredits > 0) billing.adjustCredit(user, CONFIG.startingCredits, 'Welcome credit');
  if (invite) {
    invite.uses += 1;
    invite.usedBy.push(id);
  }
  saveDb();
  userWorkspace(id);
  return user;
}

/* ------------------------------------------------------------------ */
/*  Wallet sign-in: an EVM wallet (MetaMask, Rabby…) signs a one-time  */
/*  EIP-4361 style message with personal_sign (EIP-191). No transaction.*/
/* ------------------------------------------------------------------ */

const CHAIN = CONFIG.chainNetwork === 'mainnet'
  ? { id: 99901, network: 'mainnet', name: 'Elysium', rpc: 'https://rpc.elysium.kinetiq.xyz', explorer: 'https://elysium.kinetiq.xyz', faucet: null }
  : { id: 99801, network: 'testnet', name: 'Elysium Testnet', rpc: 'https://testnet-rpc.elysium.kinetiq.xyz', explorer: 'https://elysium.kinetiq.xyz/testnet-explorer', faucet: 'https://elysium.kinetiq.xyz/testnet-faucet' };

function isEvmAddress(address) {
  return typeof address === 'string' && /^0x[0-9a-fA-F]{40}$/.test(address);
}
const normAddress = (a) => String(a || '').trim().toLowerCase();
function evmAddressFromPublicKey(pub /* 65-byte uncompressed */) {
  return '0x' + Buffer.from(keccak_256(pub.slice(1))).subarray(-20).toString('hex');
}
function verifyEvmSignature(address, message, signatureHex) {
  if (typeof signatureHex !== 'string' || !/^0x[0-9a-fA-F]{130}$/.test(signatureHex)) return false;
  const sig = Buffer.from(signatureHex.slice(2), 'hex');
  let v = sig[64];
  if (v >= 27) v -= 27;
  if (v !== 0 && v !== 1) return false;
  const msg = Buffer.from(message, 'utf8');
  const prefixed = Buffer.concat([Buffer.from(`\x19Ethereum Signed Message:\n${msg.length}`, 'utf8'), msg]);
  const hash = keccak_256(prefixed);
  const point = secp256k1.Signature.fromCompact(sig.subarray(0, 64)).addRecoveryBit(v).recoverPublicKey(hash);
  return evmAddressFromPublicKey(point.toRawBytes(false)) === normAddress(address);
}

/* Solana address check: only used by the legacy hosted-mode billing module. */

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function base58Decode(str) {
  if (typeof str !== 'string' || !str.length) throw new Error('bad_base58');
  const bytes = [0];
  for (const ch of str) {
    const value = B58.indexOf(ch);
    if (value < 0) throw new Error('bad_base58');
    let carry = value;
    for (let j = 0; j < bytes.length; j++) {
      carry += bytes[j] * 58;
      bytes[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  for (const ch of str) {
    if (ch !== '1') break;
    bytes.push(0);
  }
  return Buffer.from(bytes.reverse());
}
function isSolanaAddress(address) {
  if (typeof address !== 'string' || address.length < 32 || address.length > 44) return false;
  try { return base58Decode(address).length === 32; } catch { return false; }
}

const nonces = new Map(); // nonce -> { address, message, expires, purpose, userId }

function requestOrigin(req) {
  const proto = req.secure ? 'https' : 'http';
  return `${proto}://${req.headers.host}`;
}
function issueNonce(req, address, purpose, userId = null) {
  const nonce = crypto.randomBytes(16).toString('hex');
  const issuedAt = new Date().toISOString();
  const domain = req.headers.host || 'elyde';
  const statement = purpose === 'link'
    ? 'Link this wallet to your Elyde account.'
    : 'Sign in to Elyde.';
  const message = [
    `${domain} wants you to sign in with your Ethereum account:`,
    address,
    '',
    `${statement} This request will not trigger a blockchain transaction or cost any fees.`,
    '',
    `URI: ${requestOrigin(req)}`,
    'Version: 1',
    `Chain ID: ${CHAIN.id}`,
    `Nonce: ${nonce}`,
    `Issued At: ${issuedAt}`,
  ].join('\n');
  nonces.set(nonce, { address, message, purpose, userId, expires: Date.now() + 5 * 60 * 1000 });
  return { nonce, message };
}
function consumeNonce(nonce, address, purpose, signatureRaw) {
  const entry = nonces.get(String(nonce || ''));
  if (!entry) throw httpError(400, 'invalid_nonce');
  nonces.delete(nonce);
  if (entry.expires < Date.now()) throw httpError(400, 'invalid_nonce');
  if (entry.address !== address || entry.purpose !== purpose) throw httpError(400, 'invalid_nonce');
  let ok = false;
  try { ok = verifyEvmSignature(address, entry.message, signatureRaw); } catch { ok = false; }
  if (!ok) throw httpError(401, 'invalid_signature');
  return entry;
}

/* ------------------------------------------------------------------ */
/*  Billing (SOL / USDC top-ups + hourly metering)                     */
/* ------------------------------------------------------------------ */

const billing = createBilling({ db, saveDb, env, isSolanaAddress });
if (CONFIG.mode === 'personal') {
  // The owner pays their hosting provider directly: no credit, no metering.
  db.settings.meteringEnabled = false;
  saveDb();
}

/* ------------------------------------------------------------------ */
/*  Filesystem helpers                                                 */
/* ------------------------------------------------------------------ */

const NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,48}$/;

function userWorkspace(userId) {
  const dir = FLAT_WORKSPACE ? WORKSPACES : path.join(WORKSPACES, userId);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
function safeJoin(base, relative) {
  const target = path.resolve(base, relative || '.');
  const root = path.resolve(base);
  if (target !== root && !target.startsWith(root + path.sep)) throw httpError(400, 'invalid_path');
  return target;
}
function assertProjectName(name) {
  if (typeof name !== 'string' || !NAME_RE.test(name) || name === '.' || name === '..') throw httpError(400, 'invalid_project_name');
  return name;
}

const IGNORED = new Set(['.git', 'node_modules', '.next', 'dist', 'build', '.cache', '__pycache__', '.venv', 'venv', '.turbo', 'coverage', 'target', '.anchor', 'test-ledger']);

async function buildTree(dir, base, depth = 0, counter = { n: 0 }) {
  if (depth > 6 || counter.n > 4000) return [];
  let entries;
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return []; }
  entries.sort((a, b) => (a.isDirectory() === b.isDirectory() ? a.name.localeCompare(b.name) : a.isDirectory() ? -1 : 1));
  const out = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.') && !['.env.example', '.gitignore'].includes(entry.name)) continue;
    if (IGNORED.has(entry.name)) continue;
    counter.n += 1;
    if (counter.n > 4000) break;
    const abs = path.join(dir, entry.name);
    const rel = path.relative(base, abs).split(path.sep).join('/');
    if (entry.isDirectory()) {
      out.push({ type: 'dir', name: entry.name, path: rel, children: await buildTree(abs, base, depth + 1, counter) });
    } else if (entry.isFile()) {
      let size = 0;
      try { size = (await fsp.stat(abs)).size; } catch {}
      out.push({ type: 'file', name: entry.name, path: rel, size });
    }
  }
  return out;
}

async function dirSize(dir, limit = 20000) {
  let total = 0;
  let count = 0;
  const stack = [dir];
  while (stack.length && count < limit) {
    const current = stack.pop();
    let entries;
    try { entries = await fsp.readdir(current, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      count += 1;
      const abs = path.join(current, e.name);
      if (e.isDirectory()) stack.push(abs);
      else if (e.isFile()) {
        try { total += (await fsp.stat(abs)).size; } catch {}
      }
    }
  }
  return total;
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon', '.avif': 'image/avif',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.wav': 'audio/wav',
  '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8',
  '.pdf': 'application/pdf', '.wasm': 'application/wasm',
};

/* ------------------------------------------------------------------ */
/*  Project templates                                                  */
/* ------------------------------------------------------------------ */

function loadTemplates() {
  const list = [{ id: 'blank', name: 'Blank', description: 'Empty project with a README.', tags: [] }];
  let entries = [];
  try { entries = fs.readdirSync(TEMPLATES_DIR, { withFileTypes: true }); } catch {}
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const metaPath = path.join(TEMPLATES_DIR, e.name, 'template.json');
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      if (meta.retired) continue; // kept on disk but no longer offered
      list.push({ id: e.name, name: meta.name || e.name, description: meta.description || '', tags: meta.tags || [], order: meta.order ?? 99 });
    } catch {}
  }
  return list.sort((a, b) => (a.order ?? -1) - (b.order ?? -1));
}
const TEMPLATES = loadTemplates();

async function copyTemplate(templateId, dest) {
  const src = path.join(TEMPLATES_DIR, templateId, 'files');
  await fsp.cp(src, dest, { recursive: true, errorOnExist: false });
}

/* ------------------------------------------------------------------ */
/*  Tools detection (agents + crypto toolchain)                        */
/* ------------------------------------------------------------------ */

// login: the command the "Sign in" button types into the terminal. They all work over SSH on a
// headless server (device code or a URL to open on your own computer).
// auth: files (relative to $HOME) or env vars whose presence means the agent is signed in.
const AGENTS = [
  {
    id: 'claude', name: 'Claude Code', cmd: 'claude', vendor: 'Anthropic', account: 'Claude',
    install: 'npm install -g @anthropic-ai/claude-code', login: 'claude auth login',
    note: 'Use your Claude Pro or Max plan, or an Anthropic API key.',
    authFiles: ['.claude/.credentials.json'], authEnv: ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'],
  },
  {
    id: 'codex', name: 'Codex', cmd: 'codex', vendor: 'OpenAI', account: 'ChatGPT',
    install: 'npm install -g @openai/codex', login: 'codex login --device-auth',
    note: 'Use your ChatGPT Plus or Pro plan, or an OpenAI API key.',
    authFiles: ['.codex/auth.json'], authEnv: ['OPENAI_API_KEY'],
  },
  {
    id: 'gemini', name: 'Gemini CLI', cmd: 'gemini', vendor: 'Google', account: 'Google',
    install: 'npm install -g @google/gemini-cli', login: 'NO_BROWSER=true gemini',
    note: 'Use your Google account (free tier available) or a Gemini API key.',
    authFiles: ['.gemini/oauth_creds.json'], authEnv: ['GEMINI_API_KEY'],
  },
  {
    id: 'grok', name: 'Grok Build', cmd: 'grok', vendor: 'xAI', account: 'Grok',
    install: 'npm install -g @xai-official/grok', login: 'grok login --device-auth',
    note: 'Use your grok.com account or an xAI API key.',
    authFiles: ['.grok/auth.json'], authEnv: ['XAI_API_KEY'],
  },
  {
    id: 'opencode', name: 'OpenCode', cmd: 'opencode', vendor: 'Open source', account: 'a provider',
    install: 'npm install -g opencode-ai', login: 'opencode auth login',
    note: 'Open-source agent. Connect Anthropic, OpenAI, OpenRouter and many more.',
    authFiles: ['.local/share/opencode/auth.json'], authEnv: [],
  },
];

// Signed-in status. Only knowable when terminals share this process's home directory;
// with per-user Docker sandboxes each user's credentials live inside their container.
function agentConnected(agent) {
  if (SANDBOX.mode === 'docker') return null;
  if (agent.authEnv.some((k) => process.env[k])) return true;
  const home = os.homedir();
  return agent.authFiles.some((rel) => {
    try {
      return fs.statSync(path.join(home, rel)).size > 2; // "{}" = nothing saved yet
    } catch {
      return false;
    }
  });
}

function agentsWithStatus(list) {
  return list.map(({ authFiles, authEnv, ...a }) => ({ ...a, connected: agentConnected({ authFiles, authEnv }) }));
}

const TOOLCHAIN = [
  { id: 'node', name: 'Node.js', cmd: 'node', version: ['node', '--version'] },
  { id: 'git', name: 'Git', cmd: 'git', version: ['git', '--version'] },
  { id: 'forge', name: 'forge', cmd: 'forge', version: ['forge', '--version'] },
  { id: 'cast', name: 'cast', cmd: 'cast', version: ['cast', '--version'] },
  { id: 'anvil', name: 'anvil', cmd: 'anvil', version: ['anvil', '--version'] },
  { id: 'python', name: 'Python', cmd: IS_WIN ? 'python' : 'python3', version: [IS_WIN ? 'python' : 'python3', '--version'] },
];

function which(cmd) {
  // Prefer the user's real PATH (global agents, system tools). A stale local
  // node_modules/.bin shim must never shadow a working global install.
  const probe = spawnSync(IS_WIN ? 'where' : 'which', [cmd], { encoding: 'utf8', timeout: 3000 });
  if (probe.status === 0) {
    const first = (probe.stdout || '').split(/\r?\n/).find(Boolean);
    if (first) return first.trim();
  }
  const localBin = path.join(__dirname, 'node_modules', '.bin', IS_WIN ? `${cmd}.cmd` : cmd);
  if (fs.existsSync(localBin)) return localBin;
  return null;
}

let toolsCache = { at: 0, agents: [], toolchain: [] };

function detectToolsLocal() {
  const agents = AGENTS.map((a) => ({ ...a, installed: Boolean(which(a.cmd)) }));
  const toolchain = TOOLCHAIN.map((t) => {
    const found = which(t.cmd);
    let version = null;
    if (found) {
      const r = spawnSync(t.version[0], t.version.slice(1), { encoding: 'utf8', timeout: 4000, shell: IS_WIN });
      version = (r.stdout || r.stderr || '').split(/\r?\n/).find(Boolean)?.trim() || null;
    }
    return { id: t.id, name: t.name, installed: Boolean(found), version };
  });
  return { agents, toolchain };
}

function detectToolsDocker() {
  const names = [...AGENTS.map((a) => a.cmd), ...TOOLCHAIN.map((t) => (t.id === 'python' ? 'python3' : t.cmd))];
  const script = names.map((n) => `command -v ${n} >/dev/null 2>&1 && echo "OK ${n}" || echo "NO ${n}"`).join('; ')
    + '; echo "V node $(node --version 2>/dev/null)"; echo "V git $(git --version 2>/dev/null)"; echo "V forge $(forge --version 2>/dev/null | head -n1)"'
    + '; echo "V cast $(cast --version 2>/dev/null | head -n1)"; echo "V anvil $(anvil --version 2>/dev/null | head -n1)"; echo "V python3 $(python3 --version 2>/dev/null)"';
  const r = spawnSync('docker', ['run', '--rm', '--network', 'none', CONFIG.sandboxImage, 'bash', '-lc', script], { encoding: 'utf8', timeout: 60000 });
  const out = r.stdout || '';
  const ok = new Set(out.split('\n').filter((l) => l.startsWith('OK ')).map((l) => l.slice(3).trim()));
  const versions = {};
  for (const l of out.split('\n')) {
    const m = l.match(/^V (\S+) (.*)$/);
    if (m && m[2].trim()) versions[m[1]] = m[2].trim();
  }
  return {
    agents: AGENTS.map((a) => ({ ...a, installed: ok.has(a.cmd) })),
    toolchain: TOOLCHAIN.map((t) => {
      const cmd = t.id === 'python' ? 'python3' : t.cmd;
      return { id: t.id, name: t.name, installed: ok.has(cmd), version: versions[cmd] || null };
    }),
  };
}

function getTools(force = false) {
  if (!force && toolsCache.agents.length) return toolsCache;
  const result = SANDBOX.mode === 'docker' ? detectToolsDocker() : detectToolsLocal();
  // "forge Version: 1.5.1-stable" -> "1.5.1-stable"
  for (const t of result.toolchain) if (t.version) t.version = t.version.replace(/^(forge|cast|anvil) Version: /i, '');
  toolsCache = { at: Date.now(), ...result };
  return toolsCache;
}

/* ------------------------------------------------------------------ */
/*  Sandbox: one Docker container per user, or local shell fallback    */
/* ------------------------------------------------------------------ */

const SANDBOX = { mode: 'local', reason: '', dockerVersion: null, imageReady: false };

function detectSandbox() {
  const wanted = CONFIG.sandbox.toLowerCase();
  if (wanted === 'local') {
    SANDBOX.mode = 'local';
    SANDBOX.reason = 'SANDBOX=local';
    return;
  }
  const v = spawnSync('docker', ['version', '--format', '{{.Server.Version}}'], { encoding: 'utf8', timeout: 8000 });
  const dockerOk = v.status === 0 && (v.stdout || '').trim();
  if (dockerOk) {
    SANDBOX.dockerVersion = v.stdout.trim();
    const img = spawnSync('docker', ['image', 'inspect', CONFIG.sandboxImage], { encoding: 'utf8', timeout: 8000 });
    SANDBOX.imageReady = img.status === 0;
  }
  if (dockerOk && SANDBOX.imageReady) {
    SANDBOX.mode = 'docker';
    SANDBOX.reason = `Docker ${SANDBOX.dockerVersion}, image ${CONFIG.sandboxImage}`;
    return;
  }
  const why = !dockerOk ? 'Docker is not running' : `image "${CONFIG.sandboxImage}" is not built (run build-sandbox)`;
  if (wanted === 'docker') {
    console.error(`\n  SANDBOX=docker but ${why}. Refusing to start.\n`);
    process.exit(1);
  }
  SANDBOX.mode = 'local';
  SANDBOX.reason = why;
}
detectSandbox();

const containerName = (userId) => `ctc-${userId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 20)}`;
const volumeName = (userId) => `ctc-home-${userId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 20)}`;

function dockerSync(args, timeout = 30000) {
  return spawnSync('docker', args, { encoding: 'utf8', timeout });
}

function ensureContainer(user) {
  const name = containerName(user.id);
  const state = dockerSync(['inspect', '-f', '{{.State.Running}}', name]);
  if (state.status === 0) {
    if (state.stdout.trim() === 'true') return name;
    const start = dockerSync(['start', name]);
    if (start.status === 0) return name;
    dockerSync(['rm', '-f', name]);
  }
  const workspace = userWorkspace(user.id);
  const args = [
    'run', '-d',
    '--name', name,
    '--hostname', 'elyde',
    '--label', 'elyde=1',
    '--label', `elyde.user=${user.id}`,
    '--cpus', String(CONFIG.sandboxCpus),
    '--memory', String(CONFIG.sandboxMemory),
    '--pids-limit', '1024',
    '--security-opt', 'no-new-privileges',
    '--cap-drop', 'ALL',
    '-v', `${volumeName(user.id)}:/home/dev`,
    '-v', `${workspace}:/home/dev/workspace`,
    '-e', `ELYDE_NETWORK=${CONFIG.chainNetwork}`,
    '-e', 'ELYDE=1',
    CONFIG.sandboxImage,
    'sleep', 'infinity',
  ];
  const run = dockerSync(args, 60000);
  if (run.status !== 0) throw new Error(`sandbox_start_failed: ${(run.stderr || '').trim().slice(0, 300)}`);
  return name;
}

const lastActivity = new Map(); // userId -> timestamp
function stopIdleContainers() {
  if (SANDBOX.mode !== 'docker') return;
  const now = Date.now();
  for (const [userId, at] of lastActivity) {
    if ((sessions.get(userId) || 0) > 0) continue;
    if (now - at < CONFIG.sandboxIdleMinutes * 60 * 1000) continue;
    lastActivity.delete(userId);
    spawn('docker', ['stop', '-t', '5', containerName(userId)], { stdio: 'ignore' });
  }
}
setInterval(stopIdleContainers, 60 * 1000).unref();

function removeSandbox(userId) {
  if (SANDBOX.mode !== 'docker') return;
  dockerSync(['rm', '-f', containerName(userId)]);
  dockerSync(['volume', 'rm', '-f', volumeName(userId)]);
}

function terminalAllowed(user) {
  if (SANDBOX.mode === 'docker') return true;
  return user.role === 'admin' || CONFIG.allowLocalShell;
}

/* ------------------------------------------------------------------ */
/*  Express app                                                        */
/* ------------------------------------------------------------------ */

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({ limit: '2mb' }));

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  next();
});

// Never expose the server folder, data, env files or repo docs — whatever the encoding/case.
const BLOCKED_TOP = new Set(['server', 'data', 'node_modules', 'readme.md', 'serve.bat', 'start.bat', 'build-sandbox.bat', '.env', '.git']);
app.use((req, res, next) => {
  let decoded;
  try { decoded = decodeURIComponent(req.path); } catch { return res.status(400).end(); }
  const normalized = decoded.replace(/\\/g, '/').toLowerCase();
  const first = normalized.split('/').filter(Boolean)[0] || '';
  if (BLOCKED_TOP.has(first) || normalized.includes('/.env') || normalized.includes('..')) return res.status(404).end();
  const resolved = path.resolve(ROOT, '.' + decoded.replace(/\\/g, '/'));
  const a = IS_WIN ? resolved.toLowerCase() : resolved;
  const b = IS_WIN ? SERVER_DIR.toLowerCase() : SERVER_DIR;
  if (a === b || a.startsWith(b + path.sep)) return res.status(404).end();
  next();
});

const asyncRoute = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// --- public config ----------------------------------------------------
app.get('/api/config', (req, res) => {
  res.json({
    mode: CONFIG.mode,
    setupCodeRequired: !hasAdmin() && Boolean(CONFIG.setupCode),
    inviteRequired: CONFIG.mode === 'hosted' && CONFIG.inviteRequired && hasAdmin(),
    bootstrap: !hasAdmin(),
    maxUsers: CONFIG.maxUsers,
    full: allUsers().filter((u) => !u.disabled).length >= CONFIG.maxUsers,
    chainNetwork: CONFIG.chainNetwork,
    chainId: CHAIN.id,
  });
});

// --- auth: email/password --------------------------------------------
app.post('/api/auth/signup', rateLimit, (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || email.length > 200) return res.status(400).json({ error: 'invalid_email' });
  if (password.length < 8 || password.length > 200) return res.status(400).json({ error: 'weak_password' });
  if (findUserByEmail(email)) return res.status(409).json({ error: 'email_exists' });
  const user = createUser({ email, password }, req.body?.invite);
  res.setHeader('Set-Cookie', makeCookie(req, user));
  res.json({ user: publicUser(user) });
});

app.post('/api/auth/login', rateLimit, (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  const user = findUserByEmail(email);
  if (!user || !verifyPassword(password, user.password)) return res.status(401).json({ error: 'invalid_credentials' });
  if (user.disabled) return res.status(403).json({ error: 'account_disabled' });
  user.lastLoginAt = new Date().toISOString();
  saveDb();
  res.setHeader('Set-Cookie', makeCookie(req, user));
  res.json({ user: publicUser(user) });
});

app.post('/api/auth/logout', (req, res) => {
  res.setHeader('Set-Cookie', `${COOKIE}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0`);
  res.json({ ok: true });
});

// --- auth: EVM wallet -------------------------------------------------
app.post('/api/auth/wallet/nonce', rateLimit, (req, res) => {
  if (!isEvmAddress(String(req.body?.address || '').trim())) return res.status(400).json({ error: 'invalid_address' });
  const address = normAddress(req.body.address);
  res.json(issueNonce(req, address, 'login'));
});

app.post('/api/auth/wallet', rateLimit, (req, res) => {
  if (!isEvmAddress(String(req.body?.address || '').trim())) return res.status(400).json({ error: 'invalid_address' });
  const address = normAddress(req.body.address);
  consumeNonce(req.body?.nonce, address, 'login', req.body?.signature);
  let user = findUserByWallet(address);
  let created = false;
  if (user) {
    if (user.disabled) return res.status(403).json({ error: 'account_disabled' });
    user.lastLoginAt = new Date().toISOString();
    saveDb();
  } else {
    user = createUser({ wallet: address }, req.body?.invite);
    created = true;
  }
  res.setHeader('Set-Cookie', makeCookie(req, user));
  res.json({ user: publicUser(user), created });
});

// --- agents: refreshed by the workspace after a "Sign in" -----------------
app.get('/api/agents', authRequired, (req, res) => {
  res.json({ agents: agentsWithStatus(getTools(req.query.rescan === '1').agents) });
});

// --- account ------------------------------------------------------------
app.get('/api/me', authRequired, (req, res) => {
  const tools = getTools();
  res.json({
    user: publicUser(req.user),
    machine: machineInfo(),
    agents: agentsWithStatus(tools.agents),
    toolchain: tools.toolchain,
    sandbox: {
      mode: SANDBOX.mode,
      terminal: terminalAllowed(req.user),
      reason: req.user.role === 'admin' ? SANDBOX.reason : undefined,
      cpus: SANDBOX.mode === 'docker' ? CONFIG.sandboxCpus : null,
      memory: SANDBOX.mode === 'docker' ? CONFIG.sandboxMemory : null,
    },
    chainNetwork: CONFIG.chainNetwork,
    chainId: CHAIN.id,
    templates: TEMPLATES,
    mode: CONFIG.mode,
  });
});

app.post('/api/me/wallet/nonce', authRequired, (req, res) => {
  if (!isEvmAddress(String(req.body?.address || '').trim())) return res.status(400).json({ error: 'invalid_address' });
  const address = normAddress(req.body.address);
  res.json(issueNonce(req, address, 'link', req.user.id));
});

app.post('/api/me/wallet', authRequired, (req, res) => {
  if (!isEvmAddress(String(req.body?.address || '').trim())) return res.status(400).json({ error: 'invalid_address' });
  const address = normAddress(req.body.address);
  const entry = consumeNonce(req.body?.nonce, address, 'link', req.body?.signature);
  if (entry.userId !== req.user.id) return res.status(400).json({ error: 'invalid_nonce' });
  const other = findUserByWallet(address);
  if (other && other.id !== req.user.id) return res.status(409).json({ error: 'wallet_in_use' });
  req.user.wallet = address;
  saveDb();
  res.json({ user: publicUser(req.user) });
});

app.delete('/api/me/wallet', authRequired, (req, res) => {
  if (!req.user.password) return res.status(400).json({ error: 'wallet_is_only_login' });
  req.user.wallet = null;
  saveDb();
  res.json({ user: publicUser(req.user) });
});

app.post('/api/me/email', authRequired, (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || email.length > 200) return res.status(400).json({ error: 'invalid_email' });
  const other = findUserByEmail(email);
  if (other && other.id !== req.user.id) return res.status(409).json({ error: 'email_exists' });
  if (!req.user.password) {
    if (password.length < 8 || password.length > 200) return res.status(400).json({ error: 'weak_password' });
    req.user.password = hashPassword(password);
  }
  req.user.email = email;
  saveDb();
  res.json({ user: publicUser(req.user) });
});

app.post('/api/me/password', authRequired, (req, res) => {
  const current = String(req.body?.current || '');
  const next = String(req.body?.password || '');
  if (req.user.password && !verifyPassword(current, req.user.password)) return res.status(401).json({ error: 'invalid_credentials' });
  if (next.length < 8 || next.length > 200) return res.status(400).json({ error: 'weak_password' });
  req.user.password = hashPassword(next);
  req.user.sessionVersion += 1; // log out other sessions
  saveDb();
  res.setHeader('Set-Cookie', makeCookie(req, req.user));
  res.json({ ok: true });
});

// --- billing --------------------------------------------------------
app.get('/api/billing', authRequired, (req, res) => {
  res.json(billing.userSummary(req.user));
});

app.post('/api/billing/quote', authRequired, rateLimit, asyncRoute(async (req, res) => {
  res.json(await billing.createQuote(req.user, { usd: req.body?.usd, token: String(req.body?.token || '') }));
}));

app.post('/api/billing/submit', authRequired, asyncRoute(async (req, res) => {
  const payment = await billing.submitPayment(req.user, { quoteId: req.body?.quoteId, transaction: req.body?.transaction });
  res.json({ payment, balance: Math.round((req.user.credits || 0) * 100) / 100 });
}));

app.post('/api/billing/confirm', authRequired, asyncRoute(async (req, res) => {
  const payment = await billing.confirmPayment(req.user, { quoteId: req.body?.quoteId, signature: req.body?.signature });
  res.json({ payment, balance: Math.round((req.user.credits || 0) * 100) / 100 });
}));

// --- machine --------------------------------------------------------
function machineInfo() {
  let disk = null;
  try {
    const st = fs.statfsSync(DATA_DIR);
    disk = { total: st.blocks * st.bsize, free: st.bavail * st.bsize };
  } catch {}
  return {
    cpus: os.cpus().length,
    model: os.cpus()[0]?.model || 'CPU',
    totalMem: os.totalmem(),
    freeMem: os.freemem(),
    platform: process.platform,
    arch: process.arch,
    uptime: process.uptime(),
    disk,
  };
}

// --- projects -------------------------------------------------------
function listProjects(userId) {
  const dir = userWorkspace(userId);
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
    .map((e) => {
      const abs = path.join(dir, e.name);
      let updatedAt = null;
      try { updatedAt = fs.statSync(abs).mtime.toISOString(); } catch {}
      return { name: e.name, updatedAt };
    })
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}

app.get('/api/projects', authRequired, (req, res) => {
  res.json({ projects: listProjects(req.user.id) });
});

app.get('/api/templates', authRequired, (req, res) => {
  res.json({ templates: TEMPLATES });
});

app.post('/api/projects', authRequired, asyncRoute(async (req, res) => {
  const name = assertProjectName(String(req.body?.name || '').trim());
  const templateId = String(req.body?.template || 'blank');
  const template = TEMPLATES.find((t) => t.id === templateId);
  if (!template) return res.status(400).json({ error: 'invalid_template' });
  if (listProjects(req.user.id).length >= 50) return res.status(400).json({ error: 'too_many_projects' });
  const dir = path.join(userWorkspace(req.user.id), name);
  if (fs.existsSync(dir)) return res.status(409).json({ error: 'project_exists' });
  await fsp.mkdir(dir, { recursive: true });
  if (template.id === 'blank') {
    await fsp.writeFile(path.join(dir, 'README.md'), `# ${name}\n\nCreated with Elyde.\n`);
  } else {
    await copyTemplate(template.id, dir);
    const readme = path.join(dir, 'README.md');
    try {
      const text = await fsp.readFile(readme, 'utf8');
      await fsp.writeFile(readme, text.replaceAll('{{PROJECT_NAME}}', name));
    } catch {}
  }
  res.json({ project: { name, template: template.id } });
}));

app.post('/api/projects/clone', authRequired, asyncRoute(async (req, res) => {
  const url = String(req.body?.url || '').trim();
  if (!/^https:\/\/[^\s]+$/i.test(url) || url.length > 500) return res.status(400).json({ error: 'invalid_git_url' });
  let name = String(req.body?.name || '').trim();
  if (!name) name = url.replace(/\.git$/, '').split('/').pop() || 'project';
  name = name.replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 48);
  if (!NAME_RE.test(name)) return res.status(400).json({ error: 'invalid_project_name' });
  const dir = path.join(userWorkspace(req.user.id), name);
  if (fs.existsSync(dir)) return res.status(409).json({ error: 'project_exists' });

  const result = await new Promise((resolve) => {
    const child = spawn('git', ['-c', 'protocol.file.allow=never', 'clone', '--depth', '1', '--', url, dir], {
      timeout: 120000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; if (stderr.length > 4000) stderr = stderr.slice(-4000); });
    child.on('error', (e) => resolve({ ok: false, message: e.message }));
    child.on('close', (code) => resolve({ ok: code === 0, message: stderr }));
  });
  if (!result.ok) return res.status(400).json({ error: 'clone_failed', message: result.message });
  res.json({ project: { name } });
}));

app.delete('/api/projects/:name', authRequired, asyncRoute(async (req, res) => {
  const name = assertProjectName(req.params.name);
  const dir = path.join(userWorkspace(req.user.id), name);
  if (!fs.existsSync(dir)) return res.status(404).json({ error: 'not_found' });
  await fsp.rm(dir, { recursive: true, force: true });
  res.json({ ok: true });
}));

app.get('/api/projects/:name/tree', authRequired, asyncRoute(async (req, res) => {
  const name = assertProjectName(req.params.name);
  const dir = path.join(userWorkspace(req.user.id), name);
  if (!fs.existsSync(dir)) return res.status(404).json({ error: 'not_found' });
  res.json({ tree: await buildTree(dir, dir) });
}));

app.get('/api/projects/:name/file', authRequired, asyncRoute(async (req, res) => {
  const name = assertProjectName(req.params.name);
  const base = path.join(userWorkspace(req.user.id), name);
  if (!fs.existsSync(base)) return res.status(404).json({ error: 'not_found' });
  const file = safeJoin(base, String(req.query.path || ''));
  const st = await fsp.stat(file).catch(() => null);
  if (!st || !st.isFile()) return res.status(404).json({ error: 'not_found' });
  if (st.size > 2 * 1024 * 1024) return res.status(413).json({ error: 'file_too_large' });
  const buf = await fsp.readFile(file);
  if (buf.includes(0)) return res.json({ binary: true, size: st.size });
  res.json({ content: buf.toString('utf8'), size: st.size });
}));

app.put('/api/projects/:name/file', authRequired, asyncRoute(async (req, res) => {
  const name = assertProjectName(req.params.name);
  const base = path.join(userWorkspace(req.user.id), name);
  if (!fs.existsSync(base)) return res.status(404).json({ error: 'not_found' });
  const rel = String(req.body?.path || '');
  if (!rel) return res.status(400).json({ error: 'invalid_path' });
  const content = String(req.body?.content ?? '');
  if (Buffer.byteLength(content) > 2 * 1024 * 1024) return res.status(413).json({ error: 'file_too_large' });
  const file = safeJoin(base, rel);
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, content, 'utf8');
  features.history.noteEdit(req.user, name, rel);
  res.json({ ok: true });
}));

// --- preview --------------------------------------------------------
// Static files, preferring a built folder when one exists. This makes
// `npm run build` + reload usable without a dev-server proxy.
const PREVIEW_BUILDS = ['dist', 'build', 'out'];

function previewRoot(projectDir) {
  for (const dir of PREVIEW_BUILDS) {
    const candidate = path.join(projectDir, dir);
    if (fs.existsSync(path.join(candidate, 'index.html'))) return candidate;
  }
  return projectDir;
}

app.use('/preview', authRequired, async (req, res) => {
  try {
    const urlPath = decodeURIComponent(req.path.replace(/^\/+/, ''));
    const [projectName, ...rest] = urlPath.split('/');
    if (!projectName) return res.status(400).send('Missing project');
    assertProjectName(projectName);
    const projectDir = path.join(userWorkspace(req.user.id), projectName);
    if (!fs.existsSync(projectDir)) return res.status(404).send('Project not found');
    const root = previewRoot(projectDir);
    const rel = rest.join('/') || 'index.html';
    let abs = safeJoin(root, rel);
    let st = await fsp.stat(abs).catch(() => null);
    if (st?.isDirectory()) {
      abs = path.join(abs, 'index.html');
      st = await fsp.stat(abs).catch(() => null);
    }
    // Single-page apps: an extensionless route that is not a file falls back to index.html.
    if (!st?.isFile() && !path.extname(rel) && String(req.headers.accept || '').includes('text/html')) {
      abs = path.join(root, 'index.html');
      st = await fsp.stat(abs).catch(() => null);
    }
    if (!st?.isFile()) {
      return res.status(404).type('html').send('<!doctype html><meta charset="utf-8"><title>No preview</title><body style="font:15px system-ui;background:#171717;color:#f1f1f2;padding:40px"><h1>No preview yet</h1><p>Add an <code>index.html</code> to this project, or run your build so a <code>dist/</code>, <code>build/</code> or <code>out/</code> folder exists, then reload.</p><p>For a Vite, Next or anvil dev server, use the Dev server button above the preview to copy an SSH tunnel command.</p></body>');
    }
    res.setHeader('Cache-Control', 'no-store');
    res.type(MIME[path.extname(abs).toLowerCase()] || 'application/octet-stream');
    res.sendFile(abs);
  } catch (err) {
    res.status(err.status || 500).send('Preview error');
  }
});

// --- admin ----------------------------------------------------------
app.get('/api/admin/overview', adminRequired, asyncRoute(async (req, res) => {
  const users = await Promise.all(allUsers().map(async (u) => ({
    ...publicUser(u),
    disabled: u.disabled,
    invite: u.invite || null,
    projects: listProjects(u.id).length,
    diskBytes: await dirSize(userWorkspace(u.id)),
    terminals: sessions.get(u.id) || 0,
    metered: billing.isBillable(u),
  })));
  users.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  const invites = Object.values(db.invites)
    .map((i) => ({ ...i, state: inviteState(i) }))
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  res.json({
    users,
    invites,
    limits: { maxUsers: CONFIG.maxUsers, activeUsers: allUsers().filter((u) => !u.disabled).length, inviteRequired: CONFIG.inviteRequired },
    sandbox: { mode: SANDBOX.mode, reason: SANDBOX.reason, image: CONFIG.sandboxImage, cpus: CONFIG.sandboxCpus, memory: CONFIG.sandboxMemory, allowLocalShell: CONFIG.allowLocalShell },
    terminals: [...sessions.values()].reduce((a, b) => a + b, 0),
    billing: billing.adminSummary(),
  });
}));

app.put('/api/admin/settings', adminRequired, (req, res) => {
  res.json({ settings: billing.updateSettings(req.body || {}) });
});

app.post('/api/admin/invites', adminRequired, (req, res) => {
  const count = Math.max(1, Math.min(30, Number(req.body?.count) || 1));
  const maxUses = Math.max(1, Math.min(30, Number(req.body?.maxUses) || 1));
  const days = Number(req.body?.expiresInDays) || 0;
  const note = String(req.body?.note || '').slice(0, 80);
  const created = [];
  for (let i = 0; i < count; i++) {
    let code;
    do { code = newInviteCode(); } while (db.invites[code]);
    db.invites[code] = {
      code,
      note,
      maxUses,
      uses: 0,
      usedBy: [],
      revoked: false,
      createdBy: req.user.id,
      createdAt: new Date().toISOString(),
      expiresAt: days > 0 ? new Date(Date.now() + days * 86400000).toISOString() : null,
    };
    created.push(db.invites[code]);
  }
  saveDb();
  res.json({ invites: created });
});

app.delete('/api/admin/invites/:code', adminRequired, (req, res) => {
  const invite = findInvite(req.params.code);
  if (!invite) return res.status(404).json({ error: 'not_found' });
  invite.revoked = true;
  saveDb();
  res.json({ ok: true });
});

app.patch('/api/admin/users/:id', adminRequired, (req, res) => {
  const user = db.users[req.params.id];
  if (!user) return res.status(404).json({ error: 'not_found' });
  const body = req.body || {};
  const isSelf = user.id === req.user.id;
  if (body.role !== undefined) {
    if (!['admin', 'user'].includes(body.role)) return res.status(400).json({ error: 'invalid_role' });
    if (isSelf && body.role !== 'admin') return res.status(400).json({ error: 'cannot_demote_self' });
    user.role = body.role;
  }
  if (body.disabled !== undefined) {
    if (isSelf) return res.status(400).json({ error: 'cannot_disable_self' });
    if (!body.disabled && user.disabled && allUsers().filter((u) => !u.disabled).length >= CONFIG.maxUsers) {
      return res.status(400).json({ error: 'user_limit_reached' });
    }
    user.disabled = Boolean(body.disabled);
    if (user.disabled) {
      user.sessionVersion += 1;
      killUserTerminals(user.id);
    }
  }
  if (body.credits !== undefined) {
    const credits = Number(body.credits);
    if (!Number.isFinite(credits) || credits < 0 || credits > 1e6) return res.status(400).json({ error: 'invalid_credits' });
    const target = Math.round(credits * 100) / 100;
    if (target !== user.credits) billing.adjustCredit(user, target - (user.credits || 0), 'Set by admin', req.user.id);
  }
  if (body.logout) {
    user.sessionVersion += 1;
    killUserTerminals(user.id);
  }
  saveDb();
  res.json({ user: publicUser(user) });
});

app.delete('/api/admin/users/:id', adminRequired, asyncRoute(async (req, res) => {
  const user = db.users[req.params.id];
  if (!user) return res.status(404).json({ error: 'not_found' });
  if (user.id === req.user.id) return res.status(400).json({ error: 'cannot_delete_self' });
  killUserTerminals(user.id);
  removeSandbox(user.id);
  delete db.users[user.id];
  saveDb();
  if (!FLAT_WORKSPACE) await fsp.rm(path.join(WORKSPACES, user.id), { recursive: true, force: true });
  res.json({ ok: true });
}));

app.post('/api/admin/tools/refresh', adminRequired, (req, res) => {
  res.json(getTools(true));
});

// --- one-click deploy, parallel agent tasks, project history (features.mjs) ---
const features = installFeatures(app, {
  CONFIG, CHAIN, DATA_DIR, SANDBOX, AGENTS,
  authRequired, asyncRoute, httpError, assertProjectName, userWorkspace, safeJoin,
  terminalAllowed, ensureContainer, which,
  touch: (userId) => lastActivity.set(userId, Date.now()),
  // users with an open terminal, or active in the last 10 minutes: their projects get auto-checkpoints
  activeUsers: () => {
    const cutoff = Date.now() - 10 * 60 * 1000;
    return allUsers().filter((u) => !u.disabled && ((sessions.get(u.id) || 0) > 0 || (lastActivity.get(u.id) || 0) > cutoff));
  },
});

app.use('/api', (req, res) => res.status(404).json({ error: 'not_found' }));

// --- static site ----------------------------------------------------
if (CONFIG.mode === 'personal') {
  app.get('/', (req, res) => res.redirect(302, '/app/'));
}
app.use(express.static(ROOT, {
  extensions: ['html'],
  dotfiles: 'ignore',
  setHeaders(res, filePath) {
    if (filePath.includes(`${path.sep}app${path.sep}`)) res.setHeader('Cache-Control', 'no-cache');
  },
}));

// --- errors ---------------------------------------------------------
app.use((err, req, res, next) => {
  const status = err.status || err.statusCode || 500;
  const expected = Boolean(err.status || err.statusCode); // errors we raised on purpose carry a status + code
  if (!expected) console.error(err);
  res.status(status).json({ error: expected ? err.message || 'bad_request' : 'server_error', detail: expected ? err.detail : undefined });
});

/* ------------------------------------------------------------------ */
/*  WebSocket terminal                                                 */
/* ------------------------------------------------------------------ */

const server = createServer(app);
const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
const sessions = new Map(); // userId -> count
const liveTerminals = new Map(); // userId -> Set<{ ws, term }>

function killUserTerminals(userId, notice = null) {
  for (const t of liveTerminals.get(userId) || []) {
    if (notice) {
      try { t.ws.send(JSON.stringify({ type: 'blocked', reason: notice.reason, message: notice.message })); } catch {}
    }
    try { t.ws.close(4001, 'session revoked'); } catch {}
    try { t.term.kill(); } catch {}
  }
}

function originAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // non-browser clients still need a valid session cookie
  if (CONFIG.allowedOrigins.includes(origin)) return true;
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (url.pathname !== '/ws/terminal') {
    socket.destroy();
    return;
  }
  if (!originAllowed(req)) {
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    socket.destroy();
    return;
  }
  const user = userFromRequest(req);
  if (!user) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }
  const count = sessions.get(user.id) || 0;
  if (count >= CONFIG.maxTerminalsPerUser) {
    socket.write('HTTP/1.1 429 Too Many Requests\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit('connection', ws, req, user, url);
  });
});

function spawnTerminal(user, project) {
  const workspace = userWorkspace(user.id);
  let projectDir = null;
  if (project) {
    try {
      const dir = safeJoin(workspace, assertProjectName(project));
      if (fs.existsSync(dir)) projectDir = project;
    } catch {}
  }

  if (SANDBOX.mode === 'docker') {
    const name = ensureContainer(user);
    const cwd = projectDir ? `/home/dev/workspace/${projectDir}` : '/home/dev/workspace';
    const args = ['exec', '-it', '-w', cwd, '-e', 'TERM=xterm-256color', '-e', 'COLORTERM=truecolor', name, 'bash', '-l'];
    const term = pty.spawn('docker', args, { name: 'xterm-256color', cols: 100, rows: 30, cwd: workspace, env: process.env });
    return { term, cwd, shell: 'bash (sandbox)' };
  }

  const cwd = projectDir ? path.join(workspace, projectDir) : workspace;
  const shell = IS_WIN ? 'powershell.exe' : 'bash';
  const args = IS_WIN ? ['-NoLogo', '-NoProfile'] : ['-l'];
  const localBin = path.join(__dirname, 'node_modules', '.bin');
  const termEnv = {
    ...process.env,
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
    ELYDE: '1',
    ELYDE_NETWORK: CONFIG.chainNetwork,
    PATH: `${localBin}${path.delimiter}${process.env.PATH || ''}`,
  };
  const term = pty.spawn(shell, args, { name: 'xterm-256color', cols: 100, rows: 30, cwd, env: termEnv });
  return { term, cwd, shell };
}

const OUT_OF_CREDIT_MSG = 'Your credit is used up. Top up with SOL or USDC from Account → Billing to reopen your terminal.';

// Hourly metering: charged per minute while at least one terminal is open.
setInterval(() => {
  const active = [];
  for (const [userId, count] of sessions) if (count > 0 && db.users[userId]) active.push(db.users[userId]);
  billing.meterTick(active, (user) => killUserTerminals(user.id, { reason: 'out_of_credit', message: OUT_OF_CREDIT_MSG }));
}, Number(env('METER_TICK_MS', 60 * 1000))).unref(); // each tick bills one minute (lower only for tests)

// Re-check payments whose browser went away before confirmation.
setInterval(() => { billing.sweep((id) => db.users[id]).catch(() => {}); }, 20 * 1000).unref();

wss.on('connection', (ws, req, user, url) => {
  const send = (obj) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj)); };

  if (!terminalAllowed(user)) {
    send({
      type: 'blocked',
      message: 'Terminal access is disabled until the admin enables sandboxed workspaces (Docker). Files, templates and preview still work.',
    });
    ws.close();
    return;
  }

  if (!billing.canUseTerminal(user)) {
    send({ type: 'blocked', reason: 'out_of_credit', message: OUT_OF_CREDIT_MSG });
    ws.close();
    return;
  }

  sessions.set(user.id, (sessions.get(user.id) || 0) + 1);
  lastActivity.set(user.id, Date.now());
  const project = url.searchParams.get('project');

  let spawned;
  try {
    spawned = spawnTerminal(user, project);
  } catch (err) {
    sessions.set(user.id, Math.max(0, (sessions.get(user.id) || 1) - 1));
    console.error('terminal spawn failed', err);
    send({ type: 'error', message: 'Could not start your workspace terminal. Ask the admin to check the server logs.' });
    ws.close();
    return;
  }
  const { term, cwd, shell } = spawned;
  const entry = { ws, term };
  if (!liveTerminals.has(user.id)) liveTerminals.set(user.id, new Set());
  liveTerminals.get(user.id).add(entry);

  send({ type: 'ready', cwd: SANDBOX.mode === 'docker' ? cwd : undefined, project: project || null, shell, sandbox: SANDBOX.mode });

  term.onData((data) => send({ type: 'data', data }));
  term.onExit(({ exitCode }) => {
    send({ type: 'exit', code: exitCode });
    ws.close();
  });

  let closed = false;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    try { term.kill(); } catch {}
    liveTerminals.get(user.id)?.delete(entry);
    sessions.set(user.id, Math.max(0, (sessions.get(user.id) || 1) - 1));
    lastActivity.set(user.id, Date.now());
  };

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(String(raw)); } catch { return; }
    lastActivity.set(user.id, Date.now());
    if (msg.type === 'input' && typeof msg.data === 'string') term.write(msg.data);
    else if (msg.type === 'resize' && Number.isFinite(msg.cols) && Number.isFinite(msg.rows)) {
      try { term.resize(Math.max(20, Math.min(400, msg.cols)), Math.max(5, Math.min(200, msg.rows))); } catch {}
    } else if (msg.type === 'ping') send({ type: 'pong' });
  });

  ws.on('close', cleanup);
  ws.on('error', cleanup);
});

/* ------------------------------------------------------------------ */
/*  CLI helpers: --make-admin <email> | --invite [n] | --reset-password <email> [pw] */
/* ------------------------------------------------------------------ */

const argv = process.argv.slice(2);
if (argv[0] === '--make-admin') {
  const target = String(argv[1] || '').toLowerCase();
  const user = findUserByEmail(target) || findUserByWallet(argv[1]);
  if (!user) {
    console.error(`No user with email/wallet "${argv[1]}".`);
    process.exit(1);
  }
  user.role = 'admin';
  writeDbNow();
  console.log(`${user.email || user.wallet} is now admin.`);
  process.exit(0);
}
if (argv[0] === '--invite') {
  const n = Math.max(1, Math.min(30, Number(argv[1]) || 1));
  for (let i = 0; i < n; i++) {
    const code = newInviteCode();
    db.invites[code] = { code, note: 'cli', maxUses: 1, uses: 0, usedBy: [], revoked: false, createdBy: 'cli', createdAt: new Date().toISOString(), expiresAt: null };
    console.log(code);
  }
  writeDbNow();
  process.exit(0);
}
if (argv[0] === '--reset-password') {
  const target = String(argv[1] || '').toLowerCase();
  const user = findUserByEmail(target) || findUserByWallet(argv[1]);
  if (!user) {
    console.error(`No user with email/wallet "${argv[1]}".`);
    process.exit(1);
  }
  const password = String(argv[2] || crypto.randomBytes(9).toString('base64url'));
  if (password.length < 8) {
    console.error('Password must be at least 8 characters.');
    process.exit(1);
  }
  user.password = hashPassword(password);
  user.sessionVersion = (user.sessionVersion || 1) + 1; // revoke existing sessions
  writeDbNow();
  console.log(`Password reset for ${user.email || user.wallet}.`);
  console.log(`New password: ${password}`);
  process.exit(0);
}

/* ------------------------------------------------------------------ */
/*  Start / stop                                                       */
/* ------------------------------------------------------------------ */

function shutdown() {
  clearTimeout(saveTimer);
  try { writeDbNow(); } catch {}
  for (const userId of liveTerminals.keys()) killUserTerminals(userId);
  try { features.shutdown(); } catch {}
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

getTools(true);

server.listen(CONFIG.port, CONFIG.host, () => {
  const usersCount = allUsers().length;
  console.log('\n  Elyde server');
  console.log(`  Site      : http://${CONFIG.host}:${CONFIG.port}/`);
  console.log(`  App       : http://${CONFIG.host}:${CONFIG.port}/app/`);
  console.log(`  Bind      : ${CONFIG.host}${CONFIG.host === '127.0.0.1' ? ' (local only)' : ''}`);
  console.log(`  Mode      : ${CONFIG.mode}${CONFIG.mode === 'personal' ? ' (single owner)' : ''}`);
  if (CONFIG.mode === 'hosted') console.log(`  Users     : ${usersCount}/${CONFIG.maxUsers}${CONFIG.inviteRequired ? ' (invite only)' : ''}`);
  console.log(`  Sandbox   : ${SANDBOX.mode} — ${SANDBOX.reason}`);
  if (SANDBOX.mode === 'local' && CONFIG.mode === 'hosted') {
    console.log(`  Terminals : ${CONFIG.allowLocalShell ? 'ALL USERS get a shell on THIS machine (ALLOW_LOCAL_SHELL=1)' : 'admins only (build the Docker sandbox to open terminals to everyone)'}`);
  }
  if (!hasAdmin()) console.log(`  Setup     : no owner yet — the first account created becomes admin${CONFIG.setupCode ? ` (setup code ${CONFIG.setupCode})` : ''}.`);
  console.log(`  Chain     : ${CHAIN.name} (${CHAIN.id})`);
  const bs = billing.publicSettings();
  if (CONFIG.mode === 'hosted') console.log(`  Billing   : ${bs.treasuryWallet ? `top-ups to ${bs.treasuryWallet} on ${bs.paymentCluster}` : 'top-ups OFF (set the treasury wallet in Admin)'} · ${bs.meteringEnabled ? `$${bs.hourlyRate}/h while a terminal is open` : 'metering off'}`);
  console.log(`  Data      : ${DATA_DIR}\n`);
});

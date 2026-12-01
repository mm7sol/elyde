// End-to-end API check. Start the server first (npm start), then: node test-api.mjs
// Uses a throwaway DATA_DIR if you start the server with DATA_DIR=data-test.
import WebSocket from 'ws';
import crypto from 'node:crypto';
import { secp256k1 } from '@noble/curves/secp256k1';
import { keccak_256 } from '@noble/hashes/sha3';

const BASE = process.env.BASE || 'http://127.0.0.1:3100';
let failures = 0;
const check = (label, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${extra ? '  ' + extra : ''}`);
  if (!cond) failures += 1;
};

function client() {
  let cookie = '';
  return async function req(path, opts = {}) {
    const headers = { ...(opts.headers || {}), cookie };
    let body = opts.body;
    if (body && typeof body !== 'string') {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(body);
    }
    const res = await fetch(BASE + path, { ...opts, body, headers, redirect: 'manual' });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const type = res.headers.get('content-type') || '';
    const data = type.includes('json') ? await res.json() : await res.text();
    return { status: res.status, data, cookie: () => cookie };
  };
}

// EVM test wallet: signs like MetaMask's personal_sign (EIP-191)
function newWallet() {
  const priv = secp256k1.utils.randomPrivateKey();
  const pub = secp256k1.getPublicKey(priv, false);
  const address = '0x' + Buffer.from(keccak_256(pub.slice(1))).subarray(-20).toString('hex');
  const sign = (message) => {
    const msg = Buffer.from(message, 'utf8');
    const h = keccak_256(Buffer.concat([Buffer.from(`\x19Ethereum Signed Message:\n${msg.length}`, 'utf8'), msg]));
    const sig = secp256k1.sign(h, priv);
    return '0x' + Buffer.from(sig.toCompactRawBytes()).toString('hex') + (27 + sig.recovery).toString(16);
  };
  return { address, sign };
}

function wsTerminal(cookie, { origin, project } = {}) {
  return new Promise((resolve) => {
    const q = project ? `?project=${project}` : '';
    const headers = { cookie };
    if (origin) headers.origin = origin;
    const ws = new WebSocket(BASE.replace('http', 'ws') + '/ws/terminal' + q, { headers });
    const msgs = [];
    let out = '';
    const done = (status) => { clearTimeout(t); try { ws.close(); } catch {} resolve({ status, msgs, out }); };
    const t = setTimeout(() => done('timeout'), 7000);
    ws.on('open', () => setTimeout(() => ws.send(JSON.stringify({ type: 'input', data: 'echo HELLO_$((40+2))\r' })), 800));
    ws.on('message', (raw) => {
      const m = JSON.parse(String(raw));
      msgs.push(m.type);
      if (m.type === 'data') { out += m.data; if (out.includes('HELLO_42')) done('ok'); }
      if (m.type === 'blocked') done('blocked');
    });
    ws.on('unexpected-response', (req, res) => done(`http_${res.statusCode}`));
    ws.on('error', (e) => done(`error ${e.message}`));
  });
}

const stamp = Date.now();

// 1. bootstrap: first account becomes admin, no invite needed
const admin = client();
let r = await admin('/api/config');
check('config: bootstrap mode on empty db', r.data.bootstrap === true);
r = await admin('/api/auth/signup', { method: 'POST', body: { email: `admin-${stamp}@x.io`, password: 'password123' } });
check('first signup becomes admin', r.status === 200 && r.data.user.role === 'admin', JSON.stringify(r.data));

// 2. invite required afterwards
const u1 = client();
r = await u1('/api/auth/signup', { method: 'POST', body: { email: `u1-${stamp}@x.io`, password: 'password123' } });
check('signup without invite is refused', r.status === 403 && r.data.error === 'invite_required');
r = await u1('/api/auth/signup', { method: 'POST', body: { email: `u1-${stamp}@x.io`, password: 'password123', invite: 'CTC-NOPE-NOPE' } });
check('signup with bad invite is refused', r.status === 403 && r.data.error === 'invalid_invite');

r = await admin('/api/admin/invites', { method: 'POST', body: { count: 2, maxUses: 1, note: 'test' } });
check('admin creates invites', r.status === 200 && r.data.invites.length === 2);
const [inv1, inv2] = r.data.invites.map((i) => i.code);

r = await u1('/api/auth/signup', { method: 'POST', body: { email: `u1-${stamp}@x.io`, password: 'password123', invite: inv1.toLowerCase() } });
check('signup with invite works (case-insensitive)', r.status === 200 && r.data.user.role === 'user');
r = await client()('/api/auth/signup', { method: 'POST', body: { email: `u1b-${stamp}@x.io`, password: 'password123', invite: inv1 } });
check('single-use invite cannot be reused', r.status === 403 && r.data.error === 'invalid_invite');

r = await u1('/api/admin/overview');
check('non-admin cannot reach admin API', r.status === 403);

// 3. wallet sign-in
const w = newWallet();
const wc = client();
r = await wc('/api/auth/wallet/nonce', { method: 'POST', body: { address: w.address } });
check('wallet nonce issued', r.status === 200 && r.data.message.includes(w.address));
let { nonce, message } = r.data;
r = await wc('/api/auth/wallet', { method: 'POST', body: { address: w.address, nonce, signature: w.sign(message) } });
check('new wallet without invite is refused', r.status === 403 && r.data.error === 'invite_required');
r = await wc('/api/auth/wallet', { method: 'POST', body: { address: w.address, nonce, signature: w.sign(message), invite: inv2 } });
check('nonce is single-use', r.status === 400 && r.data.error === 'invalid_nonce');
({ data: { nonce, message } } = await wc('/api/auth/wallet/nonce', { method: 'POST', body: { address: w.address } }));
const other = newWallet();
r = await wc('/api/auth/wallet', { method: 'POST', body: { address: w.address, nonce, signature: other.sign(message), invite: inv2 } });
check('wrong signature is refused', r.status === 401 && r.data.error === 'invalid_signature');
({ data: { nonce, message } } = await wc('/api/auth/wallet/nonce', { method: 'POST', body: { address: w.address } }));
r = await wc('/api/auth/wallet', { method: 'POST', body: { address: w.address, nonce, signature: w.sign(message), invite: inv2 } });
check('wallet signup with invite works', r.status === 200 && r.data.created === true && r.data.user.wallet === w.address);
const wc2 = client();
({ data: { nonce, message } } = await wc2('/api/auth/wallet/nonce', { method: 'POST', body: { address: w.address } }));
r = await wc2('/api/auth/wallet', { method: 'POST', body: { address: w.address, nonce, signature: w.sign(message) } });
check('wallet login (existing) needs no invite', r.status === 200 && r.data.created === false);

// link a wallet to an email account
const lw = newWallet();
({ data: { nonce, message } } = await u1('/api/me/wallet/nonce', { method: 'POST', body: { address: lw.address } }));
r = await u1('/api/me/wallet', { method: 'POST', body: { address: lw.address, nonce, signature: lw.sign(message) } });
check('link wallet to email account', r.status === 200 && r.data.user.wallet === lw.address);
({ data: { nonce, message } } = await admin('/api/me/wallet/nonce', { method: 'POST', body: { address: lw.address } }));
r = await admin('/api/me/wallet', { method: 'POST', body: { address: lw.address, nonce, signature: lw.sign(message) } });
check('same wallet cannot be linked twice', r.status === 409);

// 4. projects + templates
r = await u1('/api/me');
check('/api/me lists templates', r.data.templates?.some((t) => t.id === 'elysium-dapp'), r.data.templates?.map((t) => t.id).join(','));
check('/api/me reports sandbox', typeof r.data.sandbox?.mode === 'string', JSON.stringify(r.data.sandbox));
for (const t of ['elysium-dapp', 'foundry-counter', 'erc20-token']) {
  r = await u1('/api/projects', { method: 'POST', body: { name: `p-${t}`, template: t } });
  check(`create project from ${t}`, r.status === 200, JSON.stringify(r.data));
}
r = await u1('/api/projects/p-erc20-token/tree');
check('template files copied (incl. dotfiles shown)', JSON.stringify(r.data.tree).includes('Token.sol') && JSON.stringify(r.data.tree).includes('.gitignore'));
r = await u1('/api/projects/p-elysium-dapp/file?path=README.md');
check('README placeholder replaced', r.data.content?.startsWith('# p-elysium-dapp'));
r = await u1('/preview/p-elysium-dapp/');
check('preview serves dApp', r.status === 200 && String(r.data).includes('Connect wallet'));
r = await admin('/preview/p-elysium-dapp/');
check('other users cannot see your preview', r.status === 404);
r = await u1('/api/projects/p-elysium-dapp/file?path=../../../db.json');
check('path traversal blocked', r.status === 400);
r = await u1('/api/projects', { method: 'POST', body: { name: 'x', template: 'nope' } });
check('unknown template refused', r.status === 400);

// 5. server files never served
for (const p of ['/server/data/db.json', '/%73erver/data/db.json', '/SERVER/server.mjs', '/server%2fdata%2fdb.json', '/README.md', '/server/.env']) {
  r = await client()(p);
  check(`blocked ${p}`, r.status === 404 || r.status === 400, String(r.status));
}
r = await client()('/app/');
check('app page served', r.status === 200);

// 6. terminals
r = await u1('/api/me');
const sandboxMode = r.data.sandbox.mode;
let t = await wsTerminal((await u1('/api/me')).cookie());
if (sandboxMode === 'local') check('local mode: non-admin terminal blocked', t.status === 'blocked', t.status);
else check('docker mode: user terminal works', t.status === 'ok', t.status);
const adminCookie = (await admin('/api/me')).cookie();
t = await wsTerminal(adminCookie, { project: undefined });
check('admin terminal works', t.status === 'ok', t.status);
t = await wsTerminal(adminCookie, { origin: 'https://evil.example' });
check('cross-origin websocket refused', t.status === 'http_403', t.status);
t = await wsTerminal('');
check('anonymous websocket refused', t.status === 'http_401', t.status);

// 7. admin controls
r = await admin('/api/admin/overview');
check('admin overview', r.status === 200 && r.data.users.length >= 3, `users=${r.data.users?.length}`);
const u1id = r.data.users.find((u) => u.email === `u1-${stamp}@x.io`).id;
r = await admin(`/api/admin/users/${u1id}`, { method: 'PATCH', body: { credits: 100 } });
check('admin sets credits', r.data.user?.credits === 100);
r = await admin(`/api/admin/users/${u1id}`, { method: 'PATCH', body: { disabled: true } });
r = await u1('/api/me');
check('disabled user is logged out', r.status === 401);
r = await u1('/api/auth/login', { method: 'POST', body: { email: `u1-${stamp}@x.io`, password: 'password123' } });
check('disabled user cannot log in', r.status === 403);
r = await admin(`/api/admin/users/${u1id}`, { method: 'PATCH', body: { disabled: false } });
r = await u1('/api/auth/login', { method: 'POST', body: { email: `u1-${stamp}@x.io`, password: 'password123' } });
check('re-enabled user can log in', r.status === 200);
r = await admin(`/api/admin/invites/${inv2}`, { method: 'DELETE' });
check('revoke invite', r.status === 200);
r = await admin(`/api/admin/users/${u1id}`, { method: 'DELETE' });
check('admin deletes user', r.status === 200);
r = await u1('/api/me');
check('deleted user session gone', r.status === 401);

// 8. password change logs out other sessions
const adminB = client();
await adminB('/api/auth/login', { method: 'POST', body: { email: `admin-${stamp}@x.io`, password: 'password123' } });
r = await admin('/api/me/password', { method: 'POST', body: { current: 'password123', password: 'password456' } });
check('password change', r.status === 200);
r = await adminB('/api/me');
check('other sessions revoked after password change', r.status === 401);
r = await admin('/api/me');
check('current session kept after password change', r.status === 200);

console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
process.exit(failures ? 1 : 0);

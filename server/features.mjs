// Elyde workspace features that a classic IDE does not have:
//   1. One-click deploy   build, test and deploy a contract to Elysium with Foundry
//   2. Parallel agents    each task runs a coding agent in its own copy of the project; apply or discard the result
//   3. Project history    automatic checkpoints of every change (by agent, editor or terminal) with one-click undo
//
// Everything runs as the workspace user, in the same place as the web terminal:
// on the server itself (personal installs) or inside the user's Docker sandbox (hosted mode).

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]|\r(?!\n)/g;
const stripAnsi = (s) => s.replace(ANSI, '');
const newId = () => crypto.randomBytes(6).toString('hex');
const nowIso = () => new Date().toISOString();

/* ------------------------------------------------------------------ */
/*  Small helpers                                                      */
/* ------------------------------------------------------------------ */

/** Runs a command without a shell; resolves { code, stdout, stderr }. Never rejects. */
function exec(cmd, args, { cwd, env, input, timeout = 120000, maxBuffer = 8 * 1024 * 1024 } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (err) {
      resolve({ code: -1, stdout: '', stderr: String(err.message || err) });
      return;
    }
    const out = [];
    const errs = [];
    let size = 0;
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, timeout);
    child.stdout.on('data', (d) => { size += d.length; if (size <= maxBuffer) out.push(d); });
    child.stderr.on('data', (d) => { if (errs.length < 200) errs.push(d); });
    child.on('error', (err) => { clearTimeout(timer); resolve({ code: -1, stdout: '', stderr: String(err.message || err) }); });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(errs).toString('utf8'), truncated: size > maxBuffer });
    });
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

/** One promise chain per key: git operations on the same repository never overlap. */
function makeLock() {
  const chains = new Map();
  return (key, fn) => {
    const prev = chains.get(key) || Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    // the stored chain swallows errors (callers get them from `next`), so a failed step never becomes an unhandled rejection
    const tail = next.then(() => {}, () => {});
    chains.set(key, tail);
    tail.then(() => { if (chains.get(key) === tail) chains.delete(key); });
    return next;
  };
}

/** Keeps the last `max` lines of a stream, split on newlines, ANSI removed. */
class LineLog {
  constructor(max = 3000) { this.max = max; this.lines = []; this.base = 0; this.partial = ''; }
  push(chunk) {
    const text = this.partial + stripAnsi(String(chunk));
    const parts = text.split('\n');
    this.partial = parts.pop();
    if (this.partial.length > 4000) { parts.push(this.partial); this.partial = ''; }
    for (const p of parts) this.add(p);
  }
  add(line) {
    this.lines.push(line.length > 2000 ? line.slice(0, 2000) + '…' : line);
    if (this.lines.length > this.max) { const drop = this.lines.length - this.max; this.lines.splice(0, drop); this.base += drop; }
  }
  flush() { if (this.partial) { this.add(this.partial); this.partial = ''; } }
  /** Lines after absolute index `since`, plus the next index to ask for. */
  since(since = 0) {
    const from = Math.max(0, Number(since) - this.base);
    return { lines: this.lines.slice(from), next: this.base + this.lines.length };
  }
  tail(n = 40) { return this.lines.slice(-n); }
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function writeJson(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

/* ------------------------------------------------------------------ */
/*  Running commands where the user's terminal runs                    */
/* ------------------------------------------------------------------ */

const HOME_BINS = ['.foundry/bin', '.npm-global/bin', '.local/bin'];

function makeRunner(ctx) {
  const { SANDBOX, CHAIN, ensureContainer, userWorkspace } = ctx;

  function localEnv(extra) {
    const home = os.homedir();
    const bins = HOME_BINS.map((b) => path.join(home, b)).filter((b) => fs.existsSync(b));
    return {
      ...process.env,
      ELYDE: '1',
      ELYDE_NETWORK: CHAIN.id === 99901 ? 'mainnet' : 'testnet',
      NO_COLOR: '1',
      FORCE_COLOR: '0',
      CI: '1',
      PATH: [...bins, process.env.PATH || ''].join(path.delimiter),
      ...extra,
    };
  }

  /**
   * Starts `command` with bash -lc in `hostCwd` (a folder inside the user's workspace).
   * Returns { child, stop() }. Output arrives on child.stdout / child.stderr.
   */
  function start(user, hostCwd, command, extraEnv = {}) {
    if (SANDBOX.mode === 'docker') {
      const name = ensureContainer(user);
      const ws = userWorkspace(user.id);
      const rel = path.relative(ws, hostCwd).split(path.sep).join('/');
      const cwd = `/home/dev/workspace${rel ? `/${rel}` : ''}`;
      const tag = `/tmp/elyde-job-${newId()}`;
      const envArgs = Object.entries({ ELYDE: '1', ELYDE_NETWORK: CHAIN.id === 99901 ? 'mainnet' : 'testnet', NO_COLOR: '1', CI: '1', ...extraEnv })
        .flatMap(([k, v]) => ['-e', `${k}=${v}`]);
      const wrapped = `echo $$ > ${tag}; exec bash -lc ${shellQuote(command)}`;
      const child = spawn('docker', ['exec', '-w', cwd, ...envArgs, name, 'bash', '-c', wrapped], { stdio: ['ignore', 'pipe', 'pipe'] });
      const stop = () => {
        spawn('docker', ['exec', name, 'bash', '-c', `p=$(cat ${tag} 2>/dev/null) && { pkill -TERM -P "$p"; kill -TERM "$p"; }; rm -f ${tag}`], { stdio: 'ignore' });
        setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 4000).unref();
      };
      return { child, stop };
    }
    const child = spawn('bash', ['-lc', command], { cwd: hostCwd, env: localEnv(extraEnv), stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    const stop = () => {
      try { process.kill(-child.pid, 'SIGTERM'); } catch {}
      setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }, 4000).unref();
    };
    return { child, stop };
  }

  return { start, localEnv };
}

function shellQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

/* ------------------------------------------------------------------ */
/*  Git, used by history and tasks (never touches the user's own repo) */
/* ------------------------------------------------------------------ */

const GIT_ENV = {
  GIT_AUTHOR_NAME: 'Elyde', GIT_AUTHOR_EMAIL: 'elyde@localhost',
  GIT_COMMITTER_NAME: 'Elyde', GIT_COMMITTER_EMAIL: 'elyde@localhost',
  GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C',
};
const gitEnv = () => ({ ...process.env, ...GIT_ENV });

// Generated or heavy folders: never snapshotted, never copied into a task.
const HEAVY = ['node_modules', 'out', 'cache', 'broadcast', 'target', '.anchor', 'test-ledger', '.next', 'dist', 'build', '.cache', '.turbo', 'coverage', '__pycache__', '.venv', 'venv', '.elyde'];
const EXCLUDE_FILE = [...HEAVY.map((d) => `${d}/`), '*.log', '.DS_Store'].join('\n') + '\n';

/* ------------------------------------------------------------------ */
/*  3. History: automatic checkpoints with one-click undo              */
/* ------------------------------------------------------------------ */

const AGENT_PROCS = [
  { id: 'claude', name: 'Claude Code', re: /(^|\/)claude(\s|$)|@anthropic-ai\/claude-code/ },
  { id: 'codex', name: 'Codex', re: /(^|\/)codex(\s|$)|@openai\/codex/ },
  { id: 'gemini', name: 'Gemini CLI', re: /(^|\/)gemini(\s|$)|@google\/gemini-cli/ },
  { id: 'opencode', name: 'OpenCode', re: /(^|\/)opencode(\s|$)|opencode-ai/ },
  { id: 'grok', name: 'Grok Build', re: /(^|\/)grok(\s|$)|@xai-official\/grok/ },
];
const agentName = (id) => AGENT_PROCS.find((a) => a.id === id)?.name || null;

function setupHistory(app, ctx) {
  const { authRequired, asyncRoute, httpError, assertProjectName, userWorkspace, SANDBOX } = ctx;
  const lock = makeLock();
  const pendingEdits = new Map(); // `${userId}/${project}` -> { timer, files:Set }
  let timer = null;

  const projectDir = (user, project) => path.join(userWorkspace(user.id), project);
  const gitDir = (user, project) => path.join(userWorkspace(user.id), '.elyde', 'history', `${project}.git`);

  function git(user, project, args, opts = {}) {
    return exec('git', ['--git-dir', gitDir(user, project), '--work-tree', projectDir(user, project), '-c', 'core.quotepath=false', ...args], { env: gitEnv(), cwd: projectDir(user, project), ...opts });
  }

  async function ensureRepo(user, project) {
    const gd = gitDir(user, project);
    if (fs.existsSync(path.join(gd, 'HEAD'))) return;
    await fsp.mkdir(path.dirname(gd), { recursive: true });
    const r = await exec('git', ['init', '-q', '--bare', gd], { env: gitEnv() });
    if (r.code !== 0) throw new Error(`history_init_failed: ${r.stderr.trim()}`);
    await fsp.mkdir(path.join(gd, 'info'), { recursive: true });
    await fsp.writeFile(path.join(gd, 'info', 'exclude'), EXCLUDE_FILE);
    await exec('git', ['--git-dir', gd, 'config', 'core.bare', 'false'], { env: gitEnv() });
    await exec('git', ['--git-dir', gd, 'config', 'gc.auto', '256'], { env: gitEnv() });
  }

  /** Commits the project's current state if anything changed. Returns the new commit id or null. */
  function checkpoint(user, project, label, { agent = null, source = 'auto' } = {}) {
    return lock(`${user.id}/${project}`, async () => {
      if (!fs.existsSync(projectDir(user, project))) return null;
      await ensureRepo(user, project);
      const add = await git(user, project, ['add', '-A', '--', '.'], { timeout: 60000 });
      if (add.code !== 0) return null;
      const quiet = await git(user, project, ['diff', '--cached', '--quiet']);
      const hasHead = (await git(user, project, ['rev-parse', '-q', '--verify', 'HEAD'])).code === 0;
      if (quiet.code === 0 && hasHead) return null;
      const msg = [label.slice(0, 200), '', `Elyde-Source: ${source}`, agent ? `Elyde-Agent: ${agent}` : null].filter((l) => l !== null).join('\n');
      const c = await git(user, project, ['commit', '-q', '--allow-empty', '--no-verify', '-m', msg]);
      if (c.code !== 0) return null;
      return (await git(user, project, ['rev-parse', 'HEAD'])).stdout.trim();
    });
  }

  // Which agent is working in which project right now (local installs: read /proc).
  async function agentsByProject(user) {
    const found = new Map(); // project -> agent id
    if (SANDBOX.mode === 'docker' || process.platform !== 'linux') return found;
    const ws = userWorkspace(user.id);
    let pids = [];
    try { pids = (await fsp.readdir('/proc')).filter((p) => /^\d+$/.test(p)); } catch { return found; }
    for (const pid of pids) {
      let cmd;
      try { cmd = (await fsp.readFile(`/proc/${pid}/cmdline`, 'utf8')).replace(/\0/g, ' ').trim(); } catch { continue; }
      const agent = AGENT_PROCS.find((a) => a.re.test(cmd));
      if (!agent) continue;
      let cwd;
      try { cwd = await fsp.readlink(`/proc/${pid}/cwd`); } catch { continue; }
      if (!cwd.startsWith(ws + path.sep)) continue;
      const rel = path.relative(ws, cwd).split(path.sep);
      if (rel[0] && !rel[0].startsWith('.')) found.set(rel[0], agent.id);
    }
    return found;
  }

  function listProjects(user) {
    try {
      return fs.readdirSync(userWorkspace(user.id), { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name);
    } catch { return []; }
  }

  // Every 40 s, for users with an open terminal: snapshot projects that changed.
  async function sweep() {
    for (const user of ctx.activeUsers()) {
      let agents;
      try { agents = await agentsByProject(user); } catch { agents = new Map(); }
      for (const project of listProjects(user).slice(0, 30)) {
        if (!fs.existsSync(path.join(gitDir(user, project), 'HEAD'))) {
          await checkpoint(user, project, 'Starting point', { source: 'auto' }).catch(() => {});
          continue;
        }
        const agent = agents.get(project) || null;
        const label = agent ? `${agentName(agent)} changes` : 'Changes from the terminal';
        await checkpoint(user, project, label, { agent, source: 'auto' }).catch(() => {});
      }
    }
  }
  timer = setInterval(() => { sweep().catch(() => {}); }, Number(process.env.HISTORY_TICK_MS || 40000));
  timer.unref();

  // Saves from the app's editor: one checkpoint per burst of saves.
  function noteEdit(user, project, rel) {
    const key = `${user.id}/${project}`;
    const entry = pendingEdits.get(key) || { files: new Set(), timer: null };
    entry.files.add(rel);
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      pendingEdits.delete(key);
      const files = [...entry.files];
      const label = files.length === 1 ? `Edited ${files[0]}` : `Edited ${files.length} files`;
      checkpoint(user, project, label, { source: 'edit' }).catch(() => {});
    }, 1500);
    pendingEdits.set(key, entry);
  }

  function parseLog(text) {
    // records separated by \x1e, fields by \x1f; --shortstat lines follow each record
    const out = [];
    for (const rec of text.split('\x1e')) {
      const t = rec.trim();
      if (!t) continue;
      // id \x1f subject \x1f time \x1f body (several lines) followed by the --shortstat line
      const [id, subject, at, tail = ''] = t.split('\x1f');
      const meta = {};
      for (const m of tail.matchAll(/Elyde-(Source|Agent): ([\w-]+)/g)) meta[m[1].toLowerCase()] = m[2];
      const stat = tail.match(/(\d+) files? changed(?:, (\d+) insertions?\(\+\))?(?:, (\d+) deletions?\(-\))?/);
      out.push({
        id, short: id?.slice(0, 7), label: subject, at: new Date(Number(at) * 1000).toISOString(),
        source: meta.source || 'auto', agent: meta.agent || null, agentName: agentName(meta.agent),
        files: stat ? Number(stat[1]) : 0, insertions: stat ? Number(stat[2] || 0) : 0, deletions: stat ? Number(stat[3] || 0) : 0,
      });
    }
    return out;
  }

  const project = (req) => {
    const name = assertProjectName(req.params.name);
    if (!fs.existsSync(projectDir(req.user, name))) throw httpError(404, 'not_found');
    return name;
  };
  const commitId = (raw) => {
    const id = String(raw || '');
    if (!/^[0-9a-f]{7,40}$/.test(id)) throw httpError(400, 'invalid_checkpoint');
    return id;
  };

  app.get('/api/projects/:name/history', authRequired, asyncRoute(async (req, res) => {
    const name = project(req);
    await ensureRepo(req.user, name);
    if ((await git(req.user, name, ['rev-parse', '-q', '--verify', 'HEAD'])).code !== 0) {
      await checkpoint(req.user, name, 'Starting point', { source: 'auto' });
    }
    const limit = Math.max(1, Math.min(200, Number(req.query.limit) || 60));
    const r = await git(req.user, name, ['log', `-n${limit}`, '--shortstat', '--format=%x1e%H%x1f%s%x1f%ct%x1f%b']);
    res.json({ checkpoints: r.code === 0 ? parseLog(r.stdout) : [] });
  }));

  app.get('/api/projects/:name/history/:id', authRequired, asyncRoute(async (req, res) => {
    const name = project(req);
    const id = commitId(req.params.id);
    const ns = await git(req.user, name, ['show', '--format=', '--no-renames', '--numstat', id]);
    if (ns.code !== 0) throw httpError(404, 'not_found');
    const st = await git(req.user, name, ['show', '--format=', '--no-renames', '--name-status', id]);
    const status = new Map(st.stdout.split('\n').filter(Boolean).map((l) => { const [s, ...p] = l.split('\t'); return [p.join('\t'), s[0]]; }));
    const files = ns.stdout.split('\n').filter(Boolean).map((l) => {
      const [a, d, ...p] = l.split('\t');
      const file = p.join('\t');
      return { path: file, status: status.get(file) || 'M', insertions: a === '-' ? null : Number(a), deletions: d === '-' ? null : Number(d), binary: a === '-' };
    });
    const patch = await git(req.user, name, ['show', '--format=', '--no-renames', '--no-color', '-U3', id], { maxBuffer: 400 * 1024 });
    res.json({ files, patch: patch.stdout, truncated: Boolean(patch.truncated) });
  }));

  app.post('/api/projects/:name/history', authRequired, asyncRoute(async (req, res) => {
    const name = project(req);
    const label = String(req.body?.label || 'Saved by hand').trim().slice(0, 120) || 'Saved by hand';
    const id = await checkpoint(req.user, name, label, { source: 'manual' });
    res.json({ id, unchanged: !id });
  }));

  // Put the whole project back the way it was at this checkpoint.
  app.post('/api/projects/:name/history/:id/restore', authRequired, asyncRoute(async (req, res) => {
    const name = project(req);
    const id = commitId(req.params.id);
    await checkpoint(req.user, name, 'Before going back in time', { source: 'auto' });
    const result = await lock(`${req.user.id}/${name}`, async () => {
      const target = await git(req.user, name, ['rev-parse', '--verify', `${id}^{commit}`]);
      if (target.code !== 0) throw httpError(404, 'not_found');
      const diff = await git(req.user, name, ['diff', '--name-status', '--no-renames', '-z', id, 'HEAD']);
      const parts = diff.stdout.split('\0').filter(Boolean);
      const restore = [];
      for (let i = 0; i < parts.length; i += 2) {
        const s = parts[i];
        const file = parts[i + 1];
        if (s === 'A') {
          // created after the checkpoint: remove it
          await fsp.rm(ctx.safeJoin(projectDir(req.user, name), file), { force: true });
        } else restore.push(file);
      }
      for (let i = 0; i < restore.length; i += 200) {
        const r = await git(req.user, name, ['checkout', id, '--', ...restore.slice(i, i + 200)]);
        if (r.code !== 0) throw Object.assign(httpError(500, 'restore_failed'), { detail: r.stderr.trim().slice(0, 300) });
      }
      return restore.length + parts.filter((p, i) => i % 2 === 0 && p === 'A').length;
    });
    const label = String(req.body?.label || '').slice(0, 80);
    const newId2 = await checkpoint(req.user, name, `Went back to ${label ? `"${label}"` : id.slice(0, 7)}`, { source: 'restore' });
    res.json({ ok: true, changed: result, id: newId2 });
  }));

  // Undo only what this checkpoint changed, keeping everything that came after.
  app.post('/api/projects/:name/history/:id/undo', authRequired, asyncRoute(async (req, res) => {
    const name = project(req);
    const id = commitId(req.params.id);
    await checkpoint(req.user, name, 'Before undo', { source: 'auto' });
    const out = await lock(`${req.user.id}/${name}`, async () => {
      const parent = await git(req.user, name, ['rev-parse', '-q', '--verify', `${id}^`]);
      if (parent.code !== 0) throw httpError(400, 'nothing_before');
      const subject = (await git(req.user, name, ['log', '-1', '--format=%s', id])).stdout.trim();
      const r = await git(req.user, name, ['revert', '--no-edit', '--no-commit', id]);
      if (r.code !== 0) {
        await git(req.user, name, ['revert', '--abort']);
        await git(req.user, name, ['reset', '-q', '--hard', 'HEAD']);
        throw Object.assign(httpError(409, 'undo_conflict'), { detail: 'Later changes touched the same lines. Use "Go back" on an older checkpoint instead.' });
      }
      const c = await git(req.user, name, ['commit', '-q', '--no-verify', '-m', `Undid "${subject.slice(0, 120)}"\n\nElyde-Source: undo`]);
      return c.code === 0;
    });
    res.json({ ok: out });
  }));

  return {
    checkpoint,
    noteEdit,
    shutdown() { clearInterval(timer); for (const e of pendingEdits.values()) clearTimeout(e.timer); },
  };
}

/* ------------------------------------------------------------------ */
/*  1. One-click deploy (Foundry, Elysium)                     */
/* ------------------------------------------------------------------ */

const NETWORKS = {
  testnet: { id: 99801, name: 'Elysium Testnet', rpc: 'https://testnet-rpc.elysium.kinetiq.xyz', explorer: 'https://elysium.kinetiq.xyz/testnet-explorer', faucet: 'https://elysium.kinetiq.xyz/testnet-faucet' },
  mainnet: { id: 99901, name: 'Elysium', rpc: 'https://rpc.elysium.kinetiq.xyz', explorer: 'https://elysium.kinetiq.xyz', faucet: null },
};
// The deploy wallet: a Foundry keystore made for Elyde, its password in a 0600 file next to it.
const KEYSTORE = 'elyde-deploy';
const PASSFILE = '~/.foundry/elyde-deploy.pass';
const WALLET_OPTS = `--account ${KEYSTORE} --password-file ${PASSFILE}`;

/** Contracts a project can deploy: `contract Name` in src/*.sol (not abstract), with constructor parameters. */
function findContracts(dir) {
  const out = [];
  const walk = (rel) => {
    let entries = [];
    try { entries = fs.readdirSync(path.join(dir, rel), { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const r = path.posix.join(rel, e.name);
      if (e.isDirectory()) { if (out.length < 40) walk(r); continue; }
      if (!e.name.endsWith('.sol')) continue;
      let src = '';
      try { src = fs.readFileSync(path.join(dir, r), 'utf8'); } catch { continue; }
      const clean = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      for (const m of clean.matchAll(/(^|[\s;}])(abstract\s+)?contract\s+([A-Za-z_]\w*)[^{]*\{/g)) {
        if (m[2]) continue;
        const name = m[3];
        // constructor of this contract: first one after its declaration
        const body = clean.slice(m.index);
        const ctor = body.match(/constructor\s*\(([^)]*)\)/);
        const params = ctor && ctor[1].trim()
          ? ctor[1].split(',').map((p) => p.trim().split(/\s+/)).map((parts) => ({ type: parts[0], name: parts[parts.length - 1] }))
          : [];
        out.push({ name, file: r, params });
      }
    }
  };
  walk('src');
  return out;
}

function setupDeploy(app, ctx, runner) {
  const { authRequired, httpError, assertProjectName, userWorkspace, terminalAllowed, CHAIN, DATA_DIR } = ctx;
  const jobs = new Map(); // id -> job
  const LAST_FILE = path.join(DATA_DIR, 'deploys.json');
  const last = readJson(LAST_FILE, {}); // `${userId}/${project}` -> { address, network, at, explorer, contract }
  const defaultNetwork = CHAIN.id === 99901 ? 'mainnet' : 'testnet';

  const detectKind = (dir) => (fs.existsSync(path.join(dir, 'foundry.toml')) ? 'foundry' : null);
  const hasTests = (dir) => {
    try { return fs.readdirSync(path.join(dir, 'test')).some((f) => f.endsWith('.sol')); } catch { return false; }
  };

  function publicJob(job, since) {
    const { lines, next } = job.log.since(since);
    return {
      id: job.id, project: job.project, network: job.network, contract: job.contract, kind: job.kind, status: job.status,
      steps: job.steps, wallet: job.wallet, balance: job.balance, result: job.result, error: job.error, warnings: job.warnings,
      startedAt: job.startedAt, endedAt: job.endedAt, lines, next,
    };
  }

  function stepsFor(job, skipTests) {
    const net = NETWORKS[job.network];
    const wallet = [
      'set -e',
      'mkdir -p ~/.foundry/keystores',
      `if [ ! -f ~/.foundry/keystores/${KEYSTORE} ]; then`,
      `  umask 077; [ -s ${PASSFILE} ] || head -c 24 /dev/urandom | base64 > ${PASSFILE}`,
      `  cast wallet new ~/.foundry/keystores ${KEYSTORE} --unsafe-password "$(cat ${PASSFILE})" >/dev/null`,
      `  echo "Created a dev wallet (Foundry keystore '${KEYSTORE}')"`,
      'fi',
      `ADDR=$(cast wallet address ${WALLET_OPTS})`,
      'echo "ELYDE_WALLET $ADDR"',
      `BAL=$(cast balance "$ADDR" --ether --rpc-url ${net.rpc})`,
      'echo "ELYDE_BALANCE $BAL"',
      // a contract deploy on this L2 costs a fraction of a cent: below this, it will fail
      'if awk "BEGIN{exit !($BAL < 0.0002)}"; then echo "ELYDE_WARN no_eth"; echo "The wallet has no HYPE on this network yet."; exit 3; fi',
    ].join('\n');
    const c = job.contractInfo;
    const args = job.args.length ? ` --constructor-args ${job.args.map(shellQuote).join(' ')}` : '';
    const steps = [
      { id: 'wallet', label: 'Wallet', cmd: wallet },
      { id: 'build', label: 'Build', cmd: 'forge build' },
    ];
    if (!skipTests && hasTests(job.dir)) steps.push({ id: 'test', label: 'Test', cmd: 'forge test' });
    steps.push({ id: 'deploy', label: 'Deploy', cmd: `forge create ${shellQuote(`${c.file}:${c.name}`)} --rpc-url ${net.rpc} ${WALLET_OPTS} --broadcast${args}` });
    return steps.map((s) => ({ ...s, status: 'pending', startedAt: null, endedAt: null }));
  }

  function runStep(job, step) {
    return new Promise((resolve) => {
      step.status = 'running';
      step.startedAt = nowIso();
      job.log.add(`$ ${step.id === 'wallet' ? 'check wallet and balance' : step.cmd.replace(WALLET_OPTS, `--account ${KEYSTORE}`)}`);
      let started;
      try {
        started = runner.start(job.user, job.dir, step.cmd);
      } catch (err) {
        job.log.add(`Could not start: ${String(err.message || err)}`);
        step.status = 'failed';
        step.endedAt = nowIso();
        resolve(false);
        return;
      }
      const { child, stop } = started;
      job.stopCurrent = stop;
      const onData = (d) => {
        const text = String(d);
        for (const m of text.matchAll(/ELYDE_WALLET (\S+)/g)) job.wallet = m[1];
        for (const m of text.matchAll(/ELYDE_BALANCE ([\d.]+)/g)) job.balance = Number(m[1]);
        for (const m of text.matchAll(/ELYDE_WARN (\w+)/g)) if (!job.warnings.includes(m[1])) job.warnings.push(m[1]);
        const addr = text.match(/Deployed to:\s*(0x[0-9a-fA-F]{40})/);
        if (addr) job.address = addr[1];
        const tx = text.match(/Transaction hash:\s*(0x[0-9a-fA-F]{64})/);
        if (tx) job.tx = tx[1];
        job.log.push(text.replace(/ELYDE_(WALLET|BALANCE|WARN) \S+\n?/g, ''));
      };
      child.stdout.on('data', onData);
      child.stderr.on('data', onData);
      child.on('error', (err) => { job.log.add(String(err.message || err)); });
      child.on('close', (code) => {
        job.log.flush();
        job.stopCurrent = null;
        step.endedAt = nowIso();
        step.status = job.stopped ? 'stopped' : code === 0 ? 'done' : 'failed';
        resolve(code === 0 && !job.stopped);
      });
    });
  }

  async function runJob(job) {
    for (const step of job.steps) {
      const ok = await runStep(job, step);
      if (!ok) {
        job.status = job.stopped ? 'stopped' : 'failed';
        job.error = job.stopped ? null : hintFor(step, job);
        for (const s of job.steps) if (s.status === 'pending') s.status = 'skipped';
        job.endedAt = nowIso();
        return;
      }
    }
    job.status = 'done';
    job.endedAt = nowIso();
    if (job.address) {
      const net = NETWORKS[job.network];
      job.result = {
        address: job.address, tx: job.tx || null, contract: job.contract, network: job.network, networkName: net.name,
        explorer: `${net.explorer}/address/${job.address}`,
      };
      last[`${job.user.id}/${job.project}`] = { ...job.result, at: job.endedAt };
      try { writeJson(LAST_FILE, last); } catch {}
    }
  }

  function hintFor(step, job) {
    const text = job.log.tail(60).join('\n');
    const net = NETWORKS[job.network];
    if (/command not found/i.test(text)) {
      return { code: 'toolchain_missing', message: 'Foundry is not installed on this server. Run the Elyde install command again to add it.' };
    }
    if (job.warnings.includes('no_eth') || /insufficient funds/i.test(text)) {
      return { code: 'no_eth', faucet: net.faucet, message: net.faucet
        ? 'Your dev wallet needs a little testnet HYPE. Copy its address, get some from the Elysium faucet, then press Deploy again.'
        : 'The wallet does not have enough HYPE on Elysium to pay for the deployment. Bridge HYPE from HyperEVM at elysium.kinetiq.xyz/bridge.' };
    }
    if (step.id === 'test') return { code: 'tests_failed', message: 'Tests failed, so nothing was deployed. Fix them, or untick "Run tests first" to deploy anyway.' };
    if (step.id === 'build') return { code: 'build_failed', message: 'The build failed. The log below shows the compiler error.' };
    if (step.id === 'deploy' && /constructor|argument/i.test(text)) return { code: 'bad_args', message: 'The contract was not deployed: check the constructor arguments.' };
    return { code: `${step.id}_failed`, message: `The ${step.label.toLowerCase()} step failed. The log below has the details.` };
  }

  const projectFor = (req) => {
    const name = assertProjectName(req.params.name);
    const dir = path.join(userWorkspace(req.user.id), name);
    if (!fs.existsSync(dir)) throw httpError(404, 'not_found');
    return { name, dir };
  };
  const runningFor = (userId, project) => [...jobs.values()].find((j) => j.user.id === userId && j.project === project && j.status === 'running');

  app.get('/api/projects/:name/deploy', authRequired, (req, res) => {
    const { name, dir } = projectFor(req);
    const kind = detectKind(dir);
    const running = runningFor(req.user.id, name);
    const contracts = kind ? findContracts(dir) : [];
    res.json({
      kind, deployable: Boolean(kind && contracts.length), contracts, hasTests: hasTests(dir),
      network: defaultNetwork, networks: Object.fromEntries(Object.entries(NETWORKS).map(([k, v]) => [k, { name: v.name, id: v.id, faucet: v.faucet }])),
      last: last[`${req.user.id}/${name}`] || null,
      running: running ? running.id : null,
    });
  });

  app.post('/api/projects/:name/deploy', authRequired, (req, res) => {
    if (!terminalAllowed(req.user)) throw httpError(403, 'terminal_disabled');
    const { name, dir } = projectFor(req);
    if (!detectKind(dir)) throw httpError(400, 'not_deployable');
    const contracts = findContracts(dir);
    const contractInfo = contracts.find((c) => c.name === req.body?.contract) || contracts[0];
    if (!contractInfo) throw httpError(400, 'not_deployable');
    if (runningFor(req.user.id, name)) throw httpError(409, 'deploy_running');
    const network = req.body?.network === 'mainnet' ? 'mainnet' : 'testnet';
    if (network === 'mainnet' && req.body?.confirm !== 'mainnet') throw httpError(400, 'confirm_mainnet');
    const args = Array.isArray(req.body?.args) ? req.body.args.map((a) => String(a)) : [];
    if (args.length !== contractInfo.params.length) throw httpError(400, 'bad_args');
    if (args.some((a) => a.length > 300 || /[\0\r\n]/.test(a))) throw httpError(400, 'bad_args');
    const job = {
      id: newId(), user: req.user, project: name, dir, kind: 'foundry', network, contract: contractInfo.name, contractInfo, args,
      status: 'running', steps: [], log: new LineLog(4000), warnings: [], wallet: null, balance: null, address: null, tx: null,
      result: null, error: null, startedAt: nowIso(), endedAt: null, stopped: false, stopCurrent: null,
    };
    job.steps = stepsFor(job, Boolean(req.body?.skipTests));
    jobs.set(job.id, job);
    ctx.touch(req.user.id);
    runJob(job).catch((err) => { job.status = 'failed'; job.error = { code: 'internal', message: String(err.message || err) }; job.endedAt = nowIso(); });
    res.json({ job: publicJob(job, 0) });
  });

  app.get('/api/deploys/:id', authRequired, (req, res) => {
    const job = jobs.get(String(req.params.id));
    if (!job || job.user.id !== req.user.id) throw httpError(404, 'not_found');
    res.json({ job: publicJob(job, req.query.since) });
  });

  app.post('/api/deploys/:id/stop', authRequired, (req, res) => {
    const job = jobs.get(String(req.params.id));
    if (!job || job.user.id !== req.user.id) throw httpError(404, 'not_found');
    if (job.status === 'running') { job.stopped = true; job.stopCurrent?.(); }
    res.json({ ok: true });
  });

  // forget finished jobs after an hour
  const gc = setInterval(() => {
    const cutoff = Date.now() - 60 * 60 * 1000;
    for (const [id, j] of jobs) if (j.status !== 'running' && Date.parse(j.endedAt || j.startedAt) < cutoff) jobs.delete(id);
  }, 5 * 60 * 1000);
  gc.unref();

  return { shutdown() { clearInterval(gc); for (const j of jobs.values()) if (j.status === 'running') { j.stopped = true; j.stopCurrent?.(); } } };
}

/* ------------------------------------------------------------------ */
/*  2. Parallel agents: one task = one agent in its own project copy   */
/* ------------------------------------------------------------------ */

// Non-interactive ("headless") commands. The prompt arrives in $ELYDE_PROMPT, never through the shell.
const HEADLESS = {
  claude: { cmd: 'claude', run: 'claude -p "$ELYDE_PROMPT" --dangerously-skip-permissions' },
  codex: { cmd: 'codex', run: 'codex exec --full-auto "$ELYDE_PROMPT"' },
  gemini: { cmd: 'gemini', run: 'gemini --yolo -p "$ELYDE_PROMPT"' },
  opencode: { cmd: 'opencode', run: 'opencode run "$ELYDE_PROMPT"' },
};

function setupTasks(app, ctx, runner, history) {
  const { authRequired, asyncRoute, httpError, assertProjectName, userWorkspace, terminalAllowed, DATA_DIR, SANDBOX, AGENTS } = ctx;
  const FILE = path.join(DATA_DIR, 'tasks.json');
  const MAX_RUNNING = Number(process.env.MAX_PARALLEL_TASKS || 4);
  const stored = readJson(FILE, {});
  const tasks = new Map();     // id -> task record (persisted)
  const live = new Map();      // id -> { log, stop, statTimer }
  const lock = makeLock();

  for (const t of Object.values(stored)) {
    if (t.status === 'running' || t.status === 'starting') { t.status = 'interrupted'; t.endedAt = t.endedAt || nowIso(); }
    tasks.set(t.id, t);
  }
  const save = () => { try { writeJson(FILE, Object.fromEntries(tasks)); } catch (err) { console.error('tasks save failed', err.message); } };
  save();

  const taskDir = (t) => path.join(userWorkspace(t.userId), '.elyde', 'tasks', t.id);
  const projectDir = (t) => path.join(userWorkspace(t.userId), t.project);
  const tgit = (t, args, opts = {}) => exec('git', ['-C', taskDir(t), '-c', 'core.quotepath=false', ...args], { env: gitEnv(), ...opts });
  const logFile = (t) => path.join(taskDir(t), '.elyde-task.log');

  async function copyProject(src, dest) {
    await fsp.mkdir(dest, { recursive: true });
    const skip = new Set([...HEAVY, '.git']);
    await fsp.cp(src, dest, {
      recursive: true,
      errorOnExist: false,
      filter: (from) => {
        const rel = path.relative(src, from);
        if (!rel) return true;
        return !rel.split(path.sep).some((part) => skip.has(part));
      },
    });
    // dependencies are shared, not copied (fast start, no extra disk)
    if (fs.existsSync(path.join(src, 'node_modules')) && !fs.existsSync(path.join(dest, 'node_modules'))) {
      try { await fsp.symlink(path.join(src, 'node_modules'), path.join(dest, 'node_modules'), 'dir'); } catch {}
    }
  }

  async function changes(t) {
    await tgit(t, ['add', '-A', '--', '.'], { timeout: 60000 });
    const ns = await tgit(t, ['diff', '--cached', '--no-renames', '--numstat', t.base]);
    const st = await tgit(t, ['diff', '--cached', '--no-renames', '--name-status', t.base]);
    const status = new Map(st.stdout.split('\n').filter(Boolean).map((l) => { const [s, ...p] = l.split('\t'); return [p.join('\t'), s[0]]; }));
    return ns.stdout.split('\n').filter(Boolean).map((l) => {
      const [a, d, ...p] = l.split('\t');
      const file = p.join('\t');
      return { path: file, status: status.get(file) || 'M', insertions: a === '-' ? null : Number(a), deletions: d === '-' ? null : Number(d) };
    }).filter((f) => f.path !== '.elyde-task.log' && f.path !== 'node_modules');
  }

  function publicTask(t, since) {
    const l = live.get(t.id);
    const out = {
      id: t.id, project: t.project, agent: t.agent, agentName: agentName(t.agent), prompt: t.prompt,
      status: t.status, createdAt: t.createdAt, startedAt: t.startedAt, endedAt: t.endedAt, exitCode: t.exitCode,
      files: t.files || [], applied: t.applied || null, error: t.error || null,
    };
    if (since !== undefined) {
      if (l) Object.assign(out, l.log.since(since));
      else {
        let lines = [];
        try { lines = fs.readFileSync(logFile(t), 'utf8').split('\n').slice(-3000); } catch {}
        out.lines = lines.slice(Math.max(0, Number(since) || 0));
        out.next = lines.length;
      }
    } else if (l) out.tail = l.log.tail(3);
    return out;
  }

  async function startTask(user, t) {
    const dir = taskDir(t);
    try {
      await copyProject(projectDir(t), dir);
      let r = await exec('git', ['init', '-q', dir], { env: gitEnv() });
      if (r.code !== 0) throw new Error(r.stderr.trim() || 'git init failed');
      await fsp.writeFile(path.join(dir, '.git', 'info', 'exclude'), `${EXCLUDE_FILE}.elyde-task.log\n`);
      await tgit(t, ['add', '-A', '--', '.'], { timeout: 120000 });
      r = await tgit(t, ['commit', '-q', '--allow-empty', '--no-verify', '-m', `Task ${t.id}: starting point`]);
      if (r.code !== 0) throw new Error(r.stderr.trim() || 'git commit failed');
      t.base = (await tgit(t, ['rev-parse', 'HEAD'])).stdout.trim();
    } catch (err) {
      t.status = 'failed';
      t.error = `Could not prepare the task copy: ${String(err.message || err).slice(0, 300)}`;
      t.endedAt = nowIso();
      save();
      return;
    }

    const log = new LineLog(3000);
    const logStream = fs.createWriteStream(logFile(t), { flags: 'a' });
    log.add(`▸ ${agentName(t.agent)} is working on its own copy of ${t.project}`);
    let started;
    try {
      // ELYDE_HEADLESS_<AGENT> lets an owner swap the command (e.g. another model flag)
      const cmd = process.env[`ELYDE_HEADLESS_${t.agent.toUpperCase()}`] || HEADLESS[t.agent].run;
      started = runner.start(user, dir, cmd, { ELYDE_PROMPT: t.prompt, ELYDE_TASK: t.id });
    } catch (err) {
      t.status = 'failed';
      t.error = `Could not start the agent: ${String(err.message || err).slice(0, 300)}`;
      t.endedAt = nowIso();
      logStream.end();
      save();
      return;
    }
    const { child, stop } = started;
    const entry = { log, stop, statTimer: null };
    live.set(t.id, entry);
    t.status = 'running';
    t.startedAt = nowIso();
    save();

    const onData = (d) => { log.push(d); logStream.write(stripAnsi(String(d))); };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', (err) => log.add(String(err.message || err)));

    entry.statTimer = setInterval(() => {
      lock(t.id, async () => { t.files = await changes(t); }).catch(() => {});
    }, 5000);

    child.on('close', async (code) => {
      clearInterval(entry.statTimer);
      log.flush();
      logStream.end();
      t.exitCode = code;
      if (t.status === 'running') t.status = t.stopRequested ? 'stopped' : code === 0 ? 'done' : 'failed';
      if (t.status === 'failed' && !t.error) t.error = `${agentName(t.agent)} exited with code ${code}. Check the log: is the agent signed in?`;
      t.endedAt = nowIso();
      try { t.files = await lock(t.id, () => changes(t)); } catch {}
      live.delete(t.id);
      save();
    });
  }

  const own = (req) => {
    const t = tasks.get(String(req.params.id));
    if (!t || t.userId !== req.user.id) throw httpError(404, 'not_found');
    return t;
  };

  app.get('/api/tasks/agents', authRequired, (req, res) => {
    res.json({
      agents: AGENTS.map((a) => ({
        id: a.id, name: a.name,
        headless: Boolean(HEADLESS[a.id]),
        installed: SANDBOX.mode === 'docker' ? null : Boolean(ctx.which(a.cmd)),
      })),
      maxRunning: MAX_RUNNING,
    });
  });

  app.get('/api/projects/:name/tasks', authRequired, (req, res) => {
    const name = assertProjectName(req.params.name);
    const list = [...tasks.values()].filter((t) => t.userId === req.user.id && t.project === name)
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .map((t) => publicTask(t));
    res.json({ tasks: list });
  });

  app.post('/api/projects/:name/tasks', authRequired, asyncRoute(async (req, res) => {
    if (!terminalAllowed(req.user)) throw httpError(403, 'terminal_disabled');
    const name = assertProjectName(req.params.name);
    if (!fs.existsSync(path.join(userWorkspace(req.user.id), name))) throw httpError(404, 'not_found');
    const agent = String(req.body?.agent || '');
    if (!HEADLESS[agent]) throw httpError(400, 'agent_not_supported');
    const prompt = String(req.body?.prompt || '').trim();
    if (prompt.length < 3 || prompt.length > 8000) throw httpError(400, 'invalid_prompt');
    const mine = [...tasks.values()].filter((t) => t.userId === req.user.id);
    if (mine.filter((t) => t.status === 'running' || t.status === 'starting').length >= MAX_RUNNING) throw httpError(429, 'too_many_tasks');
    if (mine.length >= 40) throw httpError(400, 'too_many_tasks_kept');
    const t = {
      id: newId(), userId: req.user.id, project: name, agent, prompt,
      status: 'starting', createdAt: nowIso(), startedAt: null, endedAt: null, exitCode: null,
      base: null, files: [], applied: null, error: null,
    };
    tasks.set(t.id, t);
    save();
    ctx.touch(req.user.id);
    startTask(req.user, t).catch((err) => { t.status = 'failed'; t.error = String(err.message || err); save(); });
    res.json({ task: publicTask(t) });
  }));

  app.get('/api/tasks/:id', authRequired, (req, res) => {
    res.json({ task: publicTask(own(req), req.query.since ?? 0) });
  });

  app.get('/api/tasks/:id/diff', authRequired, asyncRoute(async (req, res) => {
    const t = own(req);
    if (!t.base) return res.json({ patch: '', files: [] });
    const files = await lock(t.id, () => changes(t));
    const args = ['diff', '--cached', '--no-renames', '--no-color', '-U3', t.base];
    if (req.query.path) args.push('--', String(req.query.path));
    const r = await tgit(t, args, { maxBuffer: 400 * 1024 });
    res.json({ files, patch: r.stdout, truncated: Boolean(r.truncated) });
  }));

  app.post('/api/tasks/:id/stop', authRequired, (req, res) => {
    const t = own(req);
    const l = live.get(t.id);
    if (l && t.status === 'running') { t.stopRequested = true; t.status = 'stopped'; l.stop(); save(); }
    res.json({ task: publicTask(t) });
  });

  // Copy the task's changes into the real project (a history checkpoint is taken before and after).
  app.post('/api/tasks/:id/apply', authRequired, asyncRoute(async (req, res) => {
    const t = own(req);
    if (t.status === 'running' || t.status === 'starting') throw httpError(409, 'task_running');
    if (!t.base) throw httpError(400, 'nothing_to_apply');
    const files = await lock(t.id, () => changes(t));
    if (!files.length) throw httpError(400, 'nothing_to_apply');
    const proj = projectDir(t);
    if (!fs.existsSync(proj)) throw httpError(404, 'not_found');

    // conflicts: files the project changed since the task started
    const conflicts = [];
    for (const f of files) {
      const abs = ctx.safeJoin(proj, f.path);
      const inBase = await tgit(t, ['rev-parse', '-q', '--verify', `${t.base}:${f.path}`]);
      const baseBlob = inBase.code === 0 ? inBase.stdout.trim() : null;
      let nowBlob = null;
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) nowBlob = (await exec('git', ['hash-object', '--', abs], { env: gitEnv() })).stdout.trim();
      if (baseBlob !== nowBlob) conflicts.push(f.path);
    }
    if (conflicts.length && !req.body?.force) {
      return res.status(409).json({ error: 'apply_conflict', conflicts });
    }

    const user = { id: t.userId };
    await history.checkpoint(user, t.project, `Before applying ${agentName(t.agent)}'s task`, { source: 'auto' });
    for (const f of files) {
      const dest = ctx.safeJoin(proj, f.path);
      if (f.status === 'D') { await fsp.rm(dest, { force: true }); continue; }
      const src = ctx.safeJoin(taskDir(t), f.path);
      await fsp.mkdir(path.dirname(dest), { recursive: true });
      await fsp.copyFile(src, dest);
    }
    const label = `${agentName(t.agent)}: ${t.prompt.replace(/\s+/g, ' ').slice(0, 90)}`;
    const checkpointId = await history.checkpoint(user, t.project, label, { agent: t.agent, source: 'task' });
    t.applied = { at: nowIso(), files: files.length, checkpoint: checkpointId };
    save();
    res.json({ task: publicTask(t), checkpoint: checkpointId });
  }));

  app.delete('/api/tasks/:id', authRequired, asyncRoute(async (req, res) => {
    const t = own(req);
    const l = live.get(t.id);
    if (l) { t.stopRequested = true; l.stop(); clearInterval(l.statTimer); live.delete(t.id); }
    tasks.delete(t.id);
    save();
    await fsp.rm(taskDir(t), { recursive: true, force: true }).catch(() => {});
    res.json({ ok: true });
  }));

  return {
    shutdown() {
      for (const [id, l] of live) {
        const t = tasks.get(id);
        if (t) { t.status = 'interrupted'; t.endedAt = nowIso(); }
        clearInterval(l.statTimer);
        try { l.stop(); } catch {}
      }
      save();
    },
  };
}

/* ------------------------------------------------------------------ */

export function installFeatures(app, ctx) {
  const runner = makeRunner(ctx);
  const history = setupHistory(app, ctx);
  const deploy = setupDeploy(app, ctx, runner);
  const tasks = setupTasks(app, ctx, runner, history);
  return {
    history,
    shutdown() { deploy.shutdown(); tasks.shutdown(); history.shutdown(); },
  };
}

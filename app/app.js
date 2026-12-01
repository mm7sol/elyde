const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const state = {
  user: null,
  machine: null,
  agents: [],
  toolchain: [],
  sandbox: null,
  templates: [],
  cluster: 'testnet',
  config: null,
  projects: [],
  project: null,
  tab: 'terminal',
  term: null,
  fit: null,
  ws: null,
  file: null,
  fileContent: '',
  editing: false,
  treeFor: null,
  toastTimer: null,
};

let authMode = 'login';

/* ------------------------------------------------------------------ */
/*  API                                                                */
/* ------------------------------------------------------------------ */

async function api(path, { method = 'GET', body, ...rest } = {}) {
  const opts = { method, credentials: 'same-origin', ...rest };
  if (body !== undefined) {
    opts.headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(path, opts);
  const type = res.headers.get('content-type') || '';
  const data = type.includes('application/json') ? await res.json().catch(() => ({})) : await res.text();
  if (!res.ok) {
    if (res.status === 401 && data?.error === 'not_authenticated') showAuth();
    const err = new Error((data && data.error) || res.statusText || 'request_failed');
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

/* ------------------------------------------------------------------ */
/*  Boot                                                               */
/* ------------------------------------------------------------------ */

(async function boot() {
  try {
    state.config = await api('/api/config');
  } catch { /* handled below */ }
  try {
    const data = await api('/api/me');
    startWorkspace(data);
  } catch (err) {
    showAuth();
    paintAuthConfig();
    if (err.status && err.status !== 401) {
      $('#auth-error').textContent = 'Cannot reach the server. Is it running?';
    }
  }
})();

const ERROR_MESSAGES = {
  invalid_credentials: 'Wrong email or password.',
  email_exists: 'An account with this email already exists.',
  weak_password: 'Password must be at least 8 characters.',
  invalid_email: 'Enter a valid email address.',
  too_many_requests: 'Too many attempts. Try again in a few minutes.',
  invite_required: 'An invite code is required to create an account.',
  invalid_invite: 'This invite code is invalid, expired or already used.',
  user_limit_reached: 'All seats are taken. Ask the admin to free one up.',
  account_disabled: 'This account is disabled. Contact the admin.',
  invalid_signature: 'Wallet signature could not be verified.',
  invalid_nonce: 'Sign-in request expired. Try again.',
  invalid_address: 'Invalid wallet address.',
  wallet_in_use: 'This wallet is already linked to another account.',
  wallet_is_only_login: 'Add an email + password before unlinking your only sign-in method.',
  setup_code_required: 'Enter the setup code shown at the end of the installation.',
  invalid_setup_code: 'Wrong setup code. It was printed at the end of the installation (also in /opt/elyde/server/.env).',
  owner_only: 'This workspace belongs to its owner. Sign in with the owner wallet or email.',
  billing_not_configured: "Top-ups aren't open yet: the admin hasn't set a receiving wallet.",
  invalid_amount: 'Choose an amount between $1 and $500.',
  price_unavailable: 'SOL price is unavailable right now. Try USDC or retry in a minute.',
  too_many_pending: 'Too many unfinished payments. Wait a few minutes and retry.',
  quote_expired: 'This payment request expired. Start again.',
  send_failed: 'The network refused the transaction. Check you have enough funds (plus a little SOL for fees) on the right network.',
  payment_not_found: 'Payment not found.',
  invalid_cluster: 'Unknown network.',
  invalid_rate: 'Invalid hourly price.',
  invalid_rpc_url: 'RPC URL must start with https://',
};
const errorText = (err, fallback = 'Something went wrong. Try again.') => ERROR_MESSAGES[err?.message] || fallback;

function paintAuthConfig() {
  const c = state.config;
  if (!c) return;
  const personal = c.mode === 'personal';
  if (personal) {
    $('.auth-pitch .eyebrow').textContent = 'Your own cloud dev box';
    $('.auth-pitch h1').innerHTML = 'Your server,<br>your workspace.';
  }
  $('[data-auth-tab="signup"]').hidden = personal && !c.bootstrap;
  $('#invite-label').textContent = c.setupCodeRequired ? 'Setup code' : 'Invite code';
  $('#auth-invite').placeholder = c.setupCodeRequired ? 'Shown at the end of the install' : 'CTC-XXXX-XXXX';
  if (c.bootstrap && c.setupCodeRequired) {
    $('#auth-foot').textContent = 'First visit: create the owner account.';
    $('#wallet-hint').hidden = false;
    $('#wallet-hint').textContent = 'Enter the setup code from your install, then create your account or use your wallet.';
    authMode = 'signup';
  } else if (personal) {
    $('#auth-foot').textContent = 'Private workspace · owner only';
    $('#wallet-hint').hidden = true;
  } else if (c.bootstrap) {
    $('#auth-foot').textContent = 'Setup: the first account created becomes the admin.';
    $('#wallet-hint').textContent = 'First launch: create the admin account with email or wallet. No invite needed.';
  } else {
    $('#auth-foot').textContent = c.full ? `All ${c.maxUsers} seats are taken` : `Invite-only · ${c.maxUsers} seats`;
    $('#wallet-hint').hidden = !c.inviteRequired;
  }
  setAuthMode(authMode);
}

/* ------------------------------------------------------------------ */
/*  Auth                                                               */
/* ------------------------------------------------------------------ */

function setAuthMode(mode) {
  authMode = mode;
  for (const btn of $$('[data-auth-tab]')) {
    const on = btn.dataset.authTab === mode;
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-selected', String(on));
  }
  $('#auth-submit').textContent = mode === 'login' ? 'Sign in' : 'Create account';
  const needInvite = (mode === 'signup' && state.config?.inviteRequired && !state.config?.bootstrap) || state.config?.setupCodeRequired;
  $('#invite-row').hidden = !needInvite;
  $('#auth-password').autocomplete = mode === 'login' ? 'current-password' : 'new-password';
  $('#auth-error').textContent = '';
}

for (const btn of $$('[data-auth-tab]')) {
  btn.addEventListener('click', () => setAuthMode(btn.dataset.authTab));
}

$('#auth-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const email = $('#auth-email').value.trim();
  const password = $('#auth-password').value;
  const errorBox = $('#auth-error');
  const submit = $('#auth-submit');

  errorBox.textContent = '';
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    errorBox.textContent = 'Enter a valid email address.';
    return;
  }
  if (password.length < 8) {
    errorBox.textContent = 'Password must be at least 8 characters.';
    return;
  }

  submit.disabled = true;
  const label = submit.textContent;
  submit.textContent = authMode === 'login' ? 'Signing in…' : 'Creating account…';
  try {
    const body = { email, password };
    if (authMode === 'signup') body.invite = $('#auth-invite').value.trim();
    await api(`/api/auth/${authMode}`, { method: 'POST', body });
    startWorkspace(await api('/api/me'));
  } catch (err) {
    errorBox.textContent = errorText(err);
  } finally {
    submit.disabled = false;
    submit.textContent = label;
  }
});

/* wallet ------------------------------------------------------------ */

function getWalletProvider() {
  // Any EIP-1193 browser wallet: MetaMask, Rabby, Coinbase Wallet…
  return window.ethereum?.request ? window.ethereum : null;
}

function bytesToBase64(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

/** Connects the browser wallet and signs the server message. Returns { address, nonce, signature }. */
async function walletSign(noncePath) {
  const provider = getWalletProvider();
  if (!provider) {
    const err = new Error('no_wallet');
    throw err;
  }
  const [address] = await provider.request({ method: 'eth_requestAccounts' });
  if (!address) throw new Error('no_wallet');
  const { nonce, message } = await api(noncePath, { method: 'POST', body: { address } });
  // personal_sign (EIP-191): only signs this text, never a transaction
  const hexMessage = '0x' + [...new TextEncoder().encode(message)].map((b) => b.toString(16).padStart(2, '0')).join('');
  const signature = await provider.request({ method: 'personal_sign', params: [hexMessage, address] });
  return { address, nonce, signature };
}

function walletErrorText(err) {
  if (err.message === 'no_wallet') return 'No wallet detected. Install MetaMask or Rabby and reload.';
  if (err.code === 4001 || /reject/i.test(err.message)) return 'Signature request was rejected in your wallet.';
  return errorText(err, `Wallet sign-in failed: ${err.message}`);
}

$('#wallet-login').addEventListener('click', async () => {
  const btn = $('#wallet-login');
  const label = $('#wallet-login-label');
  const errorBox = $('#auth-error');
  errorBox.textContent = '';
  btn.disabled = true;
  label.textContent = 'Waiting for wallet…';
  try {
    const signed = await walletSign('/api/auth/wallet/nonce');
    const invite = $('#auth-invite').value.trim();
    await api('/api/auth/wallet', { method: 'POST', body: { ...signed, invite: invite || undefined } });
    startWorkspace(await api('/api/me'));
  } catch (err) {
    if (err.message === 'invite_required') {
      setAuthMode('signup');
      errorBox.textContent = 'This wallet has no account yet. Enter your invite code, then click the wallet button again.';
      $('#auth-invite').focus();
    } else {
      errorBox.textContent = walletErrorText(err);
    }
  } finally {
    btn.disabled = false;
    label.textContent = 'Continue with your wallet';
  }
});

$('#logout').addEventListener('click', async () => {
  try { await api('/api/auth/logout', { method: 'POST' }); } catch { /* ignore */ }
  location.reload();
});

/* ------------------------------------------------------------------ */
/*  Workspace lifecycle                                                */
/* ------------------------------------------------------------------ */

async function startWorkspace(data) {
  applySession(data);
  showApp();
  await loadProjects();
  ensureTerminal();
  setTab('terminal');
  openBillingFromHash();
}

function applySession(me) {
  state.user = me.user;
  state.machine = me.machine;
  state.agents = me.agents || [];
  state.toolchain = me.toolchain || [];
  state.sandbox = me.sandbox || null;
  state.templates = me.templates || [];
  state.cluster = me.chainNetwork || 'testnet';
  state.mode = me.mode || 'hosted';
  paintUser();
  paintMachine();
  paintAgents();
  paintToolchain();
  paintSandbox();
}

const shortAddr = (a) => (a ? `${a.slice(0, 4)}…${a.slice(-4)}` : '');

function paintSandbox() {
  const sb = state.sandbox;
  $('#m-sandbox').textContent = state.mode === 'personal' ? 'your server' : sb ? (sb.mode === 'docker' ? 'isolated' : 'host') : '—';
  $('#cluster-pill').textContent = state.cluster;
  $('#tools-cluster').textContent = state.cluster;
  const warn = $('#side-warn');
  if (sb?.mode === 'local' && state.user?.role === 'admin' && state.mode !== 'personal') {
    warn.hidden = false;
    warn.textContent = `Terminals run directly on the host machine (${sb.reason || 'no Docker sandbox'}). Only admins get a shell until the Docker sandbox is built.`;
  } else {
    warn.hidden = true;
  }
}

function showApp() {
  $('#boot').hidden = true;
  $('#auth').hidden = true;
  $('#app').hidden = false;
}

function showAuth() {
  $('#boot').hidden = true;
  $('#app').hidden = true;
  $('#auth').hidden = false;
  if (state.ws) {
    state.ws.onclose = null;
    try { state.ws.close(); } catch { /* ignore */ }
    state.ws = null;
  }
  if (state.term) {
    try { state.term.dispose(); } catch { /* ignore */ }
    state.term = null;
    state.fit = null;
  }
  setTimeout(() => $('#auth-email')?.focus(), 30);
}

function paintUser() {
  if (!state.user) return;
  $('#email').textContent = state.user.email || shortAddr(state.user.wallet);
  $('#credit').textContent = '$' + Number(state.user.credits || 0).toFixed(2);
  const isAdmin = state.user.role === 'admin';
  const personal = state.mode === 'personal';
  $('#role-badge').hidden = !isAdmin || personal;
  $('#admin-tab').hidden = !isAdmin || personal;
  $('#billing-open').hidden = personal;
  $('.side-foot').hidden = personal;
  $('#acc-billing').hidden = personal;
}

function paintMachine() {
  const m = state.machine;
  if (!m) return;
  const gb = (bytes) => (bytes / 1073741824).toFixed(bytes > 100 * 1073741824 ? 0 : 1) + ' GB';
  const sb = state.sandbox;
  const cpus = sb?.cpus || m.cpus;
  const ram = sb?.memory ? sb.memory.toUpperCase().replace(/G$/, ' GB') : gb(m.totalMem);
  $('#machine-label').textContent = `${cpus} vCPU · ${ram} RAM`;
  $('#m-cpu').textContent = String(cpus);
  $('#m-ram').textContent = ram;
  $('#m-disk').textContent = m.disk ? gb(m.disk.free) : '—';
}

/* ------------------------------------------------------------------ */
/*  Projects                                                           */
/* ------------------------------------------------------------------ */

async function loadProjects() {
  const data = await api('/api/projects');
  state.projects = data.projects;
  const saved = localStorage.getItem('ctc:project');
  let next = null;
  if (state.project && state.projects.some((p) => p.name === state.project)) next = state.project;
  else if (saved && state.projects.some((p) => p.name === saved)) next = saved;
  else next = state.projects[0]?.name || null;
  state.project = next;
  if (next) localStorage.setItem('ctc:project', next);
  else localStorage.removeItem('ctc:project');
  paintProjects();
  connectTerminal();
  if (state.tab === 'files') loadTree();
  updatePreview();
}

function paintProjects() {
  const list = $('#projects');
  list.textContent = '';
  for (const project of state.projects) {
    const li = document.createElement('li');
    li.className = 'project-row' + (project.name === state.project ? ' on' : '');

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'project-btn';
    btn.title = project.name;
    const glyph = document.createElement('span');
    glyph.className = 'glyph';
    glyph.setAttribute('aria-hidden', 'true');
    const name = document.createElement('span');
    name.className = 'pname';
    name.textContent = project.name;
    btn.append(glyph, name);
    btn.addEventListener('click', () => selectProject(project.name));

    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'project-del';
    del.title = `Delete ${project.name}`;
    del.setAttribute('aria-label', `Delete ${project.name}`);
    del.textContent = '×';
    del.addEventListener('click', (event) => {
      event.stopPropagation();
      deleteProject(project.name);
    });

    li.append(btn, del);
    list.append(li);
  }

  $('#projects-empty').hidden = state.projects.length > 0;

  const select = $('#project-select');
  select.textContent = '';
  const none = document.createElement('option');
  none.value = '';
  none.textContent = 'workspace';
  select.append(none);
  for (const project of state.projects) {
    const opt = document.createElement('option');
    opt.value = project.name;
    opt.textContent = project.name;
    select.append(opt);
  }
  select.value = state.project || '';

  $('#project-label').textContent = state.project || 'workspace';
  $('#term-title').textContent = state.project || 'workspace';
}

function selectProject(name) {
  state.project = name;
  localStorage.setItem('ctc:project', name);
  state.file = null;
  state.editing = false;
  state.treeFor = null;
  paintProjects();
  connectTerminal();
  resetFileView();
  if (state.tab === 'files') loadTree();
  updatePreview();
  closeMobileTree();
  document.dispatchEvent(new CustomEvent('elyde:project', { detail: { project: name } }));
}

$('#project-select').addEventListener('change', (event) => {
  const value = event.target.value;
  if (value) selectProject(value);
});

async function deleteProject(name) {
  if (!window.confirm(`Delete "${name}" and all of its files? This cannot be undone.`)) return;
  try {
    await api(`/api/projects/${encodeURIComponent(name)}`, { method: 'DELETE' });
    if (state.project === name) state.project = null;
    await loadProjects();
  } catch (err) {
    window.alert(`Could not delete project: ${err.message}`);
  }
}

/* new project dialog ------------------------------------------------- */

const dialog = $('#new-project-dialog');

function paintTemplates() {
  const box = $('#np-templates');
  for (const el of $$('.tpl', box)) el.remove();
  const templates = state.templates.length ? state.templates : [{ id: 'blank', name: 'Blank', description: 'Empty project with a README.' }];
  templates.forEach((t, i) => {
    const label = document.createElement('label');
    label.className = 'tpl';
    const input = document.createElement('input');
    input.type = 'radio';
    input.name = 'template';
    input.value = t.id;
    if (i === (templates.length > 1 ? 1 : 0)) input.checked = true;
    const body = document.createElement('span');
    const name = document.createElement('b');
    name.textContent = t.name;
    const desc = document.createElement('small');
    desc.textContent = t.description;
    body.append(name, desc);
    label.append(input, body);
    box.append(label);
  });
}

$('#new-project').addEventListener('click', () => {
  paintTemplates();
  $('#np-name').value = '';
  $('#np-url').value = '';
  $('#np-error').textContent = '';
  $('#np-submit').disabled = false;
  $('#np-submit').textContent = 'Create project';
  dialog.showModal();
  setTimeout(() => $('#np-name').focus(), 30);
});

$('#np-cancel').addEventListener('click', () => dialog.close());

$('#new-project-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const name = $('#np-name').value.trim();
  const url = $('#np-url').value.trim();
  const errorBox = $('#np-error');
  const submit = $('#np-submit');
  errorBox.textContent = '';

  if (!url && !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,48}$/.test(name)) {
    errorBox.textContent = 'Use letters, numbers, dots, dashes or underscores.';
    return;
  }
  if (url && !/^https:\/\/[^\s]+$/i.test(url)) {
    errorBox.textContent = 'Only public HTTPS Git URLs are supported.';
    return;
  }

  submit.disabled = true;
  submit.textContent = url ? 'Cloning…' : 'Creating…';
  try {
    let project;
    if (url) {
      const data = await api('/api/projects/clone', { method: 'POST', body: { url, name } });
      project = data.project;
    } else {
      const template = $('input[name="template"]:checked')?.value || 'blank';
      const data = await api('/api/projects', { method: 'POST', body: { name, template } });
      project = data.project;
    }
    dialog.close();
    state.project = project.name;
    localStorage.setItem('ctc:project', project.name);
    await loadProjects();
    selectProject(project.name);
    setTab(state.sandbox?.terminal === false ? 'files' : 'terminal');
  } catch (err) {
    const messages = {
      project_exists: 'A project with this name already exists.',
      invalid_project_name: 'Invalid project name.',
      invalid_git_url: 'Only public HTTPS Git URLs are supported.',
      clone_failed: 'Clone failed. Check the URL and that the repository is public.',
      too_many_projects: 'Project limit reached (50). Delete one first.',
    };
    errorBox.textContent = messages[err.message] || `Could not create project: ${err.message}`;
  } finally {
    submit.disabled = false;
    submit.textContent = 'Create project';
  }
});

dialog.addEventListener('click', (event) => {
  if (event.target === dialog) dialog.close();
});

/* ------------------------------------------------------------------ */
/*  Tabs                                                               */
/* ------------------------------------------------------------------ */

function setTab(tab) {
  state.tab = tab;
  for (const btn of $$('[data-tab]')) {
    const on = btn.dataset.tab === tab;
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-selected', String(on));
  }
  for (const panel of $$('.panel')) {
    panel.classList.toggle('on', panel.id === `panel-${tab}`);
  }
  if (tab === 'terminal') {
    requestAnimationFrame(() => { fitTerminal(); state.term?.focus(); });
  }
  if (tab === 'files') loadTree();
  if (tab === 'preview') updatePreview(true);
  if (tab === 'admin') loadAdmin();
  window.elydeTabs?.[tab]?.();
}

for (const btn of $$('[data-tab]')) {
  btn.addEventListener('click', () => setTab(btn.dataset.tab));
}

/* ------------------------------------------------------------------ */
/*  Terminal                                                           */
/* ------------------------------------------------------------------ */

function ensureTerminal() {
  if (state.term) return;
  if (!window.Terminal || !window.FitAddon) {
    console.error('xterm failed to load');
    return;
  }
  const term = new window.Terminal({
    cursorBlink: true,
    cursorStyle: 'bar',
    fontSize: 13,
    fontFamily: '"Geist Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
    lineHeight: 1.25,
    scrollback: 5000,
    allowProposedApi: true,
    allowTransparency: true,   // the frame behind shows through (app-theme.css)
    theme: {
      background: 'rgba(0,0,0,0)',
      foreground: '#e6e6e8',
      cursor: '#50d2c1',
      cursorAccent: '#111112',
      selectionBackground: '#bd968640',
      black: '#1c1c1e',
      red: '#e07a7a',
      green: '#8fd09e',
      yellow: '#e2c27a',
      blue: '#94aee6',
      magenta: '#cfa595',
      cyan: '#86cfd2',
      white: '#e6e6e8',
      brightBlack: '#64646b',
      brightRed: '#f09a9a',
      brightGreen: '#a6dfb2',
      brightYellow: '#ecd298',
      brightBlue: '#b0c3ec',
      brightMagenta: '#dcbcae',
      brightCyan: '#a5dde0',
      brightWhite: '#ffffff',
    },
  });
  const fit = new window.FitAddon.FitAddon();
  term.loadAddon(fit);
  term.open($('#terminal'));
  state.term = term;
  state.fit = fit;

  term.onData((data) => {
    if (state.ws?.readyState === WebSocket.OPEN) {
      state.ws.send(JSON.stringify({ type: 'input', data }));
    }
  });

  const observer = new ResizeObserver(() => {
    if (state.tab === 'terminal') fitTerminal();
  });
  observer.observe($('#terminal'));
  window.addEventListener('resize', () => {
    if (state.tab === 'terminal') fitTerminal();
  });

  requestAnimationFrame(() => fitTerminal());
}

function fitTerminal() {
  if (!state.fit || !state.term) return;
  try { state.fit.fit(); } catch { /* ignore */ }
  if (state.ws?.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify({ type: 'resize', cols: state.term.cols, rows: state.term.rows }));
  }
}

function setConnection(online) {
  const el = $('#conn-status');
  el.textContent = online ? 'connected' : 'disconnected';
  el.classList.toggle('online', online);
}

function showTermBlocked(message, reason = null) {
  $('#term-blocked').hidden = !message;
  $('#terminal').hidden = Boolean(message);
  if (message) $('#term-blocked-msg').textContent = message;
  $('#term-topup').hidden = reason !== 'out_of_credit';
  $('.term-blocked .tb-title').textContent = reason === 'out_of_credit' ? 'Out of credit' : 'Terminal not available yet';
}

function connectTerminal() {
  if (state.sandbox && state.sandbox.terminal === false) {
    showTermBlocked('The admin has not enabled sandboxed workspaces yet, so shell access is off for now.');
    setConnection(false);
    return;
  }
  showTermBlocked(null);
  if (!state.term) ensureTerminal();
  if (!state.term) return;

  if (state.ws) {
    state.ws.onclose = null;
    try { state.ws.close(); } catch { /* ignore */ }
    state.ws = null;
  }
  state.term.reset();
  setConnection(false);

  const query = state.project ? `?project=${encodeURIComponent(state.project)}` : '';
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${proto}://${location.host}/ws/terminal${query}`);
  state.ws = ws;

  ws.addEventListener('open', () => {
    setConnection(true);
    fitTerminal();
  });

  ws.addEventListener('message', (event) => {
    let msg;
    try { msg = JSON.parse(event.data); } catch { return; }
    if (msg.type === 'data') {
      state.term.write(msg.data);
    } else if (msg.type === 'ready') {
      $('#term-title').textContent = msg.project || 'workspace';
    } else if (msg.type === 'error') {
      state.term.write(`\r\n\x1b[31m${msg.message}\x1b[0m\r\n`);
    } else if (msg.type === 'blocked') {
      showTermBlocked(msg.message, msg.reason);
      if (msg.reason === 'out_of_credit') refreshCredit();
    } else if (msg.type === 'exit') {
      state.term.write('\r\n\x1b[2m[session ended — press Restart]\x1b[0m\r\n');
    }
  });

  ws.addEventListener('close', () => {
    if (state.ws === ws) {
      state.ws = null;
      setConnection(false);
    }
  });

  ws.addEventListener('error', () => setConnection(false));
}

$('#term-clear').addEventListener('click', () => {
  state.term?.clear();
  state.term?.focus();
});

$('#term-restart').addEventListener('click', () => {
  connectTerminal();
  setTimeout(() => state.term?.focus(), 50);
});

function runInTerminal(command) {
  setTab('terminal');
  ensureTerminal();
  const send = () => {
    if (state.ws?.readyState === WebSocket.OPEN) {
      state.ws.send(JSON.stringify({ type: 'input', data: command + '\r' }));
      state.term?.focus();
      return true;
    }
    return false;
  };
  if (!send()) {
    setTimeout(send, 400);
    setTimeout(send, 1200);
  }
}

for (const btn of $$('[data-quick]')) {
  btn.addEventListener('click', () => runInTerminal(btn.dataset.quick));
}

/* ------------------------------------------------------------------ */
/*  Files                                                              */
/* ------------------------------------------------------------------ */

async function loadTree() {
  const tree = $('#tree');
  if (!state.project) {
    tree.textContent = '';
    const empty = document.createElement('div');
    empty.className = 'tree-empty';
    empty.textContent = 'Create a project to browse its files.';
    tree.append(empty);
    state.treeFor = null;
    return;
  }
  try {
    const data = await api(`/api/projects/${encodeURIComponent(state.project)}/tree`);
    state.treeFor = state.project;
    tree.dataset.loaded = '1';
    tree.textContent = '';
    if (!data.tree.length) {
      const empty = document.createElement('div');
      empty.className = 'tree-empty';
      empty.textContent = 'This project is empty. Create files from the terminal.';
      tree.append(empty);
      return;
    }
    renderTree(data.tree, tree, 0);
  } catch (err) {
    tree.textContent = '';
    const empty = document.createElement('div');
    empty.className = 'tree-empty';
    empty.textContent = `Could not load files: ${err.message}`;
    tree.append(empty);
  }
}

function renderTree(nodes, parent, depth) {
  for (const node of nodes) {
    if (node.type === 'dir') {
      const details = document.createElement('details');
      if (depth === 0 && node.name === 'src') details.open = true;
      const summary = document.createElement('summary');
      summary.textContent = node.name;
      details.append(summary);
      const children = document.createElement('div');
      children.className = 'tree-children';
      renderTree(node.children || [], children, depth + 1);
      details.append(children);
      parent.append(details);
    } else {
      const file = document.createElement('div');
      file.className = 'tree-file';
      file.textContent = node.name;
      file.title = node.path;
      file.dataset.path = node.path;
      if (state.file === node.path) file.classList.add('on');
      file.addEventListener('click', () => openFile(node.path));
      parent.append(file);
    }
  }
}

async function openFile(relPath) {
  if (!state.project) return;
  resetFileView();
  state.file = relPath;
  for (const el of $$('.tree-file')) el.classList.toggle('on', el.dataset.path === relPath);
  $('#file-path').textContent = `${state.project}/${relPath}`;
  const view = $('#file-view');
  view.classList.remove('empty');
  view.textContent = 'Loading…';
  try {
    const data = await api(`/api/projects/${encodeURIComponent(state.project)}/file?path=${encodeURIComponent(relPath)}`);
    if (data.binary) {
      view.textContent = `Binary file (${formatBytes(data.size)}). Editing binary files is not supported.`;
      view.classList.add('empty');
      $('#file-edit-btn').disabled = true;
      return;
    }
    state.fileContent = data.content;
    view.textContent = data.content;
    view.hidden = false;
    $('#file-edit').hidden = true;
    $('#file-edit-btn').disabled = false;
    $('#file-edit-btn').textContent = 'Edit';
    $('#file-save').disabled = true;
    $('#file-edit').value = data.content;
  } catch (err) {
    view.textContent = `Could not open file: ${err.message}`;
    view.classList.add('empty');
  }
}

function resetFileView() {
  state.fileContent = '';
  state.editing = false;
  $('#file-path').textContent = 'No file selected';
  const view = $('#file-view');
  view.textContent = 'Select a file from the explorer.';
  view.classList.add('empty');
  view.hidden = false;
  $('#file-edit').hidden = true;
  $('#file-edit').value = '';
  $('#file-edit-btn').disabled = true;
  $('#file-edit-btn').textContent = 'Edit';
  $('#file-save').disabled = true;
  hideToast();
}

$('#file-edit-btn').addEventListener('click', () => {
  if (!state.file) return;
  if (!state.editing) {
    state.editing = true;
    $('#file-edit').value = state.fileContent;
    $('#file-edit').hidden = false;
    $('#file-view').hidden = true;
    $('#file-save').disabled = false;
    $('#file-edit-btn').textContent = 'Cancel';
    $('#file-edit').focus();
  } else {
    state.editing = false;
    $('#file-edit').hidden = true;
    $('#file-view').hidden = false;
    $('#file-save').disabled = true;
    $('#file-edit-btn').textContent = 'Edit';
  }
});

$('#file-save').addEventListener('click', async () => {
  if (!state.project || !state.file) return;
  const content = $('#file-edit').value;
  $('#file-save').disabled = true;
  try {
    await api(`/api/projects/${encodeURIComponent(state.project)}/file`, {
      method: 'PUT',
      body: { path: state.file, content },
    });
    state.fileContent = content;
    state.editing = false;
    $('#file-view').textContent = content;
    $('#file-view').hidden = false;
    $('#file-edit').hidden = true;
    $('#file-edit-btn').textContent = 'Edit';
    toast('Saved');
  } catch (err) {
    toast(`Save failed: ${err.message}`, true);
    $('#file-save').disabled = false;
  }
});

$('#tree-refresh').addEventListener('click', () => {
  state.treeFor = null;
  $('#tree').dataset.loaded = '0';
  loadTree();
});

function toast(message, isError = false) {
  const el = $('#file-toast');
  el.textContent = message;
  el.classList.toggle('error', isError);
  el.hidden = false;
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => { el.hidden = true; }, 2400);
}
function hideToast() {
  $('#file-toast').hidden = true;
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function closeMobileTree() {
  $('#files')?.classList.remove('show-tree');
}

/* ------------------------------------------------------------------ */
/*  Agents                                                             */
/* ------------------------------------------------------------------ */

const AGENT_LOGOS = { claude: 'agents/claude.png', codex: 'agents/codex.png', gemini: 'agents/gemini.png', grok: 'agents/grok.png', opencode: 'agents/opencode.png' };

function agentTile(agent, size = '') {
  const tile = document.createElement('span');
  tile.className = `agent-tile ${size}`.trim();
  tile.dataset.agent = agent.id;
  tile.setAttribute('aria-hidden', 'true');
  if (AGENT_LOGOS[agent.id]) {
    const img = document.createElement('img');
    img.src = AGENT_LOGOS[agent.id];
    img.alt = '';
    tile.append(img);
  } else {
    tile.textContent = agent.name.slice(0, 1);
  }
  return tile;
}

function agentStatus(agent) {
  if (!agent.installed) return { cls: 'missing', label: 'Not installed' };
  if (agent.connected === true) return { cls: 'on', label: 'Connected' };
  if (agent.connected === false) return { cls: 'off', label: 'Not signed in' };
  return { cls: 'unknown', label: 'Installed' };
}

function signInAgent(agent) {
  runInTerminal(agent.login);
  watchAgents();
}

function installAgent(agent) {
  runInTerminal(agent.install);
  watchAgents(true);
}

// After a sign-in or install, poll for a few minutes so the status flips to "Connected" by itself.
let agentWatch = null;
function watchAgents(rescan = false) {
  clearInterval(agentWatch);
  const until = Date.now() + 5 * 60 * 1000;
  let first = rescan;
  agentWatch = setInterval(async () => {
    if (Date.now() > until) return clearInterval(agentWatch);
    try {
      const data = await api(`/api/agents${first ? '?rescan=1' : ''}`);
      first = false;
      const before = JSON.stringify(state.agents.map((a) => [a.installed, a.connected]));
      state.agents = data.agents || state.agents;
      if (JSON.stringify(state.agents.map((a) => [a.installed, a.connected])) !== before) paintAgents();
      if (state.agents.every((a) => !a.installed || a.connected !== false)) clearInterval(agentWatch);
    } catch { /* offline for a moment: try again next tick */ }
  }, rescan ? 8000 : 4000);
}

function paintAgents() {
  const wrap = $('#agents');
  wrap.textContent = '';
  for (const agent of state.agents) {
    const st = agentStatus(agent);
    const card = document.createElement('article');
    card.className = `agent-card ${st.cls}`;
    card.dataset.agent = agent.id;

    const top = document.createElement('div');
    top.className = 'agent-top';
    const info = document.createElement('div');
    info.className = 'agent-info';
    const title = document.createElement('h3');
    title.textContent = agent.name;
    const vendor = document.createElement('span');
    vendor.className = 'agent-vendor';
    vendor.textContent = agent.vendor || '';
    info.append(title, vendor);
    const status = document.createElement('span');
    status.className = `agent-status ${st.cls}`;
    status.textContent = st.label;
    top.append(agentTile(agent, 'lg'), info, status);

    const note = document.createElement('p');
    note.className = 'agent-note';
    note.textContent = agent.note;

    const actions = document.createElement('div');
    actions.className = 'agent-actions';
    const button = (label, cls, fn) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `btn ${cls}`;
      b.textContent = label;
      b.addEventListener('click', fn);
      return b;
    };
    if (!agent.installed) {
      const code = document.createElement('code');
      code.textContent = agent.install;
      actions.append(button('Install', 'primary', () => installAgent(agent)), code);
    } else if (agent.connected === true) {
      actions.append(
        button(`Open ${agent.name}`, 'primary', () => runInTerminal(agent.cmd)),
        button('Switch account', 'ghost', () => signInAgent(agent)),
      );
    } else {
      const signIn = button(`Sign in with ${agent.account}`, 'brand', () => signInAgent(agent));
      signIn.dataset.agent = agent.id;
      actions.append(signIn, button('Open', 'ghost', () => runInTerminal(agent.cmd)));
    }

    card.append(top, note, actions);
    wrap.append(card);
  }
  if (!state.agents.length) {
    const p = document.createElement('p');
    p.className = 'agents-note';
    p.textContent = 'Could not detect agents on this host.';
    wrap.append(p);
  }
  paintSideAgents();
}

function paintSideAgents() {
  const list = $('#side-agents');
  list.textContent = '';
  for (const agent of state.agents) {
    const st = agentStatus(agent);
    const li = document.createElement('li');
    li.className = `side-agent ${st.cls}`;
    const main = document.createElement('button');
    main.type = 'button';
    main.className = 'side-agent-main';
    main.title = agent.installed ? `Open ${agent.name} in the terminal` : `Install ${agent.name}`;
    const name = document.createElement('span');
    name.className = 'side-agent-name';
    name.textContent = agent.name;
    const dot = document.createElement('i');
    dot.className = 'side-agent-dot';
    dot.title = st.label;
    main.append(agentTile(agent, 'sm'), name, dot);
    main.addEventListener('click', () => (agent.installed ? runInTerminal(agent.cmd) : installAgent(agent)));
    li.append(main);
    if (agent.installed && agent.connected !== true) {
      const sign = document.createElement('button');
      sign.type = 'button';
      sign.className = 'side-agent-sign';
      sign.textContent = 'Sign in';
      sign.title = `Sign in with ${agent.account}`;
      sign.addEventListener('click', () => signInAgent(agent));
      li.append(sign);
    }
    list.append(li);
  }
}

for (const link of $$('[data-tab-link]')) link.addEventListener('click', () => setTab(link.dataset.tabLink));

/* ------------------------------------------------------------------ */
/*  Preview                                                            */
/* ------------------------------------------------------------------ */

function updatePreview(force = false) {
  const frame = $('#preview');
  if (!state.project) {
    frame.removeAttribute('src');
    frame.srcdoc = '<!doctype html><meta charset="utf-8"><body style="margin:0;display:grid;place-items:center;height:100vh;background:#111112;color:#9d9da4;font:14px system-ui"><div style="text-align:center"><p style="color:#f1f1f2;font-size:18px;margin:0 0 6px">No project selected</p><p style="margin:0">Create a project with an index.html file to preview it here.</p></div></body>';
    $('#preview-url').textContent = '/preview/';
    $('#preview-open').removeAttribute('href');
    return;
  }
  const url = `/preview/${encodeURIComponent(state.project)}/`;
  const current = frame.getAttribute('src');
  if (frame.hasAttribute('srcdoc')) frame.removeAttribute('srcdoc');
  if (force || current !== url) frame.src = url;
  $('#preview-url').textContent = url;
  $('#preview-open').href = url;
}

$('#preview-reload').addEventListener('click', () => updatePreview(true));

/* Dev server tunnel helper: the preview is static, so a live Vite/Next/anvil
   server is reached through an SSH tunnel opened on the user's computer. */
const tunnelPort = $('#tunnel-port');
const tunnelCmd = $('#tunnel-cmd');
const tunnelLocal = $('#tunnel-local');
const tunnelToggle = $('#tunnel-toggle');
const tunnelPanel = $('#tunnel-panel');

function updateTunnel() {
  if (!tunnelPort || !tunnelCmd || !tunnelLocal) return;
  const port = Math.min(65535, Math.max(1, Number(tunnelPort.value) || 5173));
  const host = location.hostname || 'your-server';
  tunnelCmd.textContent = `ssh -N -L ${port}:127.0.0.1:${port} root@${host}`;
  tunnelLocal.href = `http://localhost:${port}`;
  tunnelLocal.textContent = `http://localhost:${port}`;
  try { localStorage.setItem('ctc:tunnel-port', String(port)); } catch {}
}

if (tunnelPort) {
  try {
    const saved = localStorage.getItem('ctc:tunnel-port');
    if (saved) tunnelPort.value = saved;
  } catch {}
  tunnelPort.addEventListener('input', updateTunnel);
  updateTunnel();
}

if (tunnelToggle && tunnelPanel) {
  tunnelToggle.addEventListener('click', () => {
    const open = tunnelPanel.hidden;
    tunnelPanel.hidden = !open;
    tunnelToggle.setAttribute('aria-expanded', String(open));
    if (open) tunnelPort?.focus();
  });
}

$('#tunnel-copy')?.addEventListener('click', () => {
  updateTunnel();
  copyText(tunnelCmd.textContent);
});

/* ------------------------------------------------------------------ */
/*  Misc                                                               */
/* ------------------------------------------------------------------ */

document.addEventListener('keydown', (event) => {
  if (event.key === '`' && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    setTab('terminal');
  }
});

/* ------------------------------------------------------------------ */
/*  Toolchain                                                          */
/* ------------------------------------------------------------------ */

function paintToolchain() {
  const wrap = $('#toolchain');
  wrap.textContent = '';
  for (const tool of state.toolchain) {
    const row = document.createElement('div');
    row.className = 'tool-row' + (tool.installed ? ' ok' : '');
    const dot = document.createElement('i');
    dot.setAttribute('aria-hidden', 'true');
    const name = document.createElement('b');
    name.textContent = tool.name;
    const version = document.createElement('span');
    version.textContent = tool.installed ? (tool.version || 'installed') : 'not installed';
    row.append(dot, name, version);
    wrap.append(row);
  }
  if (!state.toolchain.length) {
    const p = document.createElement('p');
    p.className = 'agents-note';
    p.textContent = 'Toolchain info unavailable.';
    wrap.append(p);
  }
}

/* ------------------------------------------------------------------ */
/*  Small helpers                                                      */
/* ------------------------------------------------------------------ */

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) node.append(c);
  return node;
}

let appToastTimer = null;
function appToast(message, isError = false) {
  const box = $('#app-toast');
  box.textContent = message;
  box.classList.toggle('error', isError);
  box.hidden = false;
  clearTimeout(appToastTimer);
  appToastTimer = setTimeout(() => { box.hidden = true; }, 2800);
}

const fmtDate = (iso) => (iso ? new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) : '—');

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    appToast('Copied');
  } catch {
    appToast(text);
  }
}

/* ------------------------------------------------------------------ */
/*  Admin                                                              */
/* ------------------------------------------------------------------ */

async function loadAdmin() {
  if (state.user?.role !== 'admin') return;
  try {
    const data = await api('/api/admin/overview');
    paintAdmin(data);
    paintAdminBilling(data);
  } catch (err) {
    appToast(`Could not load admin data: ${err.message}`, true);
  }
}

function paintAdmin(data) {
  const stats = $('#admin-stats');
  stats.textContent = '';
  const sandboxLabel = data.sandbox.mode === 'docker' ? `Docker · ${data.sandbox.cpus} vCPU · ${data.sandbox.memory}` : 'Host shell (not isolated)';
  const items = [
    ['Seats', `${data.limits.activeUsers} / ${data.limits.maxUsers}`],
    ['Active invites', String(data.invites.filter((i) => i.state === 'active').length)],
    ['Open terminals', String(data.terminals)],
    ['Revenue', Object.entries(data.billing?.revenue || {}).map(([c, v]) => `$${v.usd.toFixed(2)}${c === 'devnet' ? ' (test)' : ''}`).join(' · ') || '$0.00'],
    ['Sandbox', sandboxLabel],
  ];
  for (const [k, v] of items) stats.append(el('div', { class: 'stat' }, el('span', { text: k }), el('b', { text: v })));
  if (!data.billing?.settings?.treasuryWallet) {
    stats.append(el('p', { class: 'admin-warn', text: 'Top-ups are closed: paste your receiving Solana wallet in Billing below to let users pay in SOL/USDC.' }));
  }
  if (data.sandbox.mode !== 'docker') {
    stats.append(el('p', { class: 'admin-warn', text: `Users can't get a terminal until the Docker sandbox runs (${data.sandbox.reason}). Install Docker Desktop, run build-sandbox.bat, then restart the server.` }));
  }

  // invites
  const inv = $('#invites-table');
  inv.textContent = '';
  inv.append(el('thead', {}, el('tr', {}, ['Code', 'Note', 'Uses', 'Expires', 'Status', ''].map((h) => el('th', { text: h })))));
  const ib = el('tbody');
  if (!data.invites.length) ib.append(el('tr', {}, el('td', { colspan: 6, class: 'muted', text: 'No invites yet. Generate some above.' })));
  for (const i of data.invites) {
    ib.append(el('tr', { class: i.state !== 'active' ? 'dim' : '' },
      el('td', {}, el('button', { type: 'button', class: 'code-btn', title: 'Copy', text: i.code, onclick: () => copyText(i.code) })),
      el('td', { text: i.note || '—' }),
      el('td', { text: `${i.uses}/${i.maxUses}` }),
      el('td', { text: i.expiresAt ? fmtDate(i.expiresAt) : 'never' }),
      el('td', {}, el('span', { class: `pill ${i.state}`, text: i.state })),
      el('td', { class: 'actions' }, i.state === 'active' ? el('button', {
        type: 'button', class: 'btn ghost small', text: 'Revoke',
        onclick: async () => { await api(`/api/admin/invites/${encodeURIComponent(i.code)}`, { method: 'DELETE' }); loadAdmin(); },
      }) : null),
    ));
  }
  inv.append(ib);

  // users
  const ut = $('#users-table');
  ut.textContent = '';
  ut.append(el('thead', {}, el('tr', {}, ['User', 'Role', 'Projects', 'Disk', 'Credit', 'Joined', 'Last login', ''].map((h) => el('th', { text: h })))));
  const ub = el('tbody');
  for (const u of data.users) {
    const self = u.id === state.user.id;
    const identity = el('td', { class: 'who' },
      el('b', { text: u.email || shortAddr(u.wallet) }),
      u.email && u.wallet ? el('small', { class: 'mono', text: shortAddr(u.wallet) }) : null,
      u.terminals ? el('small', { class: 'live-tag', text: `${u.terminals} terminal${u.terminals > 1 ? 's' : ''}` }) : null,
    );
    const credit = el('input', { type: 'number', min: 0, step: '1', value: u.credits, class: 'credit-input', 'aria-label': 'Credit' });
    credit.addEventListener('change', async () => {
      try {
        await api(`/api/admin/users/${u.id}`, { method: 'PATCH', body: { credits: Number(credit.value) } });
        appToast('Credit updated');
      } catch (err) { appToast(err.message, true); }
    });
    const patch = (body, msg) => async () => {
      try {
        await api(`/api/admin/users/${u.id}`, { method: 'PATCH', body });
        appToast(msg);
        loadAdmin();
      } catch (err) { appToast(errorText(err, err.message), true); }
    };
    const actions = el('td', { class: 'actions' },
      self ? el('span', { class: 'muted', text: 'you' }) : [
        el('button', { type: 'button', class: 'btn ghost small', text: u.role === 'admin' ? 'Make user' : 'Make admin', onclick: patch({ role: u.role === 'admin' ? 'user' : 'admin' }, 'Role updated') }),
        el('button', { type: 'button', class: 'btn ghost small', text: u.disabled ? 'Enable' : 'Disable', onclick: patch({ disabled: !u.disabled }, u.disabled ? 'User enabled' : 'User disabled') }),
        el('button', {
          type: 'button', class: 'btn ghost small danger', text: 'Delete',
          onclick: async () => {
            if (!window.confirm(`Delete ${u.email || u.wallet} and ALL their files? This cannot be undone.`)) return;
            try {
              await api(`/api/admin/users/${u.id}`, { method: 'DELETE' });
              appToast('User deleted');
              loadAdmin();
            } catch (err) { appToast(err.message, true); }
          },
        }),
      ],
    );
    ub.append(el('tr', { class: u.disabled ? 'dim' : '' },
      identity,
      el('td', {}, el('span', { class: `pill ${u.role}`, text: u.disabled ? 'disabled' : u.role })),
      el('td', { text: String(u.projects) }),
      el('td', { text: formatBytes(u.diskBytes) }),
      el('td', {}, credit),
      el('td', { text: fmtDate(u.createdAt) }),
      el('td', { text: fmtDate(u.lastLoginAt) }),
      actions,
    ));
  }
  ut.append(ub);
}

$('#invite-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  try {
    const data = await api('/api/admin/invites', {
      method: 'POST',
      body: {
        count: Number($('#inv-count').value),
        maxUses: Number($('#inv-uses').value),
        expiresInDays: Number($('#inv-days').value),
        note: $('#inv-note').value.trim(),
      },
    });
    const codes = data.invites.map((i) => i.code).join('\n');
    await copyText(codes);
    appToast(`${data.invites.length} invite${data.invites.length > 1 ? 's' : ''} created and copied`);
    $('#inv-note').value = '';
    loadAdmin();
  } catch (err) {
    appToast(err.message, true);
  }
});

$('#admin-refresh').addEventListener('click', loadAdmin);

/* ------------------------------------------------------------------ */
/*  Account                                                            */
/* ------------------------------------------------------------------ */

const accountDialog = $('#account-dialog');

function paintAccount() {
  const u = state.user;
  $('#acc-sub').textContent = `${u.role === 'admin' ? 'Admin' : 'Member'} since ${fmtDate(u.createdAt)}`;
  $('#acc-credit').textContent = '$' + Number(u.credits || 0).toFixed(2);
  $('#acc-wallet').textContent = u.wallet || 'No wallet linked';
  $('#acc-wallet').classList.toggle('muted', !u.wallet);
  $('#acc-link-wallet').textContent = u.wallet ? 'Switch wallet' : 'Link wallet';
  $('#acc-unlink-wallet').hidden = !u.wallet;
  $('#acc-email').value = u.email || '';
  $('#acc-email-password').parentElement.hidden = u.hasPassword;
  $('#acc-password-section').hidden = !u.hasPassword;
  for (const id of ['#acc-wallet-error', '#acc-email-error', '#acc-password-error']) $(id).textContent = '';
}

function openAccount() {
  paintAccount();
  if (!accountDialog.open) accountDialog.showModal();
}
$('#account-open').addEventListener('click', openAccount);

// /app/#billing (linked from the Pricing page) opens the account dialog on the billing section.
function openBillingFromHash() {
  if (location.hash !== '#billing' || !state.user) return;
  history.replaceState(null, '', location.pathname + location.search);
  openBilling();
}
window.addEventListener('hashchange', openBillingFromHash);
$('#acc-close').addEventListener('click', () => accountDialog.close());
accountDialog.addEventListener('click', (event) => {
  if (event.target === accountDialog) accountDialog.close();
});

$('#acc-link-wallet').addEventListener('click', async () => {
  const box = $('#acc-wallet-error');
  box.textContent = '';
  try {
    const signed = await walletSign('/api/me/wallet/nonce');
    const data = await api('/api/me/wallet', { method: 'POST', body: signed });
    state.user = data.user;
    paintUser();
    paintAccount();
    appToast('Wallet linked');
  } catch (err) {
    box.textContent = walletErrorText(err);
  }
});

$('#acc-unlink-wallet').addEventListener('click', async () => {
  const box = $('#acc-wallet-error');
  try {
    const data = await api('/api/me/wallet', { method: 'DELETE' });
    state.user = data.user;
    paintUser();
    paintAccount();
  } catch (err) {
    box.textContent = errorText(err);
  }
});

$('#acc-email-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const box = $('#acc-email-error');
  box.textContent = '';
  try {
    const data = await api('/api/me/email', { method: 'POST', body: { email: $('#acc-email').value.trim(), password: $('#acc-email-password').value } });
    state.user = data.user;
    $('#acc-email-password').value = '';
    paintUser();
    paintAccount();
    appToast('Email saved');
  } catch (err) {
    box.textContent = errorText(err);
  }
});

$('#acc-password-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const box = $('#acc-password-error');
  box.textContent = '';
  try {
    await api('/api/me/password', { method: 'POST', body: { current: $('#acc-current').value, password: $('#acc-new').value } });
    $('#acc-current').value = '';
    $('#acc-new').value = '';
    appToast('Password changed');
  } catch (err) {
    box.textContent = errorText(err);
  }
});

/* ------------------------------------------------------------------ */
/*  Billing: top up with SOL / USDC, hourly usage                      */
/* ------------------------------------------------------------------ */

const billingDialog = $('#billing-dialog');
const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const ATA_PROGRAM = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
let billingInfo = null;
let topupUsd = 10;

const money = (n) => '$' + Number(n || 0).toFixed(2);

async function refreshBilling() {
  try {
    billingInfo = await api('/api/billing');
    state.user.credits = billingInfo.balanceExact;
    paintUser();
    paintBilling();
  } catch (err) {
    appToast(`Could not load billing: ${err.message}`, true);
  }
}

function paintBilling() {
  const b = billingInfo;
  if (!b) return;
  $('#bill-balance').textContent = money(b.balance);
  $('#acc-credit').textContent = money(b.balance);
  $('#bill-rate').textContent = b.metered
    ? `${money(b.hourlyRate)}/hour while a terminal is open · ${b.hoursLeft >= 1 ? `about ${b.hoursLeft} h left` : 'less than 1 h left'}`
    : 'Your usage is not metered.';
  $('#topup-submit').hidden = !b.canTopUp;
  $('#topup-disabled').hidden = b.canTopUp;
  $$('.seg, .amounts', $('#topup-form')).forEach((el) => { el.hidden = !b.canTopUp; });
  const net = b.cluster === 'mainnet-beta' ? 'Solana mainnet' : 'Solana devnet (test funds)';
  $('#topup-note').textContent = b.canTopUp
    ? `Network: ${net}. Your wallet must be on the same network. You also need a little SOL for the fee.`
    : '';

  const list = $('#bill-history');
  list.textContent = '';
  const rows = [...b.pending.map((p) => ({ type: 'pending', amount: p.amountUsd, token: p.token, at: p.createdAt })), ...b.history];
  if (!rows.length) list.append(el('li', { class: 'muted', text: 'Nothing yet.' }));
  for (const h of rows) {
    let label;
    if (h.type === 'topup') label = `Top-up · ${h.token}`;
    else if (h.type === 'usage') label = `Terminal usage · ${Math.round(h.minutes / 6) / 10} h`;
    else if (h.type === 'pending') label = `Top-up · ${h.token} · confirming…`;
    else label = h.note || 'Adjustment';
    const when = h.day ? fmtDate(h.day) : fmtDate(h.at);
    const amount = Number(h.amount || 0);
    const right = el('span', { class: amount >= 0 ? 'plus' : 'minus', text: `${amount >= 0 ? '+' : '−'}${money(Math.abs(amount))}` });
    const link = h.signature ? el('a', {
      href: `https://explorer.solana.com/tx/${h.signature}${h.cluster === 'mainnet-beta' ? '' : '?cluster=devnet'}`,
      target: '_blank', rel: 'noopener', text: 'tx ↗',
    }) : null;
    list.append(el('li', {}, el('span', { class: 'what' }, el('b', { text: label }), el('small', { text: when }), link), right));
  }
}

function openBilling() {
  $('#topup-error').textContent = '';
  $('#topup-status').hidden = true;
  if (!billingDialog.open) billingDialog.showModal();
  refreshBilling();
}

$('#billing-open').addEventListener('click', openBilling);
$('#acc-billing-open').addEventListener('click', () => { accountDialog.close(); openBilling(); });
$('#term-topup').addEventListener('click', openBilling);
$('#billing-close').addEventListener('click', () => billingDialog.close());
billingDialog.addEventListener('click', (event) => { if (event.target === billingDialog) billingDialog.close(); });

for (const btn of $$('#amounts button')) {
  btn.addEventListener('click', () => {
    topupUsd = Number(btn.dataset.usd);
    $('#topup-usd').value = String(topupUsd);
    for (const b of $$('#amounts button')) b.classList.toggle('on', b === btn);
  });
}
$('#topup-usd').addEventListener('input', () => {
  topupUsd = Number($('#topup-usd').value);
  for (const b of $$('#amounts button')) b.classList.toggle('on', Number(b.dataset.usd) === topupUsd);
});

function bytesFromAny(x) {
  return x instanceof Uint8Array ? x : new Uint8Array(x);
}

/** Builds the transfer exactly like the server expects: amount, recipient, and the quote reference key. */
function buildPaymentTx(payerKey, quote, blockhash) {
  const W = window.solanaWeb3;
  const payer = new W.PublicKey(payerKey);
  const recipient = new W.PublicKey(quote.recipient);
  const reference = { pubkey: new W.PublicKey(quote.reference), isSigner: false, isWritable: false };
  const tx = new W.Transaction({ feePayer: payer, recentBlockhash: blockhash });

  if (quote.token === 'SOL') {
    const ix = W.SystemProgram.transfer({ fromPubkey: payer, toPubkey: recipient, lamports: BigInt(quote.amount) });
    ix.keys.push(reference);
    tx.add(ix);
    return tx;
  }

  const tokenProgram = new W.PublicKey(TOKEN_PROGRAM);
  const ataProgram = new W.PublicKey(ATA_PROGRAM);
  const mint = new W.PublicKey(quote.mint);
  const ata = (owner) => W.PublicKey.findProgramAddressSync([owner.toBytes(), tokenProgram.toBytes(), mint.toBytes()], ataProgram)[0];
  const source = ata(payer);
  const dest = ata(recipient);

  // Create the treasury's USDC account if it doesn't exist yet (no-op otherwise).
  tx.add(new W.TransactionInstruction({
    programId: ataProgram,
    data: new Uint8Array([1]),
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: dest, isSigner: false, isWritable: true },
      { pubkey: recipient, isSigner: false, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: W.SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: tokenProgram, isSigner: false, isWritable: false },
    ],
  }));

  // SPL Token TransferChecked: [12, amount u64 LE, decimals u8]
  const data = new Uint8Array(10);
  data[0] = 12;
  new DataView(data.buffer).setBigUint64(1, BigInt(quote.amount), true);
  data[9] = quote.decimals;
  tx.add(new W.TransactionInstruction({
    programId: tokenProgram,
    data,
    keys: [
      { pubkey: source, isSigner: false, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: dest, isSigner: false, isWritable: true },
      { pubkey: payer, isSigner: true, isWritable: false },
      reference,
    ],
  }));
  return tx;
}

const PAYMENT_ERRORS = {
  amount_too_low: 'The amount received was lower than requested.',
  wrong_recipient: 'The payment did not reach the Elyde wallet.',
  reference_missing: 'This transaction does not match the payment request.',
  transaction_failed: 'The transaction failed on-chain. No credit was added.',
  signature_reused: 'This transaction was already used for another top-up.',
  quote_expired: 'The payment arrived after the request expired. Contact the admin.',
  not_confirmed: 'The transaction was never confirmed.',
};

function setTopupStatus(text) {
  const box = $('#topup-status');
  box.hidden = !text;
  box.textContent = text || '';
}

async function waitForCredit(paymentId) {
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 4000));
    await refreshBilling();
    if (!billingInfo.pending.some((p) => p.id === paymentId)) return;
  }
}

$('#topup-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const errorBox = $('#topup-error');
  const submit = $('#topup-submit');
  const label = $('#topup-label');
  errorBox.textContent = '';
  const usd = Number($('#topup-usd').value);
  const token = $('input[name="token"]:checked').value;
  if (!(usd >= 1 && usd <= 500)) {
    errorBox.textContent = ERROR_MESSAGES.invalid_amount;
    return;
  }
  if (!window.solanaWeb3) {
    errorBox.textContent = 'Payment library still loading. Try again in a second.';
    return;
  }
  const provider = getWalletProvider();
  if (!provider) {
    errorBox.textContent = walletErrorText(new Error('no_wallet'));
    return;
  }

  submit.disabled = true;
  try {
    label.textContent = 'Connecting wallet…';
    const resp = await provider.connect();
    const payerKey = (resp?.publicKey || provider.publicKey).toString();

    label.textContent = 'Preparing payment…';
    const { quote, blockhash } = await api('/api/billing/quote', { method: 'POST', body: { usd, token } });
    const human = token === 'SOL' ? `${(Number(quote.amount) / 1e9).toFixed(6)} SOL` : `${(Number(quote.amount) / 1e6).toFixed(2)} USDC`;
    setTopupStatus(`Approve ${human} in your wallet…`);
    label.textContent = 'Waiting for approval…';

    const tx = buildPaymentTx(payerKey, quote, blockhash);
    const signed = await provider.signTransaction(tx);
    const raw = bytesFromAny(signed.serialize());

    label.textContent = 'Confirming on-chain…';
    setTopupStatus('Sent. Waiting for the network to confirm (usually a few seconds)…');
    const { payment } = await api('/api/billing/submit', { method: 'POST', body: { quoteId: quote.id, transaction: bytesToBase64(raw) } });

    if (payment.status === 'credited') {
      setTopupStatus(null);
      appToast(`${money(payment.amountUsd)} added to your credit`);
      await refreshBilling();
      if (state.ws === null && state.tab === 'terminal') connectTerminal();
    } else if (payment.status === 'pending') {
      setTopupStatus('Still confirming. Your credit will update automatically — you can close this window.');
      waitForCredit(payment.id).then(() => setTopupStatus(null));
    } else {
      setTopupStatus(null);
      errorBox.textContent = PAYMENT_ERRORS[payment.error] || `Payment rejected (${payment.error}).`;
    }
  } catch (err) {
    setTopupStatus(null);
    if (err.code === 4001 || /reject|cancel/i.test(err.message)) errorBox.textContent = 'Payment cancelled in your wallet.';
    else errorBox.textContent = ERROR_MESSAGES[err.message] || walletErrorText(err);
  } finally {
    submit.disabled = false;
    label.textContent = 'Pay with wallet';
  }
});

/* admin: billing settings + payments --------------------------------- */

function paintAdminBilling(data) {
  const b = data.billing;
  if (!b) return;
  const st = b.settings;
  const form = $('#billing-settings');
  if (!form.dataset.dirty) {
    $('#set-treasury').value = st.treasuryWallet || '';
    $('#set-cluster').value = st.paymentCluster;
    $('#set-rate').value = String(st.hourlyRate);
    $('#set-metering').checked = st.meteringEnabled;
    $('#set-billadmins').checked = st.billAdmins;
    $('#set-rpc').value = st.rpcUrl || '';
  }

  const usersById = Object.fromEntries(data.users.map((u) => [u.id, u]));
  const t = $('#payments-table');
  t.textContent = '';
  t.append(el('thead', {}, el('tr', {}, ['Date', 'User', 'Amount', 'Token', 'Network', 'Status', 'Tx'].map((h) => el('th', { text: h })))));
  const tb = el('tbody');
  if (!b.payments.length) tb.append(el('tr', {}, el('td', { colspan: 7, class: 'muted', text: 'No payments yet.' })));
  for (const p of b.payments) {
    const u = usersById[p.userId];
    tb.append(el('tr', { class: p.status === 'credited' ? '' : 'dim' },
      el('td', { text: fmtDate(p.createdAt) }),
      el('td', { text: u ? (u.email || shortAddr(u.wallet)) : 'deleted user' }),
      el('td', { text: money(p.amountUsd) }),
      el('td', { text: p.token }),
      el('td', { text: p.cluster }),
      el('td', {}, el('span', { class: `pill ${p.status === 'credited' ? 'active' : 'used'}`, text: p.error && p.status !== 'credited' ? `${p.status}: ${p.error}` : p.status })),
      el('td', {}, p.signature ? el('a', { href: `https://explorer.solana.com/tx/${p.signature}${p.cluster === 'mainnet-beta' ? '' : '?cluster=devnet'}`, target: '_blank', rel: 'noopener', text: shortAddr(p.signature) }) : '—'),
    ));
  }
  t.append(tb);
}

$('#billing-settings').addEventListener('input', () => { $('#billing-settings').dataset.dirty = '1'; });

$('#billing-settings').addEventListener('submit', async (event) => {
  event.preventDefault();
  const box = $('#set-error');
  box.textContent = '';
  const cluster = $('#set-cluster').value;
  if (cluster === 'mainnet-beta' && !window.confirm('Switch payments to MAINNET? Users will pay with real SOL/USDC to the treasury wallet.')) return;
  try {
    await api('/api/admin/settings', {
      method: 'PUT',
      body: {
        treasuryWallet: $('#set-treasury').value.trim(),
        paymentCluster: cluster,
        hourlyRate: Number($('#set-rate').value),
        meteringEnabled: $('#set-metering').checked,
        billAdmins: $('#set-billadmins').checked,
        rpcUrl: $('#set-rpc').value.trim(),
      },
    });
    delete $('#billing-settings').dataset.dirty;
    appToast('Billing settings saved');
    loadAdmin();
  } catch (err) {
    box.textContent = errorText(err, err.message);
  }
});

// Keep the credit pill in sync while a terminal is being metered.
async function refreshCredit() {
  if (!state.user) return;
  try {
    const b = await api('/api/billing');
    billingInfo = b;
    state.user.credits = b.balanceExact;
    paintUser();
  } catch { /* ignore */ }
}
setInterval(() => { if (!document.hidden && !$('#app').hidden) refreshCredit(); }, 60 * 1000);

/* ------------------------------------------------------------------ */
/*  Bridge for features.js (tasks, history, deploy)                    */
/* ------------------------------------------------------------------ */

window.elyde = { state, api, el, appToast, setTab, runInTerminal, errorText, ERROR_MESSAGES, shortAddr, copyText, loadTree };
document.dispatchEvent(new CustomEvent('elyde:ready'));

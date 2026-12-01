// Elyde workspace: Tasks (parallel agents), History (checkpoints + undo) and Deploy (one click to Elysium).
// Talks to the endpoints in server/features.mjs. Uses the helpers app.js exposes on window.elyde.

const C = window.elyde;
const { state, api, el, appToast, setTab } = C;
const $ = (sel, root = document) => root.querySelector(sel);

Object.assign(C.ERROR_MESSAGES, {
  terminal_disabled: 'Running commands is disabled for your account until the admin enables sandboxed workspaces.',
  not_deployable: 'This project has no contract to deploy (no foundry.toml, or no contract in src/).',
  bad_args: 'Check the constructor arguments.',
  deploy_running: 'A deploy is already running for this project.',
  confirm_mainnet: 'Mainnet deploys need an explicit confirmation.',
  too_many_tasks: 'Too many tasks are running. Wait for one to finish or stop one.',
  too_many_tasks_kept: 'You have a lot of finished tasks. Apply or discard some first.',
  agent_not_supported: "This agent can't run tasks on its own yet. Use it in the terminal.",
  invalid_prompt: 'Describe the task in a few words (up to 8,000 characters).',
  nothing_to_apply: 'This task did not change any file.',
  task_running: 'Wait for the task to finish first.',
  undo_conflict: 'Later changes touched the same lines, so this change cannot be undone alone. Use "Go back to this point" on an earlier checkpoint instead.',
  nothing_before: 'This is the first checkpoint: there is nothing before it.',
  invalid_checkpoint: 'Unknown checkpoint.',
  restore_failed: 'Could not restore this checkpoint.',
});
const say = (err, fallback) => C.errorText(err, fallback || `Something went wrong (${err.message}).`);

const AGENT_INITIAL = { claude: '✳', codex: '◎', gemini: '✦', opencode: '▢', grok: '◍' };
const enc = encodeURIComponent;
const ago = (iso) => {
  if (!iso) return '';
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 50) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
};
const clock = (iso) => (iso ? new Date(iso).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }) : '');
const dur = (a, b) => {
  if (!a) return '';
  const s = Math.round(((b ? Date.parse(b) : Date.now()) - Date.parse(a)) / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
};
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function paintProjectNames() {
  for (const b of document.querySelectorAll('.fx-project')) b.textContent = state.project || 'your project';
}

function needProject(box) {
  if (state.project) return false;
  box.textContent = '';
  box.append(el('p', { class: 'fx-empty', text: 'Create or pick a project first (left column).' }));
  return true;
}

/** Unified diff -> colored lines. */
function renderPatch(patch, truncated) {
  const pre = el('pre', { class: 'fx-diff' });
  if (!patch.trim()) { pre.textContent = 'No text changes (binary files or permissions only).'; return pre; }
  for (const line of patch.split('\n')) {
    let cls = '';
    if (line.startsWith('diff --git')) cls = 'f';
    else if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('index ') || line.startsWith('new file') || line.startsWith('deleted file')) cls = 'm';
    else if (line.startsWith('@@')) cls = 'h';
    else if (line.startsWith('+')) cls = 'a';
    else if (line.startsWith('-')) cls = 'd';
    const text = cls === 'f' ? line.replace(/^diff --git a\/(.*) b\/.*$/, '$1') : line;
    pre.append(el('span', { class: cls, text: text + '\n' }));
  }
  if (truncated) pre.append(el('span', { class: 'm', text: '… diff cut, too long to show here\n' }));
  return pre;
}

function fileList(files) {
  return el('ul', { class: 'fx-files' }, files.map((f) => el('li', {},
    el('i', { class: `st st-${f.status}`, text: f.status === 'A' ? 'new' : f.status === 'D' ? 'deleted' : 'edited' }),
    el('span', { class: 'mono', text: f.path }),
    f.insertions === null ? el('small', { text: 'binary' }) : el('small', {}, el('b', { class: 'plus', text: `+${f.insertions}` }), ' ', el('b', { class: 'minus', text: `−${f.deletions}` })),
  )));
}

/* ------------------------------------------------------------------ */
/*  Tasks: parallel agents                                             */
/* ------------------------------------------------------------------ */

const tasksUi = {
  agents: null,
  chosen: localStorage.getItem('elyde:task-agent') || 'claude',
  open: new Set(),        // task ids with the details open
  diffs: new Map(),       // id -> { files, patch, truncated }
  logs: new Map(),        // id -> { lines, next }
  timer: null,
  list: [],
};

async function loadTaskAgents() {
  if (tasksUi.agents) return;
  try {
    tasksUi.agents = (await api('/api/tasks/agents')).agents;
  } catch {
    tasksUi.agents = [];
  }
  paintTaskAgents();
}

function paintTaskAgents() {
  const box = $('#task-agents');
  box.textContent = '';
  const usable = (a) => a.headless && a.installed !== false;
  if (!tasksUi.agents.some((a) => a.id === tasksUi.chosen && usable(a))) tasksUi.chosen = tasksUi.agents.find(usable)?.id || null;
  for (const a of tasksUi.agents) {
    const why = !a.headless ? 'Terminal only for now' : a.installed === false ? 'Not installed' : '';
    const input = el('input', { type: 'radio', name: 'task-agent', value: a.id, disabled: Boolean(why), checked: a.id === tasksUi.chosen });
    input.addEventListener('change', () => { tasksUi.chosen = a.id; localStorage.setItem('elyde:task-agent', a.id); });
    box.append(el('label', { class: 'task-agent', title: why || `Run with ${a.name}` }, input,
      el('span', {}, el('i', { class: 'ta-ico', 'data-agent': a.id, text: AGENT_INITIAL[a.id] || '•' }), a.name, why ? el('small', { text: why }) : null)));
  }
}

async function loadTasks() {
  if (needProject($('#task-list'))) return;
  const project = state.project;
  try {
    const { tasks } = await api(`/api/projects/${enc(project)}/tasks`);
    if (project !== state.project) return;
    tasksUi.list = tasks;
    for (const t of tasks) if (tasksUi.open.has(t.id)) await refreshTaskDetail(t);
    paintTasks();
  } catch (err) {
    $('#task-list').textContent = say(err);
  }
  scheduleTasks();
}

function scheduleTasks() {
  clearTimeout(tasksUi.timer);
  if (state.tab !== 'tasks') return;
  const busy = tasksUi.list.some((t) => t.status === 'running' || t.status === 'starting');
  tasksUi.timer = setTimeout(loadTasks, busy ? 2000 : 15000);
}

async function refreshTaskDetail(t) {
  const log = tasksUi.logs.get(t.id) || { lines: [], next: 0 };
  try {
    const { task } = await api(`/api/tasks/${t.id}?since=${log.next}`);
    log.lines.push(...(task.lines || []));
    if (log.lines.length > 1500) log.lines.splice(0, log.lines.length - 1500);
    log.next = task.next ?? log.next;
    tasksUi.logs.set(t.id, log);
    if (t.files?.length) tasksUi.diffs.set(t.id, await api(`/api/tasks/${t.id}/diff`));
  } catch { /* keep what we have */ }
}

const STATUS_TEXT = { starting: 'Preparing', running: 'Working', done: 'Done', failed: 'Failed', stopped: 'Stopped', interrupted: 'Interrupted' };

function paintTasks() {
  const box = $('#task-list');
  box.textContent = '';
  if (!tasksUi.list.length) {
    box.append(el('div', { class: 'fx-empty fx-hero' },
      el('b', { text: 'No tasks yet' }),
      el('span', { text: 'Start two or three at once: "write tests", "add a README", "refactor the client". Each agent gets its own copy of the project.' })));
    return;
  }
  for (const t of tasksUi.list) box.append(taskCard(t));
}

function taskCard(t) {
  const files = t.files || [];
  const plus = files.reduce((n, f) => n + (f.insertions || 0), 0);
  const minus = files.reduce((n, f) => n + (f.deletions || 0), 0);
  const running = t.status === 'running' || t.status === 'starting';
  const isOpen = tasksUi.open.has(t.id);

  const head = el('div', { class: 'tc-head' },
    el('i', { class: 'ta-ico', 'data-agent': t.agent, text: AGENT_INITIAL[t.agent] || '•' }),
    el('b', { text: t.agentName || t.agent }),
    el('span', { class: `tc-status s-${t.status}` }, running ? el('i', { class: 'spin', 'aria-hidden': 'true' }) : null, STATUS_TEXT[t.status] || t.status),
    t.applied ? el('span', { class: 'tc-status s-applied', text: 'Applied' }) : null,
    el('span', { class: 'fx-spacer' }),
    el('small', { class: 'muted', text: running ? dur(t.startedAt || t.createdAt) : ago(t.endedAt || t.createdAt) }),
  );
  const summary = files.length
    ? el('p', { class: 'tc-sum' }, plural(files.length, 'file'), ' · ', el('b', { class: 'plus', text: `+${plus}` }), ' ', el('b', { class: 'minus', text: `−${minus}` }))
    : el('p', { class: 'tc-sum muted', text: running ? 'No file changed yet' : 'No file changed' });

  const actions = el('div', { class: 'tc-actions' });
  const toggle = el('button', { type: 'button', class: 'btn ghost small', text: isOpen ? 'Hide details' : (files.length ? 'View changes' : 'View log') });
  toggle.addEventListener('click', async () => {
    if (tasksUi.open.has(t.id)) tasksUi.open.delete(t.id);
    else { tasksUi.open.add(t.id); await refreshTaskDetail(t); }
    paintTasks();
  });
  actions.append(toggle);
  if (running) {
    actions.append(btn('Stop', 'btn small', async () => {
      try { await api(`/api/tasks/${t.id}/stop`, { method: 'POST' }); loadTasks(); } catch (err) { appToast(say(err), true); }
    }));
  } else {
    if (files.length && !t.applied) actions.append(btn('Apply to project', 'btn primary small', () => applyTask(t)));
    actions.append(btn(t.applied ? 'Remove' : 'Discard', 'btn ghost small danger', async () => {
      if (!t.applied && files.length && !window.confirm('Throw away this task and its changes?')) return;
      try { await api(`/api/tasks/${t.id}`, { method: 'DELETE' }); tasksUi.open.delete(t.id); loadTasks(); } catch (err) { appToast(say(err), true); }
    }));
  }

  const card = el('article', { class: `task-card${running ? ' live' : ''}` }, head, el('p', { class: 'tc-prompt', text: t.prompt }), summary);
  if (running && t.tail?.length && !isOpen) card.append(el('pre', { class: 'tc-tail', text: t.tail.filter(Boolean).slice(-2).join('\n') }));
  if (t.error) card.append(el('p', { class: 'form-error', text: t.error }));
  card.append(actions);

  if (isOpen) {
    const detail = el('div', { class: 'tc-detail' });
    const d = tasksUi.diffs.get(t.id);
    if (d?.files?.length) detail.append(fileList(d.files), renderPatch(d.patch, d.truncated));
    const log = tasksUi.logs.get(t.id);
    detail.append(el('p', { class: 'eyebrow', text: 'Agent log' }), el('pre', { class: 'fx-log', text: (log?.lines || []).join('\n') || '(no output yet)' }));
    card.append(detail);
  }
  return card;
}

function btn(text, cls, onClick) {
  const b = el('button', { type: 'button', class: cls, text });
  b.addEventListener('click', async () => { b.disabled = true; try { await onClick(); } finally { b.disabled = false; } });
  return b;
}

async function applyTask(t, force = false) {
  try {
    await api(`/api/tasks/${t.id}/apply`, { method: 'POST', body: { force } });
    appToast('Applied to your project. A checkpoint was saved in History.');
    window.dispatchEvent(new Event('elyde:files-changed'));
    if (state.tab === 'files') C.loadTree();
    loadTasks();
  } catch (err) {
    if (err.message === 'apply_conflict') {
      const list = (err.data?.conflicts || []).slice(0, 8).join('\n  ');
      if (window.confirm(`These files changed in your project since the task started:\n  ${list}\n\nApply anyway? The task's version replaces yours (you can undo it from History).`)) applyTask(t, true);
      return;
    }
    appToast(say(err), true);
  }
}

$('#task-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const err = $('#task-error');
  err.textContent = '';
  if (!state.project) { err.textContent = 'Create or pick a project first.'; return; }
  if (!tasksUi.chosen) { err.textContent = 'No agent can run tasks yet: install or sign in to one from the Agents tab.'; return; }
  const prompt = $('#task-prompt').value.trim();
  if (prompt.length < 3) { err.textContent = C.ERROR_MESSAGES.invalid_prompt; return; }
  const submit = $('#task-submit');
  submit.disabled = true;
  try {
    await api(`/api/projects/${enc(state.project)}/tasks`, { method: 'POST', body: { agent: tasksUi.chosen, prompt } });
    $('#task-prompt').value = '';
    await loadTasks();
  } catch (e) {
    err.textContent = say(e);
  } finally {
    submit.disabled = false;
  }
});
$('#task-prompt').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) $('#task-form').requestSubmit();
});

/* ------------------------------------------------------------------ */
/*  History                                                            */
/* ------------------------------------------------------------------ */

const histUi = { list: [], selected: null, timer: null };
const SOURCE_TEXT = { auto: 'Auto-save', edit: 'Editor', task: 'Task', manual: 'Saved by hand', restore: 'Went back', undo: 'Undo' };

async function loadHistory(keepSelection = true) {
  const listBox = $('#hist-list');
  if (needProject(listBox)) { $('#hist-detail').textContent = ''; return; }
  const project = state.project;
  try {
    const { checkpoints } = await api(`/api/projects/${enc(project)}/history`);
    if (project !== state.project) return;
    histUi.list = checkpoints;
    if (!keepSelection || !checkpoints.some((c) => c.id === histUi.selected)) histUi.selected = null;
    paintHistory();
    if (!histUi.selected && checkpoints[0]) selectCheckpoint(checkpoints[0].id);
  } catch (err) {
    listBox.textContent = say(err);
  }
  clearTimeout(histUi.timer);
  if (state.tab === 'history') histUi.timer = setTimeout(() => loadHistory(true), 12000);
}

function paintHistory() {
  const box = $('#hist-list');
  box.textContent = '';
  let day = '';
  for (const c of histUi.list) {
    const d = new Date(c.at).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
    if (d !== day) { day = d; box.append(el('li', { class: 'hist-day', text: d })); }
    const who = c.agentName || SOURCE_TEXT[c.source] || c.source;
    const item = el('li', { class: `hist-item${c.id === histUi.selected ? ' on' : ''}`, tabindex: '0', role: 'button' },
      el('i', { class: 'hist-dot', 'data-agent': c.agent || '', 'data-source': c.source, 'aria-hidden': 'true' }),
      el('div', {},
        el('b', { text: c.label }),
        el('small', {}, `${clock(c.at)} · ${who}`, c.files ? ` · ${plural(c.files, 'file')} ` : '',
          c.files ? el('b', { class: 'plus', text: `+${c.insertions}` }) : null, c.files ? ' ' : null,
          c.files ? el('b', { class: 'minus', text: `−${c.deletions}` }) : null)));
    item.addEventListener('click', () => selectCheckpoint(c.id));
    item.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selectCheckpoint(c.id); } });
    box.append(item);
  }
  if (!histUi.list.length) box.append(el('li', { class: 'fx-empty', text: 'No checkpoint yet.' }));
}

async function selectCheckpoint(id) {
  histUi.selected = id;
  paintHistory();
  const c = histUi.list.find((x) => x.id === id);
  const box = $('#hist-detail');
  box.textContent = '';
  box.append(el('p', { class: 'fx-empty', text: 'Loading…' }));
  try {
    const d = await api(`/api/projects/${enc(state.project)}/history/${id}`);
    if (histUi.selected !== id) return;
    box.textContent = '';
    const first = histUi.list[histUi.list.length - 1]?.id === id;
    const actions = el('div', { class: 'fx-row' });
    if (!first) actions.append(btn('Undo this change', 'btn small', () => undoCheckpoint(c)));
    actions.append(btn('Go back to this point', 'btn small', () => restoreCheckpoint(c)));
    box.append(
      el('div', { class: 'hist-head' },
        el('h3', { text: c.label }),
        el('p', { class: 'muted', text: `${new Date(c.at).toLocaleString()} · ${c.agentName || SOURCE_TEXT[c.source] || c.source} · ${c.short}` }),
        actions),
      d.files.length ? fileList(d.files) : el('p', { class: 'muted', text: 'Nothing changed in this checkpoint.' }),
      d.files.length ? renderPatch(d.patch, d.truncated) : '',
    );
  } catch (err) {
    box.textContent = say(err);
  }
}

async function undoCheckpoint(c) {
  if (!window.confirm(`Undo "${c.label}"?\n\nOnly what this checkpoint changed is reverted; later changes are kept.`)) return;
  try {
    await api(`/api/projects/${enc(state.project)}/history/${c.id}/undo`, { method: 'POST' });
    appToast('Change undone.');
    afterFilesChanged();
    loadHistory(false);
  } catch (err) { appToast(say(err), true); }
}

async function restoreCheckpoint(c) {
  if (!window.confirm(`Put the whole project back to "${c.label}" (${clock(c.at)})?\n\nYour current state is saved first, so you can come back to it.`)) return;
  try {
    await api(`/api/projects/${enc(state.project)}/history/${c.id}/restore`, { method: 'POST', body: { label: c.label } });
    appToast('Project restored. The previous state is in History.');
    afterFilesChanged();
    loadHistory(false);
  } catch (err) { appToast(say(err), true); }
}

function afterFilesChanged() {
  if (state.tab === 'files') C.loadTree();
  window.dispatchEvent(new Event('elyde:files-changed'));
}

$('#hist-save').addEventListener('click', async () => {
  if (!state.project) return;
  const label = window.prompt('Name this checkpoint', 'Saved by hand');
  if (label === null) return;
  try {
    const r = await api(`/api/projects/${enc(state.project)}/history`, { method: 'POST', body: { label } });
    appToast(r.unchanged ? 'Nothing changed since the last checkpoint.' : 'Checkpoint saved.');
    loadHistory(false);
  } catch (err) { appToast(say(err), true); }
});
$('#hist-refresh').addEventListener('click', () => loadHistory(true));

/* ------------------------------------------------------------------ */
/*  Deploy                                                             */
/* ------------------------------------------------------------------ */

const depUi = { info: null, job: null, timer: null, since: 0, contract: null, args: {} };
const STEP_ICON = { pending: '', running: '', done: '✓', failed: '✕', skipped: '–', stopped: '■' };
const PLACEHOLDER = { string: 'text', address: '0x…', bool: 'true or false' };

async function loadDeploy() {
  const note = $('#deploy-note');
  const go = $('#deploy-go');
  if (!state.project) {
    note.textContent = 'Create or pick a project first.';
    go.disabled = true;
    $('#deploy-contract').hidden = true;
    return;
  }
  try {
    depUi.info = await api(`/api/projects/${enc(state.project)}/deploy`);
  } catch (err) {
    note.textContent = say(err);
    return;
  }
  const i = depUi.info;
  go.disabled = !i.deployable;
  $('#deploy-tests').disabled = !i.hasTests;
  if (!i.hasTests) $('#deploy-tests').checked = false;
  note.textContent = i.deployable
    ? `Foundry project · ${plural(i.contracts.length, 'contract')}${i.hasTests ? '' : ' · no tests found'}`
    : i.kind ? 'No contract found in src/.' : 'No Foundry project here yet (no foundry.toml). Create one from the "Smart contract" or "ERC-20 token" template.';
  paintContract();
  if (i.running && (!depUi.job || depUi.job.id !== i.running)) {
    depUi.job = { id: i.running };
    depUi.since = 0;
    $('#deploy-log').textContent = '';
    pollDeploy();
  } else if (!depUi.job || depUi.job.project !== state.project) {
    paintDeploy(null);
  } else {
    paintDeploy(depUi.job);
  }
}

// which contract, and its constructor arguments (the ERC-20 template asks for name, symbol, supply)
function paintContract() {
  const box = $('#deploy-contract');
  const list = depUi.info?.contracts || [];
  box.textContent = '';
  box.hidden = !list.length;
  if (!list.length) return;
  if (!list.some((c) => c.name === depUi.contract)) depUi.contract = list[0].name;
  const c = list.find((x) => x.name === depUi.contract);
  const sel = el('select', { 'aria-label': 'Contract' }, list.map((x) => el('option', { value: x.name, selected: x.name === c.name, text: `${x.name}  ·  ${x.file}` })));
  sel.addEventListener('change', () => { depUi.contract = sel.value; paintContract(); });
  box.append(el('label', { class: 'dc-field' }, el('span', { text: 'Contract' }), sel));
  for (const p of c.params) {
    const key = `${c.name}.${p.name}`;
    const input = el('input', { type: 'text', spellcheck: 'false', value: depUi.args[key] ?? defaultArg(c, p), placeholder: PLACEHOLDER[p.type] || p.type });
    input.addEventListener('input', () => { depUi.args[key] = input.value; });
    box.append(el('label', { class: 'dc-field' }, el('span', {}, p.name.replace(/^_/, ''), el('small', { text: p.type })), input));
  }
}
function defaultArg(c, p) {
  const n = p.name.toLowerCase();
  if (p.type === 'string' && /name/.test(n)) return state.project ? state.project.replace(/[-_]+/g, ' ').replace(/\b\w/g, (m) => m.toUpperCase()) : 'My Token';
  if (p.type === 'string' && /symbol/.test(n)) return 'MTK';
  if (/^uint/.test(p.type) && /supply|amount/.test(n)) return '1000000';
  return '';
}

async function startDeploy() {
  const network = document.querySelector('input[name="deploy-network"]:checked')?.value || 'testnet';
  const c = (depUi.info?.contracts || []).find((x) => x.name === depUi.contract);
  if (!c) return;
  const args = c.params.map((p) => (depUi.args[`${c.name}.${p.name}`] ?? defaultArg(c, p)).trim());
  if (args.some((a) => !a)) { appToast('Fill in the constructor arguments first.', true); return; }
  const body = { network, contract: c.name, args, skipTests: !$('#deploy-tests').checked };
  if (network === 'mainnet') {
    const typed = window.prompt('Deploying to MAINNET spends real HYPE from the wallet on your server.\nType "mainnet" to confirm.');
    if (typed !== 'mainnet') return;
    body.confirm = 'mainnet';
  }
  try {
    const { job } = await api(`/api/projects/${enc(state.project)}/deploy`, { method: 'POST', body });
    depUi.job = job;
    depUi.since = 0;
    $('#deploy-log').textContent = '';
    appendLog(job.lines);
    depUi.since = job.next;
    paintDeploy(job);
    pollDeploy();
  } catch (err) {
    appToast(say(err), true);
  }
}

async function pollDeploy() {
  clearTimeout(depUi.timer);
  if (!depUi.job) return;
  try {
    const { job } = await api(`/api/deploys/${depUi.job.id}?since=${depUi.since}`);
    depUi.job = job;
    appendLog(job.lines);
    depUi.since = job.next;
    paintDeploy(job);
    if (job.status === 'running') depUi.timer = setTimeout(pollDeploy, 1000);
    else if (job.status === 'done') loadDeployInfoQuiet();
  } catch {
    depUi.timer = setTimeout(pollDeploy, 3000);
  }
}
async function loadDeployInfoQuiet() {
  try { depUi.info = await api(`/api/projects/${enc(state.project)}/deploy`); } catch { /* ignore */ }
}

function appendLog(lines) {
  if (!lines?.length) return;
  const pre = $('#deploy-log');
  pre.hidden = false;
  const atBottom = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 40;
  pre.textContent += lines.join('\n') + '\n';
  if (pre.textContent.length > 200000) pre.textContent = pre.textContent.slice(-150000);
  if (atBottom) pre.scrollTop = pre.scrollHeight;
}

function paintDeploy(job) {
  const steps = $('#deploy-steps');
  const result = $('#deploy-result');
  const running = job?.status === 'running';
  $('#deploy-go').hidden = running;
  $('#deploy-stop').hidden = !running;
  steps.textContent = '';
  result.hidden = true;
  result.textContent = '';
  if (!job || !job.steps) {
    const last = depUi.info?.last;
    if (last) {
      result.hidden = false;
      result.append(resultBox('Last deploy', last, `${last.contract} · ${last.networkName} · ${ago(last.at)}`));
    }
    $('#deploy-log').hidden = !$('#deploy-log').textContent;
    return;
  }
  for (const s of job.steps) {
    const extra = s.id === 'wallet' && job.wallet
      ? el('small', { class: 'mono' }, C.shortAddr(job.wallet), job.balance !== null && job.balance !== undefined ? ` · ${+Number(job.balance).toFixed(5)} HYPE` : '')
      : el('small', { text: s.status === 'running' || s.endedAt ? dur(s.startedAt, s.endedAt) : '' });
    steps.append(el('li', { class: `st-${s.status}` },
      el('i', { 'aria-hidden': 'true' }, s.status === 'running' ? el('span', { class: 'spin' }) : STEP_ICON[s.status]),
      el('b', { text: s.label }), extra));
  }
  if (job.status === 'done' && job.result) {
    result.hidden = false;
    result.append(resultBox('Deployed', job.result, `${job.result.contract} · ${job.result.networkName} · in ${dur(job.startedAt, job.endedAt)}`));
  } else if (job.status === 'failed' && job.error) {
    result.hidden = false;
    const box = el('div', { class: 'dep-error' }, el('b', { text: 'Not deployed' }), el('p', { text: job.error.message }));
    if (job.error.code === 'no_eth' && job.wallet) {
      const row = el('div', { class: 'fx-row' }, btn('Copy wallet address', 'btn small', () => C.copyText(job.wallet).then(() => appToast('Address copied.'))));
      if (job.error.faucet) row.append(el('a', { class: 'btn small', href: job.error.faucet, target: '_blank', rel: 'noopener', text: 'Open the testnet faucet' }));
      box.append(row);
    }
    if (job.error.code === 'toolchain_missing') box.append(el('div', { class: 'fx-row' }, el('a', { class: 'btn small', href: 'https://elyde.fun/docs/#updates', target: '_blank', rel: 'noopener', text: 'How to update' })));
    result.append(box);
  } else if (job.status === 'stopped') {
    result.hidden = false;
    result.append(el('div', { class: 'dep-error' }, el('b', { text: 'Stopped' })));
  }
}

function resultBox(title, r, meta) {
  return el('div', { class: 'dep-ok' },
    el('div', {}, el('span', { class: 'eyebrow', text: title }), el('p', { class: 'mono dep-id', text: r.address }), el('small', { class: 'muted', text: meta })),
    el('div', { class: 'fx-row' },
      btn('Copy address', 'btn small', () => C.copyText(r.address).then(() => appToast('Contract address copied.'))),
      el('a', { class: 'btn primary small', href: r.explorer, target: '_blank', rel: 'noopener', text: 'Open in explorer' })));
}

$('#deploy-go').addEventListener('click', startDeploy);
$('#deploy-stop').addEventListener('click', async () => {
  if (!depUi.job) return;
  try { await api(`/api/deploys/${depUi.job.id}/stop`, { method: 'POST' }); } catch (err) { appToast(say(err), true); }
});

/* ------------------------------------------------------------------ */
/*  Wiring                                                             */
/* ------------------------------------------------------------------ */

window.elydeTabs = Object.assign(window.elydeTabs || {}, {
  tasks: () => { paintProjectNames(); loadTaskAgents().then(loadTasks); },
  history: () => { paintProjectNames(); loadHistory(true); },
  deploy: () => { paintProjectNames(); loadDeploy(); },
});

document.addEventListener('elyde:project', () => {
  paintProjectNames();
  tasksUi.open.clear();
  histUi.selected = null;
  if (depUi.job && depUi.job.status !== 'running') depUi.job = null;
  $('#deploy-log').textContent = '';
  window.elydeTabs[state.tab]?.();
});

// Sidebar shortcut: "Deploy" from anywhere
export const openDeploy = () => setTab('deploy');

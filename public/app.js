/* Claude Repo Manager — single-page UI (no build step). */

/* ======================= utilities ======================= */

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ESC[c]);

/** Tagged template that HTML-escapes every interpolated value unless it is itself html`` output. */
class Raw { constructor(s) { this.s = s; } toString() { return this.s; } }
const raw = (s) => new Raw(String(s));
const fmtVal = (v) => (v == null || v === false ? '' : Array.isArray(v) ? v.map(fmtVal).join('') : v instanceof Raw ? v.s : esc(v));
const html = (strings, ...vals) => raw(strings.reduce((a, s, i) => a + s + (i < vals.length ? fmtVal(vals[i]) : ''), ''));
const setHTML = (el, tpl) => { el.innerHTML = fmtVal(tpl); };

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch('/api' + path, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Portal': '1' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('json') ? await res.json() : await res.text();
  if (!res.ok) {
    const e = new Error((data && data.error) || data || res.statusText);
    e.data = typeof data === 'object' ? data : {};
    throw e;
  }
  return data;
}
const R = (name) => `/repos/${encodeURIComponent(name)}`;
const qs = (o) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null && v !== '') p.set(k, v);
  const s = p.toString();
  return s ? '?' + s : '';
};

function ago(iso) {
  if (!iso) return '';
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 86400 * 30) return `${Math.floor(s / 86400)}d ago`;
  return new Date(iso).toLocaleDateString();
}
const when = (iso) => html`<span title="${iso ? new Date(iso).toLocaleString() : ''}">${ago(iso)}</span>`;
const short = (sha) => (sha ? sha.slice(0, 7) : '');
const spinner = html`<span class="spin" aria-label="Loading"></span>`;
const loading = (el) => setHTML(el, html`<div class="empty">${spinner}</div>`);
const errorBox = (el, e) => setHTML(el, html`<div class="notice err">${e.message || e}</div>`);

function toast(kind, title, detail, txId) {
  const el = document.createElement('div');
  el.className = `toast ${kind === 'ok' ? '' : kind}`;
  setHTML(el, html`<div class="row"><strong class="grow">${title}</strong>${txId ? html`<button class="link small" data-act="showTx" data-id="${txId}">log #${txId}</button>` : ''}<button class="link small" aria-label="Dismiss">✕</button></div>${detail ? html`<pre class="small">${String(detail).slice(0, 2000)}</pre>` : ''}`);
  el.querySelector('button[aria-label=Dismiss]').onclick = () => el.remove();
  $('#toasts').appendChild(el);
  setTimeout(() => el.remove(), kind === 'ok' ? 5000 : 12000);
}

function openModal(tpl) {
  setHTML($('#modal-body'), tpl);
  const d = $('#modal');
  if (!d.open) d.showModal();
  return $('#modal-body');
}
const closeModal = () => $('#modal').close();
$('#modal').addEventListener('click', (e) => { if (e.target.id === 'modal') closeModal(); });

function renderDiff(text) {
  if (!text || !text.trim()) return html`<div class="empty">No differences</div>`;
  const lines = text.split('\n').slice(0, 8000).map((l) => {
    let c = '';
    if (l.startsWith('+++') || l.startsWith('---') || l.startsWith('diff ') || l.startsWith('index ') || l.startsWith('new file')) c = 'meta';
    else if (l.startsWith('@@')) c = 'hunk';
    else if (l.startsWith('+')) c = 'add';
    else if (l.startsWith('-')) c = 'del';
    return html`<div class="${c}">${l || ' '}</div>`;
  });
  return html`<div class="diff">${lines}</div>`;
}

/** Very small markdown: code fences, inline code, bold, links. Input is escaped first. */
function md(text) {
  let s = esc(text || '');
  s = s.replace(/```[\w-]*\n([\s\S]*?)```/g, (_, c) => `<pre class="out">${c}</pre>`);
  s = s.replace(/`([^`\n]+)`/g, '<code>$1</code>');
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(https?:\/\/[^\s<)]+)/g, '<a href="$1" target="_blank" rel="noopener">$1</a>');
  return raw(`<div style="white-space:pre-wrap">${s}</div>`);
}

const statusBadge = (s) => html`<span class="badge ${{ ok: 'ok', error: 'err', blocked: 'warn', running: 'info', stopped: 'warn', interrupted: 'warn' }[s] || ''}">${s}</span>`;
const kindBadge = (k) => html`<span class="badge ${{ git: 'info', github: '', claude: 'accent', project: 'ok', system: '' }[k] || ''}">${k}</span>`;

/* ======================= state & routing ======================= */

const S = {
  repos: [],
  rootDir: null,
  repo: null, // current repo name
  repoInfo: null, // /repos/:repo response
  rules: null,
  github: null,
  tab: 'changes',
  view: 'dashboard',
  changes: { selected: null },
  history: { ref: '', all: false, grep: '', skip: 0, items: [], selected: null },
  projects: { source: null, onlyRepo: true, data: null },
  claude: { group: null, runs: [], streams: [], prefill: '' },
  activity: { kind: '', status: '', q: '', mode: 'tx' },
};

const TABS = [
  ['changes', 'Changes'],
  ['history', 'History'],
  ['branches', 'Branches'],
  ['prs', 'Pull requests'],
  ['issues', 'Issues'],
  ['projects', 'Projects'],
  ['claude', 'Claude'],
  ['activity', 'Activity'],
  ['rules', 'Rules'],
];

function parseHash() {
  const parts = location.hash.replace(/^#\/?/, '').split('/').map(decodeURIComponent);
  if (parts[0] === 'repo' && parts[1]) return { view: 'repo', repo: parts[1], tab: parts[2] || 'changes' };
  if (parts[0] === 'activity') return { view: 'activity' };
  if (parts[0] === 'settings') return { view: 'settings' };
  return { view: 'dashboard' };
}
const go = (hash) => { location.hash = hash; };

async function route() {
  const h = parseHash();
  closeStreams();
  S.view = h.view;
  if (h.view === 'repo') {
    const changedRepo = S.repo !== h.repo;
    S.tab = TABS.some(([t]) => t === h.tab) ? h.tab : 'changes';
    if (changedRepo) {
      S.repo = h.repo;
      S.repoInfo = null;
      S.rules = null;
      S.github = null;
      S.changes = { selected: null };
      S.history = { ref: '', all: false, grep: '', skip: 0, items: [], selected: null };
      S.projects = { source: null, onlyRepo: true, data: null };
      S.claude = { group: S.pendingClaudeGroup || null, runs: [], streams: [], prefill: S.claude.prefill || '' };
      S.pendingClaudeGroup = null;
    }
    renderRepoList();
    await renderRepo(changedRepo);
  } else {
    S.repo = null;
    renderRepoList();
    if (h.view === 'activity') renderGlobalActivity();
    else if (h.view === 'settings') renderSettings();
    else renderDashboard();
  }
}
window.addEventListener('hashchange', route);

/* ======================= delegated actions ======================= */

const ACT = {};
document.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-act]');
  if (!el || el.disabled) return;
  const fn = ACT[el.dataset.act];
  if (!fn) return;
  e.preventDefault();
  try {
    await fn(el.dataset, el, e);
  } catch (err) {
    console.error(err);
  }
});

/** Run a mutating API call, toast the outcome and refresh the repo view. */
async function mutate(label, path, body, { method = 'POST', refresh = true, quiet = false } = {}) {
  try {
    const r = await api(path, { method, body });
    if (!quiet) toast('ok', label, r.output, r.transactionId);
    if (refresh) await refreshRepo();
    return r;
  } catch (e) {
    const blocked = e.data?.blocked;
    toast(blocked ? 'warn' : 'err', blocked ? `${label} blocked by repo rules` : `${label} failed`, e.message, e.data?.transactionId);
    if (refresh && !blocked) await refreshRepo();
    return null;
  }
}

/* ======================= sidebar ======================= */

async function loadRepos() {
  try {
    const d = await api('/repos?summary=1');
    S.repos = d.repos;
    S.rootDir = d.rootDir;
    $('#root-label').textContent = d.rootDir || '';
    renderActiveClaude(d.activeClaude);
  } catch (e) {
    S.repos = [];
  }
  renderRepoList();
}
ACT.refreshRepos = loadRepos;

function renderRepoList() {
  const f = $('#repo-filter').value.trim().toLowerCase();
  const list = S.repos.filter((r) => !f || r.name.toLowerCase().includes(f));
  if (!S.rootDir) return setHTML($('#repo-list'), html`<div class="empty small">No root directory set.<br><a href="#/settings">Choose one in Settings</a></div>`);
  if (!list.length) return setHTML($('#repo-list'), html`<div class="empty small">No repositories found</div>`);
  setHTML(
    $('#repo-list'),
    list.map(
      (r) => html`<a class="repo-item ${r.name === S.repo ? 'active' : ''}" href="#/repo/${encodeURIComponent(r.name)}/${S.repo ? S.tab : 'changes'}">
        <div class="name"><span class="dot ${r.error ? 'err' : r.changes ? 'dirty' : ''}"></span>${r.name}${r.hasClaudeMd ? html`<span class="badge accent" title="Has CLAUDE.md">C</span>` : ''}</div>
        <div class="meta">${r.error ? html`<span>error</span>` : html`<span>⎇ ${r.branch || 'detached'}</span>${r.changes ? html`<span>${r.changes} changed</span>` : ''}${r.ahead ? html`<span>↑${r.ahead}</span>` : ''}${r.behind ? html`<span>↓${r.behind}</span>` : ''}${r.operation ? html`<span class="badge warn">${r.operation}</span>` : ''}`}</div>
      </a>`
    )
  );
}
$('#repo-filter').addEventListener('input', renderRepoList);

function renderActiveClaude(active) {
  const el = $('#claude-active');
  if (!active?.length) return setHTML(el, '');
  setHTML(el, html`${active.map((a) => html`<a class="badge accent" href="#/repo/${encodeURIComponent(a.repo)}/claude">${spinner} Claude: ${a.repo}</a> `)}`);
}
setInterval(async () => {
  try {
    renderActiveClaude(await api('/claude/active'));
  } catch {}
}, 5000);

/* ======================= dashboard / settings / global activity ======================= */

async function renderDashboard() {
  const main = $('#main');
  if (!S.rootDir) {
    return setHTML(main, html`<h2>Welcome</h2><p class="muted">Point the portal at a folder that contains your cloned GitHub repositories.</p>${rootForm('')}`);
  }
  const rows = S.repos.map(
    (r) => html`<tr class="clickable" data-act="openRepo" data-name="${r.name}">
      <td><strong>${r.name}</strong></td><td>${r.branch || '—'}</td>
      <td>${r.changes ? html`<span class="badge warn">${r.changes}</span>` : html`<span class="badge ok">clean</span>`}</td>
      <td>${r.ahead ? `↑${r.ahead} ` : ''}${r.behind ? `↓${r.behind}` : ''}${!r.upstream && r.branch ? html`<span class="muted small">no upstream</span>` : ''}</td>
      <td>${r.hasClaudeMd ? html`<span class="badge accent">CLAUDE.md</span>` : ''} ${r.hasClaudeDir ? html`<span class="badge">.claude</span>` : ''}</td></tr>`
  );
  setHTML(main, html`<div class="row" style="margin-bottom:12px"><h2 class="grow">${S.repos.length} repositories</h2><button data-act="refreshRepos">Refresh</button></div>
    <div class="col"><div class="panel" style="overflow-x:auto"><table><thead><tr><th>Repository</th><th>Branch</th><th>Changes</th><th>Sync</th><th>Claude</th></tr></thead><tbody>${rows}</tbody></table></div>
    <div><h3 style="margin-top:0">Recent activity</h3><div id="dash-activity" class="panel"></div></div></div>`);
  const el = $('#dash-activity');
  loading(el);
  try {
    renderTxTable(el, await api('/transactions?limit=25'), { showRepo: true });
  } catch (e) {
    errorBox(el, e);
  }
}
ACT.openRepo = (d) => go(`#/repo/${encodeURIComponent(d.name)}/changes`);

const rootForm = (v) => html`<form class="row panel panel-pad" data-form="root"><label for="root-in">Repo root</label><input id="root-in" name="rootDir" class="grow" value="${v}" placeholder="C:\\Code\\GitHub" required><button class="primary">Use this folder</button></form>`;

async function renderSettings() {
  const main = $('#main');
  loading(main);
  const [s, tools] = await Promise.all([api('/settings'), api('/tools').catch((e) => ({ error: e.message }))]);
  const tool = (name, t, extra) => html`<tr><td>${name}</td><td>${t?.ok ? html`<span class="badge ok">found</span>` : html`<span class="badge err">missing</span>`}</td><td class="mono">${t?.text || ''}</td><td>${extra || ''}</td></tr>`;
  setHTML(main, html`<h2>Settings</h2>
    <h3>Repositories</h3>${rootForm(s.rootDir || '')}
    <h3>Tools</h3>
    <form class="panel panel-pad form-grid" data-form="settings">
      <label>git</label><input name="gitBin" value="${s.gitBin}">
      <label>gh</label><input name="ghBin" value="${s.ghBin}">
      <label>claude</label><input name="claudeBin" value="${s.claudeBin}">
      <label>Snapshot every</label><div class="row"><input name="snapshotIntervalMinutes" type="number" min="0" value="${s.snapshotIntervalMinutes}" style="width:90px"> <span class="muted">minutes (0 = off). Records every repo's status and branches over time.</span></div>
      <span></span><div><button class="primary">Save</button></div>
    </form>
    <div class="panel" style="margin-top:12px"><table><thead><tr><th>Tool</th><th></th><th>Version</th><th></th></tr></thead><tbody>
      ${tool('git', tools.git)}
      ${tool('gh (GitHub CLI)', tools.gh, tools.gh ? html`${tools.gh.authenticated ? html`<span class="badge ok">signed in</span>` : html`<span class="badge err">run: gh auth login</span>`} ${tools.gh.projectScope ? html`<span class="badge ok">project scope</span>` : html`<span class="badge warn" title="Needed for GitHub Projects">run: gh auth refresh -s project</span>`}` : '')}
      ${tool('claude (Claude Code)', tools.claude)}
    </tbody></table></div>
    <p class="muted small">Transaction log database: <span class="mono">${s.dataDir}</span></p>`);
}

document.addEventListener('submit', async (e) => {
  const form = e.target.closest('form[data-form]');
  if (!form) return;
  e.preventDefault();
  const data = Object.fromEntries(new FormData(form));
  const fn = FORMS[form.dataset.form];
  if (fn) await fn(data, form);
});
const FORMS = {};
FORMS.root = async (d) => {
  try {
    await api('/settings', { method: 'PUT', body: { rootDir: d.rootDir.trim() } });
    toast('ok', 'Repo root updated', d.rootDir);
    await loadRepos();
    go('#/');
    route();
  } catch (e) {
    toast('err', 'Could not set root', e.message);
  }
};
FORMS.settings = async (d) => {
  try {
    await api('/settings', { method: 'PUT', body: { ...d, snapshotIntervalMinutes: Number(d.snapshotIntervalMinutes) } });
    toast('ok', 'Settings saved');
    renderSettings();
  } catch (e) {
    toast('err', 'Could not save settings', e.message);
  }
};

async function renderGlobalActivity() {
  setHTML($('#main'), html`<div class="row" style="margin-bottom:12px"><h2 class="grow">Activity log — all repositories</h2><a href="/api/transactions/export" download><button>Export JSONL</button></a></div><div id="activity"></div>`);
  renderActivity($('#activity'), null);
}

/* ======================= repo view ======================= */

async function renderRepo(full) {
  const main = $('#main');
  if (full || !$('#repo-tab')) {
    setHTML(main, html`<div id="repo-head"></div><nav class="tabs" id="repo-tabs"></nav><div id="repo-tab"></div>`);
    await refreshHeader();
    api(R(S.repo) + '/github').then((g) => { S.github = g; renderHeader(); }).catch(() => {});
  }
  setHTML($('#repo-tabs'), TABS.map(([t, label]) => html`<a href="#/repo/${encodeURIComponent(S.repo)}/${t}" class="${t === S.tab ? 'active' : ''}">${label}</a>`));
  await renderTab();
}

async function refreshHeader() {
  try {
    S.repoInfo = await api(R(S.repo));
  } catch (e) {
    S.repoInfo = null;
    errorBox($('#repo-head'), e);
    return;
  }
  renderHeader();
  const r = S.repos.find((x) => x.name === S.repo);
  if (r) {
    const st = S.repoInfo.status;
    Object.assign(r, { branch: st.branch, ahead: st.ahead, behind: st.behind, changes: st.files.length, upstream: st.upstream, operation: st.operation, error: null });
    renderRepoList();
  }
}

function renderHeader() {
  const info = S.repoInfo;
  if (!info) return;
  const st = info.status;
  const g = S.github && !S.github.error ? S.github : null;
  setHTML($('#repo-head'), html`<div class="repo-header">
    <div class="title"><h2>${info.name}</h2>${g ? html`<a href="${g.url}" target="_blank" rel="noopener" class="small">${g.owner}/${g.name} ↗</a>` : html`<span class="muted small">${S.github?.error ? 'no GitHub remote' : ''}</span>`}</div>
    <span class="badge info">⎇ ${st.branch || `detached @ ${short(st.oid)}`}</span>
    ${st.upstream ? html`<span class="badge" title="Upstream">${st.upstream}</span>` : st.branch ? html`<span class="badge warn">not pushed</span>` : ''}
    ${st.ahead ? html`<span class="badge accent">↑ ${st.ahead} to push</span>` : ''}${st.behind ? html`<span class="badge warn">↓ ${st.behind} to pull</span>` : ''}
    ${st.clean ? html`<span class="badge ok">clean</span>` : html`<span class="badge warn">${st.files.length} changed</span>`}
    ${st.conflicts ? html`<span class="badge err">${st.conflicts} conflicts</span>` : ''}${st.operation ? html`<span class="badge err">${st.operation} in progress</span>` : ''}
    ${info.rulesError ? html`<span class="badge err" title="${info.rulesError}">rules file invalid</span>` : html`<span class="badge" title="Rules source">rules: ${info.rulesSource}</span>`}
    <span class="spacer grow"></span>
    <button data-act="git" data-op="fetch">Fetch</button>
    <button data-act="git" data-op="pull" ${st.upstream ? '' : 'disabled'}>Pull</button>
    <button data-act="git" data-op="push" ${st.branch ? '' : 'disabled'}>Push${st.ahead ? ` (${st.ahead})` : ''}</button>
    <button data-act="newBranch">New branch</button>
  </div>`);
}

async function refreshRepo() {
  if (!S.repo) return;
  await refreshHeader();
  await renderTab(true);
}

async function renderTab(isRefresh = false) {
  const el = $('#repo-tab');
  if (!el) return;
  if (!isRefresh) loading(el);
  try {
    await TAB_RENDER[S.tab](el, isRefresh);
  } catch (e) {
    errorBox(el, e);
  }
}

ACT.git = async (d, btn) => {
  btn.disabled = true;
  const orig = btn.textContent;
  setHTML(btn, html`${spinner} ${orig}`);
  await mutate(`git ${d.op}`, `${R(S.repo)}/git/${d.op}`, {});
  btn.disabled = false;
  btn.textContent = orig;
};

ACT.newBranch = () => {
  const st = S.repoInfo?.status;
  const pat = S.rules?.git?.branchNamePattern;
  const m = openModal(html`<div class="modal-head"><h2>New branch</h2><button class="link" data-act="closeModal">✕</button></div>
    <form data-form="newBranch" class="form-grid">
      <label>Name</label><input name="name" required autofocus placeholder="feature/my-change">
      <label>From</label><input name="base" value="${st?.branch || ''}">
      <span></span><label class="row"><input type="checkbox" name="checkout" checked> switch to it</label>
      <span></span><div class="row"><button class="primary">Create</button>${pat ? html`<span class="muted small">Must match <code>${pat}</code></span>` : ''}</div>
    </form>`);
  $('input[name=name]', m).focus();
};
FORMS.newBranch = async (d) => {
  const r = await mutate('Create branch', `${R(S.repo)}/git/create-branch`, { name: d.name.trim(), base: d.base.trim() || undefined, checkout: !!d.checkout });
  if (r) closeModal();
};
ACT.closeModal = closeModal;

const TAB_RENDER = {};

/* ----------------------- Changes ----------------------- */

TAB_RENDER.changes = async (el) => {
  const [st, stashes] = await Promise.all([api(`${R(S.repo)}/status`), api(`${R(S.repo)}/stashes`).catch(() => [])]);
  if (!S.rules) S.rules = (await api(`${R(S.repo)}/rules`)).rules;
  const staged = st.files.filter((f) => f.staged && !f.conflict);
  const unstaged = st.files.filter((f) => (f.unstaged || f.untracked) && !f.conflict);
  const conflicts = st.files.filter((f) => f.conflict);
  const sel = S.changes.selected;
  const row = (f, mode) => {
    const code = f.conflict ? 'U' : f.untracked ? '?' : mode === 'staged' ? f.x : f.y;
    const isSel = sel && sel.path === f.path && sel.mode === mode;
    return html`<div class="file-row ${isSel ? 'selected' : ''}" data-act="selectFile" data-path="${f.path}" data-mode="${mode}" data-untracked="${f.untracked ? 1 : ''}">
      <span class="st st-${code}" title="${code}">${code}</span><span class="path" title="${f.path}">${f.orig ? `${f.orig} → ` : ''}${f.path}</span>
      <span class="acts">${mode === 'staged'
        ? html`<button class="small" data-act="fileOp" data-op="unstage" data-path="${f.path}" title="Unstage">−</button>`
        : html`<button class="small" data-act="fileOp" data-op="stage" data-path="${f.path}" title="Stage">+</button><button class="small danger" data-act="fileOp" data-op="discard" data-path="${f.path}" data-untracked="${f.untracked ? 1 : ''}" title="Discard changes">↺</button>`}</span></div>`;
  };
  const rules = S.rules.git;
  const prot = st.branch && rules.protectedBranches.includes(st.branch);
  setHTML(el, html`<div class="split">
    <div class="col">
      ${st.operation ? html`<div class="notice err">A ${st.operation} is in progress. Resolve it in your terminal or ask Claude to help.</div>` : ''}
      ${conflicts.length ? html`<div class="panel"><div class="panel-pad row"><strong class="grow">Conflicts (${conflicts.length})</strong></div>${conflicts.map((f) => row(f, 'unstaged'))}</div>` : ''}
      <div class="panel"><div class="panel-pad row"><strong class="grow">Staged (${staged.length})</strong>${staged.length ? html`<button class="small" data-act="fileOp" data-op="unstage-all">Unstage all</button>` : ''}</div>${staged.slice(0, 500).map((f) => row(f, 'staged'))}${staged.length > 500 ? html`<div class="panel-pad muted small">…and ${staged.length - 500} more</div>` : ''}</div>
      <div class="panel"><div class="panel-pad row"><strong class="grow">Changes (${unstaged.length})</strong>${unstaged.length ? html`<button class="small" data-act="fileOp" data-op="stage-all">Stage all</button>` : ''}</div>${unstaged.slice(0, 500).map((f) => row(f, 'unstaged'))}${unstaged.length > 500 ? html`<div class="panel-pad muted small">…and ${unstaged.length - 500} more. Consider adding them to .gitignore.</div>` : ''}</div>
      <form class="panel panel-pad col" data-form="commit">
        <textarea name="message" rows="3" placeholder="Commit message" required>${S.changes.draft || ''}</textarea>
        ${prot ? html`<div class="notice ${rules.blockDirectCommitToProtected ? 'err' : 'warn'} small">"${st.branch}" is a protected branch${rules.blockDirectCommitToProtected ? ' — direct commits are blocked by repo rules. Create a branch first.' : '.'}</div>` : ''}
        ${rules.commitMessagePattern ? html`<div class="muted small">Required format: <code>${rules.commitMessagePattern}</code></div>` : ''}
        <div class="row"><button class="primary" ${staged.length ? '' : 'disabled'}>Commit ${staged.length} file${staged.length === 1 ? '' : 's'}</button>
          <label class="row small"><input type="checkbox" name="push"> and push</label><span class="grow"></span>
          <button type="button" data-act="askClaudeCommit" class="small" title="Ask Claude Code to review the changes and commit them">Ask Claude to commit</button></div>
      </form>
      <div class="panel panel-pad col"><div class="row"><strong class="grow">Stashes (${stashes.length})</strong><button class="small" data-act="stash" ${st.clean ? 'disabled' : ''}>Stash changes</button></div>
        ${stashes.map((s) => html`<div class="row small"><code>${s.ref}</code><span class="grow">${s.subject}</span>${when(s.date)}<button class="small" data-act="stashPop" data-ref="${s.ref}">Pop</button></div>`)}
      </div>
    </div>
    <div id="diff-view">${sel ? spinner : html`<div class="empty">${st.clean ? 'Working tree clean' : 'Select a file to see its diff'}</div>`}</div>
  </div>`);
  $('textarea[name=message]', el).addEventListener('input', (e) => (S.changes.draft = e.target.value));
  if (sel) {
    const stillThere = st.files.some((f) => f.path === sel.path);
    if (stillThere) loadDiff(sel);
    else {
      S.changes.selected = null;
      setHTML($('#diff-view'), html`<div class="empty">Select a file to see its diff</div>`);
    }
  }
};

async function loadDiff(sel) {
  const el = $('#diff-view');
  try {
    const text = await api(`${R(S.repo)}/diff${qs({ path: sel.path, staged: sel.mode === 'staged' ? 1 : '', untracked: sel.untracked ? 1 : '' })}`);
    setHTML(el, html`<div class="row" style="margin-bottom:6px"><code class="grow">${sel.path}</code><span class="muted small">${sel.mode === 'staged' ? 'staged' : 'working tree'}</span></div>${renderDiff(text)}`);
  } catch (e) {
    errorBox(el, e);
  }
}
ACT.selectFile = (d, el, e) => {
  if (e.target.closest('button')) return;
  S.changes.selected = { path: d.path, mode: d.mode, untracked: !!d.untracked };
  $$('.file-row').forEach((r) => r.classList.toggle('selected', r === el));
  setHTML($('#diff-view'), spinner);
  loadDiff(S.changes.selected);
};
ACT.fileOp = async (d) => {
  const p = `${R(S.repo)}/git/`;
  if (d.op === 'stage') await mutate('Stage', p + 'stage', { paths: [d.path] }, { quiet: true });
  else if (d.op === 'unstage') await mutate('Unstage', p + 'unstage', { paths: [d.path] }, { quiet: true });
  else if (d.op === 'stage-all') await mutate('Stage all', p + 'stage', { all: true }, { quiet: true });
  else if (d.op === 'unstage-all') await mutate('Unstage all', p + 'unstage', { all: true }, { quiet: true });
  else if (d.op === 'discard') {
    if (!confirm(`Discard all changes to ${d.path}? This cannot be undone.`)) return;
    await mutate('Discard', p + 'discard', d.untracked ? { untracked: [d.path] } : { paths: [d.path] });
  }
};
FORMS.commit = async (d) => {
  const r = await mutate('Commit', `${R(S.repo)}/git/commit`, { message: d.message.trim() }, { refresh: false });
  if (r) {
    S.changes.draft = '';
    if (d.push) await mutate('Push', `${R(S.repo)}/git/push`, {}, { refresh: false });
  }
  await refreshRepo();
};
ACT.stash = async () => {
  const msg = prompt('Stash message (optional)') ?? null;
  if (msg === null) return;
  await mutate('Stash', `${R(S.repo)}/git/stash`, { message: msg || undefined });
};
ACT.stashPop = (d) => mutate('Stash pop', `${R(S.repo)}/git/stash-pop`, { ref: d.ref });
ACT.askClaudeCommit = () => {
  S.claude.prefill = 'Review the current uncommitted changes in this repository, then stage and commit them with a clear commit message that follows this repo\'s conventions (see CLAUDE.md and recent history). Do not push.';
  go(`#/repo/${encodeURIComponent(S.repo)}/claude`);
};

/* ----------------------- History ----------------------- */

TAB_RENDER.history = async (el, isRefresh) => {
  const h = S.history;
  const branches = await api(`${R(S.repo)}/branches`);
  if (!isRefresh || !h.items.length) {
    h.skip = 0;
    h.items = await api(`${R(S.repo)}/log${qs({ ref: h.ref, all: h.all ? 1 : '', grep: h.grep, limit: 100 })}`);
  }
  const opts = [...branches.local.map((b) => b.name), ...branches.remote.map((b) => b.name)];
  setHTML(el, html`<div class="row" style="margin-bottom:10px">
      <select id="hist-ref" aria-label="Branch"><option value="">Current branch (HEAD)</option><option value="__all" ${h.all ? 'selected' : ''}>All branches</option>
        ${opts.map((o) => html`<option ${h.ref === o && !h.all ? 'selected' : ''}>${o}</option>`)}</select>
      <input id="hist-grep" type="search" placeholder="Search commit messages" value="${h.grep}">
      <span class="muted small">${h.items.length} commits shown</span>
    </div>
    <div class="split"><div class="panel commit-list" style="max-height:75vh;overflow:auto"><table><tbody>
      ${h.items.map((c) => html`<tr class="clickable ${h.selected === c.sha ? 'selected' : ''}" data-act="showCommit" data-sha="${c.sha}">
        <td><span class="subject">${c.subject}</span>${c.refs.length ? html`<span class="refs">${c.refs.map((r) => html`<span class="badge ${r.startsWith('HEAD') ? 'accent' : r.startsWith('tag:') ? 'warn' : 'info'}">${r}</span>`)}</span>` : ''}
          <div class="muted small">${c.author} · ${when(c.date)} · <code>${c.short}</code>${c.parents.length > 1 ? ' · merge' : ''}</div></td></tr>`)}
      </tbody></table>${h.items.length && h.items.length % 100 === 0 ? html`<div class="panel-pad"><button data-act="moreHistory">Load more</button></div>` : ''}
      ${h.items.length ? '' : html`<div class="empty">No commits</div>`}</div>
      <div id="commit-view">${h.selected ? spinner : html`<div class="empty">Select a commit</div>`}</div></div>`);
  $('#hist-ref').onchange = (e) => {
    h.all = e.target.value === '__all';
    h.ref = h.all ? '' : e.target.value;
    h.items = [];
    renderTab();
  };
  let t;
  $('#hist-grep').oninput = (e) => {
    clearTimeout(t);
    t = setTimeout(() => { h.grep = e.target.value; h.items = []; renderTab().then(() => $('#hist-grep')?.focus()); }, 400);
  };
  if (h.selected) loadCommit(h.selected);
};
ACT.moreHistory = async () => {
  const h = S.history;
  h.skip = h.items.length;
  h.items = h.items.concat(await api(`${R(S.repo)}/log${qs({ ref: h.ref, all: h.all ? 1 : '', grep: h.grep, limit: 100, skip: h.skip })}`));
  renderTab(true);
};
ACT.showCommit = (d, el) => {
  S.history.selected = d.sha;
  $$('.commit-list tr').forEach((r) => r.classList.toggle('selected', r === el));
  loadCommit(d.sha);
};
async function loadCommit(sha) {
  const el = $('#commit-view');
  setHTML(el, spinner);
  try {
    const c = await api(`${R(S.repo)}/commits/${sha}`);
    setHTML(el, html`<div class="panel panel-pad" style="margin-bottom:10px">${md(c.message)}
      <div class="kv" style="margin-top:8px"><div>Commit</div><div class="mono">${c.sha}</div><div>Author</div><div>${c.author} &lt;${c.email}&gt; · ${new Date(c.date).toLocaleString()}</div>
      <div>Parents</div><div class="mono">${c.parents.map(short).join(', ') || '(root)'}</div>
      <div>Files</div><div>${c.files.length} changed, <span style="color:var(--ok)">+${c.files.reduce((a, f) => a + (f.additions || 0), 0)}</span> <span style="color:var(--err)">−${c.files.reduce((a, f) => a + (f.deletions || 0), 0)}</span></div></div></div>
      ${renderDiff(c.patch)}${c.truncated ? html`<div class="muted small">Patch truncated</div>` : ''}`);
  } catch (e) {
    errorBox(el, e);
  }
}

/* ----------------------- Branches ----------------------- */

TAB_RENDER.branches = async (el) => {
  const b = await api(`${R(S.repo)}/branches`);
  if (!S.rules) S.rules = (await api(`${R(S.repo)}/rules`)).rules;
  const prot = new Set(S.rules.git.protectedBranches);
  const hasGh = S.github && !S.github.error;
  setHTML(el, html`<div class="row" style="margin-bottom:10px"><h3 class="grow" style="margin:0">Local branches (${b.local.length})</h3><button data-act="newBranch">New branch</button></div>
    <div class="panel"><table><thead><tr><th>Branch</th><th>Upstream</th><th>Sync</th><th>Last commit</th><th></th></tr></thead><tbody>
    ${b.local.map((x) => html`<tr><td>${x.current ? html`<span class="badge accent">current</span> ` : ''}<strong>${x.name}</strong> ${prot.has(x.name) ? html`<span class="badge warn">protected</span>` : ''}</td>
      <td class="small">${x.upstream ? (x.gone ? html`<span class="badge err">${x.upstream} gone</span>` : x.upstream) : html`<span class="muted">—</span>`}</td>
      <td class="small">${x.ahead ? `↑${x.ahead} ` : ''}${x.behind ? `↓${x.behind}` : ''}${x.upstream && !x.ahead && !x.behind && !x.gone ? html`<span class="muted">up to date</span>` : ''}</td>
      <td class="small"><div>${x.subject}</div><span class="muted"><code>${x.sha}</code> · ${x.author} · ${when(x.date)}</span></td>
      <td><div class="row">${x.current ? '' : html`<button class="small" data-act="switchBranch" data-name="${x.name}">Switch</button>`}
        ${hasGh && !prot.has(x.name) ? html`<button class="small" data-act="newPr" data-head="${x.name}">PR</button>` : ''}
        ${x.current || prot.has(x.name) ? '' : html`<button class="small danger" data-act="deleteBranch" data-name="${x.name}">Delete</button>`}</div></td></tr>`)}
    </tbody></table></div>
    <h3>Remote branches (${b.remote.length})</h3>
    <div class="panel"><table><thead><tr><th>Branch</th><th>Last commit</th><th></th></tr></thead><tbody>
    ${b.remote.map((x) => html`<tr><td>${x.name} ${x.tracked ? html`<span class="badge ok">tracked</span>` : ''}</td>
      <td class="small"><div>${x.subject}</div><span class="muted"><code>${x.sha}</code> · ${x.author} · ${when(x.date)}</span></td>
      <td>${x.tracked ? '' : html`<button class="small" data-act="checkoutRemote" data-name="${x.name}">Check out</button>`}</td></tr>`)}
    </tbody></table></div>`);
};
ACT.switchBranch = (d) => mutate(`Switch to ${d.name}`, `${R(S.repo)}/git/switch`, { branch: d.name });
ACT.checkoutRemote = (d) => mutate(`Check out ${d.name}`, `${R(S.repo)}/git/switch`, { branch: d.name, remote: true });
ACT.deleteBranch = async (d) => {
  if (!confirm(`Delete local branch "${d.name}"?`)) return;
  const r = await mutate(`Delete ${d.name}`, `${R(S.repo)}/git/delete-branch`, { name: d.name });
  if (!r && confirm(`"${d.name}" may not be fully merged. Force delete it? Unmerged commits will be lost.`)) {
    await mutate(`Force delete ${d.name}`, `${R(S.repo)}/git/delete-branch`, { name: d.name, force: true });
  }
};

/* ----------------------- Pull requests ----------------------- */

TAB_RENDER.prs = async (el) => {
  const state = S.prState || 'open';
  const prs = await api(`${R(S.repo)}/github/prs?state=${state}`);
  setHTML(el, html`<div class="row" style="margin-bottom:10px">
      <select id="pr-state">${['open', 'closed', 'merged', 'all'].map((s) => html`<option ${s === state ? 'selected' : ''}>${s}</option>`)}</select>
      <span class="grow"></span><button class="primary" data-act="newPr">New pull request</button></div>
    <div class="panel">${prs.length ? html`<table><tbody>${prs.map((p) => html`<tr class="clickable" data-act="showPr" data-n="${p.number}">
      <td style="width:60px" class="muted">#${p.number}</td>
      <td><strong>${p.title}</strong> ${p.isDraft ? html`<span class="badge">draft</span>` : ''} ${(p.labels || []).map((l) => html`<span class="badge">${l.name}</span> `)}
        <div class="small muted">${p.headRefName} → ${p.baseRefName} · ${p.author?.login} · updated ${when(p.updatedAt)}</div></td>
      <td>${prStateBadge(p)}</td><td>${p.reviewDecision ? html`<span class="badge ${p.reviewDecision === 'APPROVED' ? 'ok' : p.reviewDecision === 'CHANGES_REQUESTED' ? 'err' : ''}">${p.reviewDecision.toLowerCase().replace('_', ' ')}</span>` : ''}</td></tr>`)}</tbody></table>` : html`<div class="empty">No ${state} pull requests</div>`}</div>`);
  $('#pr-state').onchange = (e) => { S.prState = e.target.value; renderTab(); };
};
const prStateBadge = (p) => html`<span class="badge ${{ OPEN: 'ok', MERGED: 'accent', CLOSED: 'err' }[p.state] || ''}">${p.state.toLowerCase()}</span>`;

ACT.newPr = async (d) => {
  const st = S.repoInfo.status;
  const head = d.head || st.branch;
  const base = S.github?.defaultBranch || 'main';
  const m = openModal(html`<div class="modal-head"><h2>New pull request</h2><button class="link" data-act="closeModal">✕</button></div>
    ${head === st.branch && (st.ahead || !st.upstream) ? html`<div class="notice warn small">"${head}" has commits that are not on GitHub yet. Push before creating the PR.</div>` : ''}
    <form data-form="newPr" class="form-grid">
      <label>From</label><input name="head" value="${head}" required>
      <label>Into</label><input name="base" value="${base}" required>
      <label>Title</label><input name="title" required>
      <label>Description</label><textarea name="body" rows="6"></textarea>
      <span></span><label class="row"><input type="checkbox" name="draft"> draft</label>
      <span></span><div><button class="primary">Create pull request</button></div></form>`);
  $('input[name=title]', m).focus();
};
FORMS.newPr = async (d) => {
  const r = await mutate('Create PR', `${R(S.repo)}/github/prs`, { title: d.title, body: d.body, head: d.head, base: d.base, draft: !!d.draft });
  if (r) closeModal();
};

ACT.showPr = async (d) => {
  const m = openModal(spinner);
  try {
    const p = await api(`${R(S.repo)}/github/prs/${d.n}`);
    const rules = S.rules || (S.rules = (await api(`${R(S.repo)}/rules`)).rules);
    const checks = p.statusCheckRollup || [];
    setHTML(m, html`<div class="modal-head"><h2>#${p.number} ${p.title}</h2><button class="link" data-act="closeModal">✕</button></div>
      <div class="row" style="margin-bottom:10px">${prStateBadge(p)} <span class="small">${p.headRefName} → ${p.baseRefName}</span><span class="small muted">by ${p.author?.login} · +${p.additions} −${p.deletions} in ${p.changedFiles} files · ${p.commits?.length} commits</span>
        <span class="grow"></span><a href="${p.url}" target="_blank" rel="noopener">Open on GitHub ↗</a></div>
      ${p.body ? html`<div class="panel panel-pad">${md(p.body)}</div>` : ''}
      ${checks.length ? html`<h3>Checks</h3><div class="row">${checks.map((c) => html`<span class="badge ${c.conclusion === 'SUCCESS' ? 'ok' : c.conclusion === 'FAILURE' ? 'err' : 'warn'}">${c.name || c.context}: ${(c.conclusion || c.status || c.state || '').toLowerCase()}</span>`)}</div>` : ''}
      ${p.reviews?.length ? html`<h3>Reviews</h3>${p.reviews.map((r) => html`<div class="small"><strong>${r.author?.login}</strong> <span class="badge">${r.state.toLowerCase()}</span> ${r.body}</div>`)}` : ''}
      <h3>Comments (${p.comments?.length || 0})</h3>
      ${(p.comments || []).map((c) => html`<div class="panel panel-pad" style="margin-bottom:6px"><div class="small muted">${c.author?.login} · ${when(c.createdAt)}</div>${md(c.body)}</div>`)}
      <form data-form="comment" class="col"><input type="hidden" name="type" value="pr"><input type="hidden" name="number" value="${p.number}">
        <textarea name="body" rows="3" placeholder="Add a comment" required></textarea><div><button>Comment</button></div></form>
      ${p.state === 'OPEN' ? html`<h3>Merge</h3><div class="row">
        <select id="merge-method">${rules.github.allowedMergeMethods.map((x) => html`<option ${x === rules.github.mergeMethod ? 'selected' : ''}>${x}</option>`)}</select>
        <label class="row small"><input type="checkbox" id="merge-del" ${rules.github.deleteBranchOnMerge ? 'checked' : ''}> delete branch</label>
        <button class="primary" data-act="mergePr" data-n="${p.number}" ${p.isDraft ? 'disabled' : ''}>Merge pull request</button>
        <span class="small muted">mergeable: ${String(p.mergeable).toLowerCase()} · ${String(p.mergeStateStatus || '').toLowerCase()}${rules.github.requireApprovalToMerge ? ' · approval required by repo rules' : ''}</span>
        <span class="grow"></span><button data-act="claudeWith" data-kind="pr" data-n="${p.number}" data-title="${p.title}">Review with Claude</button></div>` : ''}`);
  } catch (e) {
    errorBox(m, e);
  }
};
ACT.mergePr = async (d) => {
  if (!confirm(`Merge PR #${d.n}?`)) return;
  const r = await mutate(`Merge #${d.n}`, `${R(S.repo)}/github/prs/${d.n}/merge`, { method: $('#merge-method').value, deleteBranch: $('#merge-del').checked });
  if (r) closeModal();
};
FORMS.comment = async (d) => {
  const r = await mutate('Comment', `${R(S.repo)}/github/comment`, { type: d.type, number: Number(d.number), body: d.body }, { refresh: false });
  if (r) (d.type === 'pr' ? ACT.showPr : ACT.showIssue)({ n: d.number });
};

/* ----------------------- Issues ----------------------- */

TAB_RENDER.issues = async (el) => {
  const state = S.issueState || 'open';
  const issues = await api(`${R(S.repo)}/github/issues?state=${state}`);
  setHTML(el, html`<div class="row" style="margin-bottom:10px">
      <select id="issue-state">${['open', 'closed', 'all'].map((s) => html`<option ${s === state ? 'selected' : ''}>${s}</option>`)}</select>
      <span class="grow"></span><button class="primary" data-act="newIssue">New issue</button></div>
    <div class="panel">${issues.length ? html`<table><tbody>${issues.map((i) => html`<tr class="clickable" data-act="showIssue" data-n="${i.number}">
      <td style="width:60px" class="muted">#${i.number}</td>
      <td><strong>${i.title}</strong> ${(i.labels || []).map((l) => html`<span class="badge">${l.name}</span> `)}
        <div class="small muted">${i.author?.login} · updated ${when(i.updatedAt)} · ${i.comments?.length || 0} comments${i.assignees?.length ? ` · assigned ${i.assignees.map((a) => a.login).join(', ')}` : ''}</div></td>
      <td><span class="badge ${i.state === 'OPEN' ? 'ok' : 'accent'}">${i.state.toLowerCase()}</span></td></tr>`)}</tbody></table>` : html`<div class="empty">No ${state} issues</div>`}</div>`);
  $('#issue-state').onchange = (e) => { S.issueState = e.target.value; renderTab(); };
};
ACT.newIssue = () => {
  const m = openModal(html`<div class="modal-head"><h2>New issue</h2><button class="link" data-act="closeModal">✕</button></div>
    <form data-form="newIssue" class="form-grid"><label>Title</label><input name="title" required><label>Description</label><textarea name="body" rows="6"></textarea>
    <span></span><div><button class="primary">Create issue</button></div></form>`);
  $('input[name=title]', m).focus();
};
FORMS.newIssue = async (d) => {
  const r = await mutate('Create issue', `${R(S.repo)}/github/issues`, d);
  if (r) closeModal();
};
ACT.showIssue = async (d) => {
  const m = openModal(spinner);
  try {
    const all = await api(`${R(S.repo)}/github/issues?state=all`);
    const i = all.find((x) => x.number === Number(d.n));
    if (!i) throw new Error('Issue not found');
    setHTML(m, html`<div class="modal-head"><h2>#${i.number} ${i.title}</h2><button class="link" data-act="closeModal">✕</button></div>
      <div class="row" style="margin-bottom:10px"><span class="badge ${i.state === 'OPEN' ? 'ok' : 'accent'}">${i.state.toLowerCase()}</span><span class="small muted">by ${i.author?.login}</span><span class="grow"></span><a href="${i.url}" target="_blank" rel="noopener">Open on GitHub ↗</a></div>
      <h3>Comments (${i.comments?.length || 0})</h3>
      ${(i.comments || []).map((c) => html`<div class="panel panel-pad" style="margin-bottom:6px"><div class="small muted">${c.author?.login} · ${when(c.createdAt)}</div>${md(c.body)}</div>`)}
      <form data-form="comment" class="col"><input type="hidden" name="type" value="issue"><input type="hidden" name="number" value="${i.number}">
        <textarea name="body" rows="3" placeholder="Add a comment" required></textarea><div><button>Comment</button></div></form>
      <div class="row" style="margin-top:12px"><button data-act="issueState" data-n="${i.number}" data-state="${i.state === 'OPEN' ? 'closed' : 'open'}">${i.state === 'OPEN' ? 'Close issue' : 'Reopen issue'}</button>
        <span class="grow"></span><button class="primary" data-act="claudeWith" data-kind="issue" data-n="${i.number}" data-title="${i.title}">Work on this with Claude</button></div>`);
  } catch (e) {
    errorBox(m, e);
  }
};
ACT.issueState = async (d) => {
  const r = await mutate(d.state === 'closed' ? 'Close issue' : 'Reopen issue', `${R(S.repo)}/github/issues/${d.n}/state`, { state: d.state });
  if (r) closeModal();
};
ACT.claudeWith = (d) => {
  closeModal();
  S.claude.group = null;
  S.claude.prefill =
    d.kind === 'pr'
      ? `Review pull request #${d.n} ("${d.title}"). Use \`gh pr view ${d.n}\` and \`gh pr diff ${d.n}\` to read it. Summarise the change, point out bugs or risks, and suggest improvements. Do not push or merge.`
      : d.kind === 'issue'
        ? `Work on GitHub issue #${d.n} ("${d.title}"). Read it with \`gh issue view ${d.n} --comments\`, create a branch for the work following this repo's conventions, implement the change, and commit it. Do not push.`
        : `Work on this project item: "${d.title}". Create a branch for the work following this repo's conventions, implement it, and commit. Do not push.`;
  go(`#/repo/${encodeURIComponent(S.repo)}/claude`);
};

/* ----------------------- Projects (kanban) ----------------------- */

function allowedTargets(transitions, from) {
  if (!transitions) return null;
  return transitions[from ?? 'No Status'] ?? transitions['*'] ?? null;
}

TAB_RENDER.projects = async (el, isRefresh) => {
  const P = S.projects;
  if (!P.data || isRefresh) P.data = await api(`${R(S.repo)}/projects`);
  const data = P.data;
  const sources = [...data.github.map((p) => ({ key: p.id, label: `${p.title} (GitHub #${p.number})` })), { key: 'local', label: 'Local board' }];
  if (!P.source || !sources.some((s) => s.key === P.source)) P.source = sources[0].key;
  const head = html`<div class="row" style="margin-bottom:10px">
    <select id="proj-source" aria-label="Board">${sources.map((s) => html`<option value="${s.key}" ${s.key === P.source ? 'selected' : ''}>${s.label}</option>`)}</select>
    ${P.source !== 'local' ? html`<label class="row small"><input type="checkbox" id="proj-only" ${P.onlyRepo ? 'checked' : ''}> only items from this repo</label>` : ''}
    <button class="small" data-act="reloadProjects">Reload</button><span class="grow"></span>
    ${data.transitions ? html`<span class="badge warn" title="${JSON.stringify(data.transitions)}">stage transitions restricted by repo rules</span>` : html`<span class="muted small">Drag cards between columns, or use each card's stage menu.</span>`}
    ${P.source === 'local' ? html`<button class="primary" data-act="newLocalItem">New item</button>` : ''}</div>
    ${data.githubError ? html`<div class="notice warn small">GitHub Projects: ${data.githubError}</div>` : ''}`;

  let columns = [];
  let cards = [];
  if (P.source === 'local') {
    columns = data.local.stages.map((s) => ({ name: s, id: s }));
    cards = data.local.items.map((i) => ({ id: String(i.id), title: i.title, body: i.body, stage: i.stage, local: true, updated: i.updated }));
  } else {
    const proj = data.github.find((p) => p.id === P.source);
    const field = proj.fields.find((f) => f.name === data.statusField) || proj.fields[0];
    if (!field) return setHTML(el, html`${head}<div class="notice warn">This project has no single-select status field.</div>`);
    columns = field.options.map((o) => ({ name: o.name, id: o.id }));
    cards = proj.items
      .filter((i) => !P.onlyRepo || i.thisRepo)
      .map((i) => ({ ...i, stage: i.values[field.name]?.name ?? null }));
    if (cards.some((c) => c.stage === null)) columns.unshift({ name: 'No Status', id: null, noDrop: true });
    P.field = field.name;
  }
  const byStage = (name) => cards.filter((c) => (c.stage ?? 'No Status') === name);
  setHTML(el, html`${head}<div class="board" id="board">${columns.map((col) => html`<section class="column" data-stage="${col.name}" ${col.noDrop ? 'data-nodrop="1"' : ''}>
      <div class="column-head"><span>${col.name}</span><span class="badge">${byStage(col.name).length}</span></div>
      <div class="column-body">${byStage(col.name).map((c) => cardHtml(c, columns, data.transitions))}</div></section>`)}</div>`);

  $('#proj-source').onchange = (e) => { P.source = e.target.value; renderTab(true); };
  const only = $('#proj-only');
  if (only) only.onchange = (e) => { P.onlyRepo = e.target.checked; renderTab(true); };
  wireBoard(cards, data.transitions);
};

function cardHtml(c, columns, transitions) {
  const allowed = allowedTargets(transitions, c.stage);
  const opts = columns.filter((col) => !col.noDrop);
  return html`<article class="card" draggable="true" data-id="${c.id}" data-stage="${c.stage ?? 'No Status'}">
    <div class="card-title">${c.title}</div>
    ${c.body && c.local ? html`<div class="small muted">${c.body.slice(0, 140)}</div>` : ''}
    <div class="card-foot">
      ${c.number ? html`<a class="small" href="${c.url}" target="_blank" rel="noopener">${c.type === 'PULL_REQUEST' ? 'PR' : '#'}${c.number}</a>` : c.type === 'DRAFT_ISSUE' ? html`<span class="badge">draft</span>` : ''}
      ${c.repo && !c.thisRepo ? html`<span class="badge">${c.repo.split('/')[1]}</span>` : ''}
      ${(c.labels || []).map((l) => html`<span class="badge">${l.name}</span>`)}
      ${(c.assignees || []).map((a) => html`<span class="small muted">@${a}</span>`)}
      <span class="grow"></span>
      <select data-move="${c.id}" aria-label="Stage">${c.stage === null ? html`<option selected disabled>No Status</option>` : ''}${opts.map((o) => html`<option ${o.name === c.stage ? 'selected' : ''} ${allowed && o.name !== c.stage && !allowed.includes(o.name) ? 'disabled' : ''}>${o.name}</option>`)}</select>
    </div>
    <div class="card-foot">
      <button class="small" data-act="claudeWith" data-kind="${c.number && c.type === 'ISSUE' ? 'issue' : 'item'}" data-n="${c.number || ''}" data-title="${c.title}">Claude</button>
      ${c.local ? html`<button class="small" data-act="editLocalItem" data-id="${c.id}">Edit</button><button class="small danger" data-act="deleteLocalItem" data-id="${c.id}">Delete</button>` : ''}
    </div></article>`;
}

function wireBoard(cards, transitions) {
  const board = $('#board');
  let drag = null;
  board.addEventListener('dragstart', (e) => {
    const card = e.target.closest('.card');
    if (!card) return;
    drag = { id: card.dataset.id, from: card.dataset.stage };
    card.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', drag.id);
    const allowed = allowedTargets(transitions, drag.from === 'No Status' ? null : drag.from);
    $$('.column', board).forEach((col) => {
      const s = col.dataset.stage;
      if (s === drag.from) return;
      const ok = !col.dataset.nodrop && (!allowed || allowed.includes(s));
      col.classList.add(ok ? 'drop-ok' : 'drop-no');
    });
  });
  board.addEventListener('dragend', () => {
    drag = null;
    $$('.card.dragging', board).forEach((c) => c.classList.remove('dragging'));
    $$('.column', board).forEach((c) => c.classList.remove('drop-ok', 'drop-no', 'drag-over'));
  });
  board.addEventListener('dragover', (e) => {
    const col = e.target.closest('.column');
    if (!drag || !col || !col.classList.contains('drop-ok')) return;
    e.preventDefault();
    $$('.column.drag-over', board).forEach((c) => c !== col && c.classList.remove('drag-over'));
    col.classList.add('drag-over');
  });
  board.addEventListener('drop', (e) => {
    const col = e.target.closest('.column');
    if (!drag || !col || !col.classList.contains('drop-ok')) return;
    e.preventDefault();
    const card = cards.find((c) => c.id === drag.id);
    moveCard(card, col.dataset.stage);
  });
  board.addEventListener('change', (e) => {
    const sel = e.target.closest('select[data-move]');
    if (!sel) return;
    moveCard(cards.find((c) => c.id === sel.dataset.move), sel.value);
  });
}

async function moveCard(card, to) {
  if (!card || card.stage === to) return;
  const P = S.projects;
  const from = card.stage ?? 'No Status';
  // Optimistic update so the board feels immediate; reload from source afterwards.
  const el = $(`.card[data-id="${CSS.escape(card.id)}"]`);
  const col = $(`.column[data-stage="${CSS.escape(to)}"] .column-body`);
  if (el && col) col.prepend(el);
  const r =
    P.source === 'local'
      ? await mutate(`Move to ${to}`, `${R(S.repo)}/projects/local/items/${card.id}`, { stage: to }, { method: 'PATCH', refresh: false })
      : await mutate(`Move to ${to}`, `${R(S.repo)}/projects/github/move`, { projectId: P.source, itemId: card.id, to, field: P.field }, { refresh: false });
  if (!r) toast('warn', `"${card.title}" stays in ${from}`);
  P.data = null;
  await renderTab(true);
}
ACT.reloadProjects = () => { S.projects.data = null; renderTab(); };
ACT.newLocalItem = () => {
  const stages = S.projects.data.local.stages;
  const m = openModal(html`<div class="modal-head"><h2>New item</h2><button class="link" data-act="closeModal">✕</button></div>
    <form data-form="localItem" class="form-grid"><label>Title</label><input name="title" required><label>Details</label><textarea name="body" rows="4"></textarea>
    <label>Stage</label><select name="stage">${stages.map((s) => html`<option>${s}</option>`)}</select><span></span><div><button class="primary">Add</button></div></form>`);
  $('input[name=title]', m).focus();
};
FORMS.localItem = async (d) => {
  const path = d.id ? `${R(S.repo)}/projects/local/items/${d.id}` : `${R(S.repo)}/projects/local/items`;
  const r = await mutate(d.id ? 'Update item' : 'Add item', path, { title: d.title, body: d.body, ...(d.id ? {} : { stage: d.stage }) }, { method: d.id ? 'PATCH' : 'POST', refresh: false, quiet: true });
  if (r) {
    closeModal();
    S.projects.data = null;
    renderTab(true);
  }
};
ACT.editLocalItem = (d) => {
  const it = S.projects.data.local.items.find((i) => String(i.id) === d.id);
  openModal(html`<div class="modal-head"><h2>Edit item</h2><button class="link" data-act="closeModal">✕</button></div>
    <form data-form="localItem" class="form-grid"><input type="hidden" name="id" value="${it.id}"><label>Title</label><input name="title" value="${it.title}" required>
    <label>Details</label><textarea name="body" rows="4">${it.body || ''}</textarea><span></span><div><button class="primary">Save</button></div></form>`);
};
ACT.deleteLocalItem = async (d) => {
  if (!confirm('Delete this item?')) return;
  await mutate('Delete item', `${R(S.repo)}/projects/local/items/${d.id}`, undefined, { method: 'DELETE', refresh: false, quiet: true });
  S.projects.data = null;
  renderTab(true);
};

/* ----------------------- Claude ----------------------- */

/** Group runs into conversations: a run that resumed session X joins X's conversation. */
function groupRuns(runs) {
  const asc = [...runs].sort((a, b) => a.started.localeCompare(b.started));
  const keyOf = {};
  const groups = new Map();
  for (const r of asc) {
    const key = (r.resumed_from && keyOf[r.resumed_from]) || r.session_id || r.id;
    if (r.session_id) keyOf[r.session_id] = key;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  return [...groups.entries()].map(([key, rs]) => ({ key, runs: rs, last: rs[rs.length - 1] })).sort((a, b) => b.last.started.localeCompare(a.last.started));
}

function closeStreams() {
  for (const s of S.claude.streams) s.close();
  S.claude.streams = [];
  S.claude.running = false;
}

TAB_RENDER.claude = async (el, isRefresh) => {
  if (isRefresh && S.claude.running) return; // don't disturb a live transcript
  const [runs, rulesResp] = await Promise.all([api(`${R(S.repo)}/claude/runs`), S.rules ? null : api(`${R(S.repo)}/rules`)]);
  if (rulesResp) S.rules = rulesResp.rules;
  S.claude.runs = runs;
  const groups = groupRuns(runs);
  const C = S.claude;
  if (C.group && !groups.some((g) => g.key === C.group)) C.group = null;
  const running = runs.find((r) => r.status === 'running');
  const cr = S.rules.claude;
  setHTML(el, html`<div class="claude-layout">
    <div class="panel sessions"><div class="panel-pad row"><strong class="grow">Sessions</strong><button class="small primary" data-act="newSession">New</button></div>
      ${groups.map((g) => html`<div class="session-item ${g.key === C.group ? 'active' : ''}" data-act="selectSession" data-key="${g.key}">
        <div class="p">${g.runs[0].prompt}</div>
        <div class="small muted row">${statusBadge(g.last.status)} ${g.runs.length} turn${g.runs.length > 1 ? 's' : ''} · ${when(g.last.started)}${g.runs.some((r) => r.cost_usd) ? ` · $${g.runs.reduce((a, r) => a + (r.cost_usd || 0), 0).toFixed(2)}` : ''}</div></div>`)}
      ${groups.length ? '' : html`<div class="empty small">No Claude sessions yet in this repo</div>`}</div>
    <div class="chat panel panel-pad">
      <div class="transcript" id="transcript">${C.group ? '' : html`<div class="empty">Start a new Claude Code session in <strong>${S.repo}</strong>.<br><span class="small">Claude runs in the repo folder and follows its CLAUDE.md and .claude/settings.json. Every run is logged.</span></div>`}</div>
      <form class="composer" data-form="claude">
        <textarea name="prompt" id="claude-prompt" rows="3" placeholder="${C.group ? 'Continue this session…' : 'Ask Claude to do something in this repo…'}  (Ctrl+Enter to send)" required>${C.prefill}</textarea>
        <div class="row">
          <label class="small">Permissions <select name="permissionMode">${cr.allowedPermissionModes.map((m) => html`<option ${m === cr.permissionMode ? 'selected' : ''}>${m}</option>`)}</select></label>
          <label class="small">Model <input name="model" placeholder="${cr.model || 'default'}" style="width:130px"></label>
          <span class="grow small muted">${C.group ? 'Continues the selected session' : 'New session'}</span>
          ${running ? html`<button type="button" class="danger" data-act="stopClaude" data-id="${running.id}">Stop</button>` : ''}
          <button class="primary" ${running ? 'disabled' : ''}>${running ? html`${spinner} Running` : 'Send'}</button>
        </div>
      </form>
    </div></div>`);
  C.prefill = '';
  const ta = $('#claude-prompt');
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) ta.form.requestSubmit();
  });
  if (C.group) {
    const g = groups.find((x) => x.key === C.group);
    for (const r of g.runs) streamRun(r);
  } else if (running) {
    C.group = groups.find((g) => g.runs.includes(running))?.key;
    if (C.group) return TAB_RENDER.claude(el);
  }
};
ACT.newSession = () => {
  closeStreams();
  S.claude.group = null;
  renderTab();
};
ACT.selectSession = (d) => {
  closeStreams();
  S.claude.group = d.key;
  renderTab();
};
ACT.stopClaude = async (d) => {
  try {
    await api(`/claude/runs/${d.id}/stop`, { method: 'POST' });
  } catch (e) {
    toast('err', 'Stop failed', e.message);
  }
};
FORMS.claude = async (d) => {
  const C = S.claude;
  const g = C.group ? groupRuns(C.runs).find((x) => x.key === C.group) : null;
  const sessionId = g ? [...g.runs].reverse().find((r) => r.session_id)?.session_id : undefined;
  try {
    const r = await api(`${R(S.repo)}/claude/run`, { method: 'POST', body: { prompt: d.prompt, permissionMode: d.permissionMode, model: d.model || undefined, sessionId } });
    toast('ok', 'Claude started', null, r.transactionId);
    if (!C.group) C.group = r.runId; // provisional key until the run reports its session id
    closeStreams();
    await renderTab();
  } catch (e) {
    toast(e.data?.blocked ? 'warn' : 'err', e.data?.blocked ? 'Blocked by repo rules' : 'Could not start Claude', e.message, e.data?.transactionId);
  }
};

/** Render one run's events (replayed from the log, then live). */
function streamRun(run) {
  const t = $('#transcript');
  const box = document.createElement('div');
  box.className = 'col';
  t.appendChild(box);
  const add = (tpl) => {
    const d = document.createElement('div');
    setHTML(d, tpl);
    const node = d.firstElementChild || d;
    box.appendChild(node);
    const nearBottom = t.scrollHeight - t.scrollTop - t.clientHeight < 200;
    if (nearBottom) t.scrollTop = t.scrollHeight;
  };
  add(html`<div class="msg user">${md(run.prompt)}<div class="small muted">${new Date(run.started).toLocaleString()} · ${run.permission_mode}${run.model ? ` · ${run.model}` : ''}</div></div>`);
  if (run.status === 'running') S.claude.running = true;
  const es = new EventSource(`/api/claude/runs/${run.id}/events`);
  S.claude.streams.push(es);
  const toolNames = {};
  es.onmessage = (m) => {
    const { event: ev } = JSON.parse(m.data);
    renderEvent(ev, add, toolNames);
  };
  es.addEventListener('end', async () => {
    es.close();
    if (S.claude.running && run.status === 'running') {
      S.claude.running = false;
      // Run finished: refresh repo status (Claude may have changed files/branches) and the session list.
      if (S.tab === 'claude') {
        const g = S.claude.group;
        await refreshHeader();
        const runs = await api(`${R(S.repo)}/claude/runs`);
        const done = runs.find((r) => r.id === run.id);
        const grp = groupRuns(runs).find((x) => x.runs.some((r) => r.id === run.id));
        S.claude.group = grp ? grp.key : g;
        if (done) toast(done.status === 'ok' ? 'ok' : 'warn', `Claude ${done.status}`, null, done.transaction_id);
        closeStreams();
        renderTab();
      }
    }
  });
  es.onerror = () => es.close();
}

function toolSummary(name, input) {
  if (!input) return '';
  return input.command || input.file_path || input.path || input.pattern || input.url || input.description || input.prompt?.slice(0, 80) || '';
}

function renderEvent(ev, add, toolNames) {
  switch (ev.type) {
    case 'system':
      if (ev.subtype === 'init') add(html`<div class="msg sys">Session ${short(ev.session_id)} · ${ev.model || ''} · ${ev.permissionMode || ''} · ${(ev.tools || []).length} tools</div>`);
      break;
    case 'assistant':
      for (const c of ev.message?.content || []) {
        if (c.type === 'text' && c.text.trim()) add(html`<div class="msg assistant">${md(c.text)}</div>`);
        else if (c.type === 'tool_use') {
          toolNames[c.id] = c.name;
          add(html`<details class="msg tool"><summary>🔧 <strong>${c.name}</strong> <span class="mono muted">${String(toolSummary(c.name, c.input)).slice(0, 140)}</span></summary><pre class="out">${JSON.stringify(c.input, null, 2)}</pre></details>`);
        }
      }
      break;
    case 'user':
      for (const c of Array.isArray(ev.message?.content) ? ev.message.content : []) {
        if (c.type !== 'tool_result') continue;
        const text = Array.isArray(c.content) ? c.content.map((x) => x.text || '').join('\n') : String(c.content ?? '');
        add(html`<details class="msg tool"><summary>${c.is_error ? '⚠️' : '↳'} ${toolNames[c.tool_use_id] || 'result'} <span class="muted small">${text.split('\n').length} lines</span></summary><pre class="out">${text.slice(0, 8000)}</pre></details>`);
      }
      break;
    case 'result':
      add(html`<div class="msg result ${ev.is_error ? 'error' : ''}"><strong>${ev.is_error ? 'Finished with error' : 'Done'}</strong> · ${ev.num_turns} turns · ${(ev.duration_ms / 1000).toFixed(1)}s${ev.total_cost_usd != null ? ` · $${ev.total_cost_usd.toFixed(4)}` : ''}
        ${ev.permission_denials?.length ? html`<div class="small" style="margin-top:4px">⚠️ ${ev.permission_denials.length} tool call(s) were denied by the permission mode: ${ev.permission_denials.map((p) => p.tool_name).join(', ')}. Try again with a less restrictive mode if your repo rules allow it.</div>` : ''}</div>`);
      break;
    case 'stderr':
      if (ev.text.trim()) add(html`<div class="msg sys" style="color:var(--err)">${ev.text}</div>`);
      break;
    case 'portal_done':
      add(html`<div class="msg sys">Run ${ev.status} · logged as <button class="link small" data-act="showTx" data-id="${ev.transactionId}">#${ev.transactionId}</button></div>`);
      break;
    case 'raw':
      add(html`<div class="msg sys">${ev.text}</div>`);
      break;
  }
}

/* ----------------------- Activity (transactions & snapshots) ----------------------- */

TAB_RENDER.activity = async (el) => {
  setHTML(el, html`<div class="row" style="margin-bottom:10px">
    <button class="${S.activity.mode === 'tx' ? 'primary' : ''}" data-act="activityMode" data-mode="tx">Transactions</button>
    <button class="${S.activity.mode === 'snap' ? 'primary' : ''}" data-act="activityMode" data-mode="snap">Status snapshots</button></div><div id="activity"></div>`);
  if (S.activity.mode === 'snap') renderSnapshots($('#activity'));
  else renderActivity($('#activity'), S.repo);
};
ACT.activityMode = (d) => { S.activity.mode = d.mode; renderTab(); };

async function renderActivity(el, repo) {
  const A = S.activity;
  setHTML(el, html`<div class="row" style="margin-bottom:10px">
    <select id="f-kind" aria-label="Type"><option value="">All types</option>${['git', 'github', 'claude', 'project', 'system'].map((k) => html`<option ${A.kind === k ? 'selected' : ''}>${k}</option>`)}</select>
    <select id="f-status" aria-label="Status"><option value="">Any status</option>${['ok', 'error', 'blocked', 'running', 'stopped'].map((k) => html`<option ${A.status === k ? 'selected' : ''}>${k}</option>`)}</select>
    <input id="f-q" type="search" placeholder="Search actions, commands, output" value="${A.q}" class="grow"></div><div id="tx-table" class="panel"></div>`);
  const load = async () => {
    const t = $('#tx-table');
    loading(t);
    try {
      renderTxTable(t, await api(`/transactions${qs({ repo, kind: A.kind, status: A.status, q: A.q, limit: 300 })}`), { showRepo: !repo });
    } catch (e) {
      errorBox(t, e);
    }
  };
  $('#f-kind').onchange = (e) => { A.kind = e.target.value; load(); };
  $('#f-status').onchange = (e) => { A.status = e.target.value; load(); };
  let tm;
  $('#f-q').oninput = (e) => { clearTimeout(tm); tm = setTimeout(() => { A.q = e.target.value; load(); }, 350); };
  load();
}

function txSummary(t) {
  const p = t.params || {};
  if (t.kind === 'claude') return p.prompt ? `“${String(p.prompt).slice(0, 120)}”` : '';
  if (t.kind === 'project') return `${p.title || p.item || ''}${p.from !== undefined && p.to ? `: ${p.from ?? 'No Status'} → ${p.to}` : ''}`;
  if (t.status === 'blocked') return t.error;
  return t.command || '';
}

function renderTxTable(el, rows, { showRepo }) {
  if (!rows.length) return setHTML(el, html`<div class="empty">No transactions</div>`);
  setHTML(el, html`<table><thead><tr><th>When</th>${showRepo ? html`<th>Repo</th>` : ''}<th>Type</th><th>Action</th><th>Status</th><th>Details</th><th>Branch</th></tr></thead><tbody>
    ${rows.map((t) => html`<tr class="clickable" data-act="showTx" data-id="${t.id}"><td class="small" style="white-space:nowrap">${when(t.ts)}</td>
      ${showRepo ? html`<td class="small">${t.repo || '—'}</td>` : ''}<td>${kindBadge(t.kind)}</td><td class="small">${t.action}</td><td>${statusBadge(t.status)}</td>
      <td class="small mono" style="max-width:420px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${txSummary(t)}</td>
      <td class="small">${t.branch || ''}${t.head ? html` <code class="muted">${short(t.head)}</code>` : ''}</td></tr>`)}</tbody></table>`);
}

ACT.showTx = async (d) => {
  const m = openModal(spinner);
  try {
    const t = await api(`/transactions/${d.id}`);
    const snap = t.snapshot;
    setHTML(m, html`<div class="modal-head"><h2>Transaction #${t.id}</h2><button class="link" data-act="closeModal">✕</button></div>
      <div class="kv"><div>When</div><div>${new Date(t.ts).toLocaleString()}</div><div>Repository</div><div>${t.repo || '—'}</div>
        <div>Type</div><div>${kindBadge(t.kind)} ${t.action}</div><div>Status</div><div>${statusBadge(t.status)}${t.duration_ms != null ? html` <span class="muted small">${t.duration_ms} ms</span>` : ''}</div>
        ${t.command ? html`<div>Command</div><div class="mono">${t.command}</div>` : ''}
        ${t.branch || t.head ? html`<div>After</div><div>${t.branch || 'detached'} <code>${short(t.head)}</code></div>` : ''}</div>
      ${t.kind === 'claude' && t.ref_id && t.repo ? html`<p><button data-act="openClaudeRun" data-repo="${t.repo}" data-run="${t.ref_id}">Open Claude transcript</button></p>` : ''}
      ${t.error ? html`<h3>Error</h3><pre class="out" style="color:var(--err)">${t.error}</pre>` : ''}
      ${t.params ? html`<h3>Parameters</h3><pre class="out">${JSON.stringify(t.params, null, 2)}</pre>` : ''}
      ${t.output ? html`<h3>Output</h3><pre class="out">${t.output}</pre>` : ''}
      ${snap ? snapshotDetail(snap) : ''}`);
  } catch (e) {
    errorBox(m, e);
  }
};
ACT.openClaudeRun = async (d) => {
  closeModal();
  const runs = await api(`${R(d.repo)}/claude/runs`);
  const g = groupRuns(runs).find((x) => x.runs.some((r) => r.id === d.run));
  S.claude.group = g?.key || null;
  if (S.repo === d.repo && S.tab === 'claude') renderTab();
  else {
    S.pendingClaudeGroup = S.claude.group; // route() resets claude state when the repo changes
    go(`#/repo/${encodeURIComponent(d.repo)}/claude`);
  }
};

function snapshotDetail(s) {
  const st = s.status;
  return html`<h3>Repository state (snapshot #${s.id}, ${new Date(s.ts).toLocaleString()})</h3>
    <div class="kv"><div>Branch</div><div>${st.branch || 'detached'} <code>${short(st.oid)}</code></div><div>Upstream</div><div>${st.upstream || '—'} ${st.ahead ? `↑${st.ahead}` : ''} ${st.behind ? `↓${st.behind}` : ''}</div>
      <div>Working tree</div><div>${st.files.length ? `${st.files.length} changed` : 'clean'}${st.operation ? ` · ${st.operation} in progress` : ''}</div></div>
    ${st.files.length ? html`<pre class="out small" style="margin-top:6px">${st.files.map((f) => `${f.x}${f.y} ${f.path}`).join('\n')}</pre>` : ''}
    <h3>Branches</h3><table><thead><tr><th>Local</th><th>Commit</th><th>Upstream</th><th>Sync</th></tr></thead><tbody>
    ${s.branches.local.map((b) => html`<tr><td>${b.current ? '● ' : ''}${b.name}</td><td><code>${b.sha}</code></td><td class="small">${b.upstream || '—'}${b.gone ? ' (gone)' : ''}</td><td class="small">${b.ahead ? `↑${b.ahead} ` : ''}${b.behind ? `↓${b.behind}` : ''}</td></tr>`)}</tbody></table>
    ${s.branches.remote.length ? html`<p class="small muted">Remote: ${s.branches.remote.map((b) => `${b.name}@${b.sha}`).join(', ')}</p>` : ''}`;
}

async function renderSnapshots(el) {
  loading(el);
  const snaps = await api(`${R(S.repo)}/snapshots?limit=300`);
  setHTML(el, html`<div class="row" style="margin-bottom:10px"><span class="muted small grow">A snapshot of status and all branches is stored after every action, around every Claude run, and on a schedule — only when something changed.</span><button data-act="takeSnapshot">Take snapshot now</button></div>
    <div class="panel">${snaps.length ? html`<table><thead><tr><th>When</th><th>Reason</th><th>Branch</th><th>HEAD</th><th>Sync</th><th>Changed files</th></tr></thead><tbody>
    ${snaps.map((s) => html`<tr class="clickable" data-act="showSnapshot" data-id="${s.id}"><td class="small">${when(s.ts)}</td><td class="small">${s.reason}</td><td>${s.branch || 'detached'}</td><td><code>${short(s.head)}</code></td>
      <td class="small">${s.ahead ? `↑${s.ahead} ` : ''}${s.behind ? `↓${s.behind}` : ''}</td><td>${s.dirty_count ? html`<span class="badge warn">${s.dirty_count}</span>` : html`<span class="badge ok">clean</span>`}</td></tr>`)}</tbody></table>` : html`<div class="empty">No snapshots yet</div>`}</div>`);
}
ACT.takeSnapshot = async () => {
  await api(`${R(S.repo)}/snapshots`, { method: 'POST' });
  toast('ok', 'Snapshot recorded');
  renderTab();
};
ACT.showSnapshot = async (d) => {
  const m = openModal(spinner);
  try {
    const s = await api(`/snapshots/${d.id}`);
    setHTML(m, html`<div class="modal-head"><h2>Snapshot #${s.id} <span class="muted small">${s.reason}</span></h2><button class="link" data-act="closeModal">✕</button></div>${snapshotDetail(s)}`);
  } catch (e) {
    errorBox(m, e);
  }
};

/* ----------------------- Rules ----------------------- */

TAB_RENDER.rules = async (el) => {
  const r = await api(`${R(S.repo)}/rules`);
  S.rules = r.rules;
  const g = r.rules.git;
  const list = [
    `Protected branches: ${g.protectedBranches.join(', ') || 'none'}`,
    g.blockDirectCommitToProtected && 'Direct commits to protected branches are blocked',
    g.blockDirectPushToProtected && 'Direct pushes to protected branches are blocked',
    !g.allowForcePush && 'Force push disabled',
    g.commitMessagePattern && `Commit messages must match ${g.commitMessagePattern}`,
    g.branchNamePattern && `Branch names must match ${g.branchNamePattern}`,
    `Pull strategy: ${g.pullStrategy}`,
    g.requireCleanTreeToSwitch && 'Clean working tree required to switch branches',
    `Merge methods: ${r.rules.github.allowedMergeMethods.join(', ')} (default ${r.rules.github.mergeMethod})`,
    r.rules.github.requireApprovalToMerge && 'PRs need an approving review before merge',
    r.rules.projects.transitions ? `Project stage transitions are restricted` : 'Project items can move between any stages',
    `Claude permission modes: ${r.rules.claude.allowedPermissionModes.join(', ')} (default ${r.rules.claude.permissionMode})`,
  ].filter(Boolean);
  setHTML(el, html`${r.error ? html`<div class="notice err">${r.error} — using defaults.</div>` : ''}
    <div class="notice small">Rules come from <code>${r.file}</code> in the repo (${r.source === 'defaults' ? 'not present — showing defaults' : 'found'}). The portal enforces them for every action, and Claude Code itself follows <code>CLAUDE.md</code> and <code>.claude/settings.json</code>. Commit the rules file so everyone shares them.</div>
    <div class="split"><div class="col">
      <div class="panel panel-pad"><h3 style="margin-top:0">In effect</h3><ul style="margin:0;padding-left:18px">${list.map((x) => html`<li>${x}</li>`)}</ul></div>
      <form class="panel panel-pad col" data-form="rules"><h3 style="margin:0">Edit ${r.file}</h3>
        <textarea name="rules" rows="24" class="mono" spellcheck="false">${JSON.stringify(r.rules, null, 2)}</textarea>
        <div class="row"><button class="primary">Save rules file</button><span class="muted small">Writes the file into the repo (logged). Commit it to share.</span></div></form>
    </div><div class="col">
      <div class="panel panel-pad"><h3 style="margin-top:0">CLAUDE.md</h3>${r.claudeMd ? html`<div style="max-height:50vh;overflow:auto">${md(r.claudeMd)}</div>` : html`<p class="muted">No CLAUDE.md in this repo. <button class="link" data-act="claudeInit">Ask Claude to create one</button></p>`}</div>
      <div class="panel panel-pad"><h3 style="margin-top:0">.claude/settings.json</h3>${r.claudeSettings ? html`<pre class="out">${r.claudeSettings}</pre>` : html`<p class="muted">Not present</p>`}</div>
    </div></div>`);
};
FORMS.rules = async (d) => {
  let rules;
  try {
    rules = JSON.parse(d.rules);
  } catch (e) {
    return toast('err', 'Invalid JSON', e.message);
  }
  const r = await mutate('Save rules', `${R(S.repo)}/rules`, { rules }, { method: 'PUT' });
  if (r) S.rules = null;
};
ACT.claudeInit = () => {
  S.claude.group = null;
  S.claude.prefill = 'Analyse this repository and create a CLAUDE.md file describing the project, how to build/test/run it, the code conventions, and any rules for working in it (branching, commit messages, things to avoid). Do not commit it.';
  go(`#/repo/${encodeURIComponent(S.repo)}/claude`);
};

/* ======================= boot ======================= */

// Keep the header current while a repo is open (changes made in an editor or terminal show up).
setInterval(() => {
  if (S.view === 'repo' && S.repo && document.visibilityState === 'visible' && !$('#modal').open) refreshHeader();
}, 20_000);

(async () => {
  await loadRepos();
  await route();
})();

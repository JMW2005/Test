// Allot — single-page client. No framework: small render functions + event delegation.

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const state = {
  config: null,
  user: null,
  accounts: [],
  categories: [], // groups with categories (includes internal Inflow group)
  budget: null,
  showHidden: false,
};

// ---------- utils ----------
const currency = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD' });
const fmt = (cents) => currency.format((cents || 0) / 100);
const fmtPlain = (cents) => ((cents || 0) / 100).toFixed(2);

// Accepts "12.50", "$1,200", "100+25-5" → integer cents (or null if not a number).
function parseMoney(input) {
  const s = String(input ?? '').replace(/[$,\s]/g, '');
  if (s === '') return 0;
  if (!/^[-+]?\d*\.?\d+([-+]\d*\.?\d+)*$/.test(s)) return null;
  let total = 0;
  for (const term of s.match(/[-+]?\d*\.?\d+/g)) total += Math.round(parseFloat(term) * 100);
  return total;
}

const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
function shiftMonth(m, delta) {
  let [y, mo] = m.split('-').map(Number);
  mo += delta;
  while (mo > 12) { mo -= 12; y++; }
  while (mo < 1) { mo += 12; y--; }
  return `${y}-${String(mo).padStart(2, '0')}`;
}
const monthLabel = (m, opts = { month: 'long', year: 'numeric' }) => {
  const [y, mo] = m.split('-').map(Number);
  return new Date(y, mo - 1, 1).toLocaleDateString(undefined, opts);
};
const shortDate = (d) => {
  const [y, m, day] = d.split('-').map(Number);
  return new Date(y, m - 1, day).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
};

// In the static (GitHub Pages) build, window.allotLocal runs the API inside the browser.
const LOCAL = !!window.allotLocal;

async function api(method, url, body) {
  let status, data;
  if (LOCAL) {
    ({ status, data } = await window.allotLocal(method, url, body));
  } else {
    const res = await fetch(url, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
      credentials: 'same-origin',
    });
    status = res.status;
    data = await res.json().catch(() => ({}));
  }
  const res = { status, ok: status >= 200 && status < 300 };
  if (res.status === 401 && !url.startsWith('/api/auth')) {
    state.user = null;
    renderAuth('login');
    throw new Error(data.error || 'Please log in.');
  }
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

let toastTimer;
function toast(msg, isErr = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'show' + (isErr ? ' err' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.className = ''), isErr ? 5000 : 3000);
}
const fail = (e) => toast(e.message || String(e), true);

const ICONS = {
  budget: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M9 4v16"/></svg>',
  reports: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/></svg>',
  accounts: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 10l9-6 9 6M5 10v8M19 10v8M9 10v8M15 10v8M3 20h18"/></svg>',
};

// ---------- modal ----------
function openModal(html, { wide = false } = {}) {
  const root = $('#modal-root');
  root.innerHTML = `<div class="modal-bg"><div class="modal ${wide ? 'wide' : ''}" role="dialog" aria-modal="true">${html}</div></div>`;
  const bg = $('.modal-bg', root);
  bg.addEventListener('mousedown', (e) => { if (e.target === bg) closeModal(); });
  setTimeout(() => $('input:not([type=hidden]), select, button.primary', root)?.focus(), 0);
  return $('.modal', root);
}
function closeModal() { $('#modal-root').innerHTML = ''; }
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && $('#modal-root').innerHTML) closeModal(); });

function confirmModal(title, message, okLabel = 'Delete') {
  return new Promise((resolve) => {
    const m = openModal(`<header><h3>${esc(title)}</h3></header><div class="body">${esc(message)}</div>
      <footer><button class="btn" data-x="no">Cancel</button><button class="btn primary" data-x="yes">${esc(okLabel)}</button></footer>`);
    m.addEventListener('click', (e) => {
      const x = e.target.closest('[data-x]')?.dataset.x;
      if (x) { closeModal(); resolve(x === 'yes'); }
    });
  });
}

function promptModal(title, label, value = '') {
  return new Promise((resolve) => {
    const m = openModal(`<form><header><h3>${esc(title)}</h3></header><div class="body">
      <label class="field"><span>${esc(label)}</span><input type="text" name="v" value="${esc(value)}" maxlength="80" required></label></div>
      <footer><button type="button" class="btn" data-x="no">Cancel</button><button class="btn primary">Save</button></footer></form>`);
    m.querySelector('[data-x=no]').onclick = () => { closeModal(); resolve(null); };
    m.querySelector('form').onsubmit = (e) => { e.preventDefault(); const v = e.target.v.value.trim(); closeModal(); resolve(v || null); };
  });
}

// ---------- auth ----------
function renderAuth(mode) {
  const isLogin = mode === 'login';
  $('#app').innerHTML = `
  <div class="auth-wrap"><div class="auth-card">
    <div class="brand"><img src="favicon.svg" alt="">Allot</div>
    <h1>${isLogin ? 'Welcome back' : 'Create your budget'}</h1>
    <p class="lead">${isLogin ? 'Log in to see where your money is going.' : 'Give every dollar a job. It takes about a minute to set up.'}</p>
    <form id="auth-form" novalidate>
      <label class="field"><span>Email</span><input type="email" name="email" autocomplete="email" required></label>
      <label class="field"><span>Password</span><input type="password" name="password" autocomplete="${isLogin ? 'current-password' : 'new-password'}" minlength="8" required></label>
      ${isLogin ? '' : '<label class="field"><span>Confirm password</span><input type="password" name="confirm" autocomplete="new-password" required></label>'}
      <div class="error" id="auth-error"></div>
      <button class="btn primary">${isLogin ? 'Log in' : 'Sign up'}</button>
    </form>
    ${LOCAL ? '<p class="muted small" style="margin-top:14px">🔒 This version stores your budget only in this browser, on this device. Nothing is sent to a server. Use <b>Download backup</b> to keep a copy.</p>' : ''}
    <p class="muted small" style="margin-top:18px;text-align:center">
      ${isLogin ? 'New here? <a href="#" data-mode="register">Create an account</a>' : 'Already have an account? <a href="#" data-mode="login">Log in</a>'}
    </p>
  </div></div>`;
  $('[data-mode]').onclick = (e) => { e.preventDefault(); renderAuth(e.target.dataset.mode); };
  $('#auth-form').onsubmit = async (e) => {
    e.preventDefault();
    const f = e.target;
    const err = $('#auth-error');
    if (!isLogin && f.password.value !== f.confirm.value) { err.textContent = 'Passwords do not match.'; return; }
    f.querySelector('button').disabled = true;
    try {
      const r = await api('POST', `/api/auth/${isLogin ? 'login' : 'register'}`, { email: f.email.value, password: f.password.value });
      state.user = r.user;
      if (!location.hash || location.hash === '#') location.hash = '#/budget';
      await boot();
      if (!isLogin) setTimeout(() => openAddAccount(true), 300);
    } catch (ex) {
      err.textContent = ex.message;
      f.querySelector('button').disabled = false;
    }
  };
  $('input', $('#auth-form')).focus();
}

// ---------- shell ----------
function renderShell() {
  $('#app').innerHTML = `
  <div class="shell">
    <aside class="sidebar">
      <div class="brand"><img src="favicon.svg" alt="">Allot</div>
      <div class="who" title="${esc(state.user.email)}">${esc(state.user.email)}</div>
      <nav class="nav">
        <a href="#/budget" data-nav="budget">${ICONS.budget}Budget</a>
        <a href="#/reports" data-nav="reports">${ICONS.reports}Reports</a>
        <a href="#/accounts" data-nav="accounts">${ICONS.accounts}All Accounts</a>
      </nav>
      <div id="side-accounts"></div>
      <div class="bottom">
        <button class="side-btn" data-action="add-account">+ Add Account</button>
        ${LOCAL ? `<button class="side-btn" data-action="backup">⬇ Download backup</button>
        <button class="side-btn" data-action="restore">⬆ Restore backup</button>` : ''}
        <button class="side-btn" data-action="logout">Log out</button>
      </div>
    </aside>
    <main class="main" id="main"></main>
  </div>`;
  $('.sidebar').addEventListener('click', (e) => {
    const a = e.target.closest('[data-action]')?.dataset.action;
    if (a === 'add-account') openAddAccount();
    if (a === 'logout') logout();
    if (a === 'backup') downloadBackup();
    if (a === 'restore') restoreBackup();
    if (e.target.closest('a')) $('.shell').classList.remove('nav-open');
  });
}

function renderSidebar() {
  const el = $('#side-accounts');
  if (!el) return;
  const open = state.accounts.filter((a) => !a.closed);
  const sections = [
    ['Budget', open.filter((a) => a.on_budget)],
    ['Tracking', open.filter((a) => !a.on_budget)],
    ['Closed', state.accounts.filter((a) => a.closed)],
  ];
  const route = location.hash;
  el.innerHTML = sections.filter(([, list]) => list.length).map(([title, list]) => `
    <div class="side-section">
      <div class="side-head"><span>${title}</span><span>${fmt(list.reduce((s, a) => s + a.balance, 0))}</span></div>
      ${list.map((a) => `<a class="acct-link ${route === `#/accounts/${a.id}` ? 'active' : ''}" href="#/accounts/${a.id}">
        <span class="name">${esc(a.name)}${a.uncategorized ? ` <span title="Needs category">•</span>` : ''}</span>
        <span class="${a.balance < 0 ? 'neg' : ''}">${fmt(a.balance)}</span></a>`).join('')}
    </div>`).join('');
  $$('.nav a').forEach((a) => a.classList.toggle('active', route.startsWith(`#/${a.dataset.nav}`) && !(a.dataset.nav === 'accounts' && /^#\/accounts\/\d+/.test(route))));
}

async function refreshAccounts() {
  state.accounts = (await api('GET', '/api/accounts')).accounts;
  renderSidebar();
}
async function refreshCategories() {
  state.categories = (await api('GET', '/api/categories')).groups;
}

async function logout() {
  await api('POST', '/api/auth/logout', {}).catch(() => {});
  state.user = null;
  location.hash = '';
  renderAuth('login');
}

const menuButton = '<button class="btn ghost menu-toggle" data-action="menu" aria-label="Menu">☰</button>';
document.addEventListener('click', (e) => {
  if (e.target.closest('[data-action=menu]')) $('.shell')?.classList.toggle('nav-open');
});

// ---------- router ----------
async function route() {
  if (!state.user) return;
  const parts = location.hash.replace(/^#\/?/, '').split('/');
  renderSidebar();
  try {
    if (parts[0] === 'accounts') await renderAccount(parts[1] || 'all');
    else if (parts[0] === 'reports') await renderReports();
    else await renderBudget(/^\d{4}-\d{2}$/.test(parts[1]) ? parts[1] : state.config.currentMonth);
  } catch (e) { fail(e); }
}
window.addEventListener('hashchange', route);

// ======================================================================
// BUDGET
// ======================================================================
function availClass(c) {
  if (c.available < 0) return 'neg';
  if (c.target_amount && c.underfunded > 0) return 'warn';
  if (c.available === 0) return 'zero';
  return 'pos';
}

async function renderBudget(month) {
  state.month = month;
  state.budget = await api('GET', `/api/budget/${month}`);
  drawBudget();
}

function drawBudget() {
  const b = state.budget;
  const month = b.month;
  const main = $('#main');
  const focusedCat = document.activeElement?.dataset?.assign;
  const rtaCls = b.readyToAssign > 0 ? '' : b.readyToAssign < 0 ? 'neg' : 'zero';
  const rtaText = b.readyToAssign > 0 ? 'Ready to Assign' : b.readyToAssign < 0 ? 'You assigned more than you have' : 'All money assigned';

  const groupsHtml = b.groups.map((g) => {
    const cats = g.categories.filter((c) => state.showHidden || !c.hidden);
    return `
      <tr class="group" data-group="${g.id}">
        <td><span>${esc(g.name)}</span>
          <button class="btn ghost small group-actions" data-action="group-menu" aria-label="Group options for ${esc(g.name)}">⋯</button></td>
        <td class="num">${fmt(g.assigned)}</td>
        <td class="num hide-sm">${fmt(g.activity)}</td>
        <td class="num">${fmt(g.available)}</td>
      </tr>
      ${cats.map((c) => {
        const pct = c.target_amount ? Math.min(100, Math.round((c.assigned / c.target_amount) * 100)) : 0;
        return `
        <tr class="cat" data-cat="${c.id}">
          <td class="name"><span class="cat-name" data-action="edit-cat">${esc(c.name)}</span>${c.hidden ? '<span class="badge">hidden</span>' : ''}
            ${c.target_amount ? `<div class="target-bar" title="Target ${fmt(c.target_amount)} / month — ${pct}% assigned"><div style="width:${pct}%"></div></div>
            <div class="small muted">${c.underfunded > 0 ? `${fmt(c.underfunded)} more needed this month` : `Target of ${fmt(c.target_amount)} met`}</div>` : ''}</td>
          <td class="num"><input class="assign-input" data-assign="${c.id}" value="${fmtPlain(c.assigned)}" inputmode="decimal" aria-label="Assigned to ${esc(c.name)}"></td>
          <td class="num hide-sm"><a href="#/accounts/all" data-action="cat-activity" class="muted" style="text-decoration:none">${fmt(c.activity)}</a></td>
          <td class="num"><span class="pill ${availClass(c)}">${fmt(c.available)}</span></td>
        </tr>`;
      }).join('')}`;
  }).join('');

  main.innerHTML = `
    <div class="page-head">
      <div class="row wrap">
        ${menuButton}
        <div class="month-nav">
          <button class="btn ghost" data-action="prev-month" aria-label="Previous month">‹</button>
          <h2>${monthLabel(month, { month: 'short', year: 'numeric' })}</h2>
          <button class="btn ghost" data-action="next-month" aria-label="Next month">›</button>
          ${month !== state.config.currentMonth ? '<button class="btn ghost small" data-action="this-month">Today</button>' : ''}
        </div>
        <div class="spacer"></div>
        <div class="rta ${rtaCls}">
          <div class="amt">${fmt(b.readyToAssign)}</div>
          <div class="lbl">${rtaText}</div>
        </div>
      </div>
      <div class="toolbar">
        <button class="btn" data-action="add-group">+ Category Group</button>
        <label class="btn ghost"><input type="checkbox" data-action="toggle-hidden" ${state.showHidden ? 'checked' : ''}> Show hidden</label>
      </div>
    </div>
    <div class="page">
      ${b.uncategorized ? `<div class="notice">⚠ ${b.uncategorized} transaction${b.uncategorized === 1 ? '' : 's'} need${b.uncategorized === 1 ? 's' : ''} a category.
        <a href="#/accounts/uncategorized">Categorize now</a></div>` : ''}
      ${state.accounts.length === 0 ? `<div class="notice">Start by adding an account. Link your bank, or add one manually and import a statement file.
        <button class="btn" data-action="add-account">Add account</button></div>` : ''}
      <div class="budget-layout">
        <div class="card" style="overflow:hidden">
          <table class="grid budget">
            <thead><tr><th>Category</th><th class="num">Assigned</th><th class="num hide-sm">Activity</th><th class="num">Available</th></tr></thead>
            <tbody>${groupsHtml}</tbody>
          </table>
        </div>
        <aside class="card inspector">
          <h3>${monthLabel(month)}</h3>
          <dl>
            <dt>Income this month</dt><dd>${fmt(b.summary.income)}</dd>
            <dt>Assigned this month</dt><dd>${fmt(b.summary.assigned)}</dd>
            <dt>Activity this month</dt><dd>${fmt(b.summary.activity)}</dd>
            <dt>Available</dt><dd>${fmt(b.summary.available)}</dd>
            ${b.summary.overspentPrior ? `<dt>Overspending from earlier months</dt><dd class="neg-text">−${fmt(b.summary.overspentPrior)}</dd>` : ''}
          </dl>
          <h3>Quick assign</h3>
          <button class="btn primary" data-action="fund-targets" ${b.summary.underfunded && b.readyToAssign > 0 ? '' : 'disabled'}>
            Fund targets${b.summary.underfunded ? ` (${fmt(b.summary.underfunded)})` : ''}</button>
          <button class="btn" data-action="copy-last">Copy last month's assigned</button>
          <p class="small muted">Tip: type math in Assigned, like <code>120+35</code>. Click a category name to set a monthly target.</p>
        </aside>
      </div>
    </div>`;

  if (focusedCat) $(`[data-assign="${focusedCat}"]`)?.select();
}

// Budget events (delegated on #main, which persists)
async function onBudgetClick(e) {
  const a = e.target.closest('[data-action]')?.dataset.action;
  if (!a || !state.budget || !location.hash.match(/^(#\/budget|#?$)/)) return;
  const month = state.budget.month;
  const groupId = e.target.closest('[data-group]')?.dataset.group;
  const catId = e.target.closest('[data-cat]')?.dataset.cat;
  try {
    if (a === 'prev-month') location.hash = `#/budget/${shiftMonth(month, -1)}`;
    else if (a === 'next-month') location.hash = `#/budget/${shiftMonth(month, 1)}`;
    else if (a === 'this-month') location.hash = `#/budget/${state.config.currentMonth}`;
    else if (a === 'add-group') {
      const name = await promptModal('New category group', 'Group name');
      if (name) { await api('POST', '/api/category-groups', { name }); await renderBudget(month); }
    } else if (a === 'group-menu') {
      const m = openModal(`<header><h3>${esc(state.budget.groups.find((x) => x.id == groupId).name)}</h3></header>
        <div class="body choice" data-group="${groupId}">
          <button data-action="add-cat"><b>+ Add a category</b></button>
          <button data-action="rename-group"><b>Rename group</b></button>
          <button data-action="delete-group"><b style="color:#c4271b">Delete group</b></button>
        </div><footer><button class="btn" data-action="close-modal">Cancel</button></footer>`);
      m.addEventListener('click', (ev) => { if (ev.target.closest('[data-action]')) { closeModal(); onBudgetClick(ev); } });
    } else if (a === 'close-modal') closeModal();
    else if (a === 'add-cat') {
      const name = await promptModal('New category', 'Category name');
      if (name) { await api('POST', '/api/categories', { group_id: Number(groupId), name }); await renderBudget(month); }
    } else if (a === 'rename-group') {
      const g = state.budget.groups.find((x) => x.id == groupId);
      const name = await promptModal('Rename group', 'Group name', g.name);
      if (name) { await api('PATCH', `/api/category-groups/${groupId}`, { name }); await renderBudget(month); }
    } else if (a === 'delete-group') {
      const g = state.budget.groups.find((x) => x.id == groupId);
      if (await confirmModal('Delete group?', `Delete "${g.name}" and all its categories? Their transactions will become uncategorized.`)) {
        await api('DELETE', `/api/category-groups/${groupId}`); await renderBudget(month);
      }
    } else if (a === 'edit-cat') openCategoryEditor(Number(catId));
    else if (a === 'cat-activity') { e.preventDefault(); state.pendingFilter = { category_id: Number(catId), month }; location.hash = '#/accounts/all'; }
    else if (a === 'fund-targets') { state.budget = await api('POST', `/api/budget/${month}/fund-targets`); drawBudget(); toast('Targets funded'); }
    else if (a === 'copy-last') { state.budget = await api('POST', `/api/budget/${month}/copy-last`); drawBudget(); toast("Copied last month's amounts where nothing was assigned yet"); }
    else if (a === 'add-account') openAddAccount();
  } catch (ex) { fail(ex); }
}

async function onBudgetChange(e) {
  if (e.target.dataset.action === 'toggle-hidden') { state.showHidden = e.target.checked; drawBudget(); return; }
  const id = e.target.dataset.assign;
  if (!id) return;
  const cents = parseMoney(e.target.value);
  if (cents === null) { toast('Enter a number, like 125.00 or 100+25', true); return; }
  try {
    state.budget = await api('PUT', `/api/budget/${state.budget.month}/assign`, { category_id: Number(id), amount: cents });
    drawBudget();
  } catch (ex) { fail(ex); }
}

function openCategoryEditor(catId) {
  let cat, group;
  for (const g of state.budget.groups) for (const c of g.categories) if (c.id === catId) { cat = c; group = g; }
  const m = openModal(`<form>
    <header><h3>Edit category</h3></header>
    <div class="body">
      <label class="field"><span>Name</span><input type="text" name="name" value="${esc(cat.name)}" maxlength="80" required></label>
      <label class="field"><span>Monthly target (leave blank for none)</span><input type="text" name="target" inputmode="decimal" value="${cat.target_amount ? fmtPlain(cat.target_amount) : ''}" placeholder="e.g. 400"></label>
      <label class="field"><span>Group</span><select name="group">${state.budget.groups.map((g) => `<option value="${g.id}" ${g.id === group.id ? 'selected' : ''}>${esc(g.name)}</option>`).join('')}</select></label>
      <label class="row"><input type="checkbox" name="hidden" ${cat.hidden ? 'checked' : ''}> Hide this category</label>
    </div>
    <footer><button type="button" class="btn danger" data-x="delete">Delete</button><span class="spacer"></span>
      <button type="button" class="btn" data-x="cancel">Cancel</button><button class="btn primary">Save</button></footer></form>`);
  m.querySelector('[data-x=cancel]').onclick = closeModal;
  m.querySelector('[data-x=delete]').onclick = async () => {
    closeModal();
    if (await confirmModal('Delete category?', `Delete "${cat.name}"? Its transactions will become uncategorized and its assigned money returns to Ready to Assign.`)) {
      try { await api('DELETE', `/api/categories/${catId}`); await renderBudget(state.budget.month); } catch (ex) { fail(ex); }
    }
  };
  m.querySelector('form').onsubmit = async (e) => {
    e.preventDefault();
    const f = e.target;
    const t = f.target.value.trim() === '' ? null : parseMoney(f.target.value);
    if (f.target.value.trim() !== '' && t === null) { toast('Target must be a number', true); return; }
    try {
      await api('PATCH', `/api/categories/${catId}`, { name: f.name.value, target_amount: t || null, group_id: Number(f.group.value), hidden: f.hidden.checked });
      closeModal();
      await renderBudget(state.budget.month);
    } catch (ex) { fail(ex); }
  };
}

// ======================================================================
// ACCOUNTS / REGISTER
// ======================================================================
const reg = { accountId: 'all', transactions: [], editing: null, filter: {}, q: '' };

function categoryOptions(selected, { includeIncome = true, placeholder = 'Needs category' } = {}) {
  const opts = [`<option value="">${placeholder}</option>`];
  for (const g of state.categories) {
    if (g.is_internal && !includeIncome) continue;
    const cats = g.categories.filter((c) => !c.hidden || c.id === selected);
    if (!cats.length) continue;
    opts.push(`<optgroup label="${esc(g.is_internal ? 'Inflow' : g.name)}">${cats.map((c) =>
      `<option value="${c.id}" ${c.id === selected ? 'selected' : ''}>${esc(c.is_income ? 'Inflow: Ready to Assign' : c.name)}</option>`).join('')}</optgroup>`);
  }
  return opts.join('');
}

async function renderAccount(id) {
  await refreshCategories();
  const isUncat = id === 'uncategorized';
  reg.accountId = isUncat ? 'all' : id;
  reg.filter = state.pendingFilter || (isUncat ? { uncategorized: '1' } : {});
  state.pendingFilter = null;
  reg.editing = null;
  reg.q = '';
  await loadTransactions();
  drawAccount();
}

async function loadTransactions() {
  const p = new URLSearchParams();
  if (reg.accountId !== 'all') p.set('account_id', reg.accountId);
  for (const [k, v] of Object.entries(reg.filter)) p.set(k, v);
  if (reg.q) p.set('q', reg.q);
  reg.transactions = (await api('GET', `/api/transactions?${p}`)).transactions;
}

function drawAccount() {
  const all = reg.accountId === 'all';
  const acct = all ? null : state.accounts.find((a) => String(a.id) === String(reg.accountId));
  if (!all && !acct) { location.hash = '#/accounts'; return; }
  const list = all ? state.accounts : [acct];
  const working = list.reduce((s, a) => s + a.balance, 0);
  const cleared = list.reduce((s, a) => s + a.cleared_balance, 0);
  const filterLabel = reg.filter.uncategorized ? 'Showing transactions that need a category'
    : reg.filter.category_id ? `Showing ${esc(findCategory(reg.filter.category_id)?.name || 'category')} in ${monthLabel(reg.filter.month)}` : '';

  $('#main').innerHTML = `
    <div class="page-head">
      <div class="acct-head">
        ${menuButton}
        <div><h2>${all ? 'All Accounts' : esc(acct.name)}</h2>
          ${acct ? `<div class="small muted">${esc(acct.type)}${acct.on_budget ? '' : ' · tracking (off budget)'}${acct.linked ? ` · linked to ${esc(acct.institution || 'bank')}${acct.mask ? ` ••${esc(acct.mask)}` : ''}` : ''}${acct.closed ? ' · closed' : ''}</div>` : ''}</div>
        <div class="bal"><span class="v ${cleared < 0 ? 'neg-text' : ''}">${fmt(cleared)}</span><span class="l">Cleared</span></div>
        <div class="bal hide-sm"><span class="v">${fmt(working - cleared)}</span><span class="l">Uncleared</span></div>
        <div class="bal"><span class="v ${working < 0 ? 'neg-text' : ''}">${fmt(working)}</span><span class="l">Working balance</span></div>
      </div>
      <div class="toolbar">
        <button class="btn primary" data-action="add-tx" ${state.accounts.length ? '' : 'disabled'}>+ Add Transaction</button>
        <button class="btn" data-action="import" ${state.accounts.length ? '' : 'disabled'}>⇪ Import File</button>
        ${state.accounts.some((a) => a.linked) && (all || acct.linked) ? '<button class="btn" data-action="sync">⟳ Sync bank</button>' : ''}
        ${acct ? '<button class="btn ghost" data-action="edit-account">Account settings</button>' : ''}
        ${all && !state.accounts.length ? '<button class="btn" data-action="add-account">+ Add Account</button>' : ''}
      </div>
    </div>
    <div class="page">
      <div class="filter-row">
        <input type="text" id="tx-search" placeholder="Search payee or memo" value="${esc(reg.q)}">
        <label class="btn ghost"><input type="checkbox" data-action="filter-uncat" ${reg.filter.uncategorized ? 'checked' : ''}> Needs category only</label>
        ${filterLabel ? `<span class="muted">${filterLabel}</span> <button class="btn ghost small" data-action="clear-filter">Clear filter</button>` : ''}
      </div>
      <div class="card" style="overflow-x:auto">
        <table class="grid register">
          <thead><tr><th style="width:34px"></th><th style="width:120px">Date</th>${all ? '<th class="hide-sm">Account</th>' : ''}<th>Payee</th><th>Category</th><th class="hide-sm">Memo</th>
            <th class="num">Outflow</th><th class="num">Inflow</th><th style="width:90px"></th></tr></thead>
          <tbody id="tx-body">${registerRows(all)}</tbody>
        </table>
        ${reg.transactions.length || reg.editing === 'new' ? '' : `<div class="empty"><h3>No transactions${filterLabel || reg.q ? ' match' : ' yet'}</h3>
          ${state.accounts.length ? 'Add one by hand, import a CSV / OFX / QFX / QIF file from your bank, or link your bank to pull them in automatically.' : 'Add an account to get started.'}</div>`}
      </div>
    </div>
    <datalist id="payees"></datalist>`;
}

function findCategory(id) {
  for (const g of state.categories) for (const c of g.categories) if (c.id === Number(id)) return c;
  return null;
}

function registerRows(all) {
  const rows = [];
  if (reg.editing === 'new') rows.push(editRow(null, all));
  for (const t of reg.transactions) {
    if (reg.editing === t.id) { rows.push(editRow(t, all)); continue; }
    rows.push(`<tr data-tx="${t.id}">
      <td><button class="cleared ${t.cleared ? 'on' : ''}" data-action="toggle-cleared" title="${t.cleared ? 'Cleared' : 'Uncleared'}" aria-label="Cleared">c</button></td>
      <td style="white-space:nowrap">${shortDate(t.date)}</td>
      ${all ? `<td class="muted hide-sm">${esc(t.account_name)}</td>` : ''}
      <td class="payee" title="${esc(t.payee)}">${esc(t.payee) || '<span class="muted">—</span>'}${t.source === 'plaid' ? '<span class="badge">bank</span>' : t.source === 'import' ? '<span class="badge">file</span>' : ''}</td>
      <td>${t.on_budget ? `<select class="cat ${t.category_id ? '' : 'needs'}" data-action="set-cat" aria-label="Category">${categoryOptions(t.category_id)}</select>` : '<span class="muted small">Tracking account</span>'}</td>
      <td class="hide-sm muted">${esc(t.memo)}</td>
      <td class="num">${t.amount < 0 ? fmt(-t.amount) : ''}</td>
      <td class="num">${t.amount > 0 ? fmt(t.amount) : ''}</td>
      <td class="num"><button class="btn ghost small" data-action="edit-tx">Edit</button></td>
    </tr>`);
  }
  return rows.join('');
}

function editRow(t, all) {
  const acctId = t?.account_id ?? (reg.accountId !== 'all' ? Number(reg.accountId) : state.accounts.find((a) => !a.closed)?.id);
  return `<tr class="editing" data-tx="${t ? t.id : 'new'}">
    <td><input type="checkbox" name="cleared" ${t?.cleared ? 'checked' : ''} title="Cleared"></td>
    <td><input type="date" name="date" value="${t?.date || today()}" required></td>
    ${all ? `<td class="hide-sm"><select name="account">${state.accounts.filter((a) => !a.closed || a.id === acctId).map((a) => `<option value="${a.id}" ${a.id === acctId ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}</select></td>` : ''}
    <td><input type="text" name="payee" list="payees" value="${esc(t?.payee || '')}" placeholder="Payee" autocomplete="off"></td>
    <td><select name="category">${categoryOptions(t?.category_id ?? null, { placeholder: 'Choose category' })}</select></td>
    <td class="hide-sm"><input type="text" name="memo" value="${esc(t?.memo || '')}" placeholder="Memo"></td>
    <td class="num"><input type="text" name="outflow" inputmode="decimal" value="${t && t.amount < 0 ? fmtPlain(-t.amount) : ''}" placeholder="0.00" style="width:90px;text-align:right"></td>
    <td class="num"><input type="text" name="inflow" inputmode="decimal" value="${t && t.amount > 0 ? fmtPlain(t.amount) : ''}" placeholder="0.00" style="width:90px;text-align:right"></td>
    <td class="num" style="white-space:nowrap">
      <button class="btn primary small" data-action="save-tx">Save</button>
      <button class="btn ghost small" data-action="cancel-tx" aria-label="Cancel">✕</button>
      ${t ? '<button class="btn ghost small danger" data-action="delete-tx" aria-label="Delete">🗑</button>' : ''}
    </td></tr>`;
}

async function loadPayees() {
  const dl = $('#payees');
  if (!dl || dl.dataset.loaded) return;
  dl.dataset.loaded = '1';
  const { payees } = await api('GET', '/api/payees');
  dl.innerHTML = payees.map((p) => `<option value="${esc(p)}">`).join('');
}

function redrawRows() {
  $('#tx-body').innerHTML = registerRows(reg.accountId === 'all');
  const row = $('tr.editing');
  if (row) { loadPayees().catch(() => {}); $('input[name=payee]', row)?.focus(); }
}

async function saveTx(row) {
  const id = row.dataset.tx;
  const val = (n) => $(`[name=${n}]`, row)?.value ?? '';
  const out = parseMoney(val('outflow'));
  const inn = parseMoney(val('inflow'));
  if (out === null || inn === null) { toast('Amounts must be numbers', true); return; }
  const accountId = val('account') ? Number(val('account')) : Number(reg.accountId === 'all' ? reg.transactions.find((t) => t.id == id)?.account_id : reg.accountId);
  const body = {
    account_id: accountId,
    date: val('date'),
    payee: val('payee'),
    category_id: val('category') ? Number(val('category')) : null,
    memo: val('memo'),
    amount: Math.abs(inn) - Math.abs(out),
    cleared: $('[name=cleared]', row).checked,
  };
  if (id === 'new') await api('POST', '/api/transactions', body);
  else await api('PATCH', `/api/transactions/${id}`, body);
  reg.editing = null;
  await afterTxChange();
}

async function afterTxChange() {
  await Promise.all([loadTransactions(), refreshAccounts()]);
  drawAccount();
}

async function onAccountClick(e) {
  if (!location.hash.startsWith('#/accounts')) return;
  const el = e.target.closest('[data-action]');
  if (!el) return;
  const a = el.dataset.action;
  const row = e.target.closest('tr[data-tx]');
  const txId = row ? row.dataset.tx : null;
  try {
    if (a === 'add-tx') { reg.editing = 'new'; drawAccount(); redrawRows(); }
    else if (a === 'edit-tx') { reg.editing = Number(txId); redrawRows(); }
    else if (a === 'cancel-tx') { reg.editing = null; redrawRows(); }
    else if (a === 'save-tx') await saveTx(row);
    else if (a === 'delete-tx') {
      if (await confirmModal('Delete transaction?', 'This cannot be undone.')) { await api('DELETE', `/api/transactions/${txId}`); reg.editing = null; await afterTxChange(); }
    } else if (a === 'toggle-cleared') {
      const t = reg.transactions.find((x) => x.id == txId);
      await api('PATCH', `/api/transactions/${txId}`, { cleared: !t.cleared });
      await afterTxChange();
    } else if (a === 'import') openImport();
    else if (a === 'sync') await syncBanks();
    else if (a === 'edit-account') openAccountSettings();
    else if (a === 'clear-filter') { reg.filter = {}; await loadTransactions(); drawAccount(); }
    else if (a === 'add-account') openAddAccount();
  } catch (ex) { fail(ex); }
}

async function onAccountChange(e) {
  if (!location.hash.startsWith('#/accounts')) return;
  const a = e.target.dataset.action;
  try {
    if (a === 'set-cat') {
      const txId = e.target.closest('tr').dataset.tx;
      await api('PATCH', `/api/transactions/${txId}`, { category_id: e.target.value ? Number(e.target.value) : null });
      e.target.classList.toggle('needs', !e.target.value);
      const t = reg.transactions.find((x) => x.id == txId);
      t.category_id = e.target.value ? Number(e.target.value) : null;
      refreshAccounts();
      toast('Category saved');
    } else if (a === 'filter-uncat') {
      reg.filter = e.target.checked ? { uncategorized: '1' } : {};
      await loadTransactions(); drawAccount();
    } else if (e.target.name === 'payee' && e.target.closest('tr.editing')) {
      const row = e.target.closest('tr.editing');
      const sel = $('[name=category]', row);
      if (!sel.value && e.target.value) {
        const { category_id } = await api('GET', `/api/payee-category?payee=${encodeURIComponent(e.target.value)}`);
        if (category_id) sel.value = String(category_id);
      }
    }
  } catch (ex) { fail(ex); }
}

let searchTimer;
function onAccountInput(e) {
  if (e.target.id !== 'tx-search') return;
  clearTimeout(searchTimer);
  searchTimer = setTimeout(async () => {
    reg.q = e.target.value.trim();
    await loadTransactions();
    redrawRows();
  }, 250);
}

function onAccountKey(e) {
  const row = e.target.closest?.('tr.editing');
  if (!row) return;
  if (e.key === 'Enter') { e.preventDefault(); saveTx(row).catch(fail); }
  if (e.key === 'Escape') { e.stopPropagation(); reg.editing = null; redrawRows(); }
}

function openAccountSettings() {
  const acct = state.accounts.find((a) => String(a.id) === String(reg.accountId));
  const m = openModal(`<form>
    <header><h3>Account settings</h3></header>
    <div class="body">
      <label class="field"><span>Name</span><input type="text" name="name" value="${esc(acct.name)}" maxlength="80"></label>
      <label class="row"><input type="checkbox" name="closed" ${acct.closed ? 'checked' : ''}> Account is closed</label>
      ${acct.linked ? `<p class="small muted">Linked to ${esc(acct.institution || 'your bank')}. ${acct.last_synced_at ? `Last synced ${esc(acct.last_synced_at)} UTC.` : ''}</p>
        <button type="button" class="btn" data-x="relink">Fix bank connection</button>` : ''}
    </div>
    <footer><button type="button" class="btn danger" data-x="delete">Delete account</button><span class="spacer"></span>
      <button type="button" class="btn" data-x="cancel">Cancel</button><button class="btn primary">Save</button></footer></form>`);
  m.querySelector('[data-x=cancel]').onclick = closeModal;
  const relink = m.querySelector('[data-x=relink]');
  if (relink) relink.onclick = () => { closeModal(); linkBank(acct.id); };
  m.querySelector('[data-x=delete]').onclick = async () => {
    closeModal();
    if (await confirmModal('Delete account?', `Delete "${acct.name}" and all of its transactions? This cannot be undone.`)) {
      try { await api('DELETE', `/api/accounts/${acct.id}`); await refreshAccounts(); location.hash = '#/accounts'; } catch (ex) { fail(ex); }
    }
  };
  m.querySelector('form').onsubmit = async (e) => {
    e.preventDefault();
    try {
      await api('PATCH', `/api/accounts/${acct.id}`, { name: e.target.name.value, closed: e.target.closed.checked });
      closeModal(); await refreshAccounts(); drawAccount();
    } catch (ex) { fail(ex); }
  };
}

// ---------- add account ----------
function openAddAccount(welcome = false) {
  const plaidOn = state.config.plaid.enabled;
  const m = openModal(`
    <header><h3>${welcome ? 'Welcome! Add your first account' : 'Add account'}</h3></header>
    <div class="body choice">
      <button data-x="link" ${plaidOn ? '' : 'disabled style="opacity:.6;cursor:default"'}>
        <b>🏦 Link a bank account</b>
        <span class="muted small">${plaidOn ? 'Connect securely through Plaid. Transactions import automatically.' : (LOCAL ? 'Needs the server version of Allot (see README). In this browser-only version, import statement files from your bank instead.' : 'Not set up on this server yet. An admin needs to add Plaid API keys (see README).')}</span></button>
      <button data-x="manual"><b>✍️ Add an account manually</b>
        <span class="muted small">Enter the current balance, then import CSV, OFX, QFX or QIF files from your bank, or type transactions in.</span></button>
    </div>
    <footer><button class="btn" data-x="cancel">${welcome ? 'Skip for now' : 'Cancel'}</button></footer>`);
  m.addEventListener('click', (e) => {
    const x = e.target.closest('[data-x]')?.dataset.x;
    if (x === 'cancel') closeModal();
    if (x === 'link' && plaidOn) { closeModal(); linkBank(); }
    if (x === 'manual') openManualAccount();
  });
}

function openManualAccount() {
  const m = openModal(`<form>
    <header><h3>Add account</h3></header>
    <div class="body">
      <label class="field"><span>Account name</span><input type="text" name="name" placeholder="e.g. Everyday Checking" maxlength="80" required></label>
      <label class="field"><span>Type</span><select name="type">
        <option value="checking">Checking</option><option value="savings">Savings</option><option value="cash">Cash</option>
        <option value="credit">Credit card</option><option value="loan">Loan / mortgage (tracking)</option>
        <option value="investment">Investment (tracking)</option><option value="other">Other asset (tracking)</option></select></label>
      <label class="field"><span id="bal-label">Current balance</span><input type="text" name="balance" inputmode="decimal" placeholder="0.00"></label>
      <label class="field"><span>Balance as of</span><input type="date" name="date" value="${today()}"></label>
      <p class="small muted" id="type-hint"></p>
    </div>
    <footer><button type="button" class="btn" data-x="cancel">Cancel</button><button class="btn primary">Add account</button></footer></form>`);
  const f = m.querySelector('form');
  const hint = () => {
    const t = f.type.value;
    $('#bal-label').textContent = ['credit', 'loan'].includes(t) ? 'Amount owed' : 'Current balance';
    $('#type-hint').textContent = ['loan', 'investment', 'other'].includes(t)
      ? 'Tracking accounts count toward net worth but are not part of your budget.'
      : 'This account is on budget: its balance becomes money to assign.';
  };
  f.type.onchange = hint; hint();
  m.querySelector('[data-x=cancel]').onclick = closeModal;
  f.onsubmit = async (e) => {
    e.preventDefault();
    let bal = parseMoney(f.balance.value);
    if (bal === null) { toast('Balance must be a number', true); return; }
    if (['credit', 'loan'].includes(f.type.value)) bal = -Math.abs(bal);
    try {
      const { id } = await api('POST', '/api/accounts', {
        name: f.name.value, type: f.type.value, balance: bal, date: f.date.value,
        on_budget: !['loan', 'investment', 'other'].includes(f.type.value),
      });
      closeModal();
      await refreshAccounts();
      location.hash = `#/accounts/${id}`;
      toast('Account added. Import a statement file or add transactions.');
    } catch (ex) { fail(ex); }
  };
}

// ---------- Plaid ----------
function loadPlaidScript() {
  if (window.Plaid) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://cdn.plaid.com/link/v2/stable/link-initialize.js';
    s.onload = resolve;
    s.onerror = () => reject(new Error('Could not load Plaid Link'));
    document.head.appendChild(s);
  });
}

async function linkBank(relinkAccountId) {
  try {
    await loadPlaidScript();
    const { link_token } = await api('POST', '/api/plaid/link-token', relinkAccountId ? { account_id: relinkAccountId } : {});
    const handler = window.Plaid.create({
      token: link_token,
      onSuccess: async (public_token, metadata) => {
        if (relinkAccountId) { toast('Bank connection fixed'); await syncBanks(); return; }
        toast('Linking accounts and importing transactions…');
        try {
          const r = await api('POST', '/api/plaid/exchange', {
            public_token,
            institution_name: metadata.institution?.name,
            account_ids: (metadata.accounts || []).map((a) => a.id),
          });
          await refreshAccounts();
          toast(`Linked! Imported ${r.added} transaction${r.added === 1 ? '' : 's'}.`);
          location.hash = '#/accounts';
          route();
        } catch (ex) { fail(ex); }
      },
      onExit: (err) => { if (err) toast(err.display_message || err.error_message || 'Bank linking was cancelled', true); },
    });
    handler.open();
  } catch (ex) { fail(ex); }
}

async function syncBanks() {
  toast('Syncing with your bank…');
  const r = await api('POST', '/api/plaid/sync', {});
  await refreshAccounts();
  if (location.hash.startsWith('#/accounts')) { await loadTransactions(); drawAccount(); }
  if (r.errors.length) toast(r.errors.join(' · '), true);
  else toast(`Synced: ${r.added} new, ${r.modified} updated, ${r.removed} removed`);
}

// ---------- file import ----------
function openImport() {
  const open = state.accounts.filter((a) => !a.closed);
  const preselect = reg.accountId !== 'all' ? Number(reg.accountId) : open[0]?.id;
  const m = openModal(`
    <header><h3>Import transactions</h3></header>
    <div class="body">
      <label class="field"><span>Into account</span><select name="account">${open.map((a) => `<option value="${a.id}" ${a.id === preselect ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}</select></label>
      <label class="dropzone" id="drop">
        <input type="file" id="file" accept=".csv,.txt,.ofx,.qfx,.qif,text/csv" hidden>
        <div><b>Choose a file</b> or drop it here</div>
        <div class="small">CSV, OFX, QFX or QIF, downloaded from your bank's website</div>
      </label>
      <div id="import-step"></div>
    </div>
    <footer><button class="btn" data-x="cancel">Cancel</button><button class="btn primary" data-x="go" disabled>Import</button></footer>`, { wide: true });
  const ctx = { file: null, content: '', preview: null };
  const drop = $('#drop', m);
  m.querySelector('[data-x=cancel]').onclick = closeModal;
  drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); if (e.dataTransfer.files[0]) pick(e.dataTransfer.files[0]); });
  $('#file', m).onchange = (e) => e.target.files[0] && pick(e.target.files[0]);

  async function pick(file) {
    if (file.size > 10 * 1024 * 1024) { toast('That file is too large (10 MB max)', true); return; }
    ctx.file = file;
    ctx.content = await file.text();
    drop.querySelector('b').textContent = file.name;
    try {
      ctx.preview = await api('POST', `/api/accounts/${m.querySelector('[name=account]').value}/import/preview`, { filename: file.name, content: ctx.content });
      drawStep();
    } catch (ex) { fail(ex); }
  }

  function colSelect(name, label, val, optional = true) {
    return `<label class="field"><span>${label}</span><select data-map="${name}">
      ${optional ? '<option value="-1">— none —</option>' : ''}
      ${ctx.preview.headers.map((h, i) => `<option value="${i}" ${i === val ? 'selected' : ''}>${esc(h || `Column ${i + 1}`)}</option>`).join('')}</select></label>`;
  }

  function drawStep() {
    const p = ctx.preview;
    const step = $('#import-step', m);
    const go = m.querySelector('[data-x=go]');
    if (p.format !== 'csv') {
      step.innerHTML = `<p><b>${p.totalRows}</b> transactions found in this ${p.format.toUpperCase()} file.</p>
        ${p.sampleTransactions.length ? `<div class="preview-table"><table><tr><th>Date</th><th>Payee</th><th>Amount</th></tr>
        ${p.sampleTransactions.map((t) => `<tr><td>${t.date}</td><td>${esc(t.payee)}</td><td class="num">${fmt(t.amount)}</td></tr>`).join('')}</table></div>` : ''}`;
      go.disabled = !p.totalRows;
      return;
    }
    const mp = p.mapping;
    step.innerHTML = `
      <p class="small muted">${p.totalRows} rows found. Check which columns hold what. Already-imported transactions are skipped automatically.</p>
      <div class="map-grid">
        ${colSelect('date', 'Date', mp.date, false)}
        ${colSelect('payee', 'Payee / description', mp.payee)}
        ${colSelect('memo', 'Memo', mp.memo)}
        ${colSelect('amount', 'Amount (one column)', mp.amount)}
        ${colSelect('outflow', 'Or: Outflow / debit', mp.outflow)}
        ${colSelect('inflow', 'Or: Inflow / credit', mp.inflow)}
        <label class="field"><span>Date format</span><select data-map="dateOrder">
          <option value="auto">Detect automatically</option><option value="MDY">Month/Day/Year</option><option value="DMY">Day/Month/Year</option><option value="YMD">Year-Month-Day</option></select></label>
        <label class="field"><span>Amount sign</span><select data-map="flipSign">
          <option value="false">Negative = money out</option><option value="true">Positive = money out (flip)</option></select></label>
      </div>
      <div class="preview-table"><table><tr>${p.headers.map((h) => `<th>${esc(h)}</th>`).join('')}</tr>
        ${p.sample.map((r) => `<tr>${p.headers.map((_, i) => `<td>${esc(r[i] ?? '')}</td>`).join('')}</tr>`).join('')}</table></div>`;
    go.disabled = false;
  }

  m.querySelector('[data-x=go]').onclick = async () => {
    const go = m.querySelector('[data-x=go]');
    let mapping;
    if (ctx.preview.format === 'csv') {
      mapping = {};
      for (const s of $$('[data-map]', m)) {
        const k = s.dataset.map;
        mapping[k] = k === 'dateOrder' ? s.value : k === 'flipSign' ? s.value === 'true' : Number(s.value);
      }
      if (mapping.amount >= 0) { mapping.outflow = -1; mapping.inflow = -1; }
    }
    go.disabled = true;
    const accountId = m.querySelector('[name=account]').value;
    try {
      const r = await api('POST', `/api/accounts/${accountId}/import`, { filename: ctx.file.name, content: ctx.content, mapping });
      closeModal();
      const parts = [`Imported ${r.imported} transaction${r.imported === 1 ? '' : 's'}`];
      if (r.duplicates) parts.push(`${r.duplicates} already existed`);
      if (r.skippedLines.length) parts.push(`${r.skippedLines.length} rows couldn't be read`);
      toast(parts.join(' · '), r.imported === 0 && r.skippedLines.length > 0);
      await refreshAccounts();
      if (location.hash !== `#/accounts/${accountId}` && reg.accountId !== 'all') location.hash = `#/accounts/${accountId}`;
      else { await loadTransactions(); drawAccount(); }
    } catch (ex) { go.disabled = false; fail(ex); }
  };
}

// ======================================================================
// REPORTS
// ======================================================================
let reportRange = 6;

async function renderReports() {
  const to = state.config.currentMonth;
  const from = reportRange === 'ytd' ? `${to.slice(0, 4)}-01` : shiftMonth(to, -(reportRange - 1));
  const r = await api('GET', `/api/reports?from=${from}&to=${to}`);
  const income = r.byMonth.reduce((s, m) => s + m.income, 0);
  const spending = r.byMonth.reduce((s, m) => s + m.spending, 0);
  const totalCat = r.byCategory.reduce((s, c) => s + c.spent, 0);
  const maxCat = Math.max(1, ...r.byCategory.map((c) => c.spent));
  const topCats = r.byCategory.slice(0, 12);
  const other = r.byCategory.slice(12).reduce((s, c) => s + c.spent, 0);
  if (other > 0) topCats.push({ name: 'All other categories', group_name: '', spent: other });

  $('#main').innerHTML = `
    <div class="page-head"><div class="row wrap">${menuButton}<h2 style="margin:0;font-size:20px">Reports</h2><span class="spacer"></span>
      <select id="range" style="width:auto">
        ${[[3, 'Last 3 months'], [6, 'Last 6 months'], [12, 'Last 12 months'], ['ytd', 'This year']].map(([v, l]) => `<option value="${v}" ${v === reportRange ? 'selected' : ''}>${l}</option>`).join('')}
      </select></div></div>
    <div class="page">
      <div class="stat-row">
        <div class="card stat"><div class="l">Income</div><div class="v">${fmt(income)}</div></div>
        <div class="card stat"><div class="l">Spending</div><div class="v">${fmt(spending)}</div></div>
        <div class="card stat"><div class="l">Net (income − spending)</div><div class="v ${income - spending < 0 ? 'neg-text' : ''}">${fmt(income - spending)}</div></div>
        <div class="card stat"><div class="l">Net worth (all accounts)</div><div class="v ${r.netWorth < 0 ? 'neg-text' : ''}">${fmt(r.netWorth)}</div></div>
      </div>
      <div class="report-grid">
        <div class="card">
          <h3>Income vs. spending by month</h3>
          <div class="legend"><span><i style="background:var(--series-1)"></i>Income</span><span><i style="background:var(--series-2)"></i>Spending</span></div>
          <div class="chart-wrap" id="ivs"></div>
          <details class="table-view"><summary>Show as table</summary>
            <table class="grid"><tr><th>Month</th><th class="num">Income</th><th class="num">Spending</th><th class="num">Net</th></tr>
            ${r.byMonth.map((m) => `<tr><td>${monthLabel(m.month, { month: 'short', year: 'numeric' })}</td><td class="num">${fmt(m.income)}</td><td class="num">${fmt(m.spending)}</td><td class="num">${fmt(m.income - m.spending)}</td></tr>`).join('')}</table>
          </details>
        </div>
        <div class="card">
          <h3>Spending by category</h3>
          <p class="small muted" style="margin:2px 0 12px">${monthLabel(from, { month: 'short', year: 'numeric' })} – ${monthLabel(to, { month: 'short', year: 'numeric' })} · ${fmt(totalCat)} total</p>
          <div class="chart-wrap" id="bycat">
          ${topCats.length ? topCats.map((c) => `
            <div class="hbar" data-tip="${esc(c.name)}${c.group_name ? ` (${esc(c.group_name)})` : ''}: ${fmt(c.spent)} · ${Math.round((c.spent / totalCat) * 100)}% of spending">
              <span class="lbl" title="${esc(c.name)}">${esc(c.name)}</span>
              <div class="track"><div class="fill" style="width:${(c.spent / maxCat) * 100}%"></div></div>
              <span class="num">${fmt(c.spent)}</span></div>`).join('') : '<div class="empty">No categorized spending in this period.</div>'}
          </div>
        </div>
      </div>
    </div>`;
  $('#range').onchange = (e) => { reportRange = e.target.value === 'ytd' ? 'ytd' : Number(e.target.value); renderReports().catch(fail); };
  drawIncomeChart($('#ivs'), r.byMonth);
  attachTips($('#bycat'));
}

function niceStep(v) {
  if (v <= 0) return 1;
  const p = Math.pow(10, Math.floor(Math.log10(v)));
  for (const s of [1, 2, 5, 10]) if (s * p >= v) return s * p;
  return 10 * p;
}

function drawIncomeChart(el, data) {
  const W = 520, H = 240, L = 56, R = 8, T = 10, B = 26;
  const top = Math.max(...data.map((d) => Math.max(d.income, d.spending)), 0) / 100;
  const step = niceStep(top / 4) * 100;
  const max = step * Math.max(1, Math.ceil((top * 100) / step));
  const pw = W - L - R, ph = H - T - B;
  const slot = pw / data.length;
  const bw = Math.min(26, (slot - 10) / 2);
  const y = (v) => T + ph - (v / max) * ph;
  const ticks = Array.from({ length: Math.round(max / step) + 1 }, (_, i) => i * step);
  const compact = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD', notation: 'compact', maximumFractionDigits: 1 });
  // Bars: 4px rounded data-end anchored to the baseline, 2px gap between the pair.
  const bar = (x, v, color) => {
    const h = Math.max(0, (v / max) * ph);
    if (h <= 0) return '';
    const r = Math.min(4, h, bw / 2);
    const top = T + ph - h, bottom = T + ph;
    return `<path d="M${x},${bottom} V${top + r} Q${x},${top} ${x + r},${top} H${x + bw - r} Q${x + bw},${top} ${x + bw},${top + r} V${bottom} Z" fill="${color}"/>`;
  };
  el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Income and spending by month">
    ${ticks.map((t) => `<line class="gridline" x1="${L}" x2="${W - R}" y1="${y(t)}" y2="${y(t)}"/><text class="axis" x="${L - 6}" y="${y(t) + 4}" text-anchor="end">${compact.format(t / 100)}</text>`).join('')}
    ${data.map((d, i) => {
      const cx = L + slot * i + slot / 2;
      return `<g class="slot" data-tip="${esc(monthLabel(d.month, { month: 'long', year: 'numeric' }))}|Income ${fmt(d.income)}|Spending ${fmt(d.spending)}|Net ${fmt(d.income - d.spending)}">
        <rect x="${L + slot * i}" y="${T}" width="${slot}" height="${ph}" fill="transparent"/>
        ${bar(cx - bw - 1, d.income, 'var(--series-1)')}${bar(cx + 1, d.spending, 'var(--series-2)')}
        <text class="axis" x="${cx}" y="${H - 8}" text-anchor="middle">${monthLabel(d.month, { month: 'short' })}</text></g>`;
    }).join('')}
  </svg>`;
  attachTips(el);
}

function attachTips(el) {
  let tip;
  el.addEventListener('mousemove', (e) => {
    const t = e.target.closest('[data-tip]');
    if (!t) { tip?.remove(); tip = null; return; }
    if (!tip) { tip = document.createElement('div'); tip.className = 'tip'; el.appendChild(tip); }
    tip.innerHTML = t.dataset.tip.split('|').map((s, i) => (i === 0 ? `<b>${s}</b>` : s)).join('<br>');
    const box = el.getBoundingClientRect();
    let x = e.clientX - box.left + 12;
    if (x + tip.offsetWidth > box.width) x = e.clientX - box.left - tip.offsetWidth - 12;
    tip.style.left = `${x}px`;
    tip.style.top = `${e.clientY - box.top + 12}px`;
  });
  el.addEventListener('mouseleave', () => { tip?.remove(); tip = null; });
}

// ---------- backups (browser-only version) ----------
function downloadBackup() {
  const blob = new Blob([window.allotLocal.exportBytes()], { type: 'application/x-sqlite3' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `allot-backup-${today()}.db`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function restoreBackup() {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.db,.sqlite,application/x-sqlite3';
  input.onchange = async () => {
    const file = input.files[0];
    if (!file) return;
    if (!(await confirmModal('Restore backup?', 'This replaces everything stored in this browser with the backup file. You will need to log in again.', 'Restore'))) return;
    try {
      await window.allotLocal.importBytes(new Uint8Array(await file.arrayBuffer()));
      state.user = null;
      renderAuth('login');
      toast('Backup restored. Log in with the account from the backup.');
    } catch (e) { fail(new Error('That file is not an Allot backup.')); }
  };
  input.click();
}

// ======================================================================
// BOOT
// ======================================================================
async function boot() {
  renderShell();
  const main = $('#main');
  main.addEventListener('click', onBudgetClick);
  main.addEventListener('change', onBudgetChange);
  main.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.dataset.assign) e.target.blur(); });
  main.addEventListener('focusin', (e) => { if (e.target.dataset.assign) e.target.select(); });
  main.addEventListener('click', onAccountClick);
  main.addEventListener('change', onAccountChange);
  main.addEventListener('input', onAccountInput);
  main.addEventListener('keydown', onAccountKey);
  await Promise.all([refreshAccounts(), refreshCategories()]);
  await route();
}

(async function start() {
  try {
    state.config = await api('GET', '/api/config');
    const { user } = await api('GET', '/api/me');
    if (user) {
      state.user = user;
      await boot();
    } else renderAuth('login');
  } catch (e) {
    $('#app').innerHTML = `<div class="empty"><h3>Couldn't reach the server</h3>${esc(e.message)}</div>`;
  }
})();

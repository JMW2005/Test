import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, tx, seedUser, incomeCategoryId } from './lib/db.js';
import * as auth from './lib/auth.js';
import { budgetForMonth, monthRe, currentMonth, monthsBetween } from './lib/budget.js';
import * as imp from './lib/importers.js';
import * as plaid from './lib/plaid.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(__dirname, 'public');

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const bad = (msg) => { throw new HttpError(400, msg); };
const notFound = () => { throw new HttpError(404, 'Not found'); };

// ---------- validation helpers ----------
const str = (v, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const int = (v) => (Number.isSafeInteger(v) ? v : bad('Expected an integer amount in cents'));
const dateRe = /^\d{4}-\d{2}-\d{2}$/;
const ACCOUNT_TYPES = ['checking', 'savings', 'cash', 'credit', 'loan', 'investment', 'other'];

export function createApp({ dbFile, dataDir }) {
  const db = openDb(dbFile);
  auth.initSecret(dataDir);

  const routes = [];
  const route = (method, pattern, handler, { open = false } = {}) => {
    const keys = [];
    const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => (keys.push(k), '([^/]+)')) + '$');
    routes.push({ method, re, keys, handler, open });
  };

  // ---------- ownership helpers ----------
  const own = (table, id, userId) => {
    const row = db.prepare(`SELECT * FROM ${table} WHERE id = ? AND user_id = ?`).get(Number(id), userId);
    return row || notFound();
  };
  const ownCategory = (id, userId) => (id == null ? null : own('categories', id, userId).id);

  const lastCategoryForPayee = db.prepare(`
    SELECT category_id FROM transactions
    WHERE user_id = ? AND payee = ? COLLATE NOCASE AND category_id IS NOT NULL
    ORDER BY date DESC, id DESC LIMIT 1`);
  const guessCategory = (userId, payee) => (payee ? lastCategoryForPayee.get(userId, payee)?.category_id ?? null : null);

  // ---------- auth ----------
  route('POST', '/api/auth/register', ({ body, res }) => {
    const email = str(body.email, 254).toLowerCase();
    const password = typeof body.password === 'string' ? body.password : '';
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) bad('Enter a valid email address.');
    if (password.length < 8) bad('Password must be at least 8 characters.');
    if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) throw new HttpError(409, 'An account with that email already exists.');
    const userId = tx(db, () => {
      const id = Number(db.prepare('INSERT INTO users (email, password_hash) VALUES (?, ?)').run(email, auth.hashPassword(password)).lastInsertRowid);
      seedUser(db, id);
      return id;
    });
    setSession(res, auth.createSession(db, userId));
    return { user: { id: userId, email } };
  }, { open: true });

  route('POST', '/api/auth/login', ({ body, res, req }) => {
    const email = str(body.email, 254).toLowerCase();
    const key = `${req.socket.remoteAddress}|${email}`;
    if (auth.throttled(key)) throw new HttpError(429, 'Too many attempts. Try again in a few minutes.');
    const user = db.prepare('SELECT id, email, password_hash FROM users WHERE email = ?').get(email);
    if (!user || !auth.verifyPassword(String(body.password || ''), user.password_hash)) {
      auth.recordFailure(key);
      throw new HttpError(401, 'Incorrect email or password.');
    }
    auth.clearFailures(key);
    setSession(res, auth.createSession(db, user.id));
    return { user: { id: user.id, email: user.email } };
  }, { open: true });

  route('POST', '/api/auth/logout', ({ req, res }) => {
    auth.destroySession(db, cookies(req).sid);
    res.setHeader('Set-Cookie', cookie('sid', '', 0));
    return { ok: true };
  }, { open: true });

  route('GET', '/api/me', ({ user }) => ({ user: user || null }), { open: true });

  route('GET', '/api/config', () => {
    const cfg = plaid.plaidConfig();
    return { plaid: cfg ? { enabled: true, env: cfg.env } : { enabled: false }, currentMonth: currentMonth() };
  }, { open: true });

  // ---------- budget ----------
  route('GET', '/api/budget/:month', ({ user, params }) => {
    if (!monthRe.test(params.month)) bad('Bad month');
    return budgetForMonth(db, user.id, params.month);
  });

  route('PUT', '/api/budget/:month/assign', ({ user, params, body }) => {
    if (!monthRe.test(params.month)) bad('Bad month');
    const cat = own('categories', body.category_id, user.id);
    if (cat.is_income) bad('Cannot assign to Ready to Assign');
    db.prepare(`INSERT INTO assignments (user_id, category_id, month, amount) VALUES (?, ?, ?, ?)
      ON CONFLICT (category_id, month) DO UPDATE SET amount = excluded.amount`).run(user.id, cat.id, params.month, int(body.amount));
    return budgetForMonth(db, user.id, params.month);
  });

  // Assign enough to every category with a target so this month's assigned meets the target.
  route('POST', '/api/budget/:month/fund-targets', ({ user, params }) => {
    if (!monthRe.test(params.month)) bad('Bad month');
    const b = budgetForMonth(db, user.id, params.month);
    let rta = b.readyToAssign;
    const up = db.prepare(`INSERT INTO assignments (user_id, category_id, month, amount) VALUES (?, ?, ?, ?)
      ON CONFLICT (category_id, month) DO UPDATE SET amount = excluded.amount`);
    tx(db, () => {
      for (const g of b.groups) for (const c of g.categories) {
        if (c.underfunded > 0 && rta > 0) {
          const add = Math.min(c.underfunded, rta);
          up.run(user.id, c.id, params.month, c.assigned + add);
          rta -= add;
        }
      }
    });
    return budgetForMonth(db, user.id, params.month);
  });

  // Copy last month's assigned amounts into this month (only for categories with nothing assigned yet).
  route('POST', '/api/budget/:month/copy-last', ({ user, params }) => {
    if (!monthRe.test(params.month)) bad('Bad month');
    const [y, m] = params.month.split('-').map(Number);
    const prev = m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
    db.prepare(`INSERT INTO assignments (user_id, category_id, month, amount)
      SELECT user_id, category_id, ?, amount FROM assignments WHERE user_id = ? AND month = ? AND amount <> 0
      ON CONFLICT (category_id, month) DO UPDATE SET amount = excluded.amount WHERE assignments.amount = 0`).run(params.month, user.id, prev);
    return budgetForMonth(db, user.id, params.month);
  });

  // ---------- categories ----------
  route('GET', '/api/categories', ({ user }) => {
    const groups = db.prepare('SELECT id, name, is_internal FROM category_groups WHERE user_id = ? ORDER BY sort, id').all(user.id);
    const cats = db.prepare('SELECT id, group_id, name, hidden, is_income FROM categories WHERE user_id = ? ORDER BY sort, id').all(user.id);
    return { groups: groups.map((g) => ({ ...g, categories: cats.filter((c) => c.group_id === g.id) })) };
  });

  route('POST', '/api/category-groups', ({ user, body }) => {
    const name = str(body.name, 80) || bad('Name required');
    const sort = db.prepare('SELECT COALESCE(MAX(sort), 0) + 1 AS s FROM category_groups WHERE user_id = ?').get(user.id).s;
    const r = db.prepare('INSERT INTO category_groups (user_id, name, sort) VALUES (?, ?, ?)').run(user.id, name, sort);
    return { id: Number(r.lastInsertRowid) };
  });

  route('PATCH', '/api/category-groups/:id', ({ user, params, body }) => {
    const g = own('category_groups', params.id, user.id);
    if (g.is_internal) bad('This group cannot be changed');
    const name = str(body.name, 80) || g.name;
    db.prepare('UPDATE category_groups SET name = ? WHERE id = ?').run(name, g.id);
    return { ok: true };
  });

  route('DELETE', '/api/category-groups/:id', ({ user, params }) => {
    const g = own('category_groups', params.id, user.id);
    if (g.is_internal) bad('This group cannot be deleted');
    db.prepare('DELETE FROM category_groups WHERE id = ?').run(g.id);
    return { ok: true };
  });

  route('POST', '/api/categories', ({ user, body }) => {
    const g = own('category_groups', body.group_id, user.id);
    if (g.is_internal) bad('Choose a different group');
    const name = str(body.name, 80) || bad('Name required');
    const sort = db.prepare('SELECT COALESCE(MAX(sort), 0) + 1 AS s FROM categories WHERE group_id = ?').get(g.id).s;
    const r = db.prepare('INSERT INTO categories (user_id, group_id, name, sort) VALUES (?, ?, ?, ?)').run(user.id, g.id, name, sort);
    return { id: Number(r.lastInsertRowid) };
  });

  route('PATCH', '/api/categories/:id', ({ user, params, body }) => {
    const c = own('categories', params.id, user.id);
    if (c.is_income) bad('This category cannot be changed');
    const name = body.name !== undefined ? str(body.name, 80) || c.name : c.name;
    const target = body.target_amount === undefined ? c.target_amount
      : body.target_amount === null ? null : Math.max(0, int(body.target_amount));
    const hidden = body.hidden === undefined ? c.hidden : body.hidden ? 1 : 0;
    let groupId = c.group_id;
    if (body.group_id !== undefined) {
      const g = own('category_groups', body.group_id, user.id);
      if (g.is_internal) bad('Choose a different group');
      groupId = g.id;
    }
    db.prepare('UPDATE categories SET name = ?, target_amount = ?, hidden = ?, group_id = ? WHERE id = ?').run(name, target, hidden, groupId, c.id);
    return { ok: true };
  });

  route('DELETE', '/api/categories/:id', ({ user, params }) => {
    const c = own('categories', params.id, user.id);
    if (c.is_income) bad('This category cannot be deleted');
    db.prepare('DELETE FROM categories WHERE id = ?').run(c.id);
    return { ok: true };
  });

  // ---------- accounts ----------
  const accountList = (userId) => db.prepare(`
    SELECT a.id, a.name, a.type, a.on_budget, a.closed, a.institution, a.mask, a.plaid_item_id,
      p.last_synced_at,
      COALESCE(SUM(t.amount), 0) AS balance,
      COALESCE(SUM(CASE WHEN t.cleared = 1 THEN t.amount END), 0) AS cleared_balance,
      COUNT(CASE WHEN t.category_id IS NULL AND a.on_budget = 1 THEN 1 END) AS uncategorized
    FROM accounts a
    LEFT JOIN transactions t ON t.account_id = a.id
    LEFT JOIN plaid_items p ON p.id = a.plaid_item_id
    WHERE a.user_id = ? GROUP BY a.id ORDER BY a.closed, a.on_budget DESC, a.sort, a.id`).all(userId)
    .map((a) => ({ ...a, on_budget: !!a.on_budget, closed: !!a.closed, linked: !!a.plaid_item_id }));

  route('GET', '/api/accounts', ({ user }) => ({ accounts: accountList(user.id) }));

  route('POST', '/api/accounts', ({ user, body }) => {
    const name = str(body.name, 80) || bad('Account name required');
    const type = ACCOUNT_TYPES.includes(body.type) ? body.type : 'checking';
    const onBudget = body.on_budget === false ? 0 : 1;
    const balance = body.balance == null ? 0 : int(body.balance);
    const date = dateRe.test(body.date || '') ? body.date : new Date().toISOString().slice(0, 10);
    const id = tx(db, () => {
      const id = Number(db.prepare('INSERT INTO accounts (user_id, name, type, on_budget) VALUES (?, ?, ?, ?)').run(user.id, name, type, onBudget).lastInsertRowid);
      if (balance !== 0) {
        db.prepare(`INSERT INTO transactions (user_id, account_id, date, payee, category_id, amount, cleared, source)
          VALUES (?, ?, ?, 'Starting Balance', ?, ?, 1, 'manual')`).run(user.id, id, date, onBudget ? incomeCategoryId(db, user.id) : null, balance);
      }
      return id;
    });
    return { id };
  });

  route('PATCH', '/api/accounts/:id', ({ user, params, body }) => {
    const a = own('accounts', params.id, user.id);
    const name = body.name !== undefined ? str(body.name, 80) || a.name : a.name;
    const closed = body.closed === undefined ? a.closed : body.closed ? 1 : 0;
    db.prepare('UPDATE accounts SET name = ?, closed = ? WHERE id = ?').run(name, closed, a.id);
    return { ok: true };
  });

  route('DELETE', '/api/accounts/:id', async ({ user, params }) => {
    const a = own('accounts', params.id, user.id);
    db.prepare('DELETE FROM accounts WHERE id = ?').run(a.id);
    if (a.plaid_item_id) {
      const left = db.prepare('SELECT COUNT(*) AS n FROM accounts WHERE plaid_item_id = ?').get(a.plaid_item_id).n;
      if (!left) {
        const item = db.prepare('SELECT * FROM plaid_items WHERE id = ?').get(a.plaid_item_id);
        try { await plaid.removeItem(auth.decrypt(item.access_token_enc)); } catch { /* best effort */ }
        db.prepare('DELETE FROM plaid_items WHERE id = ?').run(item.id);
      }
    }
    return { ok: true };
  });

  // ---------- transactions ----------
  route('GET', '/api/transactions', ({ user, query }) => {
    const where = ['t.user_id = ?'];
    const args = [user.id];
    if (query.account_id) { where.push('t.account_id = ?'); args.push(own('accounts', query.account_id, user.id).id); }
    if (query.category_id) { where.push('t.category_id = ?'); args.push(Number(query.category_id)); }
    if (query.uncategorized === '1') where.push('t.category_id IS NULL AND a.on_budget = 1');
    if (query.month && monthRe.test(query.month)) { where.push('substr(t.date, 1, 7) = ?'); args.push(query.month); }
    if (query.q) { where.push("(t.payee LIKE ? ESCAPE '\\' OR t.memo LIKE ? ESCAPE '\\')"); const q = `%${String(query.q).replace(/[\\%_]/g, '\\$&')}%`; args.push(q, q); }
    const limit = Math.min(Number(query.limit) || 500, 5000);
    const rows = db.prepare(`
      SELECT t.id, t.account_id, a.name AS account_name, a.on_budget, t.date, t.payee, t.category_id, c.name AS category_name,
        t.memo, t.amount, t.cleared, t.source
      FROM transactions t JOIN accounts a ON a.id = t.account_id LEFT JOIN categories c ON c.id = t.category_id
      WHERE ${where.join(' AND ')} ORDER BY t.date DESC, t.id DESC LIMIT ${limit}`).all(...args);
    return { transactions: rows.map((r) => ({ ...r, cleared: !!r.cleared, on_budget: !!r.on_budget })) };
  });

  route('GET', '/api/payees', ({ user }) => ({
    payees: db.prepare(`SELECT payee FROM transactions WHERE user_id = ? AND payee <> '' GROUP BY payee COLLATE NOCASE ORDER BY COUNT(*) DESC LIMIT 500`).all(user.id).map((r) => r.payee),
  }));

  route('GET', '/api/payee-category', ({ user, query }) => ({ category_id: guessCategory(user.id, str(query.payee)) }));

  route('POST', '/api/transactions', ({ user, body }) => {
    const a = own('accounts', body.account_id, user.id);
    if (!dateRe.test(body.date || '')) bad('Date required (YYYY-MM-DD)');
    const payee = str(body.payee);
    const categoryId = a.on_budget ? ownCategory(body.category_id ?? null, user.id) : null;
    const r = db.prepare(`INSERT INTO transactions (user_id, account_id, date, payee, category_id, memo, amount, cleared, source)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'manual')`).run(user.id, a.id, body.date, payee, categoryId, str(body.memo, 500), int(body.amount), body.cleared ? 1 : 0);
    return { id: Number(r.lastInsertRowid) };
  });

  route('PATCH', '/api/transactions/:id', ({ user, params, body }) => {
    const t = own('transactions', params.id, user.id);
    const accountId = body.account_id !== undefined ? own('accounts', body.account_id, user.id).id : t.account_id;
    const date = body.date !== undefined ? (dateRe.test(body.date) ? body.date : bad('Bad date')) : t.date;
    const payee = body.payee !== undefined ? str(body.payee) : t.payee;
    const memo = body.memo !== undefined ? str(body.memo, 500) : t.memo;
    const amount = body.amount !== undefined ? int(body.amount) : t.amount;
    const cleared = body.cleared !== undefined ? (body.cleared ? 1 : 0) : t.cleared;
    const categoryId = body.category_id !== undefined ? ownCategory(body.category_id, user.id) : t.category_id;
    db.prepare('UPDATE transactions SET account_id = ?, date = ?, payee = ?, memo = ?, amount = ?, cleared = ?, category_id = ? WHERE id = ?')
      .run(accountId, date, payee, memo, amount, cleared, categoryId, t.id);
    return { ok: true };
  });

  route('DELETE', '/api/transactions/:id', ({ user, params }) => {
    const t = own('transactions', params.id, user.id);
    db.prepare('DELETE FROM transactions WHERE id = ?').run(t.id);
    return { ok: true };
  });

  // ---------- file import ----------
  route('POST', '/api/accounts/:id/import/preview', ({ user, params, body }) => {
    own('accounts', params.id, user.id);
    const content = typeof body.content === 'string' ? body.content : bad('File content missing');
    const format = imp.detectFormat(body.filename, content);
    if (format === 'csv') return { format, ...imp.csvPreview(content) };
    const parsed = format === 'ofx' ? imp.parseOfx(content) : imp.parseQif(content);
    return { format, totalRows: parsed.transactions.length, sampleTransactions: parsed.transactions.slice(0, 5) };
  });

  route('POST', '/api/accounts/:id/import', ({ user, params, body }) => {
    const a = own('accounts', params.id, user.id);
    const content = typeof body.content === 'string' ? body.content : bad('File content missing');
    const format = imp.detectFormat(body.filename, content);
    let parsed;
    if (format === 'csv') {
      const m = body.mapping || bad('Column mapping required');
      if (!(m.date >= 0)) bad('Choose the date column');
      if (!(m.amount >= 0) && !(m.outflow >= 0) && !(m.inflow >= 0)) bad('Choose an amount column, or outflow/inflow columns');
      parsed = imp.parseCsv(content, m);
    } else if (format === 'ofx') parsed = imp.parseOfx(content);
    else parsed = imp.parseQif(content, body.mapping?.dateOrder);

    const list = imp.assignImportIds(parsed.transactions, format);
    const ins = db.prepare(`INSERT OR IGNORE INTO transactions (user_id, account_id, date, payee, category_id, memo, amount, cleared, import_id, source)
      VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, 'import')`);
    let imported = 0;
    tx(db, () => {
      for (const t of list) {
        const cat = a.on_budget ? guessCategory(user.id, t.payee) : null;
        imported += Number(ins.run(user.id, a.id, t.date, t.payee, cat, t.memo, t.amount, t.import_id).changes);
      }
    });
    return { format, imported, duplicates: list.length - imported, skippedLines: parsed.skippedLines };
  });

  // ---------- reports ----------
  route('GET', '/api/reports', ({ user, query }) => {
    const to = monthRe.test(query.to || '') ? query.to : currentMonth();
    const from = monthRe.test(query.from || '') ? query.from : monthsBetween('2000-01', to).slice(-6)[0];
    const byCategory = db.prepare(`
      SELECT c.id, c.name, g.name AS group_name, -SUM(t.amount) AS spent
      FROM transactions t JOIN accounts a ON a.id = t.account_id
      JOIN categories c ON c.id = t.category_id JOIN category_groups g ON g.id = c.group_id
      WHERE t.user_id = ? AND a.on_budget = 1 AND c.is_income = 0 AND substr(t.date, 1, 7) BETWEEN ? AND ?
      GROUP BY c.id HAVING spent > 0 ORDER BY spent DESC`).all(user.id, from, to);
    const rows = db.prepare(`
      SELECT substr(t.date, 1, 7) AS month,
        SUM(CASE WHEN c.is_income = 1 THEN t.amount ELSE 0 END) AS income,
        -SUM(CASE WHEN c.is_income = 0 THEN t.amount ELSE 0 END) AS spending
      FROM transactions t JOIN accounts a ON a.id = t.account_id JOIN categories c ON c.id = t.category_id
      WHERE t.user_id = ? AND a.on_budget = 1 AND substr(t.date, 1, 7) BETWEEN ? AND ? AND t.payee <> 'Starting Balance'
      GROUP BY 1`).all(user.id, from, to);
    const byMonth = monthsBetween(from, to).map((m) => rows.find((r) => r.month === m) || { month: m, income: 0, spending: 0 });
    const netWorth = db.prepare('SELECT COALESCE(SUM(t.amount), 0) AS n FROM transactions t WHERE t.user_id = ?').get(user.id).n;
    return { from, to, byCategory, byMonth, netWorth };
  });

  // ---------- Plaid bank linking ----------
  route('POST', '/api/plaid/link-token', async ({ user, body }) => {
    let accessToken;
    if (body.account_id) {
      const a = own('accounts', body.account_id, user.id);
      const item = a.plaid_item_id && db.prepare('SELECT * FROM plaid_items WHERE id = ?').get(a.plaid_item_id);
      if (item) accessToken = auth.decrypt(item.access_token_enc);
    }
    const r = await plaid.createLinkToken(user.id, accessToken);
    return { link_token: r.link_token };
  });

  route('POST', '/api/plaid/exchange', async ({ user, body }) => {
    const publicToken = str(body.public_token, 500) || bad('public_token required');
    const ex = await plaid.exchangePublicToken(publicToken);
    const accts = await plaid.getAccounts(ex.access_token);
    const institution = str(body.institution_name, 120) || null;
    const selected = Array.isArray(body.account_ids) && body.account_ids.length ? new Set(body.account_ids) : null;
    tx(db, () => {
      const itemId = Number(db.prepare('INSERT INTO plaid_items (user_id, item_id, access_token_enc, institution_name) VALUES (?, ?, ?, ?)')
        .run(user.id, ex.item_id, auth.encrypt(ex.access_token), institution).lastInsertRowid);
      for (const pa of accts.accounts) {
        if (selected && !selected.has(pa.account_id)) continue;
        const type = plaid.mapAccountType(pa);
        const onBudget = ['checking', 'savings', 'credit'].includes(type) ? 1 : 0;
        db.prepare('INSERT INTO accounts (user_id, name, type, on_budget, plaid_item_id, plaid_account_id, institution, mask) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(user.id, pa.name, type, onBudget, itemId, pa.account_id, institution, pa.mask || null);
      }
    });
    const result = await syncUser(user.id);
    // Add a starting balance so the account matches the bank's current balance.
    for (const pa of accts.accounts) {
      const a = db.prepare('SELECT * FROM accounts WHERE user_id = ? AND plaid_account_id = ?').get(user.id, pa.account_id);
      if (!a) continue;
      const cur = pa.balances.current ?? pa.balances.available;
      if (cur == null) continue;
      let bankBal = Math.round(cur * 100);
      if (a.type === 'credit' || a.type === 'loan') bankBal = -bankBal;
      const sum = db.prepare('SELECT COALESCE(SUM(amount), 0) AS s, MIN(date) AS d FROM transactions WHERE account_id = ?').get(a.id);
      const diff = bankBal - sum.s;
      if (diff !== 0) {
        db.prepare(`INSERT INTO transactions (user_id, account_id, date, payee, category_id, amount, cleared, source)
          VALUES (?, ?, ?, 'Starting Balance', ?, ?, 1, 'plaid')`).run(user.id, a.id, sum.d || new Date().toISOString().slice(0, 10),
          a.on_budget ? incomeCategoryId(db, user.id) : null, diff);
      }
    }
    return result;
  });

  route('POST', '/api/plaid/sync', async ({ user }) => syncUser(user.id));

  async function syncUser(userId) {
    const items = db.prepare('SELECT * FROM plaid_items WHERE user_id = ?').all(userId);
    let added = 0, modified = 0, removed = 0;
    const errors = [];
    for (const item of items) {
      try {
        const r = await plaid.syncTransactions(auth.decrypt(item.access_token_enc), item.cursor);
        const acctByPlaid = new Map(db.prepare('SELECT id, plaid_account_id, on_budget FROM accounts WHERE plaid_item_id = ?').all(item.id).map((a) => [a.plaid_account_id, a]));
        tx(db, () => {
          const ins = db.prepare(`INSERT OR IGNORE INTO transactions (user_id, account_id, date, payee, category_id, memo, amount, cleared, import_id, source)
            VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, 'plaid')`);
          for (const t of r.added) {
            const a = acctByPlaid.get(t.account_id);
            if (!a) continue;
            const payee = (t.merchant_name || t.name || '').slice(0, 200);
            added += Number(ins.run(userId, a.id, t.authorized_date && t.pending ? t.authorized_date : t.date, payee,
              a.on_budget ? guessCategory(userId, payee) : null, plaid.plaidAmountToCents(t.amount), t.pending ? 0 : 1, `plaid:${t.transaction_id}`).changes);
          }
          const upd = db.prepare('UPDATE transactions SET date = ?, amount = ?, cleared = ? WHERE user_id = ? AND import_id = ?');
          for (const t of r.modified) {
            modified += Number(upd.run(t.date, plaid.plaidAmountToCents(t.amount), t.pending ? 0 : 1, userId, `plaid:${t.transaction_id}`).changes);
          }
          const del = db.prepare('DELETE FROM transactions WHERE user_id = ? AND import_id = ?');
          for (const t of r.removed) removed += Number(del.run(userId, `plaid:${t.transaction_id}`).changes);
          db.prepare("UPDATE plaid_items SET cursor = ?, last_synced_at = datetime('now') WHERE id = ?").run(r.cursor, item.id);
        });
      } catch (e) {
        errors.push(`${item.institution_name || 'Bank'}: ${e.message}`);
      }
    }
    return { added, modified, removed, errors };
  }

  // ---------- HTTP plumbing ----------
  function cookies(req) {
    const out = {};
    for (const part of (req.headers.cookie || '').split(';')) {
      const i = part.indexOf('=');
      if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
    }
    return out;
  }
  function cookie(name, value, maxAge) {
    const secure = process.env.COOKIE_SECURE === '1' || process.env.NODE_ENV === 'production';
    return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
  }
  function setSession(res, s) { res.setHeader('Set-Cookie', cookie('sid', s.token, s.maxAge)); }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on('data', (c) => {
        size += c.length;
        if (size > 15 * 1024 * 1024) { reject(new HttpError(413, 'Upload too large (15 MB max)')); req.destroy(); }
        else chunks.push(c);
      });
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      req.on('error', reject);
    });
  }

  const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.png': 'image/png' };

  function serveStatic(req, res, pathname) {
    let file = path.normalize(path.join(PUBLIC, pathname === '/' ? 'index.html' : pathname));
    if (!file.startsWith(PUBLIC + path.sep)) file = path.join(PUBLIC, 'index.html');
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(PUBLIC, 'index.html');
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'self'; script-src 'self' https://cdn.plaid.com; frame-src https://cdn.plaid.com; connect-src 'self' https://*.plaid.com; img-src 'self' data:; style-src 'self' 'unsafe-inline'",
    });
    fs.createReadStream(file).pipe(res);
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    if (!url.pathname.startsWith('/api/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405).end(); return; }
      return serveStatic(req, res, url.pathname);
    }
    const send = (status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      res.end(JSON.stringify(data));
    };
    try {
      let match;
      const r = routes.find((r) => r.method === req.method && (match = url.pathname.match(r.re)));
      if (!r) notFound();
      const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(match[i + 1])]));
      let body = {};
      if (req.method !== 'GET') {
        // JSON-only API: together with SameSite cookies this blocks cross-site form posts.
        if (!/^application\/json/.test(req.headers['content-type'] || '')) throw new HttpError(415, 'Expected JSON');
        const raw = await readBody(req);
        try { body = raw ? JSON.parse(raw) : {}; } catch { bad('Invalid JSON'); }
        if (typeof body !== 'object' || body === null) bad('Invalid JSON');
      }
      const user = auth.sessionUser(db, cookies(req).sid);
      if (!r.open && !user) throw new HttpError(401, 'Please log in.');
      const result = await r.handler({ req, res, params, body, user, query: Object.fromEntries(url.searchParams) });
      send(200, result);
    } catch (e) {
      if (e instanceof HttpError) send(e.status, { error: e.message });
      else if (e instanceof plaid.PlaidError) send(502, { error: e.message });
      else { console.error(e); send(500, { error: 'Something went wrong.' }); }
    }
  }

  return { db, handle };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dataDir = process.env.DATA_DIR || path.join(__dirname, 'data');
  const app = createApp({ dbFile: path.join(dataDir, 'budget.db'), dataDir });
  const port = Number(process.env.PORT) || 3000;
  http.createServer(app.handle).listen(port, () => {
    console.log(`Allot running at http://localhost:${port}`);
    if (!plaid.plaidConfig()) console.log('Bank linking disabled: set PLAID_CLIENT_ID and PLAID_SECRET to enable it.');
  });
}

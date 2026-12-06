// Browser-only backend for static hosting (GitHub Pages).
// Runs the same API as the Node server (lib/routes.js) against SQLite compiled
// to WebAssembly (sql.js), and saves the database in this browser's IndexedDB.
// Bank linking is not available here: Plaid needs a server to keep its secret.

import { SCHEMA } from '../lib/schema.js';
import { createApi, PlaidError } from '../lib/routes.js';

const IDB_NAME = 'allot';
const IDB_STORE = 'files';
const IDB_KEY = 'budget.db';
const SESSION_KEY = 'allot-session';

// ---------- IndexedDB persistence ----------
function idb() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(IDB_NAME, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(IDB_STORE);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
async function idbGet() {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const r = db.transaction(IDB_STORE).objectStore(IDB_STORE).get(IDB_KEY);
    r.onsuccess = () => resolve(r.result || null);
    r.onerror = () => reject(r.error);
  });
}
async function idbPut(bytes) {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const t = db.transaction(IDB_STORE, 'readwrite');
    t.objectStore(IDB_STORE).put(bytes, IDB_KEY);
    t.oncomplete = resolve;
    t.onerror = () => reject(t.error);
  });
}

// ---------- node:sqlite-style wrapper around sql.js ----------
const norm = (args) => args.map((a) => (a === undefined ? null : typeof a === 'boolean' ? (a ? 1 : 0) : a));

class Statement {
  constructor(raw, sql) { this.raw = raw; this.sql = sql; }
  get(...args) {
    const s = this.raw.prepare(this.sql);
    try {
      s.bind(norm(args));
      return s.step() ? s.getAsObject() : undefined;
    } finally { s.free(); }
  }
  all(...args) {
    const s = this.raw.prepare(this.sql);
    const rows = [];
    try {
      s.bind(norm(args));
      while (s.step()) rows.push(s.getAsObject());
    } finally { s.free(); }
    return rows;
  }
  run(...args) {
    this.raw.run(this.sql, norm(args));
    const changes = this.raw.getRowsModified();
    const id = this.raw.exec('SELECT last_insert_rowid() AS id')[0].values[0][0];
    return { changes, lastInsertRowid: id };
  }
}

class Database {
  constructor(raw) { this.raw = raw; }
  exec(sql) { this.raw.exec(sql); }
  prepare(sql) { return new Statement(this.raw, sql); }
}

// ---------- auth with WebCrypto ----------
const enc = new TextEncoder();
const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const randomBytes = (n) => crypto.getRandomValues(new Uint8Array(n));
async function sha256(s) {
  const d = await crypto.subtle.digest('SHA-256', enc.encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
async function pbkdf2(password, salt, iterations) {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  return crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256);
}

const SESSION_DAYS = 30;
const auth = {
  async hashPassword(password) {
    const salt = randomBytes(16);
    const iterations = 210000;
    return `pbkdf2$${iterations}$${b64(salt)}$${b64(await pbkdf2(password, salt, iterations))}`;
  },
  async verifyPassword(password, stored) {
    const [alg, iter, salt, hash] = String(stored).split('$');
    if (alg !== 'pbkdf2') return false;
    const actual = b64(await pbkdf2(password, unb64(salt), Number(iter)));
    return actual === hash;
  },
  async createSession(db, userId) {
    const token = b64(randomBytes(32)).replace(/[+/=]/g, (c) => ({ '+': '-', '/': '_', '=': '' })[c]);
    db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)')
      .run(await sha256(token), userId, Date.now() + SESSION_DAYS * 86400_000);
    db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
    return { token, maxAge: SESSION_DAYS * 86400 };
  },
  async sessionUser(db, token) {
    if (!token) return null;
    const row = db.prepare('SELECT u.id, u.email, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?')
      .get(await sha256(token));
    if (!row || row.expires_at < Date.now()) return null;
    return { id: row.id, email: row.email };
  },
  async destroySession(db, token) {
    if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(await sha256(token));
  },
  encrypt: (s) => s,
  decrypt: (s) => s,
};

// ---------- Plaid is unavailable without a server ----------
const unavailable = () => { throw new PlaidError('Bank linking needs the server version of Allot. In this version, import statement files from your bank instead.'); };
const plaid = {
  plaidConfig: () => null,
  createLinkToken: unavailable,
  exchangePublicToken: unavailable,
  getAccounts: unavailable,
  removeItem: unavailable,
  syncTransactions: unavailable,
  mapAccountType: () => 'checking',
  plaidAmountToCents: (a) => -Math.round(Number(a) * 100),
};

// ---------- start-up ----------
async function openDatabase(SQL, bytes) {
  const raw = bytes ? new SQL.Database(bytes) : new SQL.Database();
  raw.exec(SCHEMA);
  return new Database(raw);
}

export async function startLocalBackend() {
  const SQL = await window.initSqlJs({ locateFile: (f) => new URL(`./vendor/${f}`, import.meta.url).href });
  let db = await openDatabase(SQL, await idbGet());
  let api = createApi({ db, auth, plaid, mode: 'local' });

  let saving = Promise.resolve();
  const save = () => {
    saving = saving.then(async () => {
      const bytes = db.raw.export();
      db.raw.exec('PRAGMA foreign_keys = ON');
      await idbPut(bytes);
    }).catch((e) => console.error('Could not save budget', e));
    return saving;
  };

  async function request(method, url, body) {
    const u = new URL(url, location.href);
    const r = await api({
      method,
      pathname: u.pathname.replace(/^.*?(\/api\/)/, '$1'),
      query: Object.fromEntries(u.searchParams),
      // Round-trip through JSON so handlers see exactly what the server would.
      body: body === undefined ? {} : JSON.parse(JSON.stringify(body)),
      sessionToken: localStorage.getItem(SESSION_KEY) || undefined,
      clientKey: 'local',
    });
    if (r.session) {
      if (r.session.token) localStorage.setItem(SESSION_KEY, r.session.token);
      else localStorage.removeItem(SESSION_KEY);
    }
    if (method !== 'GET' && r.status === 200) await save();
    return r;
  }

  request.exportBytes = () => db.raw.export();
  request.importBytes = async (bytes) => {
    const next = await openDatabase(SQL, bytes);
    next.prepare('SELECT COUNT(*) AS n FROM users').get(); // throws if it's not an Allot database
    db.raw.close();
    db = next;
    api = createApi({ db, auth, plaid, mode: 'local' });
    localStorage.removeItem(SESSION_KEY);
    await save();
  };
  return request;
}

import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const SCHEMA = `
PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL;

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS plaid_items (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_id TEXT NOT NULL UNIQUE,
  access_token_enc TEXT NOT NULL,
  institution_name TEXT,
  cursor TEXT,
  last_synced_at TEXT
);

CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'checking',
  on_budget INTEGER NOT NULL DEFAULT 1,
  closed INTEGER NOT NULL DEFAULT 0,
  plaid_item_id INTEGER REFERENCES plaid_items(id) ON DELETE SET NULL,
  plaid_account_id TEXT,
  institution TEXT,
  mask TEXT,
  sort INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS category_groups (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  sort INTEGER NOT NULL DEFAULT 0,
  is_internal INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS categories (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  group_id INTEGER NOT NULL REFERENCES category_groups(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  sort INTEGER NOT NULL DEFAULT 0,
  hidden INTEGER NOT NULL DEFAULT 0,
  is_income INTEGER NOT NULL DEFAULT 0,
  target_amount INTEGER
);

CREATE TABLE IF NOT EXISTS assignments (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
  month TEXT NOT NULL,
  amount INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (category_id, month)
);

CREATE TABLE IF NOT EXISTS transactions (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  date TEXT NOT NULL,
  payee TEXT NOT NULL DEFAULT '',
  category_id INTEGER REFERENCES categories(id) ON DELETE SET NULL,
  memo TEXT NOT NULL DEFAULT '',
  amount INTEGER NOT NULL,
  cleared INTEGER NOT NULL DEFAULT 0,
  import_id TEXT,
  source TEXT NOT NULL DEFAULT 'manual',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE UNIQUE INDEX IF NOT EXISTS tx_import ON transactions(account_id, import_id);
CREATE INDEX IF NOT EXISTS tx_user_date ON transactions(user_id, date);
CREATE INDEX IF NOT EXISTS tx_user_payee ON transactions(user_id, payee);
`;

export function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(SCHEMA);
  return db;
}

export function tx(db, fn) {
  db.exec('BEGIN');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

const DEFAULT_GROUPS = [
  ['Bills', ['Rent / Mortgage', 'Electric', 'Water', 'Internet', 'Phone', 'Insurance']],
  ['Everyday', ['Groceries', 'Transportation', 'Medical', 'Household']],
  ['Fun', ['Dining Out', 'Entertainment', 'Shopping', 'Subscriptions']],
  ['Savings Goals', ['Emergency Fund', 'Vacation', 'Car Replacement']],
];

export function seedUser(db, userId) {
  const insG = db.prepare('INSERT INTO category_groups (user_id, name, sort, is_internal) VALUES (?, ?, ?, ?)');
  const insC = db.prepare('INSERT INTO categories (user_id, group_id, name, sort, is_income) VALUES (?, ?, ?, ?, ?)');
  const inflow = insG.run(userId, 'Inflow', -1, 1);
  insC.run(userId, inflow.lastInsertRowid, 'Ready to Assign', 0, 1);
  DEFAULT_GROUPS.forEach(([g, cats], gi) => {
    const r = insG.run(userId, g, gi, 0);
    cats.forEach((c, ci) => insC.run(userId, r.lastInsertRowid, c, ci, 0));
  });
}

export function incomeCategoryId(db, userId) {
  return db.prepare('SELECT id FROM categories WHERE user_id = ? AND is_income = 1').get(userId).id;
}

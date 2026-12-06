import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server.js';
import { parseDate, parseAmount, parseCsv, csvPreview, parseOfx, parseQif } from '../lib/importers.js';

let server, base, dir;

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'allot-'));
  const app = createApp({ dbFile: ':memory:', dataDir: dir });
  server = http.createServer(app.handle);
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });

function client() {
  let cookie = '';
  return async (method, url, body) => {
    const res = await fetch(base + url, {
      method,
      headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { cookie } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const sc = res.headers.get('set-cookie');
    if (sc) cookie = sc.split(';')[0];
    return { status: res.status, data: await res.json() };
  };
}

test('parsers', () => {
  assert.equal(parseDate('12/05/2026'), '2026-12-05');
  assert.equal(parseDate('25/12/2026'), '2026-12-25');
  assert.equal(parseDate('05/12/2026', 'DMY'), '2026-12-05');
  assert.equal(parseDate('2026-01-31'), '2026-01-31');
  assert.equal(parseDate('20261130120000[-5:EST]'), '2026-11-30');
  assert.equal(parseDate('Dec 3, 2026'), '2026-12-03');
  assert.equal(parseDate('02/30/2026'), null);
  assert.equal(parseAmount('$1,234.56'), 123456);
  assert.equal(parseAmount('(45.00)'), -4500);
  assert.equal(parseAmount('-12.5'), -1250);
  assert.equal(parseAmount('1.234,56'), 123456);
  assert.equal(parseAmount(''), null);

  const csv = 'Account: 1234\n\nDate,Description,Debit,Credit\n12/01/2026,"Corner Grocery, Inc",54.20,\n12/02/2026,Paycheck,,2000.00\n';
  const p = csvPreview(csv);
  assert.deepEqual(p.headers, ['Date', 'Description', 'Debit', 'Credit']);
  assert.equal(p.mapping.outflow, 2);
  assert.equal(p.mapping.inflow, 3);
  const r = parseCsv(csv, p.mapping);
  assert.deepEqual(r.transactions.map((t) => [t.date, t.payee, t.amount]), [
    ['2026-12-01', 'Corner Grocery, Inc', -5420],
    ['2026-12-02', 'Paycheck', 200000],
  ]);

  const ofx = `OFXHEADER:100\n<OFX><BANKTRANLIST><STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261203<TRNAMT>-12.34<FITID>abc1<NAME>Coffee &amp; Co</STMTTRN></BANKTRANLIST></OFX>`;
  assert.deepEqual(parseOfx(ofx).transactions, [{ date: '2026-12-03', amount: -1234, payee: 'Coffee & Co', memo: '', fitid: 'abc1' }]);

  const qif = '!Type:Bank\nD12/04/2026\nT-20.00\nPGas Station\n^\n';
  assert.deepEqual(parseQif(qif).transactions, [{ payee: 'Gas Station', memo: '', date: '2026-12-04', amount: -2000 }]);
});

test('auth, budget, import and isolation', async () => {
  const a = client();
  assert.equal((await a('GET', '/api/me')).data.user, null);
  assert.equal((await a('POST', '/api/auth/register', { email: 'a@example.com', password: 'short' })).status, 400);
  assert.equal((await a('POST', '/api/auth/register', { email: 'a@example.com', password: 'longenough1' })).status, 200);
  assert.equal((await a('GET', '/api/me')).data.user.email, 'a@example.com');

  // Starting balance becomes money to assign.
  const { data: acct } = await a('POST', '/api/accounts', { name: 'Checking', type: 'checking', balance: 300000, date: '2026-11-15' });
  let b = (await a('GET', '/api/budget/2026-12')).data;
  assert.equal(b.readyToAssign, 300000);

  const groceries = b.groups.flatMap((g) => g.categories).find((c) => c.name === 'Groceries');
  b = (await a('PUT', '/api/budget/2026-12/assign', { category_id: groceries.id, amount: 50000 })).data;
  assert.equal(b.readyToAssign, 250000);

  // Import a CSV; a second import of the same file adds nothing.
  const csv = 'Date,Payee,Amount\n2026-12-02,Corner Grocery,-120.00\n2026-12-03,Corner Grocery,-30.00\n';
  const prev = (await a('POST', `/api/accounts/${acct.id}/import/preview`, { filename: 'x.csv', content: csv })).data;
  let imp = (await a('POST', `/api/accounts/${acct.id}/import`, { filename: 'x.csv', content: csv, mapping: prev.mapping })).data;
  assert.equal(imp.imported, 2);
  imp = (await a('POST', `/api/accounts/${acct.id}/import`, { filename: 'x.csv', content: csv, mapping: prev.mapping })).data;
  assert.equal(imp.imported, 0);
  assert.equal(imp.duplicates, 2);

  b = (await a('GET', '/api/budget/2026-12')).data;
  assert.equal(b.uncategorized, 2);

  // Categorize one; the payee rule auto-categorizes future imports.
  const txs = (await a('GET', `/api/transactions?account_id=${acct.id}&uncategorized=1`)).data.transactions;
  await a('PATCH', `/api/transactions/${txs[0].id}`, { category_id: groceries.id });
  await a('PATCH', `/api/transactions/${txs[1].id}`, { category_id: groceries.id });
  const csv2 = 'Date,Payee,Amount\n2026-12-10,Corner Grocery,-400.00\n';
  await a('POST', `/api/accounts/${acct.id}/import`, { filename: 'y.csv', content: csv2, mapping: prev.mapping });
  b = (await a('GET', '/api/budget/2026-12')).data;
  const g = b.groups.flatMap((x) => x.categories).find((c) => c.id === groceries.id);
  assert.equal(b.uncategorized, 0);
  assert.equal(g.activity, -55000);
  assert.equal(g.available, -5000); // overspent by $50

  // Overspending in December reduces January's Ready to Assign; positive balances roll over.
  const jan = (await a('GET', '/api/budget/2027-01')).data;
  assert.equal(jan.readyToAssign, 250000 - 5000);
  assert.equal(jan.groups.flatMap((x) => x.categories).find((c) => c.id === groceries.id).available, 0);

  // Targets
  await a('PATCH', `/api/categories/${groceries.id}`, { target_amount: 60000 });
  const ft = await a('POST', '/api/budget/2027-01/fund-targets', {});
  assert.equal(ft.status, 200, JSON.stringify(ft.data));
  b = ft.data;
  assert.equal(b.groups.flatMap((x) => x.categories).find((c) => c.id === groceries.id).assigned, 60000);

  // Another user cannot see or touch this data.
  const other = client();
  await other('POST', '/api/auth/register', { email: 'b@example.com', password: 'longenough2' });
  assert.equal((await other('GET', `/api/transactions?account_id=${acct.id}`)).status, 404);
  assert.equal((await other('PATCH', `/api/transactions/${txs[0].id}`, { amount: 1 })).status, 404);
  assert.equal((await other('GET', '/api/accounts')).data.accounts.length, 0);

  // Login / logout
  await a('POST', '/api/auth/logout', {});
  assert.equal((await a('GET', '/api/me')).data.user, null);
  assert.equal((await a('POST', '/api/auth/login', { email: 'a@example.com', password: 'wrong-password' })).status, 401);
  assert.equal((await a('POST', '/api/auth/login', { email: 'A@example.com', password: 'longenough1' })).status, 200);

  // Non-JSON posts are refused (CSRF guard).
  const res = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'email=a' });
  assert.equal(res.status, 415);
});

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// A fake Plaid API so the bank-linking flow can be tested without real keys.
let plaidServer, server, base, dir;
const calls = [];
let syncPage = 0;

before(async () => {
  plaidServer = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = JSON.parse(raw);
      calls.push([req.url, body]);
      const out = {
        '/link/token/create': { link_token: 'link-sandbox-123' },
        '/item/public_token/exchange': { access_token: 'access-sandbox-abc', item_id: 'item-1' },
        '/accounts/get': { accounts: [
          { account_id: 'acc-chk', name: 'Plaid Checking', mask: '0000', type: 'depository', subtype: 'checking', balances: { current: 1000.5 } },
          { account_id: 'acc-cc', name: 'Plaid Credit Card', mask: '3333', type: 'credit', subtype: 'credit card', balances: { current: 410 } },
        ] },
        '/transactions/sync': req.url !== '/transactions/sync' ? null : syncPage++ === 0
          ? { added: [
              { transaction_id: 't1', account_id: 'acc-chk', amount: 25.5, date: '2026-12-01', name: 'SQ *COFFEE', merchant_name: 'Coffee Shop', pending: false },
              { transaction_id: 't2', account_id: 'acc-chk', amount: -1500, date: '2026-12-02', name: 'PAYROLL', pending: false },
              { transaction_id: 't3', account_id: 'acc-cc', amount: 60, date: '2026-12-03', name: 'Gas Station', pending: true },
            ], modified: [], removed: [], next_cursor: 'c1', has_more: false }
          : { added: [], modified: [{ transaction_id: 't3', account_id: 'acc-cc', amount: 62, date: '2026-12-04', pending: false }],
              removed: [{ transaction_id: 't1' }], next_cursor: 'c2', has_more: false },
        '/item/remove': {},
      }[req.url];
      res.writeHead(out ? 200 : 400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(out || { error_message: 'unknown' }));
    });
  });
  await new Promise((r) => plaidServer.listen(0, r));
  process.env.PLAID_CLIENT_ID = 'cid';
  process.env.PLAID_SECRET = 'sec';
  process.env.PLAID_BASE_URL = `http://127.0.0.1:${plaidServer.address().port}`;
  const { createApp } = await import('../server.js');
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'allot-plaid-'));
  const app = createApp({ dbFile: ':memory:', dataDir: dir });
  server = http.createServer(app.handle);
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.close(); plaidServer.close(); fs.rmSync(dir, { recursive: true, force: true }); });

test('link a bank, import and sync transactions', async () => {
  let cookie = '';
  const api = async (method, url, body) => {
    const res = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', cookie }, body: body && JSON.stringify(body) });
    cookie = res.headers.get('set-cookie')?.split(';')[0] || cookie;
    return res.json();
  };
  await api('POST', '/api/auth/register', { email: 'p@example.com', password: 'password123' });
  assert.equal((await api('GET', '/api/config')).plaid.enabled, true);
  assert.equal((await api('POST', '/api/plaid/link-token', {})).link_token, 'link-sandbox-123');

  const r = await api('POST', '/api/plaid/exchange', { public_token: 'public-sandbox-x', institution_name: 'First Platypus Bank' });
  assert.deepEqual(r.errors, []);
  assert.equal(r.added, 3);

  let { accounts } = await api('GET', '/api/accounts');
  const chk = accounts.find((a) => a.name === 'Plaid Checking');
  const cc = accounts.find((a) => a.name === 'Plaid Credit Card');
  // Balances match what the bank reports (credit card owed = negative).
  assert.equal(chk.balance, 100050);
  assert.equal(cc.balance, -41000);
  assert.equal(chk.linked, true);

  const txs = (await api('GET', `/api/transactions?account_id=${chk.id}`)).transactions;
  assert.ok(txs.find((t) => t.payee === 'Coffee Shop' && t.amount === -2550));
  assert.ok(txs.find((t) => t.payee === 'PAYROLL' && t.amount === 150000));

  // Second sync applies modifications and removals and uses the saved cursor.
  const s = await api('POST', '/api/plaid/sync', {});
  assert.deepEqual([s.added, s.modified, s.removed], [0, 1, 1]);
  assert.equal(calls.filter(([u]) => u === '/transactions/sync').at(-1)[1].cursor, 'c1');
  assert.equal(calls.find(([u]) => u === '/transactions/sync')[1].access_token, 'access-sandbox-abc');
  const ccTx = (await api('GET', `/api/transactions?account_id=${cc.id}`)).transactions.find((t) => t.payee === 'Gas Station');
  assert.equal(ccTx.amount, -6200);
  assert.equal(ccTx.cleared, true);
});

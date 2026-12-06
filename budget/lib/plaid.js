// Minimal Plaid client (https://plaid.com/docs/api/) using fetch.
// Configure with PLAID_CLIENT_ID, PLAID_SECRET and PLAID_ENV (sandbox | production).

const HOSTS = {
  sandbox: 'https://sandbox.plaid.com',
  development: 'https://development.plaid.com',
  production: 'https://production.plaid.com',
};

export function plaidConfig() {
  const clientId = process.env.PLAID_CLIENT_ID;
  const secret = process.env.PLAID_SECRET;
  const env = process.env.PLAID_ENV || 'sandbox';
  if (!clientId || !secret) return null;
  return { clientId, secret, env, host: process.env.PLAID_BASE_URL || HOSTS[env] || HOSTS.sandbox };
}

import { PlaidError } from './routes.js';

export { PlaidError };

async function call(path, body) {
  const cfg = plaidConfig();
  if (!cfg) throw new PlaidError('Bank linking is not configured on this server.');
  const res = await fetch(cfg.host + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_id: cfg.clientId, secret: cfg.secret, ...body }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new PlaidError(data.display_message || data.error_message || `Plaid request failed (${res.status})`);
  }
  return data;
}

export function createLinkToken(userId, accessToken) {
  const body = {
    client_name: 'Allot Budget',
    user: { client_user_id: String(userId) },
    country_codes: (process.env.PLAID_COUNTRY_CODES || 'US').split(','),
    language: 'en',
  };
  if (accessToken) body.access_token = accessToken; // update mode (re-authenticate)
  else body.products = ['transactions'];
  if (process.env.PLAID_REDIRECT_URI) body.redirect_uri = process.env.PLAID_REDIRECT_URI;
  return call('/link/token/create', body);
}

export const exchangePublicToken = (publicToken) =>
  call('/item/public_token/exchange', { public_token: publicToken });

export const getAccounts = (accessToken) => call('/accounts/get', { access_token: accessToken });

export const removeItem = (accessToken) => call('/item/remove', { access_token: accessToken });

export async function syncTransactions(accessToken, cursor) {
  const added = [], modified = [], removed = [];
  let next = cursor || undefined;
  for (let page = 0; page < 50; page++) {
    const r = await call('/transactions/sync', { access_token: accessToken, cursor: next, count: 500 });
    added.push(...r.added);
    modified.push(...r.modified);
    removed.push(...r.removed);
    next = r.next_cursor;
    if (!r.has_more) break;
  }
  return { added, modified, removed, cursor: next };
}

export function mapAccountType(a) {
  if (a.type === 'credit') return 'credit';
  if (a.type === 'loan') return 'loan';
  if (a.type === 'investment') return 'investment';
  if (a.subtype === 'savings') return 'savings';
  return 'checking';
}

// Plaid amounts are positive for money leaving the account.
export const plaidAmountToCents = (amt) => -Math.round(Number(amt) * 100);

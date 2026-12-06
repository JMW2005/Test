# Allot: zero-based budgeting

A self-hosted budgeting web app in the style of envelope / zero-based budgeting: **give every dollar a job**.
Log in, set up a budget, then link your bank accounts or upload statement files to track spending.

## Features

- **Accounts and log-in.** Email and password sign-up. Passwords are hashed with scrypt, and sessions use HttpOnly cookies. Each user sees only their own data.
- **The budget screen.** Category groups and categories, with *Assigned*, *Activity* and *Available* for each month.
  - **Ready to Assign** shows money that doesn't have a job yet. Income goes there when it's categorized as *Inflow: Ready to Assign*.
  - Leftover money in a category rolls over to the next month. If a category is overspent, the next month's Ready to Assign covers it.
  - You can type math in Assigned, like `100+25`.
  - **Monthly targets** add a progress bar to the category. *Fund targets* fills underfunded categories in one click.
  - *Copy last month's assigned* reuses last month's amounts.
  - You can add, rename, hide, move and delete categories and groups.
- **Accounts.** Checking, savings, cash and credit card accounts are on budget. Loan, investment and other-asset accounts only count toward net worth.
- **The transaction register.** Each account shows cleared, uncleared and working balances. You can add, edit and delete transactions inline, mark them cleared, search them, and filter to the ones that need a category.
- **Payee memory.** After you categorize a payee once, future transactions from that payee get the same category.
- **Bank linking (Plaid).** You connect a bank through Plaid Link, and the app pulls in transactions automatically. *Sync bank* gets new, changed and removed transactions incrementally. *Fix bank connection* re-authenticates a link that has expired.
- **File import.** The app reads **CSV, OFX, QFX and QIF** files.
  - For CSV files it guesses which column is which, and you can change that before importing. It handles one Amount column, or separate Debit and Credit columns.
  - It works out the date format, handles negative amounts in parentheses, and skips any account-info lines above the header.
  - Importing the same file twice won't create duplicates.
- **Reports.** Income vs. spending by month, spending by category, and net worth, for the last 3, 6 or 12 months or this year.
- Works on phones, and supports dark mode.

## Run it

You need Node.js 22.13 or newer. The app has no npm dependencies, because it uses the built-in `node:sqlite`.

```bash
cd budget
npm start          # http://localhost:3000
npm test           # run the tests
```

Data is stored in `budget/data/budget.db`. Set `DATA_DIR` to store it somewhere else.

## Browser-only version (GitHub Pages)

`npm run build:static` builds a version that needs no server into the repo's `allot/` folder. Any static host can serve it, including GitHub Pages.

- It runs the same API code in the browser, using SQLite compiled to WebAssembly ([sql.js](https://github.com/sql-js/sql.js), MIT, included in `web/vendor/`).
- Your data is saved in the browser's IndexedDB, so it stays on that one device and browser. Passwords are hashed with PBKDF2.
- **Download backup** and **Restore backup** in the sidebar let you keep a copy or move to another device.
- Bank linking isn't available in this version, because Plaid needs a server to keep its secret key. File import works.

Rebuild after changing anything in `public/` or `lib/`.

## Turn on bank linking

1. Create a free account at <https://dashboard.plaid.com> and copy your **client ID** and **secret**.
2. Start the server with them:

   ```bash
   PLAID_CLIENT_ID=xxx PLAID_SECRET=yyy PLAID_ENV=sandbox npm start
   ```

   In **sandbox**, use the test login `user_good` / `pass_good` at any bank.
3. To connect real banks, switch to `PLAID_ENV=production` after Plaid approves your app for production.

Without these keys, everything except bank linking still works, including file import.

## Configuration

| Variable | Purpose |
|---|---|
| `PORT` | HTTP port (default `3000`) |
| `DATA_DIR` | Where the SQLite database and encryption key live (default `./data`) |
| `APP_SECRET` | Key used to encrypt stored bank access tokens. If it's not set, a random key is generated in `DATA_DIR/secret.key`. |
| `NODE_ENV=production` or `COOKIE_SECURE=1` | Mark session cookies `Secure`. Use this when serving over HTTPS. |
| `PLAID_CLIENT_ID`, `PLAID_SECRET`, `PLAID_ENV` | Turn on bank linking (`sandbox` or `production`) |
| `PLAID_COUNTRY_CODES` | Comma-separated list, default `US` |
| `PLAID_REDIRECT_URI` | Only needed for OAuth banks in production |

## Deploying

Run it behind HTTPS, for example with a reverse proxy such as Caddy or nginx, or on a platform like Render or Fly.io. Set `NODE_ENV=production` and `APP_SECRET`, and put `DATA_DIR` on a persistent volume.

## Not built yet

- Transfers between accounts
- Split transactions
- Scheduled and recurring transactions
- Credit-card payment categories
- Shared budgets for several users

## Layout

```
server.js          HTTP server, routes and API
lib/routes.js      the JSON API (shared by the server and the browser-only build)
lib/schema.js      SQLite schema and default categories
lib/db.js          opens the database with node:sqlite
lib/auth.js        password hashing, sessions, token encryption
lib/budget.js      monthly budget math (rollover, Ready to Assign)
lib/importers.js   CSV / OFX / QFX / QIF parsers
lib/plaid.js       Plaid API client
public/            the web app (plain HTML, CSS and JavaScript)
web/               browser-only backend + vendored sql.js
scripts/           build-static.mjs builds the GitHub Pages version
test/              node:test tests, including a fake Plaid API
```

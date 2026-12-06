// Parsers for bank statement files: CSV, OFX/QFX and QIF.
// Every parser returns [{ date: 'YYYY-MM-DD', payee, memo, amount (integer cents, negative = outflow), fitid? }]


export function detectFormat(filename, content) {
  const ext = String(filename || '').toLowerCase().split('.').pop();
  if (ext === 'ofx' || ext === 'qfx' || /<OFX>/i.test(content.slice(0, 4000))) return 'ofx';
  if (ext === 'qif' || /^!Type:/im.test(content.slice(0, 200))) return 'qif';
  return 'csv';
}

// ---------- amounts & dates ----------

export function parseAmount(raw) {
  if (raw == null) return null;
  let s = String(raw).trim();
  if (!s) return null;
  let neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
  if (/\bDR\b|\bdebit\b/i.test(s)) neg = true;
  s = s.replace(/\b(CR|DR)\b/gi, '');
  if (s.endsWith('-')) { neg = true; s = s.slice(0, -1); }
  s = s.replace(/[^0-9.,\-]/g, '');
  if (s.startsWith('-')) { neg = !neg; s = s.slice(1); }
  // European style "1.234,56"
  if (/,\d{1,2}$/.test(s) && !/\.\d{1,2}$/.test(s)) s = s.replace(/\./g, '').replace(',', '.');
  else s = s.replace(/,/g, '');
  if (!s || isNaN(Number(s))) return null;
  const cents = Math.round(Number(s) * 100);
  return neg ? -cents : cents;
}

const pad = (n) => String(n).padStart(2, '0');

function validDate(y, m, d) {
  if (y < 100) y += y < 70 ? 2000 : 1900;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return `${y}-${pad(m)}-${pad(d)}`;
}

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

// order: 'MDY' | 'DMY' | 'YMD' | 'auto'
export function parseDate(raw, order = 'auto') {
  const s = String(raw || '').trim();
  let m;
  if ((m = s.match(/^(\d{4})(\d{2})(\d{2})/)) && !/[\/\-.]/.test(s.slice(0, 8))) return validDate(+m[1], +m[2], +m[3]);
  if ((m = s.match(/^(\d{4})[\/\-.](\d{1,2})[\/\-.](\d{1,2})/))) return validDate(+m[1], +m[2], +m[3]);
  if ((m = s.match(/^(\d{1,2})[\s\-]([A-Za-z]{3})[a-z]*[\s\-,]+(\d{2,4})/))) {
    const mo = MONTHS[m[2].toLowerCase()];
    return mo ? validDate(+m[3], mo, +m[1]) : null;
  }
  if ((m = s.match(/^([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(\d{2,4})/))) {
    const mo = MONTHS[m[1].toLowerCase()];
    return mo ? validDate(+m[3], mo, +m[2]) : null;
  }
  if ((m = s.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})/))) {
    const a = +m[1], b = +m[2], y = +m[3];
    if (order === 'DMY') return validDate(y, b, a);
    if (order === 'MDY') return validDate(y, a, b);
    if (a > 12) return validDate(y, b, a);
    return validDate(y, a, b);
  }
  return null;
}

// ---------- CSV ----------

export function parseCsvRows(text) {
  text = text.replace(/^﻿/, '');
  const firstLine = text.split(/\r?\n/, 1)[0] || '';
  const delim = [',', ';', '\t', '|'].reduce((best, d) =>
    firstLine.split(d).length > firstLine.split(best).length ? d : best, ',');
  const rows = [];
  let row = [], field = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else q = false;
      } else field += ch;
    } else if (ch === '"') q = true;
    else if (ch === delim) { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some((f) => f.trim() !== '')) rows.push(row);
      row = [];
    } else field += ch;
  }
  row.push(field);
  if (row.some((f) => f.trim() !== '')) rows.push(row);
  return rows.map((r) => r.map((f) => f.trim()));
}

function findHeaderRow(rows) {
  // Some banks put a few lines of account info above the real header.
  for (let i = 0; i < Math.min(rows.length, 15); i++) {
    const joined = rows[i].join(' ').toLowerCase();
    if (/date/.test(joined) && /(amount|debit|credit|withdraw|deposit|payment)/.test(joined)) return i;
  }
  return 0;
}

export function guessMapping(headers) {
  const h = headers.map((x) => x.toLowerCase());
  const find = (...res) => {
    for (const re of res) {
      const i = h.findIndex((x) => re.test(x));
      if (i >= 0) return i;
    }
    return -1;
  };
  const mapping = {
    date: find(/^(transaction |trans\.? |posted |posting )?date$/, /date/),
    payee: find(/^payee$/, /^(description|merchant|name)$/, /description|payee|merchant|name|details/),
    memo: find(/^memo$/, /memo|note|reference/),
    amount: find(/^amount$/, /amount/),
    outflow: find(/^(debit|withdrawal|withdrawals|outflow|money out|paid out)s?$/, /debit|withdraw|outflow/),
    inflow: find(/^(credit|deposit|deposits|inflow|money in|paid in)s?$/, /credit|deposit|inflow/),
    dateOrder: 'auto',
    flipSign: false,
  };
  if (mapping.memo === mapping.payee) mapping.memo = -1;
  if (mapping.outflow >= 0 && mapping.inflow >= 0) mapping.amount = -1;
  return mapping;
}

export function csvPreview(content) {
  const rows = parseCsvRows(content);
  const hi = findHeaderRow(rows);
  const headers = rows[hi] || [];
  return { headers, sample: rows.slice(hi + 1, hi + 6), totalRows: Math.max(0, rows.length - hi - 1), mapping: guessMapping(headers) };
}

export function parseCsv(content, mapping) {
  const rows = parseCsvRows(content);
  const hi = findHeaderRow(rows);
  const out = [];
  const errors = [];
  const col = (r, i) => (i != null && i >= 0 ? r[i] ?? '' : '');
  rows.slice(hi + 1).forEach((r, idx) => {
    const date = parseDate(col(r, mapping.date), mapping.dateOrder);
    let amount;
    if (mapping.amount != null && mapping.amount >= 0) {
      amount = parseAmount(col(r, mapping.amount));
      if (amount != null && mapping.flipSign) amount = -amount;
    } else {
      const o = parseAmount(col(r, mapping.outflow));
      const i = parseAmount(col(r, mapping.inflow));
      if (o == null && i == null) amount = null;
      else amount = (i ? Math.abs(i) : 0) - (o ? Math.abs(o) : 0);
    }
    if (!date || amount == null) {
      errors.push(idx + hi + 2);
      return;
    }
    out.push({ date, amount, payee: col(r, mapping.payee).slice(0, 200), memo: col(r, mapping.memo).slice(0, 500) });
  });
  return { transactions: out, skippedLines: errors };
}

// ---------- OFX / QFX ----------

function ofxTag(block, tag) {
  const m = block.match(new RegExp(`<${tag}>([^<\\r\\n]*)`, 'i'));
  return m ? m[1].trim().replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>') : '';
}

export function parseOfx(content) {
  const out = [];
  const blocks = content.split(/<STMTTRN>/i).slice(1);
  for (const b of blocks) {
    const block = b.split(/<\/STMTTRN>/i)[0];
    const date = parseDate(ofxTag(block, 'DTPOSTED'));
    const amount = parseAmount(ofxTag(block, 'TRNAMT'));
    if (!date || amount == null) continue;
    const name = ofxTag(block, 'NAME') || ofxTag(block, 'PAYEE');
    out.push({ date, amount, payee: name.slice(0, 200), memo: ofxTag(block, 'MEMO').slice(0, 500), fitid: ofxTag(block, 'FITID') });
  }
  return { transactions: out, skippedLines: [] };
}

// ---------- QIF ----------

export function parseQif(content, order = 'auto') {
  const out = [];
  let cur = {};
  for (const line of content.split(/\r?\n/)) {
    if (!line) continue;
    const code = line[0];
    const val = line.slice(1).trim();
    if (code === '^') {
      if (cur.date && cur.amount != null) out.push({ payee: '', memo: '', ...cur });
      cur = {};
    } else if (code === 'D') cur.date = parseDate(val.replace(/'/g, '/').replace(/\s/g, ''), order);
    else if (code === 'T' || code === 'U') cur.amount = parseAmount(val);
    else if (code === 'P') cur.payee = val.slice(0, 200);
    else if (code === 'M') cur.memo = val.slice(0, 500);
  }
  return { transactions: out, skippedLines: [] };
}

// ---------- import ids (dedupe) ----------

// Small non-cryptographic string hash (cyrb53), so this file also runs in the browser.
function hash53(str, seed = 0) {
  let h1 = 0xdeadbeef ^ seed, h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0');
}

export function assignImportIds(list, prefix = 'file') {
  const seen = new Map();
  return list.map((t) => {
    if (t.fitid) return { ...t, import_id: `ofx:${t.fitid}` };
    const base = `${t.date}|${t.amount}|${(t.payee || '').toLowerCase()}`;
    const n = (seen.get(base) || 0) + 1;
    seen.set(base, n);
    const h = hash53(`${base}|${n}`);
    return { ...t, import_id: `${prefix}:${h}` };
  });
}

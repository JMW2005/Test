// Zero-based budget math.
//
// For each spending category and month:
//   available = carryover + assigned + activity
// Positive available rolls into the next month. A negative balance (overspending)
// does not roll over: it is covered by Ready to Assign in the following month.
//
// Ready to Assign for month M =
//   income categorized to "Ready to Assign" dated on or before the end of M
//   - everything assigned in months up to and including M
//   - overspending left uncovered in months before M

export const monthRe = /^\d{4}-(0[1-9]|1[0-2])$/;

export function nextMonth(m) {
  let [y, mo] = m.split('-').map(Number);
  mo++;
  if (mo > 12) { mo = 1; y++; }
  return `${y}-${String(mo).padStart(2, '0')}`;
}

export function monthsBetween(from, to) {
  const out = [];
  for (let m = from; m <= to; m = nextMonth(m)) out.push(m);
  return out;
}

export function currentMonth() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

export function budgetForMonth(db, userId, month) {
  const groups = db.prepare(
    'SELECT id, name, sort FROM category_groups WHERE user_id = ? AND is_internal = 0 ORDER BY sort, id'
  ).all(userId);
  const cats = db.prepare(
    'SELECT id, group_id, name, sort, hidden, is_income, target_amount FROM categories WHERE user_id = ? ORDER BY sort, id'
  ).all(userId);

  const activity = db.prepare(`
    SELECT t.category_id AS cid, substr(t.date, 1, 7) AS m, SUM(t.amount) AS s
    FROM transactions t JOIN accounts a ON a.id = t.account_id
    WHERE t.user_id = ? AND a.on_budget = 1 AND t.category_id IS NOT NULL AND substr(t.date, 1, 7) <= ?
    GROUP BY 1, 2`).all(userId, month);
  const assigned = db.prepare(
    'SELECT category_id AS cid, month AS m, amount AS s FROM assignments WHERE user_id = ? AND month <= ?'
  ).all(userId, month);

  const key = (c, m) => `${c}|${m}`;
  const act = new Map(activity.map((r) => [key(r.cid, r.m), r.s]));
  const asg = new Map(assigned.map((r) => [key(r.cid, r.m), r.s]));

  let first = month;
  for (const r of [...activity, ...assigned]) if (r.m < first) first = r.m;
  const months = monthsBetween(first, month);

  let income = 0;
  let incomeThisMonth = 0;
  let assignedTotal = 0;
  let overspentPast = 0;
  const rows = [];

  for (const c of cats) {
    if (c.is_income) {
      for (const m of months) {
        const v = act.get(key(c.id, m)) || 0;
        income += v;
        if (m === month) incomeThisMonth = v;
      }
      continue;
    }
    let carry = 0;
    let row;
    for (const m of months) {
      const a = asg.get(key(c.id, m)) || 0;
      const x = act.get(key(c.id, m)) || 0;
      assignedTotal += a;
      const avail = carry + a + x;
      if (m === month) {
        row = { assigned: a, activity: x, available: avail, carryover: carry };
      } else if (avail < 0) {
        overspentPast += -avail;
      }
      carry = Math.max(avail, 0);
    }
    row ||= { assigned: 0, activity: 0, available: 0, carryover: 0 };
    const target = c.target_amount || 0;
    rows.push({
      id: c.id,
      group_id: c.group_id,
      name: c.name,
      hidden: !!c.hidden,
      target_amount: c.target_amount,
      underfunded: target > 0 ? Math.max(0, target - row.assigned) : 0,
      ...row,
    });
  }

  const readyToAssign = income - assignedTotal - overspentPast;
  const outGroups = groups.map((g) => {
    const cs = rows.filter((r) => r.group_id === g.id);
    return {
      id: g.id,
      name: g.name,
      assigned: cs.reduce((s, r) => s + r.assigned, 0),
      activity: cs.reduce((s, r) => s + r.activity, 0),
      available: cs.reduce((s, r) => s + r.available, 0),
      categories: cs,
    };
  });

  const uncategorized = db.prepare(`
    SELECT COUNT(*) AS n FROM transactions t JOIN accounts a ON a.id = t.account_id
    WHERE t.user_id = ? AND a.on_budget = 1 AND t.category_id IS NULL`).get(userId).n;

  return {
    month,
    readyToAssign,
    summary: {
      income: incomeThisMonth,
      assigned: rows.reduce((s, r) => s + r.assigned, 0),
      activity: rows.reduce((s, r) => s + r.activity, 0),
      available: rows.reduce((s, r) => s + r.available, 0),
      overspentPrior: overspentPast,
      underfunded: rows.reduce((s, r) => s + r.underfunded, 0),
    },
    uncategorized,
    groups: outGroups,
  };
}

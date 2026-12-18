const sb = Auth.client;

// ---------- helpers ----------
// Local-date strings only: toISOString()/new Date("YYYY-MM-DD") are UTC-based and
// land a day off in timezones ahead of UTC (this site is used from Asia/Seoul).
const pad = (n) => String(n).padStart(2, "0");
const localISO = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const DEFAULT_CATEGORIES = {
  expense: ["Food", "Groceries", "Transport", "Bills", "Rent", "Health", "Shopping", "Fun", "Study", "Other"],
  income: ["Salary", "Allowance", "Gift", "Other"],
};
let CATEGORIES = { expense: DEFAULT_CATEGORIES.expense.slice(), income: DEFAULT_CATEGORIES.income.slice() };
const CURRENCIES = {
  KRW: { sym: "₩", locale: "ko-KR", digits: 0, quick: [10, 100, 1000, 5000, 10000] },
  USD: { sym: "$", locale: "en-US", digits: 2, quick: [1, 5, 20] },
  EUR: { sym: "€", locale: "de-DE", digits: 2, quick: [1, 5, 20] },
  JPY: { sym: "¥", locale: "ja-JP", digits: 0, quick: [100, 500, 1000] },
};

const state = {
  month: monthStart(new Date()),     // Date at 1st of the shown month
  rows: [],                          // this month's rows, newest first
  kind: "expense",
  category: null,
  editing: null,                     // row being edited, or null
  batch: [],                         // entries queued with "+ Add another", saved together
  prev: null,                        // last month's totals, for the comparisons
  budgets: {},                       // category (or "*" for overall) -> monthly limit
  allRows: null,                     // every entry, loaded when "Search all months" is on
  shown: [],                         // the rows the list is showing after the filters
  filter: { q: "", cat: "", kind: "", all: false },
  currency: safeGet("expenses.currency") || "KRW",
};
if (!CURRENCIES[state.currency]) state.currency = "KRW";

function safeGet(k) { try { return localStorage.getItem(k); } catch { return null; } }
function safeSet(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode etc. */ } }
function monthStart(d) { return new Date(d.getFullYear(), d.getMonth(), 1); }
function addMonths(d, n) { return new Date(d.getFullYear(), d.getMonth() + n, 1); }

const cur = () => CURRENCIES[state.currency];
function fmt(n) {
  const c = cur();
  return c.sym + new Intl.NumberFormat(c.locale, { minimumFractionDigits: c.digits, maximumFractionDigits: c.digits }).format(n);
}
function parseAmount(s) {
  const n = parseFloat(String(s).replace(/[^0-9.]/g, ""));
  return Number.isFinite(n) ? n : NaN;
}
function toast(msg) {
  const t = $("toast"); t.textContent = msg; t.classList.add("on");
  clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.remove("on"), 2200);
}
function setStatus(msg, isErr) { const s = $("status"); s.textContent = msg || ""; s.classList.toggle("error", !!isErr); }

// ---------- data ----------
async function loadMonth() {
  state.prev = null; state.trend = null;
  const start = localISO(state.month), end = localISO(addMonths(state.month, 1));
  const { data, error } = await sb.from("expenses").select("*")
    .gte("spent_on", start).lt("spent_on", end)
    .order("spent_on", { ascending: false }).order("id", { ascending: false });
  if (error) {
    state.rows = [];
    render();
    $("list").innerHTML = `<p class="empty">Couldn't load expenses (${esc(error.message)}).</p>`;
    return;
  }
  state.rows = data || [];
  render();
  loadPrev();
}

// last month's figures, for "vs last month" on the statistics
// the six months up to the one on screen: feeds "vs last month", the trend chart and the category changes
async function loadPrev() {
  const first = addMonths(state.month, -5), start = localISO(first), end = localISO(addMonths(state.month, 1));
  const { data } = await sb.from("expenses").select("spent_on, amount, kind, category").gte("spent_on", start).lt("spent_on", end);
  const months = Array.from({ length: 6 }, (_, i) => {
    const d = addMonths(first, i);
    return { key: localISO(d).slice(0, 7), label: d.toLocaleDateString("en-US", { month: "short" }), spent: 0, income: 0, n: 0, cats: new Map(), dim: new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate() };
  });
  const at = new Map(months.map((m) => [m.key, m]));
  (data || []).forEach((r) => {
    const m = at.get(r.spent_on.slice(0, 7)); if (!m) return;
    const v = Number(r.amount);
    if (r.kind === "income") m.income += v;
    else { m.spent += v; m.n++; const c = r.category || "Other"; m.cats.set(c, (m.cats.get(c) || 0) + v); }
  });
  state.trend = months;
  const p = months[4];
  state.prev = { total: p.spent, n: p.n, dim: p.dim };
  render();
}
async function loadAll() {
  const { data, error } = await sb.from("expenses").select("*").order("spent_on", { ascending: false }).order("id", { ascending: false }).limit(5000);
  state.allRows = error ? [] : data || [];
  render();
}
async function loadBudgets() {
  const { data, error } = await sb.from("expense_budgets").select("category, amount");
  if (error || !data) return;                      // table missing: budgets just stay empty
  state.budgets = Object.fromEntries(data.map((r) => [r.category, Number(r.amount)]));
  render();
}
async function persistBudgets(map) {               // tiny table: rewrite it, like the category lists
  const del = await sb.from("expense_budgets").delete().neq("category", "");
  if (del.error) return del.error;
  const rows = Object.entries(map).map(([category, amount]) => ({ category, amount }));
  return rows.length ? (await sb.from("expense_budgets").insert(rows)).error : null;
}

// ---------- editable categories ----------
async function loadCategories() {
  const { data, error } = await sb.from("expense_categories").select("kind, name, sort_order").order("sort_order").order("name");
  if (error || !data) return;                      // table missing / offline: keep the defaults
  for (const k of ["expense", "income"]) {
    const mine = data.filter((r) => r.kind === k).map((r) => r.name);
    if (mine.length) CATEGORIES[k] = mine;
  }
  renderChips(); renderCatManage();
}
async function persistCats(kind) {                 // rewrite one kind's list (tiny, so simplest and safe)
  const del = await sb.from("expense_categories").delete().eq("kind", kind);
  if (del.error) return del.error;
  const rows = CATEGORIES[kind].map((name, i) => ({ kind, name, sort_order: i }));
  if (!rows.length) return null;
  return (await sb.from("expense_categories").insert(rows)).error;
}
function catFail(err) { toast("Couldn't save categories"); setStatus(err.message, true); loadCategories(); }
function renderCatManage() {
  const box = $("cat-manage"); if (box.hidden) return;
  $("cat-rows").innerHTML = CATEGORIES[state.kind].map((c, i) =>
    `<div class="cat-row"><input type="text" value="${esc(c)}" maxlength="40" data-i="${i}" data-old="${esc(c)}" aria-label="Category name" /><button type="button" class="b-del" data-i="${i}" aria-label="Remove ${esc(c)}">✕</button></div>`).join("");
}

// ---------- rendering ----------
function render() {
  const mLabel = state.month.toLocaleDateString("en-US", { month: "long", year: "numeric" });
  $("month-label").textContent = mLabel;
  $("next-month").disabled = state.month >= monthStart(new Date());

  const spent = state.rows.filter((r) => r.kind === "expense");
  const income = state.rows.filter((r) => r.kind === "income");
  const sum = (a) => a.reduce((t, r) => t + Number(r.amount), 0);
  const totalSpent = sum(spent), totalIncome = sum(income);

  $("total-spent").textContent = fmt(totalSpent);
  $("total-sub").textContent = state.month.getTime() === monthStart(new Date()).getTime() ? "spent this month" : `spent in ${mLabel}`;
  $("net-row").hidden = income.length === 0;
  $("total-income").textContent = fmt(totalIncome);
  $("total-net").textContent = fmt(totalIncome - totalSpent);

  // category donut (a category keeps one colour everywhere) + daily bars for the month
  const byCat = new Map();
  spent.forEach((r) => byCat.set(r.category || "Other", (byCat.get(r.category || "Other") || 0) + Number(r.amount)));
  const cats = [...byCat.entries()].sort((a, b) => b[1] - a[1]);
  const dh = $("ex-donut"); dh.innerHTML = "";
  if (cats.length) {
    const segs = cats.map(([label, value]) => ({ label, value, color: Charts.slotColor(label, Charts.EXPENSE_SLOTS) }));
    const host = document.createElement("div"); host.className = "ring-host"; dh.append(host);
    Charts.donut(host, { segments: segs, size: 170, big: short(totalSpent), small: cur().sym,
      tipValue: (sg, sh) => `${fmt(sg.value)} · ${Math.round(sh * 100)}%` });
    dh.append(Charts.legend(segs.map((s) => ({ label: s.label, color: s.color, text: `${fmt(s.value)} · ${Math.round((s.value / totalSpent) * 100)}%` }))));
  }
  const dim = new Date(state.month.getFullYear(), state.month.getMonth() + 1, 0).getDate();
  const perDay = Array.from({ length: dim }, (_, i) => 0);
  spent.forEach((r) => { perDay[Number(r.spent_on.slice(8, 10)) - 1] += Number(r.amount); });
  $("daily-card").hidden = !spent.length;
  Charts.bar($("ex-daily"), { values: perDay, height: 170, xTick: (i) => ((i + 1) % 5 === 1 || i === dim - 1 ? String(i + 1) : ""),
    fmtLabel: (v) => Charts.compact(v), tipTitle: (i) => `${state.month.toLocaleDateString("en-US", { month: "short" })} ${i + 1}`, tipValue: (i) => fmt(perDay[i]) });

  renderStats(spent, perDay, cats, dim, totalSpent);
  renderTrends(spent, cats, dim);
  renderBudgets(byCat, dim);
  renderList(mLabel);
}

// ---------- statistics ----------
const isCurrentMonth = () => state.month.getTime() === monthStart(new Date()).getTime();
const short = (v) => { const a = Math.abs(v); return a >= 1e9 ? (v / 1e9).toFixed(1).replace(/\.0$/, "") + "B" : a >= 1e6 ? (v / 1e6).toFixed(1).replace(/\.0$/, "") + "M" : Charts.compact(v); };
const dayLabel = (d) => new Date(d + "T00:00:00").toLocaleDateString("en-US", { month: "short", day: "numeric" });
// spending going up is bad news, so the colours are the other way round from a gain
function vsLast(now, before, what) {
  if (before == null || !Number.isFinite(before) || (!now && !before)) return { cls: "", text: "no data for last month" };
  const d = now - before;
  if (!Math.round(d)) return { cls: "", text: `same as ${what}` };
  return { cls: d > 0 ? "bad" : "good", text: `${d > 0 ? "▲" : "▼"} ${fmt(Math.abs(d))} vs ${what}` };
}
function renderStats(spent, perDay, cats, dim, total) {
  const cur = isCurrentMonth(), elapsed = cur ? new Date().getDate() : dim;
  const prev = state.prev && state.prev.n ? state.prev : null, prevAvg = prev ? prev.total / prev.dim : null;
  const avg = total / elapsed;
  const best = perDay.reduce((m, v, i) => (v > m.v ? { v, i } : m), { v: 0, i: -1 });
  const idle = perDay.slice(0, elapsed).filter((v) => !v).length;
  const fixed = spent.filter((r) => ["Rent", "Bills"].includes(r.category)).reduce((t, r) => t + Number(r.amount), 0);
  const card = (label, value, delta, foot, hero) => `<div class="stat${hero ? " hero" : ""}"><span class="stat-l">${esc(label)}</span><span class="stat-v" title="${esc(value)}">${esc(value)}</span>`
    + (delta ? `<span class="stat-d ${delta.cls}">${esc(delta.text)}</span>` : "") + `<span class="stat-f">${esc(foot || "")}</span></div>`;
  const dAvg = vsLast(avg, prevAvg, "last month");
  const top = cats[0];
  $("stat-grid").innerHTML = !spent.length ? "" : [
    card("Daily average", fmt(avg), dAvg, fixed && fixed < total ? `${fmt((total - fixed) / elapsed)}/day without rent & bills` : `over ${elapsed} day${elapsed === 1 ? "" : "s"}`, true),
    cur ? card("Month-end pace", fmt(avg * dim), vsLast(avg * dim, prev ? prev.total : null, "last month"), `at ${fmt(avg)} a day`)
        : card("Month total", fmt(total), vsLast(total, prev ? prev.total : null, "the month before"), `${spent.length} purchase${spent.length === 1 ? "" : "s"}`),
    card("Biggest day", best.i < 0 ? "–" : fmt(best.v), null, best.i < 0 ? "" : dayLabel(`${localISO(state.month).slice(0, 8)}${pad(best.i + 1)}`)),
    card("No-spend days", String(idle), null, `of ${elapsed} days${cur ? " so far" : ""}`),
    card("Per purchase", fmt(total / spent.length), vsLast(total / spent.length, prev ? prev.total / prev.n : null, "last month"), `${spent.length} purchase${spent.length === 1 ? "" : "s"}`),
    card("Top category", top ? top[0] : "–", null, top ? `${fmt(top[1])} · ${Math.round((top[1] / total) * 100)}% of spending` : ""),
  ].join("");
}

// ---------- trends ----------
function renderTrends(spent, cats, dim) {
  const T = state.trend;
  $("trends").hidden = !T;
  if (!T) return;
  // six months of spending, the one on screen highlighted
  const vals = T.map((m) => m.spent), avg = vals.reduce((a, b) => a + b, 0) / 6, now = T[5];
  $("trend-sub").textContent = `average ${fmt(avg)} a month`;
  Charts.bar($("ex-trend"), { values: vals, height: 190, highlight: 5, xTick: (i) => T[i].label, fmtLabel: short, fmtTick: short,
    emptyText: "No spending in the last six months", tipTitle: (i) => new Date(T[i].key + "-01T00:00:00").toLocaleDateString("en-US", { month: "long", year: "numeric" }),
    tipValue: (i) => `${fmt(T[i].spent)} spent${T[i].income ? ` · ${fmt(T[i].income)} income` : ""}` });
  $("trend-rows").innerHTML = T.slice().reverse().map((m) => `<div class="tr-cell${m === now ? " on" : ""}"><b>${esc(m.label)} · ${fmt(m.spent)}</b>${m.income ? `income ${fmt(m.income)} · net ${fmt(m.income - m.spent)}` : "no income logged"}</div>`).join("");

  // average per weekday, Monday first, over the days of this month that have happened
  const cur = isCurrentMonth(), elapsed = cur ? new Date().getDate() : dim, y = state.month.getFullYear(), mo = state.month.getMonth();
  const sums = Array(7).fill(0), counts = Array(7).fill(0);
  for (let d = 1; d <= elapsed; d++) counts[new Date(y, mo, d).getDay()]++;
  spent.forEach((r) => { sums[new Date(r.spent_on + "T00:00:00").getDay()] += Number(r.amount); });
  const order = [1, 2, 3, 4, 5, 6, 0], names = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"], full = ["Sundays", "Mondays", "Tuesdays", "Wednesdays", "Thursdays", "Fridays", "Saturdays"];
  const wd = order.map((d) => (counts[d] ? sums[d] / counts[d] : 0)), top = wd.indexOf(Math.max(...wd));
  Charts.bar($("ex-weekday"), { values: wd, height: 190, highlight: top, xTick: (i) => names[order[i]], fmtLabel: short, fmtTick: short,
    emptyText: "No spending this month yet", tipTitle: (i) => full[order[i]], tipValue: (i) => `${fmt(wd[i])} on average · ${counts[order[i]]} day${counts[order[i]] === 1 ? "" : "s"}` });
  $("wd-sub").textContent = "average per day";
  $("wd-note").textContent = Math.max(...wd) > 0 ? `You spend the most on ${full[order[top]]}: ${fmt(wd[top])} on average.` : "";

  // which categories moved most against last month
  const prevC = T[4].cats, nowC = T[5].cats, names2 = new Set([...nowC.keys(), ...prevC.keys()]);
  const rows = [...names2].map((c) => ({ c, now: nowC.get(c) || 0, was: prevC.get(c) || 0 })).map((r) => ({ ...r, d: r.now - r.was })).filter((r) => Math.round(r.d));
  const up = rows.filter((r) => r.d > 0).sort((a, b) => b.d - a.d).slice(0, 5), down = rows.filter((r) => r.d < 0).sort((a, b) => a.d - b.d).slice(0, 5);
  const line = (r, cls) => `<div class="cc-row"><span class="nm">${esc(r.c)}</span><span class="dv ${cls}">${r.d > 0 ? "+" : "−"}${fmt(Math.abs(r.d))}</span>`
    + `<small>${fmt(r.now)} this month</small><small>${r.was ? `${r.d > 0 ? "+" : "−"}${Math.round((Math.abs(r.d) / r.was) * 100)}% vs ${fmt(r.was)}` : "new this month"}</small></div>`;
  $("cc-sub").textContent = `${T[5].label} vs ${T[4].label}`;
  $("cc-grid").innerHTML = !rows.length ? `<p class="empty">No category changes to compare yet.</p>`
    : `<div class="cc-col"><h3>Spending more on</h3>${up.length ? up.map((r) => line(r, "up")).join("") : `<p class="fineprint">Nothing went up.</p>`}</div>`
    + `<div class="cc-col"><h3>Spending less on</h3>${down.length ? down.map((r) => line(r, "dn")).join("") : `<p class="fineprint">Nothing went down.</p>`}</div>`;
}

// ---------- budgets ----------
function renderBudgets(byCat, dim) {
  const b = state.budgets, keys = ["*", ...CATEGORIES.expense.filter((c) => b[c])], active = keys.filter((k) => b[k]);
  const spentAll = [...byCat.values()].reduce((t, v) => t + v, 0), left = isCurrentMonth() ? dim - new Date().getDate() + 1 : 0;
  $("budget-bars").innerHTML = !active.length ? `<p class="fineprint" style="margin-top:10px">No budgets yet. Press Edit to set a monthly limit for everything or for a category.</p>` : active.map((k) => {
    const spent = k === "*" ? spentAll : byCat.get(k) || 0, limit = b[k], ratio = spent / limit, over = spent > limit;
    const note = over ? `Over by ${fmt(spent - limit)}` : k === "*" && left > 0 ? `${fmt((limit - spent) / left)} a day left for ${left} day${left === 1 ? "" : "s"}` : `${fmt(limit - spent)} left`;
    return `<div class="bg-row"><div class="bg-top"><span>${k === "*" ? "Everything" : esc(k)}</span><span>${fmt(spent)} / ${fmt(limit)}</span></div>`
      + `<div class="bg-bar ${over ? "over" : ratio >= 0.8 ? "warn" : ""}" role="progressbar" aria-valuenow="${Math.round(ratio * 100)}" aria-valuemin="0" aria-valuemax="100"><i style="width:${Math.min(100, ratio * 100)}%"></i></div>`
      + `<div class="bg-note${over ? " over" : ""}">${over ? "⚠ " : ""}${note}</div></div>`;
  }).join("");
}
function openBudgetForm(on) {
  $("budget-form").hidden = !on; $("budget-bars").hidden = on; $("budget-edit").hidden = on;
  if (!on) return;
  $("budget-fields").innerHTML = ["*", ...CATEGORIES.expense].map((k) =>
    `<label class="bg-field"><span>${k === "*" ? "Everything" : esc(k)}</span><input type="text" inputmode="decimal" data-cat="${esc(k)}" placeholder="No limit" value="${state.budgets[k] ? String(state.budgets[k]) : ""}" autocomplete="off" /></label>`).join("");
}

// ---------- the list, with search and filters ----------
function visibleRows() {
  const f = state.filter, q = f.q.trim().toLowerCase();
  const base = f.all ? state.allRows || [] : state.rows;
  return base.filter((r) => (!f.kind || r.kind === f.kind) && (!f.cat || (r.category || "Other") === f.cat)
    && (!q || `${r.category || "Other"} ${r.note || ""}`.toLowerCase().includes(q)));
}
function renderList(mLabel) {
  const f = state.filter, filtering = !!(f.q.trim() || f.cat || f.kind);
  // category menu: everything in the lists plus whatever old entries still carry
  const seen = new Set([...CATEGORIES.expense, ...CATEGORIES.income, ...(f.all ? state.allRows || [] : state.rows).map((r) => r.category || "Other")]);
  const sel = $("f-cat"), want = f.cat;
  sel.innerHTML = `<option value="">All categories</option>` + [...seen].sort().map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join("");
  sel.value = seen.has(want) ? want : "";
  $("list-title").textContent = f.all ? "All months" : "This month";
  state.shown = visibleRows();
  const sumEl = $("f-sum"), rows = state.shown;
  sumEl.hidden = !(filtering || f.all);
  if (!sumEl.hidden) {
    const out = rows.filter((r) => r.kind === "expense").reduce((t, r) => t + Number(r.amount), 0), inc = rows.filter((r) => r.kind === "income").reduce((t, r) => t + Number(r.amount), 0);
    sumEl.textContent = f.all && state.allRows === null ? "Loading…" : `${rows.length} entr${rows.length === 1 ? "y" : "ies"} · ${fmt(out)} spent${inc ? ` · ${fmt(inc)} income` : ""}`;
  }
  const list = $("list");
  if (rows.length === 0) { list.innerHTML = `<p class="empty">${filtering ? "Nothing matches." : f.all ? "Nothing logged yet." : `Nothing logged in ${esc(mLabel)} yet.`}</p>`; return; }
  const CAP = 300, days = new Map();
  rows.slice(0, CAP).forEach((r) => { if (!days.has(r.spent_on)) days.set(r.spent_on, []); days.get(r.spent_on).push(r); });
  list.innerHTML = [...days.entries()].map(([d, rows]) => {
    const dayTotal = rows.reduce((t, r) => t + (r.kind === "expense" ? Number(r.amount) : 0), 0);
    const dt = new Date(d + "T00:00:00");
    const label = dt.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
    return `<div class="day"><div class="day-head"><span>${label}</span><span>${dayTotal ? fmt(dayTotal) : ""}</span></div>` +
      rows.map((r) => `<button type="button" class="tx" data-id="${r.id}">
        <span class="cat">${esc(r.category || "Other")}</span>
        <span class="amt ${r.kind}">${r.kind === "income" ? "+" : ""}${fmt(Number(r.amount))}</span>
        ${r.note ? `<span class="note">${esc(r.note)}</span>` : ""}
      </button>`).join("") + `</div>`;
  }).join("") + (rows.length > CAP ? `<p class="empty">Showing the newest ${CAP} of ${rows.length}. Narrow the search to see the rest.</p>` : "");
}

function renderChips() {
  const cats = CATEGORIES[state.kind];
  if (!cats.includes(state.category)) state.category = null;
  $("cat-chips").innerHTML = cats.map((c) => `<button type="button" class="chip${state.category === c ? " on" : ""}" data-cat="${esc(c)}">${esc(c)}</button>`).join("");
}
function renderQuick() {
  $("quick").innerHTML = cur().quick.map((n) => `<button type="button" data-add="${n}">+${new Intl.NumberFormat(cur().locale).format(n)}</button>`).join("");
  $("cur-sym").textContent = cur().sym;
}
function setKind(kind) {
  state.kind = kind;
  document.querySelectorAll("#kind-seg button").forEach((b) => b.classList.toggle("on", b.dataset.kind === kind));
  renderChips(); renderCatManage();
}

// ---------- form ----------
function resetForm() {
  state.editing = null;
  $("amount").value = ""; $("note").value = ""; $("date").value = localISO();
  state.category = null;
  setKind("expense");
  $("entry-title").textContent = "Add";
  $("save").textContent = "Save";
  $("cancel-edit").hidden = true; $("delete").hidden = true;
  setStatus(""); renderBatch();
}
function startEdit(row) {
  state.editing = row;
  $("amount").value = String(Number(row.amount));
  $("note").value = row.note || "";
  $("date").value = row.spent_on;
  state.category = row.category;
  setKind(row.kind);
  state.category = row.category; renderChips();
  $("entry-title").textContent = "Edit";
  $("save").textContent = "Update";
  $("cancel-edit").hidden = false; $("delete").hidden = false;
  setStatus(""); renderBatch();
  $("entry").scrollIntoView({ behavior: "smooth", block: "start" });
}

// the entry currently typed in the form, or null (with a message) if it isn't valid
function readEntry() {
  const amount = parseAmount($("amount").value), spent_on = $("date").value;
  if (!(amount > 0)) { setStatus("Enter an amount.", true); $("amount").focus(); return null; }
  if (!spent_on) { setStatus("Pick a date.", true); return null; }
  return { spent_on, amount, kind: state.kind, category: state.category || "Other", note: $("note").value.trim() || null };
}

// Queue the current entry and clear amount/note/category; date and type stay for the next one.
function addAnother() {
  if (state.editing) return;
  const e = readEntry(); if (!e) return;
  state.batch.push(e);
  $("amount").value = ""; $("note").value = ""; state.category = null; renderChips();
  setStatus(""); renderBatch(); $("amount").focus();
}
function renderBatch() {
  const n = state.batch.length, editing = !!state.editing;
  $("add-another").hidden = editing;
  $("batch").hidden = !n || editing;
  $("save").textContent = editing ? "Update" : n ? `Save all (${n}${$("amount").value.trim() ? "+1" : ""})` : "Save";
  if (!n) return;
  const spent = state.batch.filter((e) => e.kind === "expense").reduce((t, e) => t + e.amount, 0);
  $("batch-count").textContent = `${n} queued`;
  $("batch-total").textContent = `${fmt(spent)} spent`;
  $("batch-list").innerHTML = state.batch.map((e, i) =>
    `<div class="batch-row"><span class="b-main">${e.kind === "income" ? "+" : ""}${fmt(e.amount)} <em>${esc(e.category)}${e.note ? " · " + esc(e.note) : ""}</em></span><span class="b-date">${esc(e.spent_on.slice(5))}</span><button type="button" class="b-del" data-i="${i}" aria-label="Remove">✕</button></div>`).join("");
}

async function save() {
  let payloads;
  if (state.editing) { const e = readEntry(); if (!e) return; payloads = [e]; }
  else {
    // queued entries, plus whatever is typed in the form right now
    payloads = state.batch.slice();
    if ($("amount").value.trim() || !payloads.length) { const e = readEntry(); if (!e) return; payloads.push(e); }
  }

  const btn = $("save"); btn.disabled = true;
  setStatus("Saving…");
  const q = state.editing
    ? sb.from("expenses").update(payloads[0]).eq("id", state.editing.id)
    : sb.from("expenses").insert(payloads);
  const { error } = await q;
  btn.disabled = false;
  if (error) { setStatus(`Couldn't save: ${error.message}`, true); return; }

  const wasEdit = !!state.editing;
  // jump to the month of the latest saved entry so it's visible
  const latest = payloads.map((p) => p.spent_on).sort().pop();
  state.month = monthStart(new Date(latest + "T00:00:00"));
  state.batch = [];
  resetForm();
  toast(wasEdit ? "Updated" : payloads.length > 1 ? `Saved ${payloads.length} entries` : "Saved");
  state.allRows = null; if (state.filter.all) loadAll();
  await loadMonth();
}

async function remove() {
  if (!state.editing) return;
  if (!confirm("Delete this entry?")) return;
  const { error } = await sb.from("expenses").delete().eq("id", state.editing.id);
  if (error) { setStatus(`Couldn't delete: ${error.message}`, true); return; }
  resetForm(); toast("Deleted");
  state.allRows = null; if (state.filter.all) loadAll();
  await loadMonth();
}

// ---------- CSV export ----------
function csvCell(v) { const s = String(v ?? ""); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; }
function downloadCsv(rows, name) {
  const head = ["date", "type", "category", "amount", "note"];
  const lines = [head.join(",")].concat(rows.map((r) => [r.spent_on, r.kind, r.category, r.amount, r.note].map(csvCell).join(",")));
  const blob = new Blob(["﻿" + lines.join("\n")], { type: "text/csv;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
}
async function exportAll() {
  const { data, error } = await sb.from("expenses").select("*").order("spent_on").order("id");
  if (error) { toast("Export failed"); return; }
  downloadCsv(data || [], `expenses-all-${localISO()}.csv`);
}

// ---------- wiring ----------
$("prev-month").onclick = () => { state.month = addMonths(state.month, -1); loadMonth(); };
$("next-month").onclick = () => { if (state.month < monthStart(new Date())) { state.month = addMonths(state.month, 1); loadMonth(); } };
$("month-label").onclick = () => { state.month = monthStart(new Date()); loadMonth(); };
$("kind-seg").onclick = (e) => { const b = e.target.closest("button[data-kind]"); if (b) setKind(b.dataset.kind); };
$("cat-chips").onclick = (e) => {
  const b = e.target.closest("button[data-cat]"); if (!b) return;
  state.category = state.category === b.dataset.cat ? null : b.dataset.cat; renderChips();
};
$("quick").onclick = (e) => {
  const b = e.target.closest("button[data-add]"); if (!b) return;
  const n = (parseAmount($("amount").value) || 0) + Number(b.dataset.add);
  $("amount").value = String(n);
};
$("cat-edit").onclick = () => {
  const box = $("cat-manage"); box.hidden = !box.hidden;
  $("cat-edit").textContent = box.hidden ? "Edit" : "Done"; renderCatManage();
};
$("cat-add").onsubmit = async (e) => {
  e.preventDefault();
  const name = $("cat-new").value.trim(), list = CATEGORIES[state.kind];
  if (!name || list.some((c) => c.toLowerCase() === name.toLowerCase())) { $("cat-new").value = ""; return; }
  list.push(name); $("cat-new").value = ""; renderChips(); renderCatManage();
  const err = await persistCats(state.kind); if (err) catFail(err);
};
$("cat-rows").onchange = async (e) => {           // rename
  const inp = e.target.closest("input[data-old]"); if (!inp) return;
  const kind = state.kind, list = CATEGORIES[kind], old = inp.dataset.old, name = inp.value.trim();
  if (!name || name === old || list.some((c, i) => i !== Number(inp.dataset.i) && c.toLowerCase() === name.toLowerCase())) { inp.value = old; return; }
  list[Number(inp.dataset.i)] = name;
  if (state.category === old) state.category = name;
  renderChips(); renderCatManage();
  let err = await persistCats(kind);
  if (!err) err = (await sb.from("expenses").update({ category: name }).eq("kind", kind).eq("category", old)).error;
  if (err) return catFail(err);
  toast("Renamed"); loadMonth();
};
$("cat-rows").onclick = async (e) => {            // remove (no popup; old entries keep their label)
  const b = e.target.closest("button.b-del"); if (!b) return;
  const list = CATEGORIES[state.kind];
  if (list.length <= 1) { toast("Keep at least one category"); return; }
  const [gone] = list.splice(Number(b.dataset.i), 1);
  if (state.category === gone) state.category = null;
  renderChips(); renderCatManage();
  const err = await persistCats(state.kind); if (err) catFail(err);
};
$("clear-amt").onclick = () => { $("amount").value = ""; $("amount").focus(); };
$("amount").addEventListener("input", (e) => { e.target.value = e.target.value.replace(/[^0-9.]/g, ""); });
$("amount").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); save(); } });
$("note").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); save(); } });
$("save").onclick = save;
$("add-another").onclick = addAnother;
$("amount").addEventListener("input", renderBatch);
$("batch-list").onclick = (e) => {
  const b = e.target.closest("button.b-del"); if (!b) return;
  state.batch.splice(Number(b.dataset.i), 1); renderBatch();
};
$("cancel-edit").onclick = () => { resetForm(); };
$("delete").onclick = remove;
$("list").onclick = (e) => {
  const b = e.target.closest("button.tx"); if (!b) return;
  const row = state.shown.find((r) => String(r.id) === b.dataset.id); if (row) startEdit(row);
};
$("currency").value = state.currency;
$("currency").onchange = (e) => { state.currency = e.target.value; safeSet("expenses.currency", state.currency); renderQuick(); render(); };
$("export-month").onclick = () => downloadCsv(state.rows.slice().reverse(), `expenses-${localISO(state.month).slice(0, 7)}.csv`);
$("export-all").onclick = exportAll;

$("budget-edit").onclick = () => openBudgetForm(true);
$("budget-cancel").onclick = () => openBudgetForm(false);
$("budget-form").onsubmit = async (e) => {
  e.preventDefault();
  const map = {};
  document.querySelectorAll("#budget-fields input").forEach((i) => { const n = parseAmount(i.value); if (n > 0) map[i.dataset.cat] = n; });
  const err = await persistBudgets(map);
  if (err) { toast("Couldn't save budgets"); loadBudgets(); return; }
  state.budgets = map; openBudgetForm(false); render(); toast("Budgets saved");
};
$("f-q").oninput = (e) => { state.filter.q = e.target.value; renderList($("month-label").textContent); };
$("f-cat").onchange = (e) => { state.filter.cat = e.target.value; renderList($("month-label").textContent); };
$("f-kind").onchange = (e) => { state.filter.kind = e.target.value; renderList($("month-label").textContent); };
$("f-all").onchange = (e) => { state.filter.all = e.target.checked; if (e.target.checked && state.allRows === null) loadAll(); else render(); };

renderQuick();
resetForm();
loadMonth();
loadCategories();
loadBudgets();

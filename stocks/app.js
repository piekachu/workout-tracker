const sb = Auth.client;

// ---------- helpers ----------
const pad = (n) => String(n).padStart(2, "0");
const localISO = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
function el(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) { if (k === "class") e.className = v; else if (k.startsWith("on")) e.addEventListener(k.slice(2), v); else e.setAttribute(k, v); }
  kids.flat().forEach((c) => c != null && c !== "" && e.append(c));
  return e;
}
function safeGet(k) { try { return localStorage.getItem(k); } catch { return null; } }
function safeSet(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode */ } }
function safeJSON(k, fallback) { try { return JSON.parse(safeGet(k)) ?? fallback; } catch { return fallback; } }

// money: each stock in its own currency; totals in won
const CUR = { KRW: ["₩", 0], USD: ["$", 2], JPY: ["¥", 0], EUR: ["€", 2], GBP: ["£", 2], HKD: ["HK$", 2], CNY: ["CN¥", 2] };
function money(v, cur = "KRW", o = {}) {
  if (v == null || !Number.isFinite(v)) return "—";
  const [sym, d] = CUR[cur] || [cur + " ", 2], dd = o.digits ?? d;
  const sign = v < 0 ? "−" : o.plus && v > 0 ? "+" : "";
  return sign + sym + new Intl.NumberFormat("en-US", { minimumFractionDigits: dd, maximumFractionDigits: dd }).format(Math.abs(v));
}
const pct = (v, plus = true) => (v == null || !Number.isFinite(v) ? "—" : (v > 0 && plus ? "+" : v < 0 ? "−" : "") + Math.abs(v).toFixed(2) + "%");
const tone = (v) => (v > 0 ? "gain" : v < 0 ? "loss" : "");
// 12,127,154 -> 12.1M, 850,000 -> 850K: short enough for chart axes and the donut centre
const short = (v) => { const a = Math.abs(v); return a >= 1e9 ? (v / 1e9).toFixed(1).replace(/\.0$/, "") + "B" : a >= 1e6 ? (v / 1e6).toFixed(1).replace(/\.0$/, "") + "M" : a >= 1e4 ? Math.round(v / 1e3) + "K" : String(Math.round(v)); };
const num = (q) => new Intl.NumberFormat("en-US", { maximumFractionDigits: 6 }).format(q);
const parseNum = (s) => { const n = parseFloat(String(s).replace(/[^0-9.]/g, "")); return Number.isFinite(n) ? n : NaN; };
const guessCur = (sym) => (/\.(KS|KQ)$/i.test(sym) ? "KRW" : /\.T$/i.test(sym) ? "JPY" : /\.(L)$/i.test(sym) ? "GBP" : /\.HK$/i.test(sym) ? "HKD" : "USD");

// ---------- state ----------
const state = {
  trades: [], watch: [],
  quotes: safeJSON("stocks.quotes", { at: 0, q: {} }).q,     // last prices we got, shown at once while fresh ones load
  at: safeJSON("stocks.quotes", { at: 0 }).at,
  manual: safeJSON("stocks.manual", {}),                     // prices typed in by hand when none could be fetched
  err: "", loading: false,
  tab: safeGet("stocks.tab") || "holdings", sym: "",         // sym = trades filter
  range: safeGet("stocks.range") || "6mo", hist: {},
  loaded: false,
};
if (!["holdings", "watch", "trades", "charts"].includes(state.tab)) state.tab = "holdings";
if (safeGet("stocks.kr") === "1") document.body.classList.add("kr");

let toastT;
function toast(msg, action) {
  const t = $("toast"); t.innerHTML = ""; t.append(document.createTextNode(msg));
  if (action) t.append(el("button", { type: "button", onclick: () => { t.classList.remove("on"); action.fn(); } }, action.label));
  t.classList.add("on"); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove("on"), action ? 6000 : 2400);
}

// ---------- prices ----------
const fxKey = (cur) => `${cur}KRW=X`;
const quoteOf = (sym) => state.quotes[sym] && !state.quotes[sym].error ? state.quotes[sym] : null;
const curOf = (sym) => (quoteOf(sym) && quoteOf(sym).currency) || guessCur(sym);
const nameOf = (sym) => (quoteOf(sym) && quoteOf(sym).name) || sym;
const priceOf = (sym) => (quoteOf(sym) ? quoteOf(sym).price : state.manual[sym] > 0 ? state.manual[sym] : null);
const prevOf = (sym) => (quoteOf(sym) ? quoteOf(sym).prev : null);
function rateOf(cur) { if (cur === "KRW") return 1; const q = quoteOf(fxKey(cur)); return q ? q.price : null; }
const toKRW = (v, cur) => { const r = rateOf(cur); return v == null || r == null ? null : v * r; };

async function call(body) {
  const { data, error } = await sb.functions.invoke("quotes", { body });
  if (error) throw new Error(error.message || "request failed");
  if (data && data.error) throw new Error(data.error);
  return data;
}
async function refresh() {
  const syms = new Set([...state.trades.map((t) => t.symbol), ...state.watch.map((w) => w.symbol)]);
  if (!syms.size) { state.err = ""; render(); return; }
  syms.add(fxKey("USD"));
  state.loading = true; state.err = ""; renderStatus();
  try {
    let data = await call({ action: "quote", symbols: [...syms] });
    const merge = (qs) => { for (const [s, q] of Object.entries(qs)) if (!q.error || !state.quotes[s]) state.quotes[s] = q; };
    merge(data.quotes);
    const need = [...new Set(Object.values(state.quotes).map((q) => q.currency).filter((c) => c && c !== "KRW" && !quoteOf(fxKey(c))))].map(fxKey);
    if (need.length) merge((await call({ action: "quote", symbols: need })).quotes);
    state.at = data.at || Date.now();
    safeSet("stocks.quotes", JSON.stringify({ at: state.at, q: state.quotes }));
    const failed = [...syms].filter((s) => state.quotes[s] && state.quotes[s].error);
    if (failed.length) state.err = `No price for ${failed.map((s) => s.replace("=X", "")).join(", ")}`;
  } catch (e) {
    state.err = "Couldn't update prices" + (/not found|404|FunctionsFetch/i.test(String(e.message)) ? " (is the price service deployed?)" : "");
  }
  state.loading = false; render();
}

// ---------- data ----------
async function loadTrades() {
  const { data, error } = await sb.from("stock_trades").select("*").order("traded_on").order("id");
  if (error) { state.err = "Couldn't load your trades. Has the stocks migration been applied?"; state.trades = []; } else state.trades = data || [];
}
async function loadWatch() {
  const { data, error } = await sb.from("stock_watch").select("*").order("created_at");
  state.watch = error ? [] : data || [];
}

// ---------- positions: moving-average cost ----------
function positions() {
  const map = new Map();
  const sorted = state.trades.slice().sort((a, b) => a.traded_on.localeCompare(b.traded_on) || a.id - b.id);
  for (const t of sorted) {
    const p = map.get(t.symbol) || { symbol: t.symbol, qty: 0, cost: 0, realized: 0, first: t.traded_on, last: t.traded_on, over: false };
    const q = Number(t.qty), pr = Number(t.price), fee = Number(t.fee || 0);
    if (t.side === "buy") { p.cost += q * pr + fee; p.qty += q; }
    else {
      const avg = p.qty > 0 ? p.cost / p.qty : 0, sq = Math.min(q, p.qty);
      if (q > p.qty + 1e-9) p.over = true;
      p.realized += q * pr - fee - avg * sq; p.cost -= avg * sq; p.qty -= sq;
    }
    if (p.qty < 1e-9) { p.qty = 0; p.cost = 0; }
    p.last = t.traded_on; map.set(t.symbol, p);
  }
  return [...map.values()].map((p) => {
    const cur = curOf(p.symbol), price = priceOf(p.symbol), prev = prevOf(p.symbol);
    const value = price != null ? p.qty * price : null, unreal = value != null ? value - p.cost : null;
    return { ...p, cur, price, prev, avg: p.qty ? p.cost / p.qty : null, value, unreal, ret: p.cost && unreal != null ? (unreal / p.cost) * 100 : null,
      day: prev != null && price != null ? p.qty * (price - prev) : null, dayPct: prev ? ((price - prev) / prev) * 100 : null,
      valueKRW: toKRW(value, cur), costKRW: toKRW(p.cost, cur), unrealKRW: toKRW(unreal, cur), dayKRW: toKRW(prev != null && price != null ? p.qty * (price - prev) : null, cur), realizedKRW: toKRW(p.realized, cur) };
  });
}
const sumOf = (rows, key) => rows.reduce((t, r) => t + (r[key] || 0), 0);

// ---------- rendering ----------
function render() {
  renderStatus(); renderStats();
  document.querySelectorAll("#tabs button").forEach((b) => b.classList.toggle("on", b.dataset.tab === state.tab));
  for (const t of ["holdings", "watch", "trades", "charts"]) $("p-" + t).hidden = state.tab !== t;
  if (state.tab === "holdings") renderHoldings();
  if (state.tab === "watch") renderWatch();
  if (state.tab === "trades") renderTrades();
  if (state.tab === "charts") renderCharts();
}
function renderStatus() {
  const u = $("upd");
  u.className = "upd" + (state.err ? " err" : "");
  u.textContent = state.loading ? "Updating prices…" : state.err || (state.at ? "Prices as of " + new Date(state.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "");
  $("refresh").disabled = state.loading;
}
function renderStats() {
  const pos = positions(), held = pos.filter((p) => p.qty > 0);
  const value = sumOf(held, "valueKRW"), cost = sumOf(held, "costKRW"), unreal = sumOf(held, "unrealKRW"), day = sumOf(held, "dayKRW"), real = sumOf(pos, "realizedKRW");
  const missing = held.some((p) => p.valueKRW == null);
  const prevValue = value - day, usd = rateOf("USD");
  const card = (label, v, sub, cls, hero) => `<div class="stat${hero ? " hero" : ""}"><span class="stat-l">${label}</span><span class="stat-v ${cls || ""}">${v}</span><span class="stat-d ${cls || ""}">${sub || "&nbsp;"}</span></div>`;
  $("stats").innerHTML = !state.loaded ? "" : [
    card("Portfolio value", money(value), `${held.length} holding${held.length === 1 ? "" : "s"}${missing ? " · some prices missing" : ""}`, "", true),
    card("Today", money(day, "KRW", { plus: true }), prevValue > 0 ? pct((day / prevValue) * 100) : "", tone(day)),
    card("Total return", money(unreal, "KRW", { plus: true }), cost > 0 ? pct((unreal / cost) * 100) + " on cost" : "", tone(unreal)),
    card("Invested", money(cost), "cost of what you hold"),
    card("Realized", money(real, "KRW", { plus: true }), "from sales", tone(real)),
    card("USD / KRW", usd ? new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(usd) : "—", quoteOf(fxKey("USD")) && quoteOf(fxKey("USD")).prev ? pct(((usd - quoteOf(fxKey("USD")).prev) / quoteOf(fxKey("USD")).prev) * 100) + " today" : ""),
  ].join("");
}

function holdingRow(p, total) {
  const w = total > 0 && p.valueKRW != null ? (p.valueKRW / total) * 100 : 0;
  const priceCell = p.price != null ? `<b>${money(p.price, p.cur)}</b><small class="${tone(p.dayPct)}">${p.dayPct != null ? pct(p.dayPct) : (quoteOf(p.symbol) ? "" : "manual price")}</small>`
    : `<input class="mp" data-mp="${esc(p.symbol)}" inputmode="decimal" placeholder="set price" aria-label="Price of ${esc(p.symbol)}" />`;
  const b = el("button", { type: "button", class: "hrow", "data-sym": p.symbol, title: "Show this stock's trades" });
  b.innerHTML = `<div class="cell"><b>${esc(nameOf(p.symbol))}</b><small>${esc(p.symbol)} · ${num(p.qty)} share${p.qty === 1 ? "" : "s"}</small></div>`
    + `<div class="cell r c-avg"><b>${money(p.avg, p.cur)}</b><small>avg cost</small></div>`
    + `<div class="cell r">${priceCell}</div>`
    + `<div class="cell r"><b>${money(p.value, p.cur)}</b><small>${p.cur !== "KRW" && p.valueKRW != null ? money(p.valueKRW) : `${w.toFixed(1)}% of portfolio`}</small></div>`
    + `<div class="cell r"><b class="${tone(p.unreal)}">${money(p.unreal, p.cur, { plus: true })}</b><small class="${tone(p.ret)}">${pct(p.ret)}</small></div>`
    + `<div class="cell c-weight"><div class="w-bar" title="${w.toFixed(1)}% of portfolio"><i style="width:${Math.min(100, w)}%"></i></div></div>`;
  return b;
}
function renderHoldings() {
  const host = $("p-holdings"); host.innerHTML = "";
  if (!state.loaded) { host.append(el("p", { class: "empty" }, "Loading…")); return; }
  const pos = positions(), held = pos.filter((p) => p.qty > 0).sort((a, b) => (b.valueKRW ?? b.costKRW ?? 0) - (a.valueKRW ?? a.costKRW ?? 0));
  if (!state.trades.length) {
    host.append(el("div", { class: "empty" }, "No trades yet. Press ", el("b", {}, "+ Trade"), " and enter what you bought: the stock, how many shares and your price. Prices, value and profit or loss then fill in by themselves."));
    return;
  }
  const total = sumOf(held, "valueKRW");
  if (held.length) {
    const wrap = el("div", { class: "table" });
    wrap.innerHTML = `<div class="hrow head"><span>Stock</span><span class="r">Avg cost</span><span class="r">Price</span><span class="r">Value</span><span class="r">Return</span><span></span></div>`;
    held.forEach((p) => wrap.append(holdingRow(p, total)));
    host.append(wrap);
  } else host.append(el("div", { class: "empty" }, "You don't hold anything right now."));
  const closed = pos.filter((p) => p.qty === 0);
  if (closed.length) {
    host.append(el("div", { class: "sub-h" }, "Sold positions"));
    const wrap = el("div", { class: "table" });
    closed.sort((a, b) => b.last.localeCompare(a.last)).forEach((p) => {
      const b = el("button", { type: "button", class: "hrow", "data-sym": p.symbol });
      b.innerHTML = `<div class="cell"><b>${esc(nameOf(p.symbol))}</b><small>${esc(p.symbol)} · closed ${esc(p.last)}</small></div><div class="cell r"><b class="${tone(p.realized)}">${money(p.realized, p.cur, { plus: true })}</b><small>realized</small></div>`;
      b.style.gridTemplateColumns = "minmax(0, 1fr) auto";
      wrap.append(b);
    });
    host.append(wrap);
  }
  if (pos.some((p) => p.over)) host.append(el("p", { class: "fineprint" }, "Some sales are larger than the shares you had entered at the time. Check the dates and amounts in Trades."));
}

function renderWatch() {
  const host = $("p-watch"); host.innerHTML = "";
  host.append(el("div", { class: "toolbar" }, el("span", { class: "upd" }, "Stocks you're keeping an eye on"), el("button", { type: "button", class: "btn small primary", onclick: () => openWatch(null) }, "+ Watch")));
  if (!state.watch.length) { host.append(el("div", { class: "empty" }, "Nothing on the watchlist yet. Add a stock and, if you like, a target price. It's highlighted when the price gets there.")); return; }
  const wrap = el("div", { class: "table" });
  wrap.innerHTML = `<div class="hrow head" style="grid-template-columns:minmax(150px,1.7fr) minmax(110px,1fr) minmax(130px,1fr) minmax(130px,1.2fr)"><span>Stock</span><span class="r">Price</span><span class="r">Target</span><span class="r">Distance</span></div>`;
  state.watch.forEach((w) => {
    const price = priceOf(w.symbol), cur = curOf(w.symbol), target = w.target_price != null ? Number(w.target_price) : null, prev = prevOf(w.symbol);
    const reached = target != null && price != null && (w.target_dir === "below" ? price <= target : price >= target);
    const dist = target != null && price != null ? ((target - price) / price) * 100 : null;
    const b = el("button", { type: "button", class: "hrow", style: "grid-template-columns:minmax(150px,1.7fr) minmax(110px,1fr) minmax(130px,1fr) minmax(130px,1.2fr)", onclick: () => openWatch(w) });
    b.innerHTML = `<div class="cell"><b>${esc(nameOf(w.symbol))}</b><small>${esc(w.symbol)}${w.note ? " · " + esc(w.note) : ""}</small></div>`
      + `<div class="cell r"><b>${money(price, cur)}</b><small class="${tone(prev ? price - prev : 0)}">${prev && price != null ? pct(((price - prev) / prev) * 100) : ""}</small></div>`
      + `<div class="cell r"><b>${target != null ? money(target, cur) : "—"}</b><small>${target != null ? (w.target_dir === "below" ? "buy at or below" : "sell at or above") : "no target"}</small></div>`
      + `<div class="cell r">${reached ? `<span class="badge">target reached</span>` : dist != null ? `<b>${pct(dist)}</b><small>to go</small>` : ""}</div>`;
    wrap.append(b);
  });
  host.append(wrap);
}

function renderTrades() {
  const host = $("p-trades"); host.innerHTML = "";
  const syms = [...new Set(state.trades.map((t) => t.symbol))].sort();
  if (state.sym && !syms.includes(state.sym)) state.sym = "";
  const sel = el("select", { "aria-label": "Filter by stock", onchange: (e) => { state.sym = e.target.value; renderTrades(); } }, el("option", { value: "" }, "All stocks"), syms.map((s) => el("option", { value: s }, `${nameOf(s)} (${s})`)));
  sel.value = state.sym;
  host.append(el("div", { class: "toolbar" }, sel, el("button", { type: "button", class: "btn small primary", onclick: () => openTrade(null, state.sym) }, "+ Trade")));
  const rows = state.trades.filter((t) => !state.sym || t.symbol === state.sym).slice().reverse();
  if (!rows.length) { host.append(el("div", { class: "empty" }, state.trades.length ? "No trades for this stock." : "No trades yet.")); return; }
  const wrap = el("div", { class: "table" });
  rows.forEach((t) => {
    const cur = curOf(t.symbol), gross = Number(t.qty) * Number(t.price), fee = Number(t.fee || 0), total = t.side === "buy" ? gross + fee : gross - fee;
    const b = el("button", { type: "button", class: "trow", onclick: () => openTrade(t) });
    b.innerHTML = `<span class="cell"><small style="display:inline">${esc(t.traded_on)}</small></span><span><span class="tag ${t.side}">${t.side}</span></span>`
      + `<span class="cell"><b>${esc(nameOf(t.symbol))}</b><small>${esc(t.symbol)}${t.note ? " · " + esc(t.note) : ""}</small></span>`
      + `<span class="cell hide-s">${num(Number(t.qty))} × ${money(Number(t.price), cur)}</span><span class="cell hide-s">${fee ? "fee " + money(fee, cur) : ""}</span>`
      + `<span class="cell" style="text-align:right"><b>${money(total, cur)}</b></span>`;
    wrap.append(b);
  });
  host.append(wrap);
}

// ---------- charts ----------
const RANGES = [["1mo", "1M"], ["3mo", "3M"], ["6mo", "6M"], ["1y", "1Y"], ["5y", "5Y"]];
const SLOT = (i) => (i < 8 ? `var(--chart-${i + 1})` : "var(--text-faint)");
const utcDay = (ts) => new Date(ts * 1000).toISOString().slice(0, 10);
async function loadHistory() {
  const range = state.range, held = [...new Set(state.trades.map((t) => t.symbol))];
  if (!held.length || (state.hist[range] && Date.now() - state.hist[range].at < 10 * 60000)) return;
  const curs = new Set(held.map(curOf)); curs.delete("KRW");
  const symbols = [...held, ...[...curs].map(fxKey)];
  try { state.hist[range] = { at: Date.now(), data: (await call({ action: "history", symbols, range })).history }; }
  catch (e) { state.hist[range] = { at: 0, data: null }; state.err = "Couldn't load price history"; }
  renderStatus(); if (state.tab === "charts") renderCharts();
}
// portfolio value (in won) and money put in, for each trading day of the range
function series() {
  const h = state.hist[state.range]; if (!h || !h.data) return null;
  const trades = state.trades.slice().sort((a, b) => a.traded_on.localeCompare(b.traded_on) || a.id - b.id);
  if (!trades.length) return { dates: [], value: [], invested: [] };
  const held = [...new Set(trades.map((t) => t.symbol))];
  const days = new Set(); held.forEach((s) => { const x = h.data[s]; if (x && x.t) x.t.forEach((t) => days.add(utcDay(t))); });
  const start = trades[0].traded_on;
  let dates = [...days].filter((d) => d >= start).sort();
  if (dates.length > 320) { const k = Math.ceil(dates.length / 320); dates = dates.filter((_, i) => i % k === 0 || i === dates.length - 1); }
  const track = (key) => { const x = h.data[key]; return x && x.t ? { d: x.t.map(utcDay), c: x.c, i: 0, last: x.c[0] ?? null } : null; };
  const px = Object.fromEntries(held.map((s) => [s, track(s)])), fx = {};
  held.forEach((s) => { const c = curOf(s); if (c !== "KRW" && !fx[c]) fx[c] = track(fxKey(c)); });
  const advance = (tr, day) => { if (!tr) return null; while (tr.i < tr.d.length && tr.d[tr.i] <= day) { tr.last = tr.c[tr.i]; tr.i++; } return tr.last; };
  const qty = {}; let ti = 0, invested = 0;
  const value = [], inv = [];
  for (const day of dates) {
    const rates = {}; for (const c in fx) rates[c] = advance(fx[c], day) ?? rateOf(c);
    const rate = (c) => (c === "KRW" ? 1 : rates[c] ?? 1);
    const prices = {}; for (const s of held) prices[s] = advance(px[s], day);
    while (ti < trades.length && trades[ti].traded_on <= day) {
      const t = trades[ti++], q = Number(t.qty), g = q * Number(t.price), f = Number(t.fee || 0), r = rate(curOf(t.symbol));
      if (t.side === "buy") { qty[t.symbol] = (qty[t.symbol] || 0) + q; invested += (g + f) * r; } else { qty[t.symbol] = Math.max(0, (qty[t.symbol] || 0) - q); invested -= (g - f) * r; }
    }
    let v = 0; for (const s of held) if (qty[s] && prices[s] != null) v += qty[s] * prices[s] * rate(curOf(s));
    value.push(Math.round(v)); inv.push(Math.round(invested));
  }
  return { dates, value, invested: inv };
}
function renderCharts() {
  const host = $("p-charts"); host.innerHTML = "";
  if (!state.loaded) return;
  const pos = positions(), held = pos.filter((p) => p.qty > 0 && p.valueKRW != null).sort((a, b) => b.valueKRW - a.valueKRW);
  if (!state.trades.length) { host.append(el("div", { class: "empty" }, "Charts appear once you've entered a trade.")); return; }
  loadHistory();
  const grid = el("div", { class: "chart-grid" });

  // portfolio value over time
  const seg = el("div", { class: "seg", role: "group", "aria-label": "Time range" }, RANGES.map(([k, l]) => el("button", { type: "button", class: state.range === k ? "on" : "", onclick: () => { state.range = k; safeSet("stocks.range", k); renderCharts(); } }, l)));
  const lineHost = el("div", { class: "chart" });
  const c1 = el("div", { class: "card wide" }, el("div", { class: "card-h" }, el("h2", {}, "Portfolio value"), seg),
    el("div", { class: "legend-note" }, el("span", {}, el("i"), "Value"), el("span", {}, el("i", { class: "dash" }), "Money put in")), lineHost);
  grid.append(c1);
  const s = series();
  if (!s) lineHost.append(el("div", { class: "chart-empty" }, state.hist[state.range] ? "Couldn't load price history." : "Loading price history…"));
  else if (s.dates.length < 2) lineHost.append(el("div", { class: "chart-empty" }, "Not enough history in this range yet."));
  else {
    const n = s.dates.length, ticks = new Set([0, Math.round(n / 4), Math.round(n / 2), Math.round((3 * n) / 4), n - 1]);
    const lab = (d) => new Date(d + "T00:00:00").toLocaleDateString("en-US", state.range === "5y" ? { month: "short", year: "2-digit" } : { month: "short", day: "numeric" });
    Charts.line(lineHost, { values: s.value, base: s.invested, height: 230, xTick: (i) => (ticks.has(i) ? lab(s.dates[i]) : ""), fmtTick: short,
      tipTitle: (i) => new Date(s.dates[i] + "T00:00:00").toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", year: "numeric" }),
      tipValue: (i) => `${money(s.value[i])} · put in ${money(s.invested[i])} · ${s.invested[i] ? pct(((s.value[i] - s.invested[i]) / s.invested[i]) * 100) : "—"}` });
    c1.append(Charts.table(["Date", "Value", "Money put in"], s.dates.map((d, i) => [d, money(s.value[i]), money(s.invested[i])]).reverse().slice(0, 60)));
  }

  // what you own, by stock and by currency
  const total = sumOf(held, "valueKRW");
  const c2 = el("div", { class: "card" }, el("h2", {}, "Allocation"));
  if (!held.length) c2.append(el("div", { class: "chart-empty" }, "No priced holdings."));
  else {
    const segs = held.map((p, i) => ({ label: nameOf(p.symbol), value: p.valueKRW, color: SLOT(i) }));
    const wrap = el("div", { class: "donut-wrap" }), dh = el("div", { class: "ring-host" });
    wrap.append(dh);
    Charts.donut(dh, { segments: segs, size: 170, big: short(total), small: "₩", tipValue: (sg, sh) => `${money(sg.value)} · ${Math.round(sh * 100)}%` });
    wrap.append(Charts.legend(segs.map((x) => ({ label: x.label, color: x.color, text: `${Math.round((x.value / total) * 100)}%` }))));
    c2.append(wrap);
    const byCur = new Map(); held.forEach((p) => byCur.set(p.cur, (byCur.get(p.cur) || 0) + p.valueKRW));
    if (byCur.size > 1) { const ch = el("div", { style: "margin-top:16px" }); c2.append(el("div", { class: "sub-h" }, "By currency"), ch);
      Charts.hbar(ch, [...byCur.entries()].sort((a, b) => b[1] - a[1]).map(([label, value]) => ({ label, value })), (v) => `${Math.round((v / total) * 100)}%`); }
  }
  grid.append(c2);

  // gain or loss per stock
  const c3 = el("div", { class: "card" }, el("h2", {}, "Return by stock"));
  const gl = held.filter((p) => p.unrealKRW != null).sort((a, b) => b.unrealKRW - a.unrealKRW);
  if (!gl.length) c3.append(el("div", { class: "chart-empty" }, "No priced holdings."));
  else {
    const max = Math.max(...gl.map((p) => Math.abs(p.unrealKRW)), 1);
    gl.forEach((p) => {
      const w = (Math.abs(p.unrealKRW) / max) * 50;
      c3.append(el("div", { class: "pl-row" }, el("span", { class: "nm", title: p.symbol }, nameOf(p.symbol)),
        el("span", { class: "pl-track", title: pct(p.ret) }, el("i", { style: `${p.unrealKRW >= 0 ? `left:50%` : `right:50%`};width:${w}%;background:var(${p.unrealKRW >= 0 ? "--gain" : "--loss"})` })),
        el("span", { class: "v " + tone(p.unrealKRW) }, money(p.unrealKRW, "KRW", { plus: true }))));
    });
  }
  grid.append(c3);
  host.append(grid);
}

// ---------- stock picker (search by name or ticker) ----------
function picker(host, onPick) {
  let chosen = null, timer = 0, seq = 0;
  const input = el("input", { type: "text", placeholder: "Name or ticker, e.g. Samsung, 005930, AAPL", "aria-label": "Search for a stock", maxlength: "40" });
  const results = el("div", { class: "results" }), box = el("div", { class: "picked" });
  const show = () => { host.innerHTML = ""; if (chosen) { box.innerHTML = `<div><b>${esc(chosen.symbol)}</b><span>${esc(chosen.name || "")}</span></div>`; if (!chosen.locked) box.append(el("button", { type: "button", onclick: () => { chosen = null; show(); input.focus(); } }, "Change")); host.append(box); } else host.append(input, results); };
  const pick = (r) => { chosen = r; show(); if (onPick) onPick(r); };
  async function search() {
    const q = input.value.trim(), my = ++seq; if (q.length < 1) { results.innerHTML = ""; return; }
    results.innerHTML = `<div class="none">Searching…</div>`;
    try {
      const { results: list } = await call({ action: "search", q });
      if (my !== seq) return;
      results.innerHTML = "";
      if (!list.length) { results.append(el("div", { class: "none" }, "Nothing found.")); }
      list.forEach((r) => results.append(el("button", { type: "button", onclick: () => pick(r) }, el("span", {}, el("b", {}, r.symbol), " ", el("small", {}, r.name)), el("small", {}, r.exchange || ""))));
    } catch (e) { if (my === seq) results.innerHTML = `<div class="none">Search isn't available right now. Type the exact ticker (like AAPL or 005930.KS) and press Enter.</div>`; }
  }
  input.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(search, 350); });
  input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); const v = input.value.trim().toUpperCase(); if (/^[A-Z0-9.^=\-]{1,20}$/.test(v)) pick({ symbol: v, name: "" }); } });
  show();
  return { get: () => chosen, set: (sym, name, locked) => { chosen = sym ? { symbol: sym, name: name || nameOf(sym), locked } : null; show(); }, focus: () => input.focus() };
}

// ---------- trade sheet ----------
let editing = null, side = "buy", tPick = null;
function setSide(s) { side = s; document.querySelectorAll("#t-side button").forEach((b) => b.classList.toggle("on", b.dataset.side === s)); updateTotal(); }
function tStatus(msg, err) { const s = $("t-status"); s.textContent = msg || ""; s.classList.toggle("error", !!err); }
function updateTotal() {
  const q = parseNum($("t-qty").value), p = parseNum($("t-price").value), f = parseNum($("t-fee").value) || 0, c = tPick && tPick.get() ? curOf(tPick.get().symbol) : "KRW";
  $("t-total").textContent = q > 0 && p >= 0 ? `${side === "buy" ? "Total cost" : "Proceeds"}: ${money(side === "buy" ? q * p + f : q * p - f, c)}` : "";
}
async function showCurrentPrice(sym) {
  const box = $("t-cur"); box.hidden = true; if (!sym) return;
  if (!quoteOf(sym)) { try { const d = await call({ action: "quote", symbols: [sym] }); if (d.quotes[sym] && !d.quotes[sym].error) state.quotes[sym] = d.quotes[sym]; } catch (_) { /* fine: just no hint */ } }
  const q = quoteOf(sym); if (!q || !tPick.get() || tPick.get().symbol !== sym) return;
  box.hidden = false; box.innerHTML = `Current price: <b>${money(q.price, q.currency || curOf(sym))}</b>`;
  box.append(el("button", { type: "button", onclick: () => { $("t-price").value = String(q.price); updateTotal(); } }, "Use it"));
  updateTotal();
}
function openTrade(t, sym) {
  editing = t || null;
  $("t-title").textContent = t ? "Edit trade" : "Add a trade";
  tPick.set(t ? t.symbol : sym || null, t ? nameOf(t.symbol) : sym ? nameOf(sym) : "", !!t);
  setSide(t ? t.side : "buy");
  $("t-qty").value = t ? String(Number(t.qty)) : ""; $("t-price").value = t ? String(Number(t.price)) : "";
  $("t-fee").value = t && Number(t.fee) ? String(Number(t.fee)) : ""; $("t-date").value = t ? t.traded_on : localISO(); $("t-note").value = t ? t.note || "" : "";
  $("t-delete").hidden = !t; tStatus(""); $("t-cur").hidden = true; updateTotal();
  $("tsheet").hidden = false;
  if (!t && sym) showCurrentPrice(sym);
  setTimeout(() => (t || sym ? $("t-qty") : $("t-picker").querySelector("input"))?.focus(), 30);
}
const closeTrade = () => { $("tsheet").hidden = true; editing = null; };
$("tform").addEventListener("submit", async (e) => {
  e.preventDefault();
  const pick = tPick.get(), qty = parseNum($("t-qty").value), price = parseNum($("t-price").value), fee = parseNum($("t-fee").value) || 0, date = $("t-date").value;
  if (!pick) return tStatus("Choose a stock first.", true);
  if (!(qty > 0)) return tStatus("Enter how many shares.", true);
  if (!(price >= 0)) return tStatus("Enter the price per share.", true);
  if (!date) return tStatus("Pick a date.", true);
  const row = { symbol: pick.symbol, side, qty, price, fee, traded_on: date, note: $("t-note").value.trim() || null };
  $("t-save").disabled = true; tStatus("Saving…");
  const { error } = editing ? await sb.from("stock_trades").update(row).eq("id", editing.id) : await sb.from("stock_trades").insert(row);
  $("t-save").disabled = false;
  if (error) return tStatus("Couldn't save: " + error.message, true);
  const isNew = !state.trades.some((t) => t.symbol === row.symbol);
  closeTrade(); await loadTrades(); render(); toast(editing ? "Updated" : "Saved");
  if (isNew || !quoteOf(row.symbol)) refresh();
});
$("t-delete").addEventListener("click", async () => {
  const t = editing; if (!t) return;
  const { error } = await sb.from("stock_trades").delete().eq("id", t.id);
  if (error) return tStatus("Couldn't delete: " + error.message, true);
  closeTrade(); await loadTrades(); render();
  const { id, user_id, created_at, ...copy } = t;
  toast("Trade deleted", { label: "Undo", fn: async () => { const r = await sb.from("stock_trades").insert(copy); if (r.error) toast("Couldn't restore it"); else { await loadTrades(); render(); } } });
});
$("t-cancel").addEventListener("click", closeTrade);
$("tsheet").addEventListener("click", (e) => { if (e.target.id === "tsheet") closeTrade(); });
$("t-side").addEventListener("click", (e) => { const b = e.target.closest("button[data-side]"); if (b) setSide(b.dataset.side); });
["t-qty", "t-price", "t-fee"].forEach((id) => $(id).addEventListener("input", (e) => { e.target.value = e.target.value.replace(/[^0-9.]/g, ""); updateTotal(); }));
tPick = picker($("t-picker"), (r) => { showCurrentPrice(r.symbol); updateTotal(); });

// ---------- watch sheet ----------
let wEditing = null, wDir = "below", wPick = null;
function setDir(d) { wDir = d; document.querySelectorAll("#w-dir button").forEach((b) => b.classList.toggle("on", b.dataset.dir === d)); }
function openWatch(w) {
  wEditing = w;
  $("w-title").textContent = w ? "Watchlist item" : "Watch a stock";
  wPick.set(w ? w.symbol : null, w ? nameOf(w.symbol) : "", !!w);
  setDir(w ? w.target_dir : "below"); $("w-target").value = w && w.target_price != null ? String(Number(w.target_price)) : ""; $("w-note").value = w ? w.note || "" : "";
  $("w-delete").hidden = !w; $("w-status").textContent = ""; $("wsheet").hidden = false;
  setTimeout(() => (w ? $("w-target") : $("w-picker").querySelector("input"))?.focus(), 30);
}
const closeWatch = () => { $("wsheet").hidden = true; wEditing = null; };
$("wform").addEventListener("submit", async (e) => {
  e.preventDefault();
  const pick = wPick.get(), st = $("w-status"); st.classList.remove("error");
  if (!pick) { st.textContent = "Choose a stock first."; st.classList.add("error"); return; }
  const target = parseNum($("w-target").value), row = { symbol: pick.symbol, target_price: target > 0 ? target : null, target_dir: wDir, note: $("w-note").value.trim() || null };
  const { error } = await sb.from("stock_watch").upsert(row, { onConflict: "user_id,symbol" });
  if (error) { st.textContent = "Couldn't save: " + error.message; st.classList.add("error"); return; }
  const isNew = !quoteOf(row.symbol); closeWatch(); await loadWatch(); render(); toast("Saved"); if (isNew) refresh();
});
$("w-delete").addEventListener("click", async () => {
  const w = wEditing; if (!w) return;
  const { error } = await sb.from("stock_watch").delete().eq("symbol", w.symbol);
  if (error) { $("w-status").textContent = "Couldn't remove it"; return; }
  closeWatch(); await loadWatch(); render();
  toast("Removed from the watchlist", { label: "Undo", fn: async () => { const { user_id, created_at, ...copy } = w; await sb.from("stock_watch").insert(copy); await loadWatch(); render(); } });
});
$("w-cancel").addEventListener("click", closeWatch);
$("wsheet").addEventListener("click", (e) => { if (e.target.id === "wsheet") closeWatch(); });
$("w-dir").addEventListener("click", (e) => { const b = e.target.closest("button[data-dir]"); if (b) setDir(b.dataset.dir); });
$("w-target").addEventListener("input", (e) => { e.target.value = e.target.value.replace(/[^0-9.]/g, ""); });
wPick = picker($("w-picker"));
document.addEventListener("keydown", (e) => { if (e.key === "Escape") { if (!$("tsheet").hidden) closeTrade(); if (!$("wsheet").hidden) closeWatch(); } });

// ---------- wiring ----------
$("tabs").addEventListener("click", (e) => { const b = e.target.closest("button[data-tab]"); if (!b) return; state.tab = b.dataset.tab; safeSet("stocks.tab", state.tab); render(); });
$("refresh").addEventListener("click", () => refresh());
$("add-trade").addEventListener("click", () => openTrade(null, state.tab === "trades" ? state.sym : ""));
$("colors").addEventListener("click", () => { const on = document.body.classList.toggle("kr"); safeSet("stocks.kr", on ? "1" : "0"); $("colors").textContent = on ? "Green = up" : "Red = up"; });
$("colors").textContent = document.body.classList.contains("kr") ? "Green = up" : "Red = up";
$("p-holdings").addEventListener("click", (e) => { const r = e.target.closest("button.hrow[data-sym]"); if (!r || e.target.closest("input")) return; state.sym = r.dataset.sym; state.tab = "trades"; render(); });
$("p-holdings").addEventListener("keydown", (e) => {
  const i = e.target.closest("input[data-mp]"); if (!i || e.key !== "Enter") return;
  e.preventDefault(); const v = parseNum(i.value); if (!(v > 0)) return;
  state.manual[i.dataset.mp] = v; safeSet("stocks.manual", JSON.stringify(state.manual)); render();
});
$("p-holdings").addEventListener("input", (e) => { if (e.target.matches("input[data-mp]")) e.target.value = e.target.value.replace(/[^0-9.]/g, ""); });

// refresh quietly every few minutes while the page is open
setInterval(() => { if (document.visibilityState === "visible" && state.loaded && Date.now() - state.at > 4 * 60000) refresh(); }, 60000);
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && state.loaded && Date.now() - state.at > 4 * 60000) refresh(); });

(async function init() {
  render();
  await Promise.all([loadTrades(), loadWatch()]);
  state.loaded = true; render();
  refresh();
})();

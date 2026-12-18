// Price proxy for the Stocks page. Browsers can't call Yahoo Finance directly (CORS), so the page
// calls this function, which fetches the prices server-side. Only signed-in users may call it.
//   { action: "quote",   symbols: ["005930.KS", "AAPL", "USDKRW=X"] }
//   { action: "history", symbols: [...], range: "1mo" | "3mo" | "6mo" | "1y" | "5y" }
//   { action: "search",  q: "samsung" }      (a 6-digit Korean code is looked up on KOSPI and KOSDAQ)
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

const SYMBOL = /^[A-Za-z0-9.^=\-]{1,20}$/;
const RANGES = ["5d", "1mo", "3mo", "6mo", "1y", "2y", "5y"];
const UA = "Mozilla/5.0 (compatible; personal-portfolio-page)";

// The platform has already verified the token's signature; this only refuses the public anon key.
function signedIn(req: Request): boolean {
  try {
    const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
    const payload = JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
    return payload.role === "authenticated";
  } catch (_) { return false; }
}

async function getJson(url: string) {
  const r = await fetch(url, { headers: { "User-Agent": UA, Accept: "application/json" }, signal: AbortSignal.timeout(9000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return await r.json();
}
async function chart(symbol: string, range: string, interval: string) {
  const j = await getJson(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=${range}&interval=${interval}&includePrePost=false`);
  const res = j?.chart?.result?.[0];
  if (!res) throw new Error(j?.chart?.error?.description || "not found");
  return res;
}

async function quote(symbol: string) {
  const res = await chart(symbol, "5d", "1d");
  const m = res.meta || {};
  const closes: number[] = (res.indicators?.quote?.[0]?.close || []).filter((c: number | null) => c != null);
  const price = Number(m.regularMarketPrice ?? closes[closes.length - 1]);
  if (!Number.isFinite(price)) throw new Error("no price");
  // the last daily bar is the latest session (live while the market is open), so the one before it is the previous close
  const prev = closes.length >= 2 ? closes[closes.length - 2] : (m.chartPreviousClose ?? null);
  return { price, prev, currency: m.currency || null, name: m.longName || m.shortName || symbol, exchange: m.fullExchangeName || m.exchangeName || null, time: m.regularMarketTime || null };
}

async function history(symbol: string, range: string) {
  const res = await chart(symbol, range, range === "5y" ? "1wk" : "1d");
  const ts: number[] = res.timestamp || [], close: (number | null)[] = res.indicators?.quote?.[0]?.close || [];
  const t: number[] = [], c: number[] = [];
  ts.forEach((x, i) => { if (close[i] != null) { t.push(x); c.push(Math.round(close[i]! * 10000) / 10000); } });
  return { t, c, currency: res.meta?.currency || null };
}

async function search(q: string) {
  const out: { symbol: string; name: string; exchange: string | null; type: string | null }[] = [];
  if (/^\d{6}$/.test(q)) {                                   // Korean code: try both boards
    const found = await Promise.allSettled([".KS", ".KQ"].map(async (suffix) => {
      const m = (await chart(q + suffix, "5d", "1d")).meta || {};
      return { symbol: q + suffix, name: m.longName || m.shortName || q, exchange: m.fullExchangeName || null, type: m.instrumentType || null };
    }));
    found.forEach((f) => { if (f.status === "fulfilled") out.push(f.value); });
    if (out.length) return out;
  }
  const j = await getJson(`https://query2.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(q)}&quotesCount=8&newsCount=0`);
  for (const x of j?.quotes || []) {
    if (!x.symbol || !["EQUITY", "ETF", "MUTUALFUND", "INDEX"].includes(x.quoteType)) continue;
    out.push({ symbol: x.symbol, name: x.longname || x.shortname || x.symbol, exchange: x.exchDisp || x.exchange || null, type: x.quoteType });
  }
  return out;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  if (!signedIn(req)) return json({ error: "Sign in first" }, 401);
  let body: any;
  try { body = await req.json(); } catch (_) { return json({ error: "Bad request" }, 400); }

  try {
    if (body.action === "search") {
      const q = String(body.q || "").trim().slice(0, 40);
      return json({ results: q ? await search(q) : [] });
    }
    const symbols: string[] = [...new Set<string>((Array.isArray(body.symbols) ? body.symbols : []).map(String))].filter((s) => SYMBOL.test(s)).slice(0, 40);
    if (body.action === "history") {
      const range = RANGES.includes(body.range) ? body.range : "1y";
      const done = await Promise.allSettled(symbols.map((s) => history(s, range)));
      const out: Record<string, unknown> = {};
      done.forEach((d, i) => { out[symbols[i]] = d.status === "fulfilled" ? d.value : { error: String((d as PromiseRejectedResult).reason?.message || "failed") }; });
      return json({ history: out });
    }
    if (body.action === "quote") {
      const done = await Promise.allSettled(symbols.map(quote));
      const out: Record<string, unknown> = {};
      done.forEach((d, i) => { out[symbols[i]] = d.status === "fulfilled" ? d.value : { error: String((d as PromiseRejectedResult).reason?.message || "failed") }; });
      return json({ quotes: out, at: Date.now() });
    }
    return json({ error: "Unknown action" }, 400);
  } catch (e) {
    return json({ error: String((e as Error).message || e) }, 502);
  }
});

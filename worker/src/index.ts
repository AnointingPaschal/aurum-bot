/**
 * AURUM Worker — Alpha + Solana Degen Auto-Trader (PAPER ONLY, v1)
 * ================================================================
 * No real money. No live trades. No private keys. No exchange secrets.
 * Virtual starting balance: $10,000 paper USDC.
 *
 * What this Worker does:
 *  - Proxies public market data (avoids browser CORS blocks):
 *      * Solana degen: GeckoTerminal new/trending pools + DexScreener pair
 *        detail (both public, no key). DexScreener root endpoints
 *        (/token-boosts, /token-profiles) are Cloudflare-challenged, so
 *        v1 does NOT use them.
 *      * Binance Alpha: official public endpoints on binance.com
 *        (/bapi/defi/v1/public/...) — token list + klines. No signed
 *        trading in v1.
 *  - Paper trading engine in D1: positions, trades, settings, account.
 *  - Cron (every 1 min) runs the SL/TP engine over open paper positions.
 *
 * Going live later needs (never in chat, only as Worker secrets):
 *  - Binance API key + secret, spot-trading only, withdrawals OFF.
 *  - A Solana wallet key as a Worker secret for Jupiter swaps.
 * Until then every buy/sell here only moves paper numbers in D1.
 */

export interface Env {
  // D1 binding (no @cloudflare/workers-types in this repo, so `any`).
  AURUM_DB?: any;
  MODE?: string; // "paper" (default)
}

// ---------------------------------------------------------------------------
// Defaults (seeded into D1 settings on first run)
// ---------------------------------------------------------------------------
const DEFAULT_SETTINGS: Record<string, string> = {
  trade_size_usd: '50',
  sl_pct: '20',
  tp1_pct: '100',
  tp1_sell_pct: '50',
  tp2_pct: '300',
  max_positions: '5',
  daily_loss_limit_usd: '200',
  kill_switch: '0', // 0 = trading allowed, 1 = paused
};
const STARTING_BALANCE = 10000;

// In-memory fallback when no D1 binding is attached (dev / misconfig).
// The API reports mode + store so the UI can say so honestly.
interface Position {
  id: number; symbol: string; name: string; mint: string; chain: string;
  source: string; entry_price: number; qty: number; amount_usd: number;
  sl_price: number; tp1_price: number; tp2_price: number; tp1_done: number;
  status: string; created_at: string; last_price?: number | null;
  alpha_symbol?: string | null; pair_address?: string | null;
}
interface Trade {
  id: number; symbol: string; side: string; price: number; qty: number;
  amount_usd: number; pnl: number | null; note: string; created_at: string;
}
const mem = {
  settings: { ...DEFAULT_SETTINGS },
  balance: STARTING_BALANCE,
  positions: [] as Position[],
  trades: [] as Trade[],
  nextPos: 1,
  nextTrade: 1,
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};
const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { ...cors, 'Content-Type': 'application/json' } });
const err = (message: string, status = 400) => json({ ok: false, error: message }, status);
const nowIso = () => new Date().toISOString();
const num = (v: unknown, d = 0) => { const n = Number(v); return Number.isFinite(n) ? n : d; };

async function fetchJson(url: string, timeoutMs = 9000): Promise<any> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { signal: ctl.signal, headers: { Accept: 'application/json', 'User-Agent': 'AURUM-paper-bot/1.0' } });
    const text = await r.text();
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return JSON.parse(text);
  } finally { clearTimeout(t); }
}

// ---------------------------------------------------------------------------
// D1 store (with in-memory fallback)
// ---------------------------------------------------------------------------
async function ensureSchema(env: Env) {
  if (!env.AURUM_DB) return;
  // One statement per exec() call: D1 exec() is not guaranteed to run a
  // multi-statement string, so each table is created on its own.
  const stmts = [
    'CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)',
    'CREATE TABLE IF NOT EXISTS account (id INTEGER PRIMARY KEY, balance REAL NOT NULL)',
    'CREATE TABLE IF NOT EXISTS positions (id INTEGER PRIMARY KEY AUTOINCREMENT, symbol TEXT, name TEXT, mint TEXT, chain TEXT, source TEXT, entry_price REAL, qty REAL, amount_usd REAL, sl_price REAL, tp1_price REAL, tp2_price REAL, tp1_done INTEGER DEFAULT 0, status TEXT DEFAULT \'open\', created_at TEXT, alpha_symbol TEXT, pair_address TEXT)',
    'CREATE TABLE IF NOT EXISTS trades (id INTEGER PRIMARY KEY AUTOINCREMENT, symbol TEXT, side TEXT, price REAL, qty REAL, amount_usd REAL, pnl REAL, note TEXT, created_at TEXT)',
  ];
  for (const sql of stmts) await env.AURUM_DB.exec(sql);
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
    await env.AURUM_DB.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)').bind(k, v).run();
  }
  const row = await env.AURUM_DB.prepare('SELECT balance FROM account WHERE id = 1').first();
  if (!row) await env.AURUM_DB.prepare('INSERT INTO account (id, balance) VALUES (1, ?)').bind(STARTING_BALANCE).run();
}

async function getSettings(env: Env): Promise<Record<string, string>> {
  if (!env.AURUM_DB) return { ...mem.settings };
  const { results } = await env.AURUM_DB.prepare('SELECT key, value FROM settings').all();
  const out = { ...DEFAULT_SETTINGS };
  for (const r of results || []) out[r.key] = r.value;
  return out;
}
async function setSettings(env: Env, patch: Record<string, string>) {
  if (!env.AURUM_DB) { Object.assign(mem.settings, patch); return; }
  for (const [k, v] of Object.entries(patch)) {
    await env.AURUM_DB.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(k, String(v)).run();
  }
}
async function getBalance(env: Env): Promise<number> {
  if (!env.AURUM_DB) return mem.balance;
  const row = await env.AURUM_DB.prepare('SELECT balance FROM account WHERE id = 1').first();
  return row ? row.balance : STARTING_BALANCE;
}
async function setBalance(env: Env, v: number) {
  if (!env.AURUM_DB) { mem.balance = v; return; }
  await env.AURUM_DB.prepare('UPDATE account SET balance = ? WHERE id = 1').bind(v).run();
}
async function getPositions(env: Env, status = 'open'): Promise<Position[]> {
  if (!env.AURUM_DB) return mem.positions.filter((p) => p.status === status);
  const { results } = await env.AURUM_DB.prepare('SELECT * FROM positions WHERE status = ? ORDER BY created_at DESC').bind(status).all();
  return (results || []) as Position[];
}
async function getTrades(env: Env, limit = 100): Promise<Trade[]> {
  if (!env.AURUM_DB) return [...mem.trades].reverse().slice(0, limit);
  const { results } = await env.AURUM_DB.prepare('SELECT * FROM trades ORDER BY id DESC LIMIT ?').bind(limit).all();
  return (results || []) as Trade[];
}
async function addTrade(env: Env, t: Omit<Trade, 'id' | 'created_at'>) {
  const created = nowIso();
  if (!env.AURUM_DB) { mem.trades.push({ id: mem.nextTrade++, created_at: created, ...t }); return; }
  await env.AURUM_DB.prepare(
    'INSERT INTO trades (symbol, side, price, qty, amount_usd, pnl, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  ).bind(t.symbol, t.side, t.price, t.qty, t.amount_usd, t.pnl, t.note, created).run();
}
async function insertPosition(env: Env, p: Omit<Position, 'id' | 'status' | 'created_at' | 'tp1_done'>): Promise<number> {
  if (!env.AURUM_DB) { const id = mem.nextPos++; mem.positions.push({ id, status: 'open', tp1_done: 0, created_at: nowIso(), ...p }); return id; }
  const r = await env.AURUM_DB.prepare(
    'INSERT INTO positions (symbol, name, mint, chain, source, entry_price, qty, amount_usd, sl_price, tp1_price, tp2_price, tp1_done, status, created_at, alpha_symbol, pair_address) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)'
  ).bind(p.symbol, p.name, p.mint, p.chain, p.source, p.entry_price, p.qty, p.amount_usd, p.sl_price, p.tp1_price, p.tp2_price, 'open', nowIso(), p.alpha_symbol ?? null, p.pair_address ?? null).run();
  return Number((r.meta as any)?.last_row_id || 0);
}
async function updatePosition(env: Env, id: number, patch: Partial<Position>) {
  if (!env.AURUM_DB) { const p = mem.positions.find((x) => x.id === id); if (p) Object.assign(p, patch); return; }
  const sets: string[] = []; const vals: unknown[] = [];
  for (const [k, v] of Object.entries(patch)) { sets.push(`${k} = ?`); vals.push(v); }
  if (!sets.length) return;
  await env.AURUM_DB.prepare(`UPDATE positions SET ${sets.join(', ')} WHERE id = ?`).bind(...vals, id).run();
}
async function dailyRealizedLoss(env: Env): Promise<number> {
  const today = nowIso().slice(0, 10);
  const trades = await getTrades(env, 500);
  return trades.filter((t) => (t.created_at || '').slice(0, 10) === today && (t.pnl ?? 0) < 0)
    .reduce((s, t) => s + Math.abs(t.pnl ?? 0), 0);
}

// ---------------------------------------------------------------------------
// Live prices (public endpoints only)
// ---------------------------------------------------------------------------
async function priceSolana(mint: string, pairAddress?: string | null): Promise<number | null> {
  try {
    if (pairAddress) {
      const d = await fetchJson(`https://api.dexscreener.com/latest/dex/pairs/solana/${pairAddress}`);
      const p = d?.pairs?.[0] || d?.pair;
      if (p?.priceUsd) return num(p.priceUsd, 0) || null;
    }
    const d = await fetchJson(`https://api.dexscreener.com/latest/dex/tokens/${mint}`);
    const p = (d?.pairs || []).sort((a: any, b: any) => num(b?.liquidity?.usd) - num(a?.liquidity?.usd))[0];
    return p?.priceUsd ? num(p.priceUsd, 0) || null : null;
  } catch { return null; }
}
async function priceAlpha(alphaSymbol: string | null | undefined): Promise<number | null> {
  if (!alphaSymbol) return null;
  try {
    const d = await fetchJson(`https://www.binance.com/bapi/defi/v1/public/alpha-trade/ticker?symbol=${encodeURIComponent(alphaSymbol)}`);
    const t = d?.data?.[0] || d?.data;
    return t?.lastPrice ? num(t.lastPrice, 0) || null : null;
  } catch { return null; }
}
async function livePrice(p: Position): Promise<number | null> {
  if (p.chain === 'solana') return priceSolana(p.mint, p.pair_address);
  return priceAlpha(p.alpha_symbol);
}

// ---------------------------------------------------------------------------
// SL / TP engine — runs on cron (1 min) and on demand via /api/tick
// ---------------------------------------------------------------------------
async function runTick(env: Env): Promise<{ checked: number; actions: string[] }> {
  const settings = await getSettings(env);
  const actions: string[] = [];
  if (settings.kill_switch === '1') return { checked: 0, actions: ['kill-switch ON — engine paused'] };
  const open = await getPositions(env, 'open');
  const tp1SellPct = num(settings.tp1_sell_pct, 50) / 100;
  for (const p of open) {
    const price = await livePrice(p);
    if (!price) { actions.push(`${p.symbol}: no live price — skipped`); continue; }
    const balance = await getBalance(env);
    if (price <= p.sl_price) {
      // Stop-loss: sell 100%
      const proceeds = p.qty * price;
      await setBalance(env, balance + proceeds);
      await updatePosition(env, p.id, { status: 'closed' });
      const pnl = proceeds - p.amount_usd;
      await addTrade(env, { symbol: p.symbol, side: 'SELL (SL)', price, qty: p.qty, amount_usd: proceeds, pnl, note: `Stop-loss hit at $${p.sl_price.toFixed(6)}` });
      actions.push(`${p.symbol}: SL hit — sold all @ $${price}`);
    } else if (price >= p.tp2_price) {
      // TP2: sell the rest (moonbag exit)
      const proceeds = p.qty * price;
      await setBalance(env, balance + proceeds);
      await updatePosition(env, p.id, { status: 'closed' });
      const pnl = proceeds - p.amount_usd * (p.tp1_done ? (1 - tp1SellPct) : 1);
      await addTrade(env, { symbol: p.symbol, side: 'SELL (TP2)', price, qty: p.qty, amount_usd: proceeds, pnl, note: `Take-profit 2 hit at $${p.tp2_price.toFixed(6)}` });
      actions.push(`${p.symbol}: TP2 hit — sold remaining @ $${price}`);
    } else if (!p.tp1_done && price >= p.tp1_price) {
      // TP1: sell tp1_sell_pct of the position
      const sellQty = p.qty * tp1SellPct;
      const proceeds = sellQty * price;
      await setBalance(env, balance + proceeds);
      await updatePosition(env, p.id, { qty: p.qty - sellQty, tp1_done: 1 });
      const pnl = proceeds - p.amount_usd * tp1SellPct;
      await addTrade(env, { symbol: p.symbol, side: 'SELL (TP1)', price, qty: sellQty, amount_usd: proceeds, pnl, note: `Take-profit 1 hit at $${p.tp1_price.toFixed(6)} — sold ${Math.round(tp1SellPct * 100)}%` });
      actions.push(`${p.symbol}: TP1 hit — sold ${Math.round(tp1SellPct * 100)}% @ $${price}`);
    }
  }
  return { checked: open.length, actions };
}

// ---------------------------------------------------------------------------
// Scanners (public data, proxied)
// ---------------------------------------------------------------------------
async function scanSolana(url: URL) {
  const q = (url.searchParams.get('q') || '').trim();
  const minLiq = num(url.searchParams.get('minLiq'), 5000);
  const minFdv = num(url.searchParams.get('minFdv'), 10000);
  const sort = url.searchParams.get('sort') || 'new';
  if (q) {
    // Search by symbol / name / contract address via DexScreener.
    const d = await fetchJson(`https://api.dexscreener.com/latest/dex/search?q=${encodeURIComponent(q)}`);
    const pairs = (d?.pairs || []).filter((p: any) => p?.chainId === 'solana');
    return { ok: true, source: 'dexscreener-search', tokens: pairs.slice(0, 30).map(mapDexPair), note: null };
  }
  // New + trending pools from GeckoTerminal (public, no key).
  const [fresh, hot] = await Promise.allSettled([
    fetchJson('https://api.geckoterminal.com/api/v2/networks/solana/new_pools?page=1'),
    fetchJson('https://api.geckoterminal.com/api/v2/networks/solana/trending_pools'),
  ]);
  const pools: any[] = [];
  const seen = new Set<string>();
  for (const res of [fresh, hot]) {
    if (res.status !== 'fulfilled') continue;
    for (const item of res.value?.data || []) {
      const a = item?.attributes; if (!a?.address || seen.has(a.address)) continue;
      seen.add(a.address);
      pools.push(a);
    }
  }
  if (!pools.length) return { ok: false, source: 'geckoterminal', tokens: [], note: 'Solana scanner unreachable right now — GeckoTerminal did not respond. Try again in a minute.' };
  const tokens = pools
    .map((a) => {
      const [base, quote] = String(a.name || '').split(' / ');
      return {
        mint: a.address, pairAddress: a.address, symbol: base || '?', name: a.name || base || '?',
        chain: 'solana', source: 'solana', priceUsd: num(a.base_token_price_usd),
        fdv: num(a.fdv_usd), mcap: num(a.market_cap_usd) || num(a.fdv_usd),
        liquidityUsd: num(a.reserve_in_usd), change24h: num(a.price_change_percentage?.h24),
        change1h: num(a.price_change_percentage?.h1), volume24h: num(a.h24_volume_usd),
        txns24h: (a.transactions?.h24?.buys || 0) + (a.transactions?.h24?.sells || 0),
        pairCreatedAt: a.pool_created_at, dexUrl: `https://www.geckoterminal.com/solana/pools/${a.address}`,
      };
    })
    .filter((t) => t.liquidityUsd >= minLiq && t.fdv >= minFdv);
  tokens.sort((a, b) => sort === 'volume'
    ? b.volume24h - a.volume24h
    : (b.pairCreatedAt || '').localeCompare(a.pairCreatedAt || ''));
  return { ok: true, source: 'geckoterminal', tokens: tokens.slice(0, 40), note: 'Market cap shown as FDV where GeckoTerminal does not report mcap.' };
}
function mapDexPair(p: any) {
  return {
    mint: p?.baseToken?.address, pairAddress: p?.pairAddress, symbol: p?.baseToken?.symbol,
    name: p?.baseToken?.name, chain: 'solana', source: 'solana',
    priceUsd: num(p?.priceUsd), fdv: num(p?.fdv), mcap: num(p?.marketCap),
    liquidityUsd: num(p?.liquidity?.usd), change24h: num(p?.priceChange?.h24),
    change1h: num(p?.priceChange?.h1), volume24h: num(p?.volume?.h24),
    txns24h: (p?.txns?.h24?.buys || 0) + (p?.txns?.h24?.sells || 0),
    pairCreatedAt: p?.pairCreatedAt ? new Date(p.pairCreatedAt).toISOString() : null,
    dexUrl: p?.url,
  };
}
async function scanAlpha() {
  const d = await fetchJson('https://www.binance.com/bapi/defi/v1/public/wallet-direct/buw/wallet/cex/alpha/all/token/list');
  const list = d?.data || [];
  if (!Array.isArray(list) || !list.length) {
    return { ok: false, source: 'binance-alpha', tokens: [], note: 'Binance Alpha list unreachable right now — try again in a minute.' };
  }
  const tokens = list
    .filter((t: any) => !t.fullyDelisted && !t.offline)
    .map((t: any) => ({
      mint: t.contractAddress || t.tokenId, tokenId: t.tokenId, alphaId: t.alphaId,
      alphaSymbol: t.alphaId ? `${t.alphaId}USDT` : null,
      symbol: t.symbol, name: t.name, chain: String(t.chainName || '').toLowerCase().includes('sol') ? 'solana' : (t.chainName || 'BSC'),
      source: 'alpha', priceUsd: num(t.price), change24h: num(t.percentChange24h),
      volume24h: num(t.volume24h), mcap: num(t.marketCap), fdv: num(t.fdv),
      liquidityUsd: num(t.liquidity), holders: num(t.holders),
      iconUrl: t.iconUrl, dexUrl: 'https://www.binance.com/en/alpha',
    }))
    .sort((a: any, b: any) => b.volume24h - a.volume24h)
    .slice(0, 50);
  return { ok: true, source: 'binance-alpha', tokens, note: null };
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------
export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
    try {
      await ensureSchema(env);

      if (path === '/api/health') {
        const checks: Record<string, string> = {};
        for (const [name, u] of Object.entries({
          dexscreener: 'https://api.dexscreener.com/latest/dex/tokens/So11111111111111111111111111111111111111112',
          geckoterminal: 'https://api.geckoterminal.com/api/v2/networks/solana/trending_pools',
          binance_alpha: 'https://www.binance.com/bapi/defi/v1/public/alpha-trade/get-exchange-info',
        })) {
          try { await fetchJson(u, 8000); checks[name] = 'ok'; } catch { checks[name] = 'down'; }
        }
        return json({ ok: true, mode: 'paper', store: env.AURUM_DB ? 'd1' : 'memory', checks });
      }

      if (path === '/api/state') {
        const [settings, balance, positions, trades] = await Promise.all([
          getSettings(env), getBalance(env), getPositions(env, 'open'), getTrades(env, 100),
        ]);
        // Enrich open positions with a live price (best effort, max 5).
        const enriched = await Promise.all(positions.map(async (p) => {
          const last = await livePrice(p);
          return { ...p, last_price: last, pnl_usd: last ? last * p.qty - p.amount_usd : null };
        }));
        const openValue = enriched.reduce((s, p) => s + (p.last_price ? p.last_price * p.qty : p.amount_usd), 0);
        const realized = trades.reduce((s, t) => s + (t.pnl ?? 0), 0);
        return json({
          ok: true, mode: 'paper', store: env.AURUM_DB ? 'd1' : 'memory',
          settings, balance, equity: balance + openValue, openValue,
          positions: enriched, trades, realizedPnl: realized,
          dailyLoss: await dailyRealizedLoss(env),
        });
      }

      if (path === '/api/scanner/solana') return json(await scanSolana(url));
      if (path === '/api/scanner/alpha') return json(await scanAlpha());

      if (path === '/api/klines') {
        const symbol = url.searchParams.get('symbol') || '';
        const interval = url.searchParams.get('interval') || '15m';
        if (!symbol) return err('symbol required');
        const d = await fetchJson(`https://www.binance.com/bapi/defi/v1/public/alpha-trade/klines?symbol=${encodeURIComponent(symbol)}&interval=${interval}&limit=48`);
        const closes = (d?.data || []).map((k: any) => num(k[4]));
        return json({ ok: true, closes });
      }

      if (path === '/api/pair') {
        const addr = url.searchParams.get('address') || '';
        if (!addr) return err('address required');
        const d = await fetchJson(`https://api.dexscreener.com/latest/dex/pairs/solana/${addr}`);
        const p = d?.pairs?.[0] || d?.pair;
        if (!p) return json({ ok: false, error: 'pair not found on DexScreener' });
        return json({ ok: true, pair: mapDexPair(p) });
      }

      if (path === '/api/ohlcv') {
        const addr = url.searchParams.get('address') || '';
        if (!addr) return err('address required');
        const d = await fetchJson(`https://api.geckoterminal.com/api/v2/networks/solana/pools/${addr}/ohlcv/hour?aggregate=1&limit=48`);
        const closes = (d?.data?.attributes?.ohlcv_list || []).map((c: any) => num(c[4]));
        return json({ ok: true, closes });
      }

      if (path === '/api/tick' && req.method === 'POST') {
        return json({ ok: true, ...(await runTick(env)) });
      }

      if (path === '/api/buy' && req.method === 'POST') {
        const b: any = await req.json().catch(() => ({}));
        const settings = await getSettings(env);
        if (settings.kill_switch === '1') return err('Kill switch is ON — paper trading is paused.');
        const balance = await getBalance(env);
        const amount = num(b.amountUsd, num(settings.trade_size_usd, 50));
        const price = num(b.priceUsd);
        if (!b.symbol || !price || price <= 0) return err('A valid token and price are required.');
        if (amount < 1) return err('Trade size must be at least $1 paper.');
        if (amount > balance) return err(`Not enough paper balance ($${balance.toFixed(2)} available).`);
        const open = await getPositions(env, 'open');
        if (open.length >= num(settings.max_positions, 5)) return err(`Max ${settings.max_positions} open positions reached.`);
        if ((await dailyRealizedLoss(env)) >= num(settings.daily_loss_limit_usd, 200)) return err('Daily paper loss limit reached — trading paused for today.');
        // Re-check the live price where possible so a stale client price is not used blindly.
        const probe: Position = { id: 0, symbol: b.symbol, name: b.name || b.symbol, mint: b.mint || '', chain: b.chain || 'solana', source: b.source || 'solana', entry_price: price, qty: 0, amount_usd: amount, sl_price: 0, tp1_price: 0, tp2_price: 0, tp1_done: 0, status: 'open', created_at: nowIso(), alpha_symbol: b.alphaSymbol || null, pair_address: b.pairAddress || null };
        const live = await livePrice(probe);
        const entry = live && live > 0 ? live : price;
        const slPct = num(b.slPct, num(settings.sl_pct, 20)) / 100;
        const tp1Pct = num(b.tp1Pct, num(settings.tp1_pct, 100)) / 100;
        const tp2Pct = num(b.tp2Pct, num(settings.tp2_pct, 300)) / 100;
        const qty = amount / entry;
        const id = await insertPosition(env, {
          ...probe, entry_price: entry, qty, amount_usd: amount,
          sl_price: entry * (1 - slPct), tp1_price: entry * (1 + tp1Pct), tp2_price: entry * (1 + tp2Pct),
        });
        await setBalance(env, balance - amount);
        await addTrade(env, { symbol: b.symbol, side: 'BUY (PAPER)', price: entry, qty, amount_usd: amount, pnl: null, note: `Paper buy — SL -${Math.round(slPct * 100)}% / TP1 +${Math.round(tp1Pct * 100)}% / TP2 +${Math.round(tp2Pct * 100)}%` });
        return json({ ok: true, positionId: id, entry, qty, note: live ? 'Filled at live price.' : 'Filled at shown price (live price check unavailable).' });
      }

      if ((path === '/api/sell' || path === '/api/close') && req.method === 'POST') {
        const b: any = await req.json().catch(() => ({}));
        const id = num(b.positionId);
        const open = await getPositions(env, 'open');
        const p = open.find((x) => x.id === id);
        if (!p) return err('Open position not found.');
        const pct = path === '/api/close' ? 1 : Math.min(1, Math.max(0.01, num(b.pct, 1)));
        const live = await livePrice(p);
        const price = live && live > 0 ? live : num(b.priceUsd, p.entry_price);
        const sellQty = p.qty * pct;
        const proceeds = sellQty * price;
        const cost = p.amount_usd * pct;
        const balance = await getBalance(env);
        await setBalance(env, balance + proceeds);
        const remaining = p.qty - sellQty;
        if (remaining <= 0.00000001) await updatePosition(env, p.id, { status: 'closed', qty: 0 });
        else await updatePosition(env, p.id, { qty: remaining });
        await addTrade(env, { symbol: p.symbol, side: 'SELL (PAPER)', price, qty: sellQty, amount_usd: proceeds, pnl: proceeds - cost, note: `Manual paper sell — ${Math.round(pct * 100)}%` });
        return json({ ok: true, price, proceeds, pnl: proceeds - cost });
      }

      if (path === '/api/settings' && req.method === 'POST') {
        const b: any = await req.json().catch(() => ({}));
        const allowed = ['trade_size_usd', 'sl_pct', 'tp1_pct', 'tp1_sell_pct', 'tp2_pct', 'max_positions', 'daily_loss_limit_usd'];
        const patch: Record<string, string> = {};
        for (const k of allowed) if (b[k] !== undefined) patch[k] = String(b[k]);
        await setSettings(env, patch);
        return json({ ok: true, settings: await getSettings(env) });
      }

      if (path === '/api/killswitch' && req.method === 'POST') {
        const b: any = await req.json().catch(() => ({}));
        const on = b.on === true || b.on === '1' || b.on === 1;
        await setSettings(env, { kill_switch: on ? '1' : '0' });
        return json({ ok: true, killSwitch: on });
      }

      if (path === '/api/reset' && req.method === 'POST') {
        if (env.AURUM_DB) {
          await env.AURUM_DB.exec('DELETE FROM positions; DELETE FROM trades; UPDATE account SET balance = 10000 WHERE id = 1;');
        } else { mem.positions = []; mem.trades = []; mem.balance = STARTING_BALANCE; }
        await setSettings(env, { kill_switch: '0' });
        return json({ ok: true, balance: STARTING_BALANCE });
      }

      if (path === '/' || path === '/api') {
        return json({ ok: true, name: 'AURUM paper auto-trader', mode: 'paper', version: '1.0.0', endpoints: ['/api/health', '/api/state', '/api/scanner/solana', '/api/scanner/alpha', '/api/buy', '/api/sell', '/api/close', '/api/tick', '/api/settings', '/api/killswitch', '/api/reset'] });
      }
      return err('Not found', 404);
    } catch (e: any) {
      return err(e?.message || 'Worker error', 500);
    }
  },

  // Cron: every 1 minute — runs the SL/TP engine over open paper positions.
  async scheduled(_event: any, env: Env) {
    try { await ensureSchema(env); await runTick(env); } catch { /* cron must never throw */ }
  },
};

# AURUM — Alpha + Solana Degen Auto-Trader

Fresh build. Paper trading only in v1 — no real money, no live trades, no
private keys, no exchange secrets. Virtual starting balance: **$10,000 paper USDC**.

UI: Stelix-style mobile-first wallet, more beautiful — black `#0B0E11`
background, white cards, Binance yellow `#F0B90B` as the only accent.
Floating rounded bottom nav, 5 tabs (Home, Scanner, Positions, Activity,
Settings), Lucide icons, smooth animations. No green in the nav.

## What it does

- **Home** — paper balance, equity + equity curve, realised P&L, open
  positions, win rate, daily loss vs limit, and the global **kill switch**.
- **Scanner** — two tabs:
  - *Solana Degen*: new + trending pools from GeckoTerminal (public, no
    key), enriched with DexScreener pair detail. Filters: liquidity ≥ $5K,
    market cap/FDV ≥ $10K. Search by symbol or contract address.
  - *Binance Alpha*: official public endpoints
    (`/bapi/defi/v1/public/...` token list + klines), sorted by 24h volume.
- **Positions** — open paper positions with live price, P&L, SL → TP2
  progress bar, Sell 50% / Close.
- **Activity** — every paper trade from D1 (buys, SL/TP auto-sells, manual sells).
- **Settings** — trade size, SL %, TP1 % + sell %, TP2 %, max positions,
  daily loss limit, kill switch, reset paper account.

## Auto-trade engine (Worker, D1)

- Defaults: $50 per trade, SL −20%, TP1 +100% (sell 50%), TP2 +300%
  (sell the rest), max 5 open positions, max daily paper loss $200.
- Cron every 1 minute runs the SL/TP engine over open positions.
  TP1 sells part of the position; TP2 closes the rest; SL closes all.
- Kill switch pauses new buys and the engine.

## Stack

- Frontend: Vite + React 18 + TS + Tailwind, Cloudflare Pages
  (direct upload), project `aurum-bot`.
- Backend: Cloudflare Worker `aurum-api` + D1 `aurum-db`.
- Public data only: GeckoTerminal, DexScreener, Binance Alpha public API.
  If an upstream is down the UI says so — prices are never faked.

## Deploy

```bash
cd ~/workspace/aurum-bot
npm install
npm run build
python3 deploy_aurum.py   # creates D1, deploys Worker + cron, deploys Pages
```

`deploy_aurum.py` uses the registered `custom.cloudflare-wrangler`
credential (account `f429a97520a9a603e6b8210c48f83a73`) — no secrets in code.

## Going live (later, not in v1)

- Binance API key + secret, **spot trading only, withdrawals OFF**.
- Solana wallet key as a Worker secret (for Jupiter swaps).
- Never paste either in chat — they go in as Cloudflare secrets.

## Disclaimer

Paper trading only. Memecoins and Alpha tokens are extremely volatile —
you can lose everything. Not financial advice. Do your own research.

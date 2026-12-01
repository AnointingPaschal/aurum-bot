import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity as ActivityIcon, Briefcase, Home as HomeIcon, Loader2, OctagonX,
  Power, Radar, RefreshCw, Search, Settings as SettingsIcon, ShieldAlert,
  TrendingDown, TrendingUp, Wallet, X,
} from 'lucide-react';
import { api, apiAvailable, dexSearchDirect, fmtCompact, fmtPct, fmtPrice, fmtUsd, timeAgo } from './lib/api';
import { DEFAULT_SETTINGS, type Position, type Settings, type State, type Token, type Trade } from './lib/types';
import TokenSheet from './components/TokenSheet';
import { ProgressBar, Sparkline } from './components/charts';

type Tab = 'home' | 'scanner' | 'positions' | 'activity' | 'settings';

const TABS: { id: Tab; label: string; icon: typeof HomeIcon }[] = [
  { id: 'home', label: 'Home', icon: HomeIcon },
  { id: 'scanner', label: 'Scanner', icon: Radar },
  { id: 'positions', label: 'Positions', icon: Briefcase },
  { id: 'activity', label: 'Activity', icon: ActivityIcon },
  { id: 'settings', label: 'Settings', icon: SettingsIcon },
];

export default function App() {
  const [tab, setTab] = useState<Tab>('home');
  const [state, setState] = useState<State | null>(null);
  const [stateError, setStateError] = useState('');
  const [loading, setLoading] = useState(true);
  const [health, setHealth] = useState<Record<string, string>>({});
  const [toast, setToast] = useState('');

  // Scanner
  const [scanSource, setScanSource] = useState<'solana' | 'alpha'>('solana');
  const [sort, setSort] = useState<'new' | 'volume'>('new');
  const [tokens, setTokens] = useState<Token[]>([]);
  const [scanNote, setScanNote] = useState('');
  const [scanLoading, setScanLoading] = useState(false);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<Token | null>(null);

  // Settings form
  const [form, setForm] = useState<Settings>(DEFAULT_SETTINGS);
  const [saving, setSaving] = useState(false);
  const [resetArmed, setResetArmed] = useState(false);

  const loadState = useCallback(async () => {
    if (!apiAvailable()) { setLoading(false); setStateError('Worker API URL is not configured in this build.'); return; }
    try {
      const s = await api.state();
      setState(s);
      setForm(s.settings || DEFAULT_SETTINGS);
      setStateError('');
    } catch (e: any) {
      setStateError(e?.message || 'Could not reach the AURUM Worker.');
    } finally { setLoading(false); }
  }, []);

  useEffect(() => { loadState(); }, [loadState]);
  useEffect(() => {
    const t = setInterval(loadState, 30000);
    return () => clearInterval(t);
  }, [loadState]);
  useEffect(() => {
    if (!apiAvailable()) return;
    api.health().then((h) => setHealth(h?.checks || {})).catch(() => {});
  }, []);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(''), 5000);
    return () => clearTimeout(t);
  }, [toast]);

  const loadScanner = useCallback(async (source: 'solana' | 'alpha', q = '', srt: 'new' | 'volume' = sort) => {
    setScanLoading(true); setScanNote('');
    try {
      if (source === 'alpha') {
        const d = await api.alpha();
        setTokens(d?.tokens || []);
        if (!d?.ok) setScanNote(d?.note || 'Binance Alpha list unavailable right now.');
      } else if (q.trim()) {
        // Search path: Worker first, direct DexScreener as fallback.
        try {
          const d = await api.solana({ q: q.trim() });
          setTokens((d?.tokens || []).map((t: any) => ({ ...t, source: 'solana' })));
          if (!d?.ok) setScanNote(d?.note || 'Search unavailable right now.');
        } catch {
          const pairs = await dexSearchDirect(q.trim());
          setTokens(pairs.map((p: any) => ({
            mint: p.baseToken?.address, pairAddress: p.pairAddress, symbol: p.baseToken?.symbol,
            name: p.baseToken?.name, chain: 'solana', source: 'solana' as const,
            priceUsd: Number(p.priceUsd), fdv: Number(p.fdv), mcap: Number(p.marketCap),
            liquidityUsd: Number(p.liquidity?.usd), change24h: Number(p.priceChange?.h24),
            change1h: Number(p.priceChange?.h1), volume24h: Number(p.volume?.h24),
            dexUrl: p.url, pairCreatedAt: p.pairCreatedAt ? new Date(p.pairCreatedAt).toISOString() : null,
          })));
          setScanNote('Worker unreachable — showing DexScreener results directly. Paper buys are paused until the Worker is back.');
        }
      } else {
        const d = await api.solana({ sort: srt });
        setTokens(d?.tokens || []);
        if (!d?.ok) setScanNote(d?.note || 'Solana scanner unavailable right now.');
        else if (d?.note) setScanNote(d.note);
      }
    } catch (e: any) {
      setTokens([]);
      setScanNote(e?.message || 'Scanner unavailable right now — try again in a minute.');
    } finally { setScanLoading(false); }
  }, [sort]);

  useEffect(() => { if (tab === 'scanner') loadScanner(scanSource, '', sort); }, [tab, scanSource, sort, loadScanner]);

  const killOn = state?.settings?.kill_switch === '1';
  const equitySeries = useMemo(() => {
    if (!state) return [10000];
    const pts = [10000];
    let run = 10000;
    [...(state.trades || [])].reverse().forEach((t) => { if (t.pnl) { run += t.pnl; pts.push(run); } });
    return pts.length > 1 ? pts : [10000, state.equity];
  }, [state]);

  async function toggleKill() {
    if (!state) return;
    try {
      const r = await api.killswitch(!killOn);
      setState({ ...state, settings: { ...state.settings, kill_switch: r.killSwitch ? '1' : '0' } });
      setToast(r.killSwitch ? 'Kill switch ON — auto-trading paused.' : 'Kill switch OFF — auto-trading resumed.');
    } catch (e: any) { setToast(e?.message || 'Could not change kill switch.'); }
  }

  async function saveSettings() {
    setSaving(true);
    try {
      const r = await api.saveSettings(form);
      if (state) setState({ ...state, settings: r.settings });
      setToast('Settings saved — new paper trades use these values.');
    } catch (e: any) { setToast(e?.message || 'Could not save settings.'); }
    finally { setSaving(false); }
  }

  async function doReset() {
    if (!resetArmed) { setResetArmed(true); return; }
    try {
      await api.reset();
      setResetArmed(false);
      await loadState();
      setToast('Paper account reset to $10,000. Positions and history cleared.');
    } catch (e: any) { setToast(e?.message || 'Reset failed.'); }
  }

  return (
    <div className="min-h-full bg-ink text-white">
      <div className="mx-auto max-w-[720px] px-4 pb-32 pt-5">
        {/* Header */}
        <header className="flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="flex h-10 w-10 items-center justify-center rounded-2xl bg-binance text-xl font-black text-ink">A</div>
            <div>
              <h1 className="text-lg font-black leading-none tracking-tight">AURUM</h1>
              <p className="mt-1 text-[11px] font-bold uppercase tracking-widest text-muted">Alpha + Solana Degen</p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <span className="flex items-center gap-1.5 rounded-full bg-panel px-2.5 py-1.5 text-[11px] font-bold">
              <span className={`h-2 w-2 rounded-full ${Object.values(health).some((v) => v === 'down') ? 'bg-loss' : 'bg-binance animate-pulseDot'}`} />
              PAPER
            </span>
          </div>
        </header>

        {stateError && (
          <div className="mt-4 flex items-start gap-2 rounded-2xl bg-loss/15 p-3 text-sm text-white">
            <ShieldAlert size={18} className="mt-0.5 shrink-0 text-loss" />
            <span>{stateError} Paper balances and trades need the Worker — scanner search may still work directly.</span>
          </div>
        )}

        {loading && (
          <div className="mt-16 flex flex-col items-center gap-3 text-muted">
            <Loader2 className="animate-spin" size={28} />
            <p className="text-sm">Loading paper account…</p>
          </div>
        )}

        {!loading && tab === 'home' && state && <HomeTab state={state} equitySeries={equitySeries} killOn={killOn} onToggleKill={toggleKill} onGo={setTab} />}
        {!loading && tab === 'scanner' && (
          <ScannerTab
            source={scanSource} setSource={setScanSource} sort={sort} setSort={setSort}
            tokens={tokens} loading={scanLoading} note={scanNote} query={query} setQuery={setQuery}
            onSearch={() => loadScanner('solana', query, sort)}
            onRefresh={() => loadScanner(scanSource, scanSource === 'solana' ? query : '', sort)}
            onSelect={setSelected} killOn={killOn}
          />
        )}
        {!loading && tab === 'positions' && state && <PositionsTab positions={state.positions} onChanged={loadState} onToast={setToast} />}
        {!loading && tab === 'activity' && state && <ActivityTab trades={state.trades} />}
        {!loading && tab === 'settings' && state && (
          <SettingsTab form={form} setForm={setForm} saving={saving} onSave={saveSettings}
            killOn={killOn} onToggleKill={toggleKill} resetArmed={resetArmed} onReset={doReset}
            onCancelReset={() => setResetArmed(false)} />
        )}
      </div>

      {/* Floating bottom nav — 5 tabs, yellow active pill, no green */}
      <nav className="fixed inset-x-0 bottom-0 z-40 flex justify-center px-4 pb-4" style={{ paddingBottom: 'max(1rem, env(safe-area-inset-bottom))' }}>
        <div className="flex w-full max-w-[720px] items-center justify-between rounded-full bg-panel px-2 py-2 shadow-nav ring-1 ring-white/10">
          {TABS.map(({ id, label, icon: Icon }) => {
            const active = tab === id;
            const badge = id === 'positions' ? state?.positions?.length || 0 : 0;
            return (
              <button
                key={id}
                onClick={() => setTab(id)}
                aria-label={label}
                className={`relative flex flex-1 flex-col items-center gap-0.5 rounded-full px-1 py-2 text-[11px] font-bold transition ${active ? 'bg-binance text-ink' : 'text-white/70 hover:text-white'}`}
              >
                <span className="relative">
                  <Icon size={20} strokeWidth={active ? 2.5 : 2} />
                  {badge > 0 && (
                    <span className="absolute -right-2.5 -top-1.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-white px-1 text-[10px] font-black text-ink">{badge}</span>
                  )}
                </span>
                {label}
              </button>
            );
          })}
        </div>
      </nav>

      {selected && state && (
        <TokenSheet token={selected} settings={state.settings} onClose={() => setSelected(null)} onBought={(m) => { setToast(m); loadState(); }} />
      )}

      {toast && (
        <div className="fixed left-1/2 top-4 z-[60] w-[calc(100%-2rem)] max-w-[560px] -translate-x-1/2">
          <div className="flex items-start gap-2 rounded-2xl bg-white p-3.5 text-sm font-semibold text-ink shadow-lift">
            <span className="mt-0.5 h-2.5 w-2.5 shrink-0 rounded-full bg-binance" />
            <span className="flex-1">{toast}</span>
            <button onClick={() => setToast('')} aria-label="Dismiss"><X size={16} /></button>
          </div>
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ Home */
function HomeTab({ state, equitySeries, killOn, onToggleKill, onGo }: {
  state: State; equitySeries: number[]; killOn: boolean; onToggleKill: () => void; onGo: (t: Tab) => void;
}) {
  const wins = state.trades.filter((t) => (t.pnl ?? 0) > 0).length;
  const closed = state.trades.filter((t) => t.side.startsWith('SELL')).length;
  const winRate = closed ? Math.round((wins / closed) * 100) : 0;
  return (
    <div className="animate-fadeUp mt-5 space-y-4">
      {/* Balance — white card on black */}
      <section className="rounded-3xl bg-white p-5 text-ink shadow-card">
        <div className="flex items-center justify-between">
          <p className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wide text-mutedDark">
            <Wallet size={14} /> Paper balance
          </p>
          <span className="rounded-full bg-ink px-2 py-1 text-[10px] font-black uppercase tracking-wider text-binance">Virtual $10,000 start</span>
        </div>
        <p className="mt-2 text-4xl font-black tabular-nums">{fmtUsd(state.balance)}</p>
        <div className="mt-1 flex flex-wrap items-center gap-3 text-sm">
          <span className="text-mutedDark">Equity <b className="text-ink">{fmtUsd(state.equity)}</b></span>
          <span className={`flex items-center gap-1 font-bold ${(state.realizedPnl ?? 0) >= 0 ? 'text-binanceDark' : 'text-loss'}`}>
            {(state.realizedPnl ?? 0) >= 0 ? <TrendingUp size={15} /> : <TrendingDown size={15} />}
            {fmtUsd(state.realizedPnl ?? 0)} realised
          </span>
        </div>
        <div className="mt-4">
          <Sparkline data={equitySeries} height={64} />
          <p className="mt-1 text-center text-[11px] text-mutedDark">Equity curve · paper only</p>
        </div>
        <div className="mt-4 grid grid-cols-3 gap-2 text-center">
          {[
            ['Open', `${state.positions.length} / ${state.settings.max_positions}`],
            ['Win rate', `${winRate}%`],
            ['Daily loss', `${fmtUsd(state.dailyLoss)} / ${fmtUsd(Number(state.settings.daily_loss_limit_usd))}`],
          ].map(([label, value]) => (
            <div key={label} className="rounded-2xl bg-mist p-3">
              <p className="text-[11px] font-semibold uppercase tracking-wide text-mutedDark">{label}</p>
              <p className="mt-0.5 text-sm font-black">{value}</p>
            </div>
          ))}
        </div>
      </section>

      {/* Kill switch */}
      <section className={`rounded-3xl p-5 shadow-card ${killOn ? 'bg-loss text-white' : 'bg-panel text-white'}`}>
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <span className={`flex h-11 w-11 items-center justify-center rounded-2xl ${killOn ? 'bg-white/20' : 'bg-binance text-ink'}`}>
              <Power size={22} />
            </span>
            <div>
              <p className="font-black">{killOn ? 'Auto-trading PAUSED' : 'Auto-trading LIVE (paper)'}</p>
              <p className="text-xs opacity-80">{killOn ? 'Kill switch is ON — no new buys, SL/TP engine paused.' : 'Worker checks open positions every minute for SL / TP.'}</p>
            </div>
          </div>
          <button
            onClick={onToggleKill}
            className={`relative h-8 w-14 shrink-0 rounded-full transition ${killOn ? 'bg-white' : 'bg-binance'}`}
            aria-label={killOn ? 'Resume auto-trading' : 'Pause auto-trading'}
          >
            <span className={`absolute top-1 h-6 w-6 rounded-full bg-ink transition-all ${killOn ? 'left-7' : 'left-1'}`} />
          </button>
        </div>
      </section>

      {/* Quick stats / defaults */}
      <section className="rounded-3xl bg-panel p-5">
        <p className="text-sm font-black">Default trade rules</p>
        <div className="mt-3 grid grid-cols-2 gap-2 text-sm">
          {[
            ['Trade size', fmtUsd(Number(state.settings.trade_size_usd)) + ' paper'],
            ['Stop-loss', `-${state.settings.sl_pct}%`],
            ['Take-profit 1', `+${state.settings.tp1_pct}% · sells ${state.settings.tp1_sell_pct}%`],
            ['Take-profit 2', `+${state.settings.tp2_pct}% · sells rest`],
          ].map(([k, v]) => (
            <div key={k} className="flex items-center justify-between rounded-xl bg-ink/60 px-3 py-2.5">
              <span className="text-muted">{k}</span><b>{v}</b>
            </div>
          ))}
        </div>
        <button onClick={() => onGo('scanner')} className="mt-4 w-full rounded-full bg-binance py-3.5 text-sm font-black text-ink transition active:scale-[0.98]">
          Scan for trades →
        </button>
      </section>

      {state.positions.length > 0 && (
        <section>
          <div className="mb-2 flex items-center justify-between">
            <p className="text-sm font-black">Open positions</p>
            <button onClick={() => onGo('positions')} className="text-xs font-bold text-binance">View all →</button>
          </div>
          <div className="space-y-2">
            {state.positions.slice(0, 3).map((p) => <PositionRow key={p.id} p={p} compact />)}
          </div>
        </section>
      )}
    </div>
  );
}

/* -------------------------------------------------------------- Scanner */
function ScannerTab({ source, setSource, sort, setSort, tokens, loading, note, query, setQuery, onSearch, onRefresh, onSelect, killOn }: {
  source: 'solana' | 'alpha'; setSource: (s: 'solana' | 'alpha') => void;
  sort: 'new' | 'volume'; setSort: (s: 'new' | 'volume') => void;
  tokens: Token[]; loading: boolean; note: string; query: string; setQuery: (q: string) => void;
  onSearch: () => void; onRefresh: () => void; onSelect: (t: Token) => void; killOn: boolean;
}) {
  return (
    <div className="animate-fadeUp mt-5">
      <div className="flex items-center justify-between">
        <h2 className="text-xl font-black">Scanner</h2>
        <button onClick={onRefresh} className="flex items-center gap-1.5 rounded-full bg-panel px-3 py-2 text-xs font-bold" aria-label="Refresh scanner">
          <RefreshCw size={14} className={loading ? 'animate-spin' : ''} /> Refresh
        </button>
      </div>

      {/* Source tabs */}
      <div className="mt-3 grid grid-cols-2 gap-1 rounded-full bg-panel p-1">
        {(['solana', 'alpha'] as const).map((s) => (
          <button key={s} onClick={() => setSource(s)}
            className={`rounded-full py-2.5 text-sm font-black transition ${source === s ? 'bg-binance text-ink' : 'text-white/70'}`}>
            {s === 'solana' ? 'Solana Degen' : 'Binance Alpha'}
          </button>
        ))}
      </div>

      {source === 'solana' && (
        <>
          <form className="mt-3 flex items-center gap-2 rounded-full bg-panel px-4 py-3"
            onSubmit={(e) => { e.preventDefault(); onSearch(); }}>
            <Search size={17} className="shrink-0 text-muted" />
            <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search symbol or contract address…"
              className="w-full bg-transparent text-sm outline-none placeholder:text-muted" />
            {query && <button type="button" onClick={() => setQuery('')} aria-label="Clear search"><X size={16} className="text-muted" /></button>}
          </form>
          <div className="mt-3 flex items-center gap-2">
            <span className="text-xs font-bold text-muted">Sort:</span>
            {(['new', 'volume'] as const).map((s) => (
              <button key={s} onClick={() => setSort(s)}
                className={`rounded-full px-3 py-1.5 text-xs font-bold ${sort === s ? 'bg-white text-ink' : 'bg-panel text-white/70'}`}>
                {s === 'new' ? 'Newest first' : 'Top volume'}
              </button>
            ))}
            <span className="ml-auto rounded-full bg-panel px-2.5 py-1.5 text-[11px] font-bold text-muted">Liq ≥ $5K · MC ≥ $10K</span>
          </div>
        </>
      )}
      {source === 'alpha' && (
        <p className="mt-3 rounded-2xl bg-panel p-3 text-xs leading-relaxed text-white/80">
          Official Binance Alpha list, sorted by 24h volume. Prices are live public data — paper buys only.
        </p>
      )}

      {killOn && (
        <p className="mt-3 flex items-center gap-2 rounded-2xl bg-loss/15 p-3 text-xs font-bold text-white">
          <OctagonX size={16} className="text-loss" /> Kill switch is ON — paper buys are paused until you resume on Home.
        </p>
      )}

      {note && <p className="mt-3 rounded-2xl bg-binance/15 p-3 text-xs leading-relaxed text-white">{note}</p>}

      {loading ? (
        <div className="mt-10 flex flex-col items-center gap-3 text-muted">
          <Loader2 className="animate-spin" size={26} /><p className="text-sm">Scanning…</p>
        </div>
      ) : tokens.length === 0 ? (
        <div className="mt-10 rounded-3xl bg-panel p-6 text-center">
          <Radar size={28} className="mx-auto text-binance" />
          <p className="mt-3 font-black">No tokens found</p>
          <p className="mt-1 text-sm text-muted">The scanner returned nothing for these filters. Try refreshing or a different search.</p>
        </div>
      ) : (
        <div className="mt-3 space-y-2">
          {tokens.map((t) => (
            <button key={`${t.source}-${t.mint}-${t.pairAddress || ''}`} onClick={() => onSelect(t)}
              className="flex w-full items-center gap-3 rounded-3xl bg-white p-3.5 text-left text-ink shadow-card transition active:scale-[0.99]">
              {t.iconUrl ? (
                <img src={t.iconUrl} alt="" className="h-11 w-11 shrink-0 rounded-full bg-mist object-cover" />
              ) : (
                <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-binance text-lg font-black">{(t.symbol || '?').slice(0, 1)}</span>
              )}
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-2">
                  <b className="truncate text-[15px]">{t.symbol}</b>
                  {source === 'solana' && t.pairCreatedAt && <span className="shrink-0 rounded-full bg-mist px-2 py-0.5 text-[10px] font-bold text-mutedDark">{timeAgo(t.pairCreatedAt)}</span>}
                  {source === 'alpha' && <span className="shrink-0 rounded-full bg-mist px-2 py-0.5 text-[10px] font-bold text-mutedDark">{t.chain}</span>}
                </span>
                <span className="block truncate text-xs text-mutedDark">{t.name}</span>
                <span className="mt-0.5 block text-[11px] font-semibold text-mutedDark">
                  Liq {fmtCompact(t.liquidityUsd || 0)} · MC {fmtCompact(t.mcap || t.fdv || 0)}{t.volume24h ? ` · Vol ${fmtCompact(t.volume24h)}` : ''}
                </span>
              </span>
              <span className="shrink-0 text-right">
                <span className="block text-[15px] font-black tabular-nums">{fmtPrice(t.priceUsd)}</span>
                <span className={`block text-xs font-bold ${(t.change24h ?? 0) >= 0 ? 'text-binanceDark' : 'text-loss'}`}>{fmtPct(t.change24h)}</span>
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------ Positions */
function PositionRow({ p, compact }: { p: Position; compact?: boolean }) {
  const price = p.last_price ?? p.entry_price;
  const pnl = p.pnl_usd ?? (price * p.qty - p.amount_usd);
  const pnlPct = p.amount_usd ? (pnl / p.amount_usd) * 100 : 0;
  // Progress from SL (0%) to TP2 (100%), entry sits part-way along.
  const span = p.tp2_price - p.sl_price;
  const posPct = span > 0 ? Math.max(0, Math.min(100, ((price - p.sl_price) / span) * 100)) : 50;
  return (
    <div className="rounded-3xl bg-white p-4 text-ink shadow-card">
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-3">
          <span className="flex h-11 w-11 items-center justify-center rounded-full bg-binance text-lg font-black">{(p.symbol || '?').slice(0, 1)}</span>
          <div>
            <p className="font-black">{p.symbol} <span className="ml-1 rounded-full bg-ink px-2 py-0.5 text-[10px] font-bold uppercase text-white">{p.source === 'alpha' ? 'Alpha' : 'Solana'}</span></p>
            <p className="text-xs text-mutedDark">Entry {fmtPrice(p.entry_price)} · {timeAgo(p.created_at)}</p>
          </div>
        </div>
        <div className="text-right">
          <p className="font-black tabular-nums">{fmtPrice(price)}</p>
          <p className={`text-xs font-bold ${pnl >= 0 ? 'text-binanceDark' : 'text-loss'}`}>{pnl >= 0 ? '+' : ''}{fmtUsd(pnl)} ({pnlPct.toFixed(1)}%)</p>
        </div>
      </div>
      {!compact && (
        <>
          <div className="mt-3">
            <div className="mb-1 flex justify-between text-[11px] font-bold text-mutedDark">
              <span>SL {fmtPrice(p.sl_price)}</span>
              <span>TP1 {fmtPrice(p.tp1_price)}{p.tp1_done ? ' ✓ done' : ''}</span>
              <span>TP2 {fmtPrice(p.tp2_price)}</span>
            </div>
            <ProgressBar value={posPct} tone={pnl >= 0 ? 'bg-binance' : 'bg-loss'} />
          </div>
          <p className="mt-2 text-xs text-mutedDark">Size {fmtUsd(p.amount_usd)} paper · {p.qty.toFixed(4)} {p.symbol}</p>
        </>
      )}
    </div>
  );
}

function PositionsTab({ positions, onChanged, onToast }: { positions: Position[]; onChanged: () => void; onToast: (m: string) => void }) {
  const [busy, setBusy] = useState<number | null>(null);
  async function act(id: number, kind: 'sell50' | 'close') {
    setBusy(id);
    try {
      const r = kind === 'close' ? await api.close(id) : await api.sell(id, 0.5);
      onToast(`Paper sell filled @ ${fmtPrice(r.price)} — P&L ${fmtUsd(r.pnl)}.`);
      await onChanged();
    } catch (e: any) { onToast(e?.message || 'Sell failed.'); }
    finally { setBusy(null); }
  }
  return (
    <div className="animate-fadeUp mt-5">
      <div className="flex items-center justify-between">
        <h2 className="text-xl font-black">Positions</h2>
        <button onClick={async () => { await api.tick(); await onChanged(); onToast('SL/TP check run — positions updated.'); }}
          className="flex items-center gap-1.5 rounded-full bg-panel px-3 py-2 text-xs font-bold">
          <RefreshCw size={14} /> Check SL/TP now
        </button>
      </div>
      {positions.length === 0 ? (
        <div className="mt-6 rounded-3xl bg-panel p-6 text-center">
          <Briefcase size={28} className="mx-auto text-binance" />
          <p className="mt-3 font-black">No open positions</p>
          <p className="mt-1 text-sm text-muted">Paper buys from the Scanner will appear here with live SL / TP progress.</p>
        </div>
      ) : (
        <div className="mt-4 space-y-3">
          {positions.map((p) => (
            <div key={p.id}>
              <PositionRow p={p} />
              <div className="mt-2 flex gap-2">
                <button disabled={busy === p.id} onClick={() => act(p.id, 'sell50')}
                  className="flex-1 rounded-full bg-panel py-3 text-sm font-black text-white transition active:scale-[0.98] disabled:opacity-50">
                  Sell 50%
                </button>
                <button disabled={busy === p.id} onClick={() => act(p.id, 'close')}
                  className="flex-1 rounded-full bg-binance py-3 text-sm font-black text-ink transition active:scale-[0.98] disabled:opacity-50">
                  {busy === p.id ? 'Selling…' : 'Close position'}
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------- Activity */
function ActivityTab({ trades }: { trades: Trade[] }) {
  return (
    <div className="animate-fadeUp mt-5">
      <h2 className="text-xl font-black">Activity</h2>
      {trades.length === 0 ? (
        <div className="mt-6 rounded-3xl bg-panel p-6 text-center">
          <ActivityIcon size={28} className="mx-auto text-binance" />
          <p className="mt-3 font-black">No trades yet</p>
          <p className="mt-1 text-sm text-muted">Buys, SL/TP auto-sells and manual sells will be listed here.</p>
        </div>
      ) : (
        <div className="mt-4 space-y-2">
          {trades.map((t) => (
            <div key={t.id} className="rounded-3xl bg-white p-4 text-ink shadow-card">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <p className="font-black">{t.symbol} <span className="ml-1 text-xs font-bold text-mutedDark">{t.side}</span></p>
                  <p className="text-xs text-mutedDark">{timeAgo(t.created_at)} · {t.qty.toFixed(4)} @ {fmtPrice(t.price)}</p>
                  {t.note && <p className="mt-0.5 text-xs text-mutedDark">{t.note}</p>}
                </div>
                <div className="text-right">
                  <p className="text-sm font-black tabular-nums">{fmtUsd(t.amount_usd)}</p>
                  {t.pnl !== null && t.pnl !== undefined && (
                    <p className={`text-xs font-bold ${t.pnl >= 0 ? 'text-binanceDark' : 'text-loss'}`}>{t.pnl >= 0 ? '+' : ''}{fmtUsd(t.pnl)}</p>
                  )}
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------- Settings */
function SettingsTab({ form, setForm, saving, onSave, killOn, onToggleKill, resetArmed, onReset, onCancelReset }: {
  form: Settings; setForm: (s: Settings) => void; saving: boolean; onSave: () => void;
  killOn: boolean; onToggleKill: () => void; resetArmed: boolean; onReset: () => void; onCancelReset: () => void;
}) {
  const field = (key: keyof Settings, label: string, suffix: string) => (
    <label className="block rounded-2xl bg-panel p-4">
      <span className="text-xs font-bold uppercase tracking-wide text-muted">{label}</span>
      <span className="mt-1 flex items-center gap-2">
        <input type="number" min={0} value={form[key]} onChange={(e) => setForm({ ...form, [key]: e.target.value })}
          className="w-full bg-transparent text-xl font-black outline-none" />
        <span className="text-sm font-bold text-muted">{suffix}</span>
      </span>
    </label>
  );
  return (
    <div className="animate-fadeUp mt-5 space-y-4">
      <h2 className="text-xl font-black">Settings</h2>
      <p className="text-sm text-muted">These rules apply to every new paper trade. Existing positions keep the SL / TP they opened with.</p>
      <div className="grid grid-cols-2 gap-2">
        {field('trade_size_usd', 'Trade size', 'USDC')}
        {field('sl_pct', 'Stop-loss', '%')}
        {field('tp1_pct', 'Take-profit 1', '%')}
        {field('tp1_sell_pct', 'TP1 sells', '%')}
        {field('tp2_pct', 'Take-profit 2', '%')}
        {field('max_positions', 'Max positions', '')}
        {field('daily_loss_limit_usd', 'Daily loss limit', 'USDC')}
      </div>
      <button onClick={onSave} disabled={saving}
        className="w-full rounded-full bg-binance py-4 text-base font-black text-ink transition active:scale-[0.98] disabled:opacity-60">
        {saving ? 'Saving…' : 'Save settings'}
      </button>

      <section className="rounded-3xl bg-panel p-5">
        <p className="font-black">Kill switch</p>
        <p className="mt-1 text-sm text-muted">Pauses all new paper buys and the SL/TP engine until you switch it back off.</p>
        <button onClick={onToggleKill} className={`mt-3 w-full rounded-full py-3.5 text-sm font-black transition active:scale-[0.98] ${killOn ? 'bg-white text-ink' : 'bg-binance text-ink'}`}>
          {killOn ? 'Resume auto-trading' : 'Pause auto-trading'}
        </button>
      </section>

      <section className="rounded-3xl bg-panel p-5">
        <p className="font-black">Going live — later</p>
        <p className="mt-1 text-sm leading-relaxed text-muted">
          v1 is paper-only on purpose. To trade real money later you will need: a Binance API key + secret
          (spot trading only, withdrawals OFF), and a Solana wallet key stored as a Worker secret for Jupiter swaps.
          Never paste either of those in chat — they go in as Cloudflare secrets when you say go.
        </p>
      </section>

      <section className="rounded-3xl bg-panel p-5">
        <p className="font-black">Reset paper account</p>
        <p className="mt-1 text-sm text-muted">Back to $10,000 virtual USDC. Clears all positions and history.</p>
        <div className="mt-3 flex gap-2">
          <button onClick={onReset} className={`flex-1 rounded-full py-3.5 text-sm font-black transition active:scale-[0.98] ${resetArmed ? 'bg-loss text-white' : 'bg-white text-ink'}`}>
            {resetArmed ? 'Tap again to confirm reset' : 'Reset paper account'}
          </button>
          {resetArmed && <button onClick={onCancelReset} className="rounded-full bg-ink px-4 text-sm font-bold text-white">Cancel</button>}
        </div>
      </section>
      <p className="pb-2 text-center text-xs text-muted">AURUM v1.0.0 · Paper trading only · Not financial advice</p>
    </div>
  );
}

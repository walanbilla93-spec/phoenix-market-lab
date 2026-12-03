# Phoenix Market Lab — 1.0.0-rc1

**Research only. No order placement, account API keys, leverage, exchange authentication or trading permissions.** This is a standalone replacement workload for the old Orayan compute service, not a modification to Orayan's strategy or database. RC1 is a local-tested initial implementation; live Bybit and constrained Northflank acceptance are pending.

## Start here

1. Read `SETUP-NORTHFLANK.md` before changing the existing service. Export and preserve Orayan first.
2. Create a private GitHub repository named `phoenix-market-lab`; upload the files from this folder at repository root (including Dockerfile, src/, public/, and test/). No npm install or build dependencies are required. Do not upload real passwords, tokens or databases.
3. Deploy using the supplied Dockerfile, set the runtime variables, and mount a persistent volume. Use one replica only. The dashboard requires HTTP Basic auth (username `phoenix`, your password).
4. Verify the acceptance checklist in `SETUP-NORTHFLANK.md` before treating data as research-grade.

## Scope

- Bybit USDT perpetuals BTC, ETH, SOL, XRP, NEAR, AVAX, WIF. Restrict `SYMBOLS` to a subset for staged load validation. No ADA.
- 1m/3m internal and 15m external (scalp); 5m/15m internal and 30m/1H external (day); 4H/1D context only. No swing-entry strategy, 45m, 2H or 1W candle calculations. Weekly profile/reference liquidity is a contextual aggregation, not a weekly trading timeframe.
- Bybit native closed candles over REST and WebSocket; immutable candle records and conflicts logged. Defaults: latest 4,320 1m candles and 400 of each other timeframe. Initial REST requests are sequential and paginated. HTF history is native, not inferred from limited 1m history. Historical bars are used to reconstruct price-only events with the actual processing timestamp and `RECONSTRUCTED` label.
- Trades: base-coin aggressor volume, fixed price-bin trade footprint, delta, continuous-segment CVD, 70% daily/weekly/8-hour UTC session volume profiles, previous profiles, POC/VAL/VAH, heuristic positive-volume HVN/LVN, naked completed-profile POCs. Reject missing or unreconciled flow, log late arrivals. Price-binned trades are accumulated in memory, not written tick by tick. No complete historical raw trade archive. OI/funding from public tickers; liquidations from `allLiquidation`, and sampled REST orderbook imbalance (not an order-by-order or full book history).
- Structure: confirmed pivots and classifications, wick sweep vs body-close BOS/CHoCH/MSS, failed break, equal levels, previous period levels, dealing ranges, premium/discount, S/R, OB/FVG creation/touch/invalidation, inverse FVG and breaker candidates, possible inducement, profile contacts/VA reclaim/rejection, naked POC touch, price/delta disagreement, absorption/exhaustion candidates, diagonal stacked imbalance. The rules are explicitly provisional research definitions, not claims to detect institutional intent.
- Events: immutable versioned records with origin, close/confirmation and detection timestamps, HTF context and freshness, candidate external POIs, flow evidence, maturity, reference structural stop and target. Independent 5/10/20 bar outcomes, directional return/MFE/MAE, ambiguous SL/TP ties, personal notes. No entry execution model; no results presented as strategy P&L.
- Dashboard: mobile overview, custom canvas closed-candle chart, event overlays, historical stepping, journal filters, notes, research comparisons, health, JSONL exports and SQLite backup. Telegram optional single bot/chat, filtered live event types and markets with retry. Historical events do not send alerts.

## Local demo (optional)

Requires Node >=22.13, tested on 22.16. Node's SQLite module emits an experimental-feature warning in this version; this is expected. Do not use demo storage for production.

macOS/Linux:
```
npm test
DEMO_MODE=1 SYMBOLS=BTCUSDT DATA_DIR=./demo-data PORT=3000 npm start
```
PowerShell:
```
npm test
$env:DEMO_MODE='1'
$env:SYMBOLS='BTCUSDT'
$env:DATA_DIR='./demo-data'
$env:PORT='3000'
npm start
```
Open http://localhost:3000. Demo bars are synthetic and independent across timeframes, deliberately not evidence of a trading edge. Demo without password binds to localhost only.

## File map

`src/config.js` — scope, config and provisional detector parameters. `src/feed.js` — public Bybit REST and WebSocket. `src/flow.js` — trade accumulation, reconciliation and profiles. `src/structure.js` — causal structure and zone lifecycle. `src/research.js` — event snapshots and outcomes. `src/db.js` — SQLite persistence. `src/main.js` — HTTP, scheduler, health, Telegram and exports. `public/` — frontend. `test/core.test.js` — local fixtures.

## Known limitations / release boundary

- RC1 is not a finished parity clone of Phoenix Fusion or a replacement for MMT. Anchored/custom visible-range volume profiles, full historical footprint reconstruction, precise in-zone absorption, deep book replay, SMT, automatic POI ranking, custom multi-event sequence queries, Telegram bot-per-coin routing and cloud archival are deferred. Single-bar absorption/exhaustion and heuristic inducement are candidates only. HTF POI lookup is among at most 16 nearby active zones saved per external snapshot. Active zones and pools have a 100-item per-frame cap; cap events indicate lost active tracking, while previous journal entries remain.
- OHLCV cannot recover missing taker side or intrabar order. Public trade data is eligible for flow only if continuously subscribed across the minute and reconciled to native candle volume and turnover within tolerances. Reconciliation is not a proof of perfect completeness; late messages are logged rather than editing confirmed records. Ticker/book/liq fields have independent coverage limitations. The first partial day/week/session is marked partial. Historical chart overlays show only formations in the displayed window; no future candle is included, but replay is reconstructed candle-close evidence, not the actual historical feed arrival sequence.
- Collector startup and processing can be behind the latest closed candle. Confirmed event timestamps differ from detection timestamps; a delayed/rest observation is reconstructed. HTF freshness is explicit. A missing candle resets structure; late candle repair does not retroactively rewrite detector events. Reference level and zone caps are intentional resource safeguards. Inspect gaps and exclude questionable intervals from research.
- Data retention targets are not capacity guarantees. With 7 markets, event evidence and footprint bins may consume substantial disk. Default 30-day footprint bins / 365-day candles are rolling retention; export before they expire. Flow summaries, events, profiles and notes are not silently deleted. SQLite can reuse freed pages without shrinking file size. The configured disk limit measures only this database + WAL/SHM, not other volume files. The 92% disk threshold or 440 MB RSS pauses collection; the dashboard remains available. Review before restart (it does not automatically resume).
- No live API availability/throughput guarantee or Northflank Docker build was possible in the local test environment. Actual p95, RAM, storage growth, connection gaps and event delays must be checked on deployment. Browser automation against local URL was blocked by the environment; HTTP/API and JS syntax checks were completed, but the rendered dashboard remains to be verified on your device.
- App has one username/password and is intended for personal use behind HTTPS, not public multi-user hosting. Never expose unauthenticated live routes; `/health` and `/ready` only disclose small service status responses. Keep the repo private, rotate any leaked secrets.

## Detector parameter changes

Default pivot left/right=2, MSS body >= prior Wilder-style ATR x1.0, EQ tolerance 0.15 ATR, S/R half-width 0.2 ATR, absorption disagreement 0.2 delta ratio, stacked imbalance 3:1, sweep research window 12 bars. These are initial chosen heuristics, not confirmed class rules. Environment parameters `PIVOT_BARS`, `MSS_BODY_ATR`, `EQ_TOL_ATR`, `SR_WIDTH_ATR`, `ABS_DELTA_RATIO`, `IMBALANCE_RATIO`, `SWEEP_LOOKBACK_BARS` can be changed only with a new DATA_DIR (or a deliberate versioned migration). The app refuses to mix detector configurations in one database. Bin size is persisted from instrument tick and initial price; changing `BIN_BPS` does not silently rebin existing symbols.

## References
- https://bybit-exchange.github.io/docs/v5/market/kline
- https://bybit-exchange.github.io/docs/v5/websocket/public/kline
- https://bybit-exchange.github.io/docs/v5/websocket/public/trade
- https://bybit-exchange.github.io/docs/v5/websocket/public/all-liquidation
- https://bybit-exchange.github.io/docs/v5/websocket/public/ticker
- https://bybit-exchange.github.io/docs/v5/market/orderbook
- https://northflank.com/docs/v1/application/build/build-with-a-dockerfile
- https://northflank.com/docs/v1/application/databases-and-persistence/add-a-volume

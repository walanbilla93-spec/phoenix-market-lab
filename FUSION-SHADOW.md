# Phoenix Market Lab V1.3 Shadow 1

This optional collector ports the Phoenix Fusion 0.8.1 detector rules to the existing Bybit linear-perpetual collector. It defaults to off. Its version is `phoenix-fusion-0.8.1-shadow.1` and the application version is `1.3.0-shadow.1`.

## Baseline

- Market Lab V1.2 RC1. The GitHub commit `86c68831b2291be7567b8d2f4e6f7919dc05ae7a` matched all 30 hashes in its release manifest. The live public health endpoint reported `1.2.0-rc1`. The endpoint exposes the release version without a deployment commit identifier. [RC1 repository commit](https://github.com/walanbilla93-spec/phoenix-market-lab/commit/86c68831b2291be7567b8d2f4e6f7919dc05ae7a)
- The uploaded `Phoenix Fusion 0.8.1.txt` has SHA-256 `b17f203589524d0de664689344cfd481174b854b4de77f7fafb9f44f80eb2dee` and 7,818 physical lines. The API reports this checksum, the settings hash, and the exact settings used.

## Detector audit

| Module and MMT entry points | Shadow behavior and parity limits |
| --- | --- |
| Price structure, `pfBreak`, `pfPivots`, `pfStructureClose` | Runs independently on all eight Market Lab frames. Uses prior known swings, strict close crossings, protected swings for MSS, and explicit initial breaks. Wick consumption stays distinct from close breaks. Minor pivots use 2+2 bars and major pivots use 5+5 bars. The port uses strict extrema because native tie handling on equal-price plateaus remains unverified. The API exposes frame-local states. MMT chart-specific labels and HTF display routing are outside the port. |
| Liquidity and POIs, `pfPushPool`, `pfPushZone`, `pf71SRLife`, `pfRange` | Tick-floored ATR tolerance is frozen when a pool forms. Equal levels, sweep/reclaim, close breaks, FVG/OB creation, mitigation and invalidation, ATR S/R bands and confirmed dealing ranges use prior closed evidence. Zone creation follows the source ordering. The journal stores selected lifecycle transitions. Drawing-only overlap counters, archived drawing objects and S/R lifetime volume totals stay outside the port. |
| RAW and local absorption, `v4Close`, `pf74Raw`, `pf71Close` | Runs on 5m, 15m and 1h. RAW uses the prior 50 bars, prior 14 valid true ranges, bounded wick-side pressure and rejection. Local absorption freezes the band, baseline and resolution, and distinguishes uncertain boundary-dependent repeats, supported rejection and overrun. Same-band, comparable-edge and width-estimate tiers are retained. It uses shared Bybit rows and cannot independently compare MMT's range queries with its native rows. Experimental X68 price-row persistence and HVN/LVN references are outside this port. |
| Exhaustion, `pf74Step` | Source-clock events on 1m, 5m, 15m and 1h record warnings, confirmation, opposing response, expiry, renewed drive and coverage interruption. Each source is calculated once and lists its applicable MMT chart frames. MMT chart grouping and alert delivery are outside this port. |
| Order flow, `pfFlowClose`, `v5Close` | 5m, 15m and 1h use reconciled Bybit taker-side volume and price rows. Includes strict reclaim traps, contiguous UTC-session CVD divergence, diagonal stacked imbalances and auctions around a frozen completed daily value area. A missing or conflicted minute disables usable flow for that frame. CVD carries only from the first covered candle of the UTC session. The rows are RC1's Bybit price buckets, with no verified numerical parity to MMT native rows. |
| Profiles and derivatives, `pfProfilesClose`, `v6Close` | Existing RC1 completed UTC daily/weekly POC, VAH and VAL supply references when coverage is complete and no minute conflict is known. The API can also show existing Bybit OI, funding, resting-book imbalance and liquidation context from the final minute. No independent footprint, profile, book or liquidation store is created. MMT custom/rolling/developing profiles, native book walls, derivative anomaly rules and Binance-to-Bybit parity remain unsupported. |
| Settings | Implemented numerical settings are frozen at uploaded script defaults, including mean baselines, UTC midnight, and completed daily auctions. User chart overrides, UI switches, MMT platform binning, A–D evaluation, replay labels and Telegram recorder behavior are outside the port. The RC1 legacy detector settings are independent. |

The public Bybit kline adapter only accepts confirmed websocket candles. Aggressor-side flow uses the same finalized public trade windows as RC1. [Bybit klines](https://bybit-exchange.github.io/docs/v5/websocket/public/kline) · [Bybit trades](https://bybit-exchange.github.io/docs/v5/websocket/public/trade) · [MMT native data reference](https://docs.mmt.gg/scripting/v3/reference/catalog/data)

## Storage and dashboard

- Keep the same `DATA_DIR` and volume. The shadow adds versioned observation and checkpoint tables only on opt-in. It does not write to RC1 journal, notes, outcomes, evidence windows, profiles or alerts. It opens no second feed or market-data connection.
- `FUSION_SHADOW=1` enables collection. Omit it or set it to `0` to disable writes and keep prior shadow observations readable. Initial warm-up uses existing candles and flow where available. The journal starts with candles opened at or after the first enable time. Data repaired later can have different confirmation and detection timestamps. A known conflict quarantines affected input and does not rewrite earlier observations.
- Read the latest observations from the Health page link or `GET /api/fusion-shadow?s=SOLUSDT&t=5&limit=100`. Follow `nextCursor` with `before=<cursor>` for older observations on the same market and frame. `candleOpen`, `originAt`, `confirmedAt`, `detectedAt` and any `referenceAt` use UTC epoch milliseconds. The unchanged SQLite export also carries the shadow tables. The dashboard and these reads require no login.
- The append-only shadow budget is a conservative estimate capped at the smaller of 64 MiB and 8% of the configured disk limit. On budget exhaustion the collector pauses the shadow journal and checkpoint together. It does not prune either journal. Disk at 85% of the configured quota or process RSS at 384 MiB temporarily defers shadow work.

## Local verification

Windows, Node.js 22.23.5, SQLite, with the same 256 MiB Node heap flag as the existing Dockerfile. Both audit rounds ran without deploying.

| Check | Result |
| --- | --- |
| Round 1, detector fixtures | 13 passed. Covered protected-level crossing, pivot confirmation and tie policy, wick sweep/gap reset, FVG/OB lifecycle, dealing-range causality, stacked imbalance, traps, auction acceptance, CVD session and divergence, RAW and local absorption, and exhaustion response. |
| Round 2, shadow integration | 6 passed. Covered shared minutes, coverage refusal, conflict quarantine, restart and deduplication, pagination, disabling, atomic rollback/retry, storage cap and waiting for finalized flow. |
| Existing RC1 regression suite | All 30 passed. Total 49/49. |
| Upgrade, rollback and HTTP | Booted the exact RC1 source, upgraded the same fixture SQLite database with the shadow enabled, then booted exact RC1 again. Seven representative legacy rows matched byte-for-byte after the upgrade and rollback and inside a downloaded SQLite backup. SQLite integrity checks, the public dashboard and API reads passed. |
| Seven markets, 4h accelerated replay, 300 trades per market-minute | All 1,680 Bybit minute fixtures reconciled. Shadow-on generated 2,266 observations and checkpointed 56 market/frame pairs. Peak RSS was 130.9 MiB versus 130.3 MiB off. Process CPU was 10.844s versus 6.405s for the replay, or about 0.00075 vCPU averaged over simulated time on this machine. Largest observed shadow tick was 71.6 ms. Database, WAL and shared memory together were 25.91 MiB versus 23.87 MiB off. |
| Legacy replay comparison | Shadow on/off hashes matched for the exact contents of events, outcomes, flow, shared archives and liquidations. Both runs produced 1,097 RC1 events and 1,551 outcomes. |
| Seven markets, 1h accelerated stress, 1,200 trades per market-minute | All 420 minute fixtures reconciled. Peak RSS 115.5 MiB, 2.375s of replay CPU, and 429 shadow observations. |

The CPU values use synthetic market time as the denominator. These exercises verified the local resource budget on their workload. Live Northflank container quotas, long-run resource use, MMT native-event parity, and real-market detector accuracy remain unverified.

Reproduce with `node --test` and the included `tools/fusion-shadow-benchmark.js`. Use arguments `off 240 300`, `on 240 300` and `on 60 1200` with `node --max-old-space-size=256`.

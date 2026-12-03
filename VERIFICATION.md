# V1.1 RC1 verification — 3 December 2026

Base: verified local RC1a ZIP (includes password removal). Changes are selective capture, rolling retention, independent liquidation, evidence archive, on-demand candles and export/health upgrades. New version and fresh data directory. RC1/RC1a archives untouched.

## Passed locally
- Node 22.16.0: 20/20 automated tests, including all 14 existing core fixtures (updated historical journal expectation to zero and verified as-of checkpoint causality), plus six selective-capture fixtures: policy/grouping, shared compressed windows/context and expiry, independent liquidation with long/short mapping and second aggregates, missing coverage, historical warmup/live events, bounded cache and durable journal preservation.
- Syntax checks of server and browser JavaScript.
- Actual localhost server demo smoke: HTTP 200 without credentials for root, health (V1.1.0 RC1/SELECTIVE_V1), overview, chart, events, selected event, decoded event download, compact digest, study and evidence-window JSONL. Demo fixture data only. Legacy database refused before schema migration; original table and sentinel row preserved.
- Seven-market deterministic benchmark with 49,840 historical candles then six synthetic market hours, 30 synthetic trades per minute per market; deliberately recurring liquidation bursts and overlapping windows. `tools/benchmark-results.jsonl` contains the complete recorded run. Node and SQLite local machine, not the Northflank CPU allocation.

| Measure | Warm-up | After 6 synthetic hours |
|---|---:|---:|
| Database + WAL + SHM (MiB) | 10.42 | 28.35 |
| Historical/live rolling candles | 49,840 | 49,840 |
| Durable events | 0 | 507 |
| Rolling flow minutes | 0 | 2,520 |
| Saved unique evidence minutes | 0 | 2,520 |
| Saved footprint minutes | 0 | 502 |
| Journal context rows | 0 | 257 |
| Outcomes | 0 | 739 |
| RSS (MiB) | 116.4 | 135.9 |

Net storage increase 17.93 MiB in the synthetic six-hour run. All simulated minutes were in selected overlapping windows (by construction, recurring liquidation bursts); no claim that daily storage will be this rate. Rolling 48h cache had not reached steady state. Synthetic bars for other timeframes were independently generated, not a genuine cross-timeframe market feed. Original screenshots cannot be used as a controlled performance baseline. The original 324 MB increase occurred while historical event backfill was still processing. Benchmark is evidence that historical event flooding was removed and storage policy works under these fixtures, not proof of live capacity. Final minor archive chart fallback / late liquidation diagnostics changes do not alter benchmark inputs or journal selection.

## Not verified
Actual Bybit live connectivity, production feed rates/coverage, continuous 24–48h load and real growth rate, Node 22 Docker image deployment, real old-history Bybit retrieval, browser rendering, Telegram, Northflank volume attachment and actual 0.2 vCPU memory/CPU. Confirm these after deployment; do not represent this as production-ready. Daily/weekly profiles may remain PARTIAL until a complete uninterrupted interval has been collected. Order book is sampled, not tick-level reconstruction. Selection rules and burst thresholds are initial engineering defaults, not proven significant market signals. Some events during startup or repair will not be journaled; liquidations can be recorded independently once their minute is finalized.

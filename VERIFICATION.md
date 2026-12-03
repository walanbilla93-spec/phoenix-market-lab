# RC1 verification record

Local runtime: Node.js v22.16.0, Linux. `npm test` passed **14/14** fixtures. JavaScript syntax checks passed for all `src`, `public` and `test` modules.

Fixtures cover: exact symbol/timeframe mapping, wick sweep versus body-close break, strong/weak reversal classification, causal pivot confirmation, FVG creation/first touch, contiguous value area and volume conservation, duplicate trades, volume/turnover reconciliation, partial subscription and gap handling, CVD/profile restart recovery, same-candle SL/TP ambiguity, immutable candles and state restart, HTF as-of boundaries and gap reset, native candle adapters and subscription acknowledgment.

A running synthetic one-symbol demo was exercised over HTTP: health, readiness, overview, event types, chart, event list/detail, study query, save/read note, replay cutoff, JSONL export and SQLite backup header. No actual exchange prices or order flow were used. A browser-level smoke test was attempted with installed Chromium but navigation to localhost was blocked by the environment (ERR_BLOCKED_BY_ADMINISTRATOR). Rendering/interaction must be checked on the deployed site. Bybit public REST connectivity could not be tested because DNS resolution failed in the coding environment. No live data, Telegram delivery, Docker build, Northflank deployment or 0.2 vCPU / 512 MB soak test was verified. See the acceptance checklist in SETUP-NORTHFLANK.md.

This release is a research collector with provisional detectors, not a production-validated trading system. The archive contains no secret values or trading code. Do not infer trading performance from demo results.

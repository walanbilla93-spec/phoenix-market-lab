# Deploy Phoenix Market Lab on Northflank

## 0 — Preserve Orayan before making changes

Download Orayan's Journal CSV and Execution JSON from its dashboard. Save the existing GitHub repo, deployed commit, service settings and volume information. Keep the original strategy and storage. If feasible, export the complete existing volume separately (the journal itself says older history may be missing). Do not delete the Orayan service/volume or wipe data to make room until backups are verified. Record the original repository/branch, Docker settings, environment settings (do not share secret values), port and mount path so you can roll back. If using the same volume, use a new subdirectory, and calculate available disk space after existing files. A separate volume/service is preferable if your plan permits it.

## 1 — GitHub

On github.com create a new **private** repository `phoenix-market-lab`. Extract the ZIP, open `phoenix-market-lab/` and upload **its contents** using Add file → Upload files, not the ZIP itself. Verify the root shows `Dockerfile`, `package.json`, `README.md`, `src/`, `public/`, `test/`, and `SETUP-NORTHFLANK.md`. If GitHub browser upload does not preserve directories, use GitHub Desktop or Git on your laptop. Do not add a real `.env`. Commit to `main`.

## 2 — Northflank service

Preferred: create a new combined build + deployment service in your existing project, named `phoenix-market-lab`, using the connected GitHub repo and branch `main`. Choose Dockerfile build (root `/Dockerfile`, build context root `/`). Choose a single instance; start with the existing 0.2 vCPU / 512 MB tier if available. Do not run a second replica against the same SQLite file. If your quota only allows one service, pause/retire Orayan **after** backup; either repoint the existing combined service's build source if available in its settings, or create the new service after freeing the compute allocation without deleting the archived data. Exact UI controls vary with service type and plan. Never deploy Phoenix over Orayan's database file.

Configure HTTP port 3000, public HTTPS networking (Northflank generated domain), and runtime variables before deployment:

| Variable | Value |
|---|---|
| `PORT` | `3000` |
| `DATA_DIR` | `/data/phoenix-market-lab` |
| `DASHBOARD_PASSWORD` | your own strong random password, minimum 12 characters |
| `SYMBOLS` | `BTCUSDT,ETHUSDT,SOLUSDT,XRPUSDT,NEARUSDT,AVAXUSDT,WIFUSDT` |
| `DISK_LIMIT_MB` | `3000` for a dedicated 4GB volume; reduce for shared/smaller disk |
| `BACKFILL_BARS` | `400` |
| `BACKFILL_1M_BARS` | `4320` |
| `FOOTPRINT_DAYS` | `30` |
| `CANDLE_DAYS` | `365` |

Use runtime variables, not build args. Do NOT set `DEMO_MODE=1`. Optional Telegram values stay unset until collection is validated.

Persistent volume: mount a dedicated writable persistent volume at `/data` (single read-write attachment). The application creates `/data/phoenix-market-lab/market-lab.sqlite`. Do not mount a volume over `/app`. If reusing an existing mount at a different path, adjust `DATA_DIR` to a new child directory and ensure enough free space. A 4 GB volume is a target, not a confirmed account entitlement. Verify actual available capacity and plan charges before adding a volume.

Health checks: `/health` is a minimal liveness endpoint; HTTP port 3000. `/ready` reports whether ingestion has paused. Configure liveness at `/health`, and optionally readiness at `/ready`; feed failures should not cause a restart loop. Readiness does not prove market data is healthy. Avoid setting an aggressive startup timeout during backfill. Deploy and inspect the container logs; expected startup message `Phoenix Market Lab 1.0.0-rc1 on 3000; research only`. The experimental SQLite warning is expected on Node 22.

## 3 — First login

Open the generated HTTPS service URL, username `phoenix`, password the runtime secret you chose. If no login prompt, check you did not enable demo and the deployment is the correct new image. Open Health / exports. Verify mode RESEARCH_ONLY, disk/memory, instrument readiness, REST status and subscription count. Once all seven instruments are validated, expected subscriptions: 77 total (11 per coin: 8 klines, public trades, ticker, liquidations). Depending on startup REST latency and processing, initial journal backfill takes time; do not infer failure from a temporarily empty journal. The backfill state `complete_attempted` means requests were attempted, not proof of all data. Inspect recent issues and freshness. The native feed may be restricted in your hosting region; never bypass regulatory restrictions. If REST returns HTTP 403, 429 or persistent connection errors, inspect official supported endpoint/region and account limits before retrying.

## 4 — Acceptance checklist (before relying on it)

- [ ] Correct seven symbols, correct eight timeframes, no ADA or trade permissions; 77 acknowledged subscriptions when all seven instruments ready.
- [ ] Candle latest timestamps advance and native 1m candles match Bybit chart. Spot-check 3m, 5m, 15m, 30m, 1H, 4H and 1D.
- [ ] `RECONCILED` flow rows appear after full subscribed minutes; compare summed buy/sell and turnover to Bybit. Unavailable rows stay marked unavailable. Inspect actual minute-level profile and partial coverage before trusting levels.
- [ ] Event confirmation and detection times make sense; live vs reconstructed distinguishable; wick sweep never changes bias by itself. Check individual event replay and personal notes.
- [ ] Monitor health periodically over at least 24h across busy and quiet market periods, including Northflank's CPU/RAM graphs. Confirm p95 lag, storage growth/day, gaps and queue backlog. 512 MB/0.2 vCPU is a design target, not a passed live benchmark. If CPU/RAM/data quality is poor, reduce `SYMBOLS` to BTC, SOL, XRP, NEAR, WIF or fewer, preserve the data, and repeat. Existing symbols are not deleted when disabled. If all seven fail to fit, increase resources only after reviewing cost.
- [ ] Download a SQLite backup and JSONL exports, confirm readable locally. Stop/restart (planned interruption) and verify candle/event/note persistence and flow coverage marks the gap. Do not expect historical order flow backfill.
- [ ] Verify `/health`, `/ready`, and dashboard login. Confirm secret never appears in logs or repo.
- [ ] Compare observed events against the same Bybit instrument/timeframe in your chart tool; avoid mixing Binance spot/perpetual values with Bybit. Manual validation of SMC terminology and POI quality is essential.

## 5 — Optional Telegram

After acceptance: create one bot in Telegram via BotFather, send it a message, retrieve the chat ID using Telegram's official bot API or the relevant group setup. Add `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` as **runtime secrets**; optionally set `TELEGRAM_EVENTS=MSS,SWEEP_RECLAIM,FAILED_BREAK` and `TELEGRAM_SYMBOLS=BTCUSDT,SOLUSDT,...`. Redeploy and confirm a new live event arrives, rather than resending historical events. One bot/chat in RC1, not seven separately routed bots. A timeout can lead to duplicate delivery; the event ID makes it identifiable. Never paste the token into a public chat, screenshots, commit or logs.

## 6 — Exports and retention

Use Health / exports → SQLite backup for a consistent backup when disk headroom permits; alternatively download events, candles, flow, profiles, outcomes, notes and issues JSONL. JSONL streams are table exports, not a cross-table snapshot; use SQLite backup for full restore. Store backups outside Northflank. For full restore, stop the service, use a clean directory, place the downloaded database as `market-lab.sqlite`, do not copy stale WAL/SHM from another database, restart using the same detector config. Keep the old files until verified. Footprint bins expire after the retention window and candles after their window; export regularly. When nearing cap, do not delete journal data: archive it, check disk usage including other files, and either expand storage or start a separate archive-backed database. Startup config rejects mixing demo/live or changed detector parameters.

Official Northflank guides:
- https://northflank.com/docs/v1/application/getting-started/build-and-deploy-your-code
- https://northflank.com/docs/v1/application/build/build-with-a-dockerfile
- https://northflank.com/docs/v1/application/databases-and-persistence/add-a-volume
- https://northflank.com/docs/v1/application/observe/configure-health-checks

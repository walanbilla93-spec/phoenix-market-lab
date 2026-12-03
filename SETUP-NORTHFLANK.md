# Upgrade existing Phoenix Market Lab to V1.1 RC1

**One deployment, no login.** Use the existing GitHub repository and existing Northflank service; no new service or exchange keys. The code incorporates the RC1a password removal even if you never deployed it.

1. Pause the existing Northflank Phoenix Market Lab service to stop the old journal flood. If possible download an RC1 SQLite backup or its event/flow exports first; do not delay pausing a rapidly growing database. Keep its existing commit, data directory and attached volume. Do not wipe Orayan or RC1.
2. Extract this ZIP. Replace the repository contents with the contents of the `phoenix-market-lab` folder (not the ZIP or an extra nested folder), including `src/`, `public/`, `test/`, `tools/`, root `Dockerfile`, `package.json` and the updated docs. Commit to `main`. The Dockerfile remains at the repo root. Keep the service paused until the new build is available.
3. On the service's **Configure → Environment** page, set these runtime variables (not build arguments):

```
DATA_DIR=/data/phoenix-market-lab-v11
DISK_LIMIT_MB=1000
PORT=3000
```

If `SYMBOLS` is already correct, leave it. Defaults are BTCUSDT, ETHUSDT, SOLUSDT, XRPUSDT, NEARUSDT, AVAXUSDT, WIFUSDT. Keep BACKFILL_BARS=400 and BACKFILL_1M_BARS=4320 if already set. Old `CANDLE_DAYS` and `FOOTPRINT_DAYS` variables are ignored and can be removed. `DASHBOARD_PASSWORD` is no longer used; remove it if present. No username or password is needed. Leave Telegram unset initially. See `.env.example` for optional settings.

4. Confirm the existing persistent volume is mounted at `/data` and has sufficient free space (old files are retained). Keep 1 instance, 0.2 vCPU / 512 MB, HTTP port 3000, HTTPS public networking. Verify the new build is the V1.1 commit before resuming/redeploying. If the old revision accidentally starts in the new directory, the new version will refuse the legacy DB; choose a fresh unused path such as `/data/phoenix-market-lab-v11b` instead of deleting it. Do not deploy both revisions simultaneously against the same database.
5. Open Logs. Expected startup:

```
Phoenix Market Lab 1.1.0-rc1 on 3000; research only
```

Open the same public service URL. No login. Browser refresh if old JS is cached. Check Health: version `1.1.0-rc1`, policy `SELECTIVE_V1`, storage limit 1000, connected feed, backfill progress, `warmSymbols`, structure frame lag, REST errors, RSS, database/WAL/free disk. Historical candles may still reach ~49,840 because of rolling warm-up caches; that does not mean 49,840 permanent research records. Historical backfill itself must not create journal records; live liquidation and timely live market events may appear during initialization. `complete_attempted` means attempted, not proof of all data; check missing bars/coverage.
6. Record Health after warm-up, 30–60 minutes later and after several hours. Compare saved evidence and events, not raw count of rolling candles. If storage climbs unexpectedly, pause and send the health screenshot, startup logs and a filtered digest. At high budget usage archive before resuming. On deployment we still need to check all seven instruments, volume reconciliation, liquidation subscription coverage, event completeness and runtime under the real 0.2 vCPU quota.

## How to use
Journal → select coin/timeframe/event/date, Apply, Inspect → Replay at confirmation, Download this event + evidence, and add notes. Export filtered page gives compact JSON; Health / exports has a 24h digest (first 100, paginated metadata), SQLite backup and compressed evidence table JSONL. Replay uses on-demand candle retrieval when the cache is missing historical price data; archived flow is shown only where available. Major event windows fill as post-event minutes finalize. A selected event export before completion may contain only pre-event evidence. Missing records are not treated as zero. No need to feed the whole database into AI.

The dashboard remains login-free as requested. The public link is not access control: anyone with it can inspect/export data and edit notes. Do not enter sensitive personal information or exchange credentials.

# Phoenix Market Lab V1.3 Shadow.2

Shadow.2 keeps the Phoenix Fusion 0.8.1 detector state and settings and changes how Bybit observations are journaled. It runs only with the existing opt-in `FUSION_SHADOW=1`. It uses the existing Bybit collector, SQLite database and public endpoints.

## Deployment and rollback

1. Take a current consistent SQLite backup using the existing Health export. Save it off Northflank, verify the full HTTP content length and SHA-256, and run `PRAGMA integrity_check` against the downloaded copy. Confirm `fusion_shadow_runs`, `fusion_shadow_state` and `fusion_shadow_events` can be read. Keep the pre-upgrade image or revision identifier. The export creates and removes an on-volume temporary copy, so it needs free disk of the current database size plus 200 MiB.
2. Apply the changed-files ZIP at the root of a checkout of `05efc4379ee7ed3052cb38bdf611c4f1f221d1bc`. Verify its published SHA-256. Run `node --test` with Node 22. Keep the existing `DATA_DIR`, persistent volume, single replica, runtime heap setting and shadow opt-in. Have the operator manually build and release the approved revision. Keep the current continuous delivery state in mind before placing files on a monitored branch.
3. Verify `/health` reports `1.3.0-shadow.2`. Check `/api/health` for a healthy primary collector, `fusionShadow.status`, `recordingStatus`, `throttle`, journal/checkpoint/physical bytes, memory, rolling growth and gap counts. Review all configured market/frame cursors and inspect a dated JSONL export. When the checkpoint resumes from old data, distinguish `decisionAt` from `detectedAt` and inspect coverage before using the observations.
4. If rollback is needed, retain an off-platform copy of the post-upgrade database and pin the previous Shadow.1 image. Reuse the existing volume. Shadow.1 reads its own preserved tables and versioned rows, and leaves Shadow.2 data visible after a roll-forward. If Shadow.1 collection was active at cutover, rolling it back with capture enabled can replay retained candles from its old cursor. Use the operator-approved `FUSION_SHADOW=0` runtime setting during rollback when continuity without overlapping capture matters. Roll forward on the same volume and restore the intended opt-in. The underlying collector continues producing recent input while the shadow is disabled. Retained source history limits any later catch-up. Use a separate restore location if disaster recovery actually requires a database restore. Overwriting the live database from the earlier backup would discard newer main and research observations.

The journal budget applies to new Shadow.2 data. `FUSION_SHADOW_JOURNAL_MIB` defaults to the smaller of 64 MiB and 8% of `DISK_LIMIT_MB`. `FUSION_SHADOW_CHECKPOINT_MIB` defaults to the smaller of 16 MiB and 2% of the disk limit. Both are startup settings. Normal recovery from journal exhaustion requires an approved restart with a larger journal budget and sufficient physical space. The original budget and state remain available under the Shadow.1 version.

The journal charges encoded bytes plus 128 bytes per observation and 48 bytes per shared context. The checkpoint charge uses UTF-8 state bytes plus 128 bytes per row. The physical guard reads the combined SQLite database, WAL and SHM size, defers shadow work at 85% of the configured database quota or below 200 MiB of filesystem free space, and retains the 384 MiB process RSS guard. Primary collector limits are enforced by the existing service. Checkpoint writes continue after the journal cap as long as checkpoint and physical limits allow.

## Research data and exports

Select a market and a frame per paginated export. Supported frames are `1`, `3`, `5`, `15`, `30`, `60`, `240` and `D`.

```text
GET /api/fusion-shadow?s=BTCUSDT&t=5&limit=50
GET /api/fusion-shadow/export?s=BTCUSDT&t=5&family=local_absorption&limit=100
GET /api/fusion-shadow/gaps?s=BTCUSDT&t=5
```

Use `from` and `to` for inclusive UTC epoch millisecond bounds, `family` and `stage` for exact filters, and `engine` for the full Shadow.1 or Shadow.2 engine name. The export begins with a metadata line followed by observation records. Pass its opaque `nextCursor` back as `before` with the same filters. A sparse filter may yield an empty page with a cursor because each request scans a bounded number of rows. The gap route returns overlapping intervals and its own numeric `nextBefore`. The routes require no login.

Rows carry the candle open, close-based decision time, detection time, candidate time, and response/invalidation times where the source defines them. `candidateConfirmedAt` captures a positive milestone when available. `confirmedAt` remains the compatibility field for the event's decision candle close, including failed or uncertain observations. `originAt` and `referenceAt` may predate the candidate. The metadata supplies the detector settings, MMT source checksum, detector hash and Shadow.2 implementation hash. All live observations are from Bybit. The Binance MMT recorder identified in the source is a separate venue and is unavailable to the collector.

The shared context freezes OHLCV and turnover, the previous closed structural state relevant to that candle, available completed profile references, tape coverage and close-aligned derivative scalars. It can be read after the source tape expires. Context arrays use the following field order.

| Field | Contents |
| --- | --- |
| `candle` | open, high, low, close, base volume, quote turnover |
| `prior.major`, `prior.minor` | bias, high anchor, low anchor, protected anchor, last break time. An anchor holds price, origin time, confirmation time, taken flag |
| `prior.levels` | scope, side, price, origin time, confirmation time, consumed flag |
| `prior.pools` | side, price, origin time, confirmation time, tolerance, hits, equal-pool confirmation time |
| `prior.zones` | family, side, low, high, origin time, confirmation time, qualification flag, mitigation |
| `prior.sr` | scope, side, low, high, origin time, confirmation time, inside flag, mitigation, touches, interactions, sweeps, last touch, last sweep |
| `tape` | coverage, reason, footprint availability, covered minute count, buy volume, sell volume, bin size |

The POI lists are the active bands and levels touched by the candle as known before the close. Each observation also carries the detector's exact referenced price or band and available lifecycle fields. Only closed, already-known structure and completed profiles enter this context. Ticker, funding and book snapshots retain their source timestamps. Look up full Bybit evidence by market and UTC minute in the existing rolling flow, archive and liquidation tables according to their retention and coverage.

Gap markers distinguish a missing source candle interval from deliberate recording suspension at the journal cap. Journal gaps report how many selected observations were skipped and end when recording resumes on that market/frame. The analytical cursor advances through a cap gap. Recovering skipped observations would require a separately identified research replay. Physical or checkpoint throttling can defer both processing and recording. If input ages out during a deferment, a source gap is visible when the next available candle is processed. A market that never produces another candle may only show a stale cursor.

Routine S/R and structure-level maintenance and new single-hit pools remain in analytical state. The journal retains sweep and break evidence, qualified zones, first partial/full reactions and invalidations, relevant failures and an independently scheduled, rotating time sample. Unqualified zone creation and eviction are sampled. Historical Shadow.1 observation bytes are retained. Its rows predate the new contextual snapshot and accounting.

## Local verification

```text
node --test
node --max-old-space-size=256 tools/fusion-shadow-upgrade-check.js ../shadow1
node --max-old-space-size=256 tools/fusion-shadow-replay.js ../shadow1 2880 120 shadow1-ids.json
node --max-old-space-size=256 tools/fusion-shadow-replay.js . 2880 120 shadow2-ids.json
node --max-old-space-size=256 tools/fusion-shadow-replay.js . 2880 120 paired-ids.json ../shadow1
```

Use an exact Shadow.1 checkout at `05efc4379ee7ed3052cb38bdf611c4f1f221d1bc` for `../shadow1`. Both harnesses use disposable local databases. The replay raises the measurement budget in memory so the storage comparison measures growth before the cap. See the separately delivered engineering audit, research audit, detector parity report and storage benchmark.

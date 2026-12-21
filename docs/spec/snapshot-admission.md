# Snapshot admission and ownership

## Failure and correction

The loader cleared the API namespace before fetching or validating the snapshot. Rejected schema/verification and missing files could then replace original metrics with genesis; resumed missing files and malformed or stale cursors could publish an incorrect starting point. Native Glide hash arrays were interpreted as records. Namespace deletion also erased scanner control leases. Legacy Ogmios initialization wrote synthetic metrics before admission and destroyed newly restored data before resume.

These are producer/root-cause fixes: validate the complete decompressed candidate before mutations; compare the original metrics/progress images at admission; fence each transaction by actual ownership; restrict deletion to data keys; and propagate refusal without destructive fallback. Bootstrap bookkeeping follows successful admission and resume.

## Contract

- A successful candidate must have the configured schema, a valid block hash/slot, structurally valid complete UTxO, mint and optional scanned-block DTOs, and equal nonempty 32-byte publisher verification roots for the current network. Every entry is checked before clearing or replaying anything.
- Existing publisher trust is retained. Verification metadata is **not independent chain attestation or an authenticated full-payload receipt**. Ogmios intersection checks remain in the legacy resume flow.
- Resume markers bind schema, block hash and SHA-256 of the actual compressed bytes. Both chunk offsets must be nonnegative integers within the complete candidate; UTxO progress requires completed mint progress. Invalid, legacy unbound or mismatched markers are refused intact, not silently discarded.
- A 404 can initialize genesis only when the original metrics/progress are absent and no original data keys exist. A resumed 404, other HTTP status, fetch/decompression/JSON/DTO error or failed admission does not mutate the original cache.
- The worker uses a dedicated transaction client. WATCH compares the exact pre-fetch metrics/progress and scanner lease images before claiming loader ownership. Each subsequent transaction checks the loader token and scanner token, renews their leases, and commits only while both remain current. Fenced enumeration uses `Batch.customCommand(['SCAN', …])` in that transaction because Glide `Batch` does not implement `scan`. Transaction refusal never retries the write automatically.
- An invocation may use an existing scanner lease only if that same process registered the token after successful acquisition. A standalone importer atomically reserves an absent scanner lease instead of borrowing another invocation's lease. Release compares tokens before deletion.
- Data clearing is allowlisted to index roots/members, metrics, MPT root, registry labels and scanned blocks. Scanner leases/recovery flags, loader ownership/progress and unrelated control keys are preserved.

## Deliberate boundary

A valid candidate is replayed into a private staging prefix (`stage:{api:NETWORK}:<loader owner>`): same Valkey hash tag, outside the live scan pattern. Dead-run staging is cleared (fenced) before replay. Publication is one fenced `EVAL` that re-checks the loader and scanner tokens and the unchanged original metrics/progress image, deletes obsolete live data-root keys, `RENAME`s staged keys into place and deletes the progress marker. Any refusal leaves every live key untouched and the owner's staging is dropped. Limits: the script is linear in key count and blocks the server while it runs; it assumes a standalone server (or one slot) and exclusive writers; a lost acknowledgement after commit is ambiguous. An old progress marker is validated and removed but never used to resume. No independent chain/payload attestation, deployment or live recovery is implied.

## Local verification

Focused loader and lifecycle tests exercise complete-image preservation, malformed late DTOs, Glide array markers, cursor bounds, byte binding, real replay and control-key survival. `REDIS_PORT=6380 node --test workers/snapshotTransactions.node-test.mjs` additionally exercises the real Glide transaction boundary against the disposable local Valkey server, including competing owners and a change immediately before EXEC. The test refuses port 6379 and uses a unique namespace.

`stores/redis/snapshotPublication.e2e.test.ts` runs the real store and sync worker against the disposable Valkey (`npm run test:e2e`, integration Valkey on 127.0.0.1:6380). It proves: a valid import publishes with the digit-only UTxO datum byte-exact (a precision-lossy numeric datum is refused before claim); losing the scanner lease at the first fenced write after admission, or at publication, leaves the prior image and cursor byte-identical with the successor's lease intact and no staging; and a publish is refused if the original metrics changed after admission. `fenced SCAN` is covered in `workers/snapshotTransactions.node-test.mjs` (`npm run test:snapshot-transactions`).

### Snapshot UTxO datum

UTxO `datum` is the CBOR hex string, which can consist only of decimal digits (for example `49626967706170610000`). The typed UTxO cache reader keeps it as text on direct and batched reads, so the exporter writes it as a JSON string; strict reimport refuses any non-string datum before claiming ownership.

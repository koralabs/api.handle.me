# Scanner Recovery Runbook

## 2026-11-07 targeted mainnet ownership correction — completed

At 06:38 UTC, the operator-authorized correction updated the remaining 65 stale ownership records on **both SFO and RDM**. Fresh Koios asset and transaction reads confirmed 31 canonical outputs, all behind the stored scanner cursor. The correction created those 31 UTxO records, removed 64 stale source records, updated ownership-related secondary indexes and holder counts, and preserved `$ventricle`, the already-correct sibling listed in one stale source. Earlier, three separate stale legacy identity hex fields were corrected on both boxes.

The incident-specific script was tested against the captured 65-Handle data in isolated Valkey, then executed as one Lua operation per production box. It checked full Handle/UTxO preimages, affected key types and the stored MPT root before writing. Conflict and repeat-application negative controls rejected changes before mutation. No maintenance outage or deployment was used. This does not establish universal writer coordination or protect against future stale writes by other processes; the operator explicitly accepted the remaining risk.

Immediate and subsequent read-back checks passed on both boxes for Handle ownership fields, canonical UTxOs, address/payment/holder memberships, slot indexes, holder counts, `$ventricle`, and the unchanged MPT root. Ownership-only updates leave the MPT's name/registry-label inputs unchanged. Repair scripts, captured inputs and per-box preimage backups are retained at `/home/jesse/kora-incident-evidence/20261107-handle-ownership/` on the operator machine. These are incident artifacts, not a supported general repair executor; do not restore whole index preimages over later writes.

**Failure:** Handle ownership and associated UTxO/index records were stale. **Why:** stored ownership no longer matched the canonical token outputs. **Upstream cause:** the historical scanner/storage path that allowed this divergence is not proven. **Classification:** targeted data recovery, not a root-cause software fix.

## Symptoms and Recovery Procedures

### Symptom: API returns `status: storage_behind` and slot not advancing

**Diagnosis:**
1. Check box logs with `kora-logs <env> api.handle.me --pattern 'scannerLambda|ERROR|NOTIFY' --days 1`
2. Check `/health` and Valkey metrics: `lockLambdas`, `currentSlot`, `currentBlockHash`, `lastSlot`
3. Check the worker's box deployment `logTail` and systemd/Fn timeout messages

**Common causes and fixes:**

---

### Cause: Demeter UTxORPC stream failure

**Symptoms:**
- `scannerLambda.error`, `scannerLambda.demeterDeadlineReached`, or `scannerLambda.demeterRollback`
- `currentSlot` remains on the last complete block
- Logs mention a missing intersection, non-contiguous block height, conflicting tip hash, or missing payload field

**Root cause:** In Demeter mode the scanner intentionally fails closed. It never falls back to another provider because advancing on two providers' conflicting views can permanently omit transactions. Matching blocks are buffered until the next block begins, so the scanner normally remains one block behind `ReadTip`.

**Recovery:**
1. Confirm `SCANNER_CHAIN_SOURCE=demeter`, `DEMETER_UTXORPC_ENDPOINT`, and `DEMETER_UTXORPC_API_KEY` are present in the function config without printing their values.
2. Verify `ReadTip` succeeds and that `currentBlockHash/currentSlot` is a retained Demeter intersection.
3. For `undo`, allow canonical rollback reconciliation to complete; do not edit UTxOs directly.
4. If the intersection is no longer retained or reconciliation cannot establish a canonical cursor, restore a verified pre-fork snapshot and replay through `WatchTx`.

### Read-only Demeter parity monitor

Run the bounded parity monitor during rollout and soak periods:

```bash
NETWORK=preview \
DEMETER_UTXORPC_ENDPOINT=... \
DEMETER_UTXORPC_API_KEY=... \
DEMETER_BLOCKFROST_API_KEY=... \
PARITY_CONFIRMATIONS=20 \
PARITY_BLOCK_COUNT=100 \
npm run monitor:demeter-parity
```

The monitor requires both the network-specific Demeter UTxO RPC endpoint and key and a Demeter Blockfrost-compatible REST port key; it does not use a Koios credential. It starts from an intersection read through Demeter REST and compares the UTxO RPC stream with the REST-derived scanner representation: block identity, matching transaction set and order, input and reference-input references, output addresses/assets/datums/reference scripts, mint and burn quantities, and metadata. Both sources are Demeter, so this is not an independent provider comparison. It is read-only and exits with status 2 on a parity mismatch. A window with no matching Handle transaction proves block coverage but not transaction-payload conversion; retain the report and continue monitoring until a matching transaction is observed. Verify `/mpt-root` separately to compare the scanner projection against the chain-published root.

---

### Historical ownership drift audit

The scanner previously could advance past a block without applying every transaction. Upgrading the scanner does not repair handles already left stale. `NETWORK=mainnet npx tsx scripts/verify-handles.ts --output tmp/handle-audit.json` compares each enumerated handle's full policy, asset name, transaction hash and output index against current chain UTxOs. Missing or ambiguous chain results are reported as unresolved, not treated as success. An output path enables a saved enumeration (`.checkpoint`), per-batch results (`.progress`), and provider deadlines (`.limits`). Resume an interrupted comparison with the same command and `--resume`; an interrupted enumeration starts over. Advertised rate-limit waits are honored and persisted, including on successful responses. A 429 or transient 502/503/504 without a usable reset time, or a transient network timeout, triggers increasing randomized backoff, persisted across restarts; stated deadlines always take precedence. Other request failures stop the audit. `MAX_HANDLES` limits a sample. This audit enumerates the live API, not a consistent snapshot, and cannot discover handles missing from the API. Recheck every finding against current chain state immediately before any separately authorized repair; do not modify only the address, since the UTxO, holder and secondary indexes must agree. The 2026-05-05 transaction `f30d3b7d0dcc7e3fadb7eb322156becdc9852d5271ec5cdf9d492fd7753a6837` left both `xn--kong-tz14c` and `xn--8o8hx2f` pointing to spent UTxOs. The precise historical omission is not established.

A 2026-11-06 read-only recheck of the audit's 271 candidates compared current API records and chain outputs twice: 203 then matched, 65 still had different ownership UTxOs, and three (`epickifer`, `seniorsolutions`, `shaynasmeltzer`) pointed at the correct 222-token output but retained the burned legacy asset hex. The old existing-handle update did not replace `hex` when processing a newer owner-token output. The local assignment fixes that conditional update, including when an erroneously inflated stored count causes the burn to leave the old record alive; it does not establish how these three records got into that condition or repair existing records. Historical source at the migration dates processes burns before output mints, as do both current scanner paths. Full-path local tests confirm that normal migrations with a stored amount of one succeed without the assignment, while a seeded amount of two and a later transfer with already-stale hex reproduce the conditional bug. Both production boxes currently report amount one for all three; their historical amounts and the deployed code at the migration dates are not established. The 65 mismatches included 20 handles in one canonical output; a repair must reconcile complete shared UTxOs, not only named handles. The audit is not a snapshot and cannot discover API-missing handles. Recheck chain state under the scanner lease before any separately authorized mutation.

The read-only `repairPreflight` building block obtains and renews the scanner lease around two chain reads, refuses changing chain or stored state, and requires every owner token in shared source and destination Handle outputs to be included. Its optional `storedHex` can describe a stored identity that differs from the canonical output identity. The isolated executor can resume after its first write changes that identity, but that test does not establish production-safe recovery. Its output is **not authorization to write**. `utils/localRepair.ts` is an experimental executor restricted to the owned isolated-Valkey integration fixture; it is not a production command. It journals source outputs, targets and the original scanner cursor, fences repository batches, locks readers, rebuilds the MPT root, and rechecks chain state before unlocking. Scanner and sideload refuse to run while its journal exists. The experimental HTTP guard, installed only for the isolated integration fixture, rejects new readers during repair and `send`/`end` responses that span a repair epoch. Streaming responses can send bytes before a later epoch check, so production reader protection is not yet established.

`localKoiosRepair` uses the shared rate-limited Koios transport. For each observation it requires a stable Koios tip, proves that tip descends from the journaled scanner cursor using up to 64 parent links, checks owner-token quantities and complete shared outputs against transaction data, and retrieves required datums. If an owner output was spent after the cursor, it follows unique owner-token inputs backward through complete parent transactions to reconstruct the output at the cursor. Every owner in a reconstructed shared output must be planned. The executor refuses mint/burn outputs, including historical outputs whose creating transaction minted the owner token. A rollback past the cursor, an excessively deep gap, incomplete or ambiguous ancestry, or a tip change during a read leaves the journal and reader lock in place. Recovery refuses a changed stored cursor; do not clear the journal or advance the scanner to force it through.

Isolated-Valkey integration tests cover shared outputs, holder/address/payment and UTxO indexes, unchanged scanner cursor, lease replacement, a child process exiting after the first write, recovery after a later spend, scanner replay of that spend, and rollback refusal, including actual application reader responses. The MPT root stays unchanged in this ownership-only case because the handle and registry-label set stays unchanged. Tests simulate provider responses; separate read-only mainnet Koios probes verified the adapter and a one-block parent path for the incident's shared output. A later probe for both handles refused the read because the tip changed during it.

An unintegrated fenced-Lua experiment (`workers/experimentalRepairJournal.mjs`) was tested on isolated Valkey for one hash field: conflict, interruption, unrelated-field changes and loss of either lease. The experiment now requires the separate reader gate to be held with no admitted readers before either mutation or undo. Its gate refuses reopening while an experimental batch journal is pending; isolated-Valkey tests exercise these boundaries. Single-field commit tests retain the journal on a postimage conflict, lost lease or invalid pending-set type. The latter previously deleted the journal before a Lua runtime error; checking the pending set before mutation fixes that demonstrated prototype defect. A simulated-fork test undoes one experimental field without moving the stored cursor or reopening the gate; it does not check chain ancestry or cover all affected indexes. Commit still does not validate chain state or establish rollback safety. It does not detect a change followed by restoration of the same postimage (demonstrated in its test), cover the other indexes or guarantee recovery from Lua runtime errors. The separate experimental reader gate and standalone middleware were checked against two isolated Valkey clients and a real streaming HTTP response, including refusing early reopening, a mismatched owner or journal, and leaving repair blocked when token release fails. An isolated HTTP stream test also verifies that the experimental journal cannot write until that stream completes, then can apply and undo its single field. They are not wired to the production app or repair and have no validated crash cleanup; reader tokens never expire and orphan cleanup requires proof that their process cannot resume. A native test also confirms that the existing snapshot lease does not block an unfenced writer; it is not an exclusive writer fence. A second single-field experiment (`workers/experimentalVersionedJournal.mjs`) detects change-then-restore when every writer increments the field version, but its real-Valkey test also demonstrates that direct unversioned writers bypass detection. It now rejects aliased data, version and control keys before mutation, but does not cover other index types, Lua runtime errors or server durability. A separate multi-index Lua experiment (`workers/experimentalMultiIndexJournal.mjs`) was tested against isolated Valkey for one hash field, holder/address/payment set members and a UTxO-slot member; its tests cover lease loss, per-index conflicts, unrelated members, a paused server and a partial Lua runtime error. An explicit experimental partial-recovery mode restored recorded preimages after injected failures at the journal, hash and later index boundaries while retaining unrelated members; it is only sound if an exclusive writer fence is independently proven. A real HTTP streaming test also confirms that this experimental multi-index mutation waits for an admitted stream to finish. The experimental gate now tracks all pending journals, preventing reopening when one journal has been undone but another remains; a failure before the journal is written leaves the gate closed for manual recovery. Each experimental journal also captures the scanner slot and block hash: undo refuses a changed cursor and leaves readers blocked. This is containment, not rollback-past-cursor recovery. A separate isolated scanner test exercised partial recovery against real repository handle, holder, address, payment-key and UTxO-slot keys while preserving a sibling on the same UTxO, the Merkle root and scanner cursor; this still is not integration into the repository's repair execution path. It does not detect uncooperative change-then-restore writes, and cannot automatically recover every partial Lua failure. None is a production repair mechanism.

The isolated local repair now atomically excludes admitted HTTP readers before mutation; a real streaming test verifies it refuses to start with a stream in flight and rejects new readers during repair. Tokens and gates do not expire: orphan cleanup still requires proof that the originating process cannot resume. A crash between gate closure and journal creation leaves an orphan gate requiring manual intervention. This protocol is enabled only in the isolated test configuration, not deployed application readers.

Isolated real-repair tests interrupt actual repository batches after the first, middle and penultimate commands, and interrupt the old-UTxO removal batch after its first command; they then resume and verify both owners, indexes, MPT root and cursor. A separate child process also exits during a partial batch: recovery succeeds at the original cursor and refuses without altering the captured partial state if the cursor has changed. An optional isolated ancestry reader can compare both parent chains and report a common ancestry candidate on refusal; it does not prove canonicality, capture full undo images or authorize rollback. The repair journal records attempted destination identities so preflight can distinguish its own partially written destination from an unplanned duplicate; unrecorded or changed duplicates are still refused. It also captures initial target Handle records, source and destination UTxO records, holder/default/address/payment and several property-index memberships, UTxO-slot/Handle-slot/holder-count scores, and the prior MPT root as experimental undo images. The isolated fenced worker now additionally records binary key preimages and postimages around each supported real repair mutation batch, including the stored MPT root, in the same Valkey transaction; a test compares the latest recorded postimages with the actual keys. Unknown mutation commands and expiring data are refused. An isolated Lua prototype checks recorded postimages and reverses actual repair key images, including an MPT-root write. Sets and zsets are now undone by changed member: after a synthetic cursor change, unrelated holder, address and UTxO-slot members survive, while a changed repair-owned member in either type causes refusal without mutation. Hashes and other data types still use whole-key images. Tests also confirm an unexpected change refuses all undo and an interrupted undo leaves the reader gate closed. This is not yet a safe production undo executor: set and zset capture currently scans and stores entire collections, a runtime error can leave incomplete capture or partial restoration, other shared keys remain too coarse, unenrolled writers can create ABA conflicts, durability is unproven, and chain rollback/canonicality is not established. This is forward recovery of that tested interruption, not general batch undo or rollback past a changed cursor.

A targeted isolated test also covers the 20-Handle shared-output shape from the current mainnet observations and preserves a pre-existing destination-holder member. A separate test covers a stale source containing a sibling that has already moved: preflight must include the sibling, preserve its canonical output and allow the known canonical source overlap.

An isolated shared-output transfer test now runs the real `HandlesRepository` methods, verifies both owners and their indexes, and captures the actual Valkey batches: both Handle hashes, old and new UTxO keys, UTxO-slot, address and payment-key entries are among the writes. This derives part of the mutation scope; it does not journal those batches or prove all properties and writer paths are covered.

An isolated ACL experiment showed that disabling the default user and disconnecting its existing sessions excludes direct readers and writers while a separately authenticated repair user runs the actual shared-output repair. This is server-wide, affecting all default-user applications and environments. An isolated restart test confirms runtime-only ACL changes disappear and default access reopens; both production servers report an empty `aclfile` and `Restart=always`, so runtime-only production exclusion would not survive a restart. A separate isolated server started with a persisted ACL file retained default-user exclusion across a server process restart and restored access after re-enabling and saving the ACL. Both production services use `/etc/valkey/valkey.conf` with `ProtectSystem=strict` and `/var/lib/valkey` writable; adopting a persisted ACL would require production configuration and a disruptive restart. Production orchestration remains unverified. A write-only ACL restriction is insufficient because direct readers still see partial state.

An opt-in isolated-only writer experiment fences ordinary `RedisHandlesStore` mutation methods, batches and non-control `customCommand` calls against the reader gate and repair journal with `WATCH`/transaction. Tests cover an independent store attempting regular, raw and scripted writes during a real local repair and a gate close-and-reopen race. Opted-in snapshot claim and write transactions also watch the gate and journal; scanner-lease exemption is restricted to conditional expiring acquisition and its exact renew/release scripts. Unknown store commands are guarded by default. It does not cover utilities using independent clients, external clients or stores without the opt-in, and is not a production-wide fence. An actual partially applied repair followed by a changed scanner cursor is tested to retain its state and gate on refusal; this remains containment, not recovery.

Writer tracing: the scanner applies blocks, rollback repairs and reindexing through `HandlesRepository` and `RedisHandlesStore`; the legacy Ogmios service also applies UTxOs and can reset state. Snapshot loading and index rebuilding write the same namespace through the store. `lambdas/valkeyutility.ts` uses an independent ioredis connection: `add_mint_data` writes a mint index without the scanner lease, namespace-copy/cleanup operations can replace or delete keys, and `update_script_types` / `repoint_subhandle_settings` acquire a scanner lease but issue ordinary, unfenced HSETs. Administrative scripts such as `scripts/copyApiCacheNamespace.ts` also use an independent client. A store-instance `snapshotFence` cannot exclude these direct clients; each active entrypoint must be coordinated or fenced before it is safe to undo shared index mutations. A read-only check on 2026-11-07 found active scanner and snapshot timers for all three environments on both boxes; live Valkey clients included mainnet scanner and API containers, with connections using the default Valkey user. Client lists are instantaneous and containers turn over, so neither that check nor the repository inventory proves that every external or intermittent writer has been found.

On 2026-11-07, read-only inspection found both production Valkey services using AOF persistence and local RDB files. These are whole-store persistence artifacts, not a validated targeted undo or proof that unrelated writes can be preserved during a restore. The application snapshot loader also replaces/rebuilds namespace data; it is not a targeted repair undo.

A rollback past the journaled cursor still has no validated recovery path: the journal and reader guard remain in place. An isolated test now snapshots the partially written handle, UTxO, holder, address, payment-key and slot indexes, MPT root, metrics and journal, and confirms a refused fork recovery changes none of them. This is fail-closed containment, not successful fork recovery. The chain can also change between the last Koios response and the fenced Valkey unlock; these independent systems provide no atomic chain-check-and-commit primitive. Rechecking again only moves that window. These tests do not establish production reader protection, an atomic repair, or chain stability after the final read. The guard is installed only for the test fixture. A production repair needs those gaps closed before separately authorized use.

The block scanner requires each distinct discovered transaction to appear under its own block before advancing. Duplicate rows cannot satisfy the expected transaction count. This protects future scanning; it is not a repair for historical drift. Investigation of the historical unpaged `block_txs` path found 142 transactions in the 30 preceding blocks, 32 in the incident block, and 155 in the 30 subsequent blocks (Blockfrost block metadata). Thus even the entire 61-block neighborhood contains only 329 transactions, below the 1,000-row page cap; the scanner's 30-block chunk could not have lost this transaction through that cap. Our former Maestro discovery code also ignored the response's `last_updated.block_slot` coverage watermark documented in the [archived Maestro API specification](https://github.com/maestro-org/maestro-api-specifications/blob/main/cardano/blockchain-indexer-api/openapi.json): it treated the result as covering the requested scan window without establishing that coverage. That discovery path has been removed. A local execution of the historical discovery code against a valid response whose watermark stops just before the incident block returns an empty discovery result instead of rejecting the uncovered window; a response covering the incident and containing its two actual asset names includes the transaction. Maestro's [public indexer reducer](https://github.com/maestro-org/maestro-cardano-indexer/blob/main/services/polyphony/src/reducers/txs_by_policy.rs) indexes the policy assets in valid transaction outputs, so the known output would qualify, although this source is not proof of the exact implementation or response used in May. The historical discovery source and precise omission remain unconfirmed.

### Cause: Blockfrost/Koios scanner stuck behind tip (`coverageIncompletePause` every run)

**Symptoms:** `scannerLambda.koiosBlockTxs.coverageIncompletePause` on most invocations, with `koios_block_txs_count` far below `blockfrost_tx_count`; `/health` steadily 20+ min behind; each run spends minutes in `getBatchedTxInfo`.

**Root cause (fixed 2026-10-11):** Koios returns at most 1000 rows per response. A 30-block mainnet chunk often has more txs, so an unpaged `block_txs` call lost the tail and the coverage check paused the scan there every run. `block_txs` is now paged with `?offset=`. `tx_info` batches (~4.5s each) now run up to 6 at once, still starting at most 6 per second, and every Koios retry waits at least the server's `Retry-After`.

---

### Cause: Scanner worker timing out (15 min)

**Symptoms:**
- Box logs show repeated `scannerLambda.lockedTooLong` warnings
- Worker runtime logs show a timeout near 900 seconds
- `lockLambdas: SCANNING` or `lockLambdas: ROLLBACK` in metrics
- Slot not advancing

**Runtime budget:** Scheduled self-hosted scans (`KORA_SCANNER_DEFER_IMPORTS=true`) have a 240-second work deadline inside Fn's 300-second lifetime, leaving 60 seconds for root rebuilding and lease cleanup. The former fixed 12-minute deadline could not fire before Fn terminated the call and is not a valid self-hosted budget. Other runtimes retain a twelve-minute maximum, reduced to reserve cleanup time when their context reports a shorter remaining lifetime. See [runtime entrypoints](./runtime-entrypoints.md#self-hosted-fn-runtime). Deadline checks are cooperative, not cancellation of a hung dependency; inspect breadcrumb logs (`scannerLambda.breadcrumb`, `scannerLambda.scan.breadcrumb`, `scannerLambda.rollback.breadcrumb`) for any remaining runtime timeout. The AWS recovery commands below are legacy, not instructions for the current boxes.

The scanner falls back to Blockfrost when Koios calls fail. If both providers are down or the head points to an orphaned block, `processRollback`'s hash-set orphan detection identifies orphaned UTxOs and repairs only the affected handles. Drift candidates are scoped via the `scanned_blocks` ZSET (blocks canonical has that we never processed); if that ledger is missing or incomplete (e.g., cold boot after a reimport from a pre-`scannedBlocks` snapshot), the rollback check may either false-positive (extra `tx_info` fetches for canonical blocks we correctly scanned as handle-free) or miss genuine missed-block drift for a few scan cycles until the ledger rebuilds. This is self-healing — the scan loop writes one ledger entry per processed block and the behavior converges quickly.

**Recovery:**
1. Check breadcrumb logs with `kora-logs` — they show exactly which step hung
2. If the scanner head is stuck on an orphaned block, the hash-set rollback should self-recover on the next invocation
3. If self-recovery is not working, clear metrics via valkey-utility to trigger a snapshot reimport:
   ```json
   {"currentBlockHash": "", "currentSlot": "0", "lockLambdas": "", "lockLambdasTimestamp": "0"}
   ```
4. Before clearing, **bump scanner Lambda memory to 10GB** (see below)
5. Publish a new version and update the alias
6. After reimport completes and scanner catches up, restore memory to 4GB

---

### Cause: OOM during snapshot reimport

**Symptoms:**
- `platform.report` shows `status: error`, `errorType: Runtime.OutOfMemory`
- Metrics hash may be partially or fully wiped
- API returns `{"message": "Invalid time value"}`

**Recovery:**
1. Bump scanner Lambda to **10GB** memory:
   ```bash
   aws lambda update-function-configuration --function-name api-scanner --memory-size 10240
   ```
2. Restore essential metrics fields if wiped:
   ```json
   {"utxoSchemaVersion": "1", "indexSchemaVersion": "3", "currentBlockHash": "", "currentSlot": "0", "startTimestamp": "<now_ms>", "lockLambdas": "", "lockLambdasTimestamp": "0"}
   ```
3. Publish new version and update alias (the alias won't pick up config changes without this)
4. After reimport completes, restore to 4GB and publish/update alias again

---

### Cause: Wrong NETWORK env var after manual Lambda config change

**Symptoms:**
- Scanner Lambda invocations succeed in ~5 seconds with no application logs
- No log streams for the expected version number
- Slot not advancing

**Diagnosis:** Check the Lambda version's `NETWORK` env var — it may have inherited from the base function (which might be set to a different network).

**Recovery:**
1. Get the correct env vars from a known-good version:
   ```bash
   aws lambda get-function-configuration --function-name api-scanner --qualifier <good_version> --query 'Environment' --output json
   ```
2. Update the base function with the correct env:
   ```bash
   aws lambda update-function-configuration --function-name api-scanner --environment '<env_json>'
   ```
3. Publish and update alias

---

## Critical Checklist for Any Scanner Reset

1. **Both regions** — us-east-1 AND us-west-2 have separate Valkey instances, separate scanner aliases, and separate valkey-utility Lambdas. Fix both.

2. **Bump memory before reimport** — The S3 snapshot for mainnet is ~265K handles. Reimporting requires 10GB. Set memory to 10240 BEFORE triggering the reimport.

3. **Publish and update alias** — Changing `update-function-configuration` only affects the base `$LATEST` function. You MUST:
   ```bash
   aws lambda publish-version --function-name api-scanner
   aws lambda update-alias --function-name api-scanner --name <network> --function-version <new_version>
   ```

4. **NETWORK env var** — When updating function configuration, the env vars come from the base function, not the alias. Always verify `NETWORK` matches the target alias.

5. **Restore memory after reimport** — Once scanning is at tip, drop back to 4GB and publish/update alias again.

6. **API Lambda stale cache** — After reimport, the API Lambda may show `slot: 0` or `percentage_complete: 0` for up to 30 minutes until its warm instances cycle out. The data in Valkey is correct — verify with valkey-utility.

## Reindex Without Reimport (recompute indexes, no schema bump)

Use this when a **secondary index's membership changed additively** but its shape/contract did
**not** — e.g. broadening the `is_personalized` predicate so `PERSONALIZED` also counts custom
(non-`ada`) chain addresses. This rebuilds the secondary indexes from the UTxOs **already in
Valkey** — no S3 reimport, no chain rescan (~5 min for ~265K handles).

> ⚠️ This is **not** a schema-version bump. Do **not** touch `INDEX_SCHEMA_VERSION` /
> `UTXO_SCHEMA_VERSION` — they are a breaking-change contract published on `/health`
> (see [`schema-versions.md`](./schema-versions.md)). Adding a field or broadening index membership
> is additive; bumping would falsely tell every consumer the schema broke.

**Mechanism:** set the recovery flag `{api:<network>}:scanner:recovery = reindex`. The next
scheduled scanner tick reads it (`scanner.app.ts`: `getRecoveryFlag()` → `processReindex()` →
`repopulateIndexesFromUTxOs()`), rebuilds indexes with the **currently deployed code**, then clears
the flag. `indexSchemaVersion` / `utxoSchemaVersion` stay untouched. On AWS the scanner runs this
in-process (`KORA_SCANNER_DEFER_IMPORTS` is unset); the 409/deferred path is box-only.

**Procedure — one region at a time, east verified before west:**
1. Deploy the code first (the predicate must live in a single shared helper used by both the view
   model field and the index `save()`, e.g. `utils/isPersonalized.ts`).
2. Bump that region's `api-scanner` to **10GB** (`update-function-configuration --memory-size 10240`
   → `wait function-updated` → `publish-version` → `update-alias <network>`; verify `NETWORK`). The
   rebuild iterates every handle and OOMs at 4GB.
3. `valkey-utility` **`trigger_reindex`** (sets the recovery flag):
   ```bash
   aws lambda invoke --function-name valkey-utility --region us-east-1 \
       --cli-binary-format raw-in-base64-out \
       --payload '{"action":"trigger_reindex","region":"us-east-1","network":"mainnet"}' /tmp/r.json
   ```
4. Watch the region's metrics: `lockLambdas` goes `REINDEX` (~5 min), then clears; the recovery flag
   returns to `null`; the scanner resumes `SCANNING` and catches back to tip
   (`currentBlockHash == tipBlockHash`).
5. Verify (`indexSchemaVersion` unchanged, the affected filter e.g. `?personalized=true` returns
   200, region at tip).
6. Restore that region's scanner to **4GB** (config → publish → alias).
7. Repeat for the other region.

> ⚠️ **`api.handle.me` is CNAME'd to the _west_ ELB only — there is NO Route53/east failover.**
> `east.api.handle.me` is the east-direct endpoint. Consequences during a reindex:
> - A **west** reindex briefly degrades the **main** `api.handle.me` (~5 min). It returns **HTTP
>   `202` with the full handle body** — "a region is reindexing", not an error — but consumers that
>   reject non-`200` will see it. Prefer low-traffic windows for west.
> - An **east** reindex only affects `east.api.handle.me`; main traffic is unaffected.
>
> Done 2026-06-22 for `is_personalized` (api.handle.me#199), both regions, on the eef2391-based
> mainnet deploy. `trigger_reindex` is a permanent `valkey-utility` action.

## Valkey-Utility Usage

The `valkey-utility` Lambda is ad hoc throwaway code. Deploy whatever handler you need:

```bash
# Write your handler to index.js
# Package with ioredis
cd tmp/adhoc-valkey-utility
zip -r /tmp/handler.zip index.js node_modules/ package.json
aws lambda update-function-code --function-name valkey-utility --zip-file fileb:///tmp/handler.zip
# For west:
aws lambda update-function-code --function-name valkey-utility --zip-file fileb:///tmp/handler.zip --region us-west-2
```

Environment variables available: `REDIS_HOST_US_EAST_1`, `REDIS_HOST_US_WEST_2`, `REDIS_USE_TLS`, `NETWORK`.

### Index-Orphan Audit and Cleanup

The utility also ships with read-only `audit_orphans` and mutating `cleanup_orphans` actions for reconciling secondary indexes against `IndexNames.HANDLE`. These surface entries in `HANDLE_TYPE`, `PERSONALIZED`, and `SLOT` that reference handle names no longer present in the HANDLE index (typically the residue of pre-fix `removeHandle` not pruning every index that `save()` populated), plus any `handle.amount > 1` (which can result from the pre-fix rollback-repair false-positive double-mint bump).

```bash
# Read-only report — safe to run anytime, both regions
aws lambda invoke --region us-east-1 --function-name valkey-utility \
    --cli-binary-format raw-in-base64-out \
    --payload '{"action":"audit_orphans","region":"us-east-1","network":"mainnet"}' \
    /tmp/audit.json

# Inspect: counts by category, sample orphans per bucket, inflated-amount handle list
cat /tmp/audit.json | jq '{live_handles, handle_type_orphan_count, personalized_orphan_0, personalized_orphan_1, slot_orphan_count, inflated_amount_count}'
```

Cleanup accepts `dryRun: true` to report what it would remove without touching Valkey. Amount resets are unconditional: any `amount > 1` is set to `1`, because there are no real on-chain double-mints in the current state (the historical `mydexaccounts` incident has since been resolved on chain).

```bash
# Dry run first
aws lambda invoke --region us-east-1 --function-name valkey-utility \
    --cli-binary-format raw-in-base64-out \
    --payload '{"action":"cleanup_orphans","region":"us-east-1","network":"mainnet","dryRun":true}' \
    /tmp/cleanup-dry.json

# Live cleanup — idempotent; safe to re-run
aws lambda invoke --region us-east-1 --function-name valkey-utility \
    --cli-binary-format raw-in-base64-out \
    --payload '{"action":"cleanup_orphans","region":"us-east-1","network":"mainnet"}' \
    /tmp/cleanup.json
```

Mainnet ops rule: run audit/cleanup on east first, verify `/health` and `/mpt-root` remain healthy for ~10 minutes, then do west. The cleanup does not take a region offline but does mutate index state while the API is serving reads, so keep the sequential-region discipline.

**Design note:** a freshly rebuilt snapshot (full S3 reimport) produces a clean index automatically, so post-reimport audit counts are typically zero. Orphans tend to accumulate only across long-lived Valkey instances that have seen many rollbacks or type transitions before the fixes landed.

# Scanner Recovery Runbook

## Symptoms and Recovery Procedures

**Candidate safety hold:** The procedures below describe existing operational behavior, not proof that rollback or snapshot replacement is safe on this dirty candidate. Do not initiate rollback recovery or reimport to bypass missing source or historical evidence. Snapshot publication can have an unknown outcome; its durable coordination is not implemented.

The unwired `stores/redis/snapshotTicket.lua` prototype models a retained prepared ticket and mutually exclusive applying/aborted transitions under positive-TTL ownership and generation/cursor checks. It does not protect the active snapshot path, authorize publication, clean staging, reconcile ownership changes, or establish a floor. An absent genesis cursor and generation do not prove that data roots or progress are empty. Before integration, the ticket must bind immutable staged content, target and the complete relevant original image; prevent token reuse; and combine ticket validation with actual publication. The unwired `snapshotStageWrite.lua` covers a single HSET to a ticket-bound private hash, registering its key before writing and rejecting writes after abort or begin; it does not cover the other commands in snapshot replay. The unwired `snapshotCleanupKey.lua` models a ticket-checked deletion of the registered metrics key under a current positive-TTL scanner lease, including a successor owner. It shares the sentinel registry with batch cleanup, removes the registration after deletion, reports an already-absent unregistered key separately, and refuses to delete an unregistered key that exists. Its result concerns that one key only. The separate `snapshotCleanupRegistered.lua` models deletion of at most 64 caller-selected registered keys per invocation, with full selected-batch checks and ticket retention. It requires reselection from the registry after an uncertain reply. Preparation now reserves its prefix in a non-expiring append-only used-prefix set before creating a retained registry sentinel and ticket; staged writes and begin refuse a missing sentinel. A surviving reservation prevents reuse even if a later preparation write fails or the registry disappears. The offline stage, begin/abort, reconfirmation, selection, status, and cleanup transitions hold if the active prefix's reservation is missing or its set is expiring. This cannot distinguish first initialization from reservation-set loss before a new attempt, nor detect a set recreated with forged members. Nonreuse still relies on the set never being lost, evicted, rolled back, replaced, or modified by another path; those properties are not yet established for the live system, and its unbounded retention has no operational policy. The offline `snapshotCleanupStatus.lua` checks the retained ticket and current lease and counts registered keys excluding that sentinel. A missing registry holds rather than appearing empty, but a zero count does not detect unregistered keys or a registry deleted and recreated with its sentinel. The unwired `snapshotCleanupSelect.lua` selects at most 64 registered keys under the aborted ticket and current lease. The unwired `snapshotRegisteredCleanupCoordinator.lua` composes trusted selection and separately fenced batch callbacks with a per-invocation batch budget; it reselects after each successful batch, holds on unknown replies, and never claims empty merely because the budget expired. The unwired `snapshotAbortAndDrain.lua` first requires a confirmed abort or successor reconfirmation, then invokes that bounded drain; it trusts those callbacks and retains the ticket. Its success is only a point-in-time observation of the intact registry, not proof of complete prefix cleanup or continued lease ownership. This bounds enumeration of an intact registry, not the complete staging prefix: all creation paths must first register, the registry must be authenticated and its real-server behavior qualified, the aborted ticket retained, and the attempt prefix never reused. A failed ticket creation can leave an orphan registry, which must not be reused. The unwired `snapshotReconfirmAbort.lua` lets a current scanner-lease owner reconfirm an already-aborted ticket with its original identity, prefix and registry sentinel, without requiring the original loader lease. It cannot abort a prepared or applying attempt. Cleanup must independently recheck its own current lease; this is not publication reconciliation or proof of prefix integrity. The separate unwired `snapshotAbortCoordinator.lua` only calls its supplied cleanup operation after the ticket abort returns a confirmed transition or confirms the same ticket was already aborted under the same owner and prefix; it holds on an unknown reply and never deletes the ticket. This depends on every publisher and staging write enforcing the ticket barrier (or staging being proven quiescent) and on cleanup targeting the correct unique prefix, none of which is wired or established in the live snapshot path. A cleanup success is only a reported result, not proof that delayed writes cannot recreate keys. The offline prototype can retry an abort under the same still-valid owners and repeat an idempotent cleanup callback after a lost reply; a changed lease holds. This is not a live reconciliation protocol: the caller must bind cleanup to the verified prefix, enforce bounded idempotent cleanup, and account for all writers. A lease may expire after abort confirmation and before cleanup, so unique non-reused prefixes and retained tickets or a fenced server-side cleanup are necessary. A lost reply does not establish cleanup completion, and owner-loss takeover is unsupported. There is no ticket takeover or removal protocol. The offline Lua integration test uses an in-memory Redis command boundary and sequential modeled orderings, not a real worker, concurrent execution, actual lost replies, Redis runtime errors, or real atomicity.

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

**Current candidate hold:** The filtered Demeter WatchTx response does not establish a complete transaction set or first-parent ancestry. The candidate refuses near-tip WatchTx before opening that stream; buffering to the next block is not proof of completeness. This is a deliberate availability-limiting safety hold, not a complete scanner fix. Deep catchup still uses non-atomic ordinary block effects, and this mixed candidate must not be deployed. Do not attempt recovery or reimport to bypass the hold.

**Recovery:**
1. Confirm `SCANNER_CHAIN_SOURCE=demeter`, `DEMETER_UTXORPC_ENDPOINT`, and `DEMETER_UTXORPC_API_KEY` are present in the function config without printing their values.
2. Verify `ReadTip` succeeds and that `currentBlockHash/currentSlot` is a retained Demeter intersection.
3. For `undo`, hold the candidate for investigation: existing rollback has not established complete fenced undo and burn coverage. Do not edit UTxOs directly.
4. Do not restore or replay to bypass the candidate's proof hold. A verified snapshot alone does not establish filtered-stream completeness or retained historical burn coverage.

### Read-only Demeter parity monitor

Run the bounded parity monitor during rollout and soak periods:

```bash
NETWORK=preview \
DEMETER_UTXORPC_ENDPOINT=... \
DEMETER_UTXORPC_API_KEY=... \
BLOCKFROST_API_KEY=... \
PARITY_CONFIRMATIONS=20 \
PARITY_BLOCK_COUNT=100 \
npm run monitor:demeter-parity
```

The monitor starts from a Blockfrost-confirmed intersection, follows the same two Handle policies
through Demeter, and compares every block identity, matching transaction set and order, input and
reference-input references, output addresses/assets/datums/reference scripts, mint and burn
quantities, and metadata against the legacy Blockfrost scanner representation. It is read-only and
exits with status 2 on a parity mismatch. A window with no matching Handle transaction proves block
coverage but not transaction-payload conversion; retain the report and continue monitoring until a
matching transaction is observed. Verify `/mpt-root` separately to compare the scanner projection
against the chain-published root.

---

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

The scanner falls back to Blockfrost when Koios calls fail. If both providers are down or the head points to an orphaned block, `processRollback`'s hash-set orphan detection identifies orphaned UTxOs and repairs only the affected handles. Drift candidates are scoped via the `scanned_blocks` ZSET (blocks canonical has that we never processed); if that ledger is missing or incomplete (e.g., cold boot after a reimport from a pre-`scannedBlocks` snapshot), the rollback check may either false-positive (extra `tx_info` fetches for canonical blocks we correctly scanned as handle-free) or miss genuine missed-block drift. Later scans record new blocks but cannot reconstruct missing historical evidence, so convergence is not established.

**Recovery:**
1. Check breadcrumb logs with `kora-logs` — they show exactly which step hung
2. If the scanner head is stuck on an orphaned block, hold for investigation. The existing hash-set rollback is not proof of complete undo and burn coverage.
3. Do not trigger a reimport or edit the stored cursor or metrics by hand to bypass the hold. The snapshot publication unknown-outcome path is not yet qualified.

---

### Cold rebuild, deep catch-up and rollback (self-hosted boxes)

Scheduled scanners defer snapshot imports (`KORA_SCANNER_DEFER_IMPORTS=true`); they run out of band through the sideload runner (`lambdas/scanner-sideload.ts`, started by `aws-exit/scanner_sideload.sh <env> <mode>`). Modes: `detect` (report only), `auto` (run only what is pending), `reimport`, `reindex`, `both`.

- `auto` replaces the base only when the snapshot schema is newer or no cursor is stored. A healthy cursor is left alone.
- Before a mutating sideload initializes or changes the base, it takes the scanner lease and checks for a pending block-publication ticket. It proceeds only if no ticket exists or the publication is proven and acknowledged under that lease. Acknowledgement checks that the staged cleanup registry matches the committed undo header, then removes private draft keys and the exact ticket atomically. Missing or incomplete cleanup evidence holds the ticket. Older prototype undo headers without a read-key registry also hold; they are not automatically acknowledged. An unknown outcome holds the sideload; absence of a receipt is not proof of failure. `detect` remains report-only.
- The unpublished block-projection prototype reports expected lease, cursor, snapshot, ticket and input conflicts as `scannerProjection.publicationConflict` warnings without script arguments; unknown publication outcomes still require reconciliation. `blockProjection.runtime-error.offline-test.lua` executes the actual publication, reconciliation and finalization Lua against a sequential in-memory Redis boundary. An injected failure on the second public RENAME leaves the first live key changed while the cursor remains old; reconciliation and finalization hold on the retained ticket. This models the lack of rollback, not an observed Redis runtime error, concurrent read or network failure. Holding the ticket contains further publication but does not restore the old image or protect readers. With a scanner lease, scan finalization atomically checks for a pending ticket and swaps the owner token before root rebuild or unlock. A delayed PREPARE with the old token cannot pass after that swap; a pending ticket, lost lease or unconfirmed swap holds finalization. Finalizing tokens cannot create a block projection. The ownerless internal scan test path has no such atomic fence, and the ordinary scanner is not yet wired to staged publication. Unexpected `customCommand` errors remain ERRORs but now have a generic message, so their underlying Redis error details are not available through this transport. This redaction applies to `customCommand`, not all worker operations.
- `reimport` and `both` **force** the import even when a cursor exists. This is the recovery for a cursor no provider or Demeter intersection retains and that rollback reconciliation cannot repair. Before 2026-12 a forced `reimport` on a healthy base silently did nothing while reporting success.
- Every import takes the scanner lease, validates the whole snapshot (schema, chain-verification metadata, duplicate UTxOs) and compares the original metrics and lease **before** deleting anything. A snapshot that is unverified, for another schema, corrupt, or missing (404 with data present), a lease held by another scan, or a lease taken during the download all refuse with `original cache preserved`.
- The separate unwired `scannerImagePrototype.lua` models an entire scanner image as one immutable opaque string and publishes by switching a single pointer after comparing lease, old image and exact candidate bytes. Readers in this model check that pointer and read the image in one script. The unwired `scannerImageReadCoordinator.lua` composes trusted pointer discovery and that checked read with a fixed 1–8 attempt budget: a stale pointer causes rediscovery, while uncertain replies or budget exhaustion hold. Its in-memory command-boundary tests model pointer changes between discovery and read, a failed pointer write, a lost reply, stale owners and delayed requests; they do not exercise Redis or concurrent readers. The unwired `scannerImageBuild.lua` deterministically encodes a caller-supplied base and typed opaque put/delete changes with generation, cursor and root; an offline composition reads the old or new encoded image after a modeled pointer failure or success. It does not enumerate the real store, prove that the supplied base or changes are complete, validate Redis DUMP contents, or authenticate metadata. This is a design experiment, not a production correction: complete image construction, size and performance, all-reader migration, snapshot/history integration, durable nonreuse and protection from other writers or cleanup remain unsolved. Legacy readers do not use the pointer.
- Snapshot replay uses a private staging prefix; the publication script checks scanner and loader owners and unchanged live metrics and progress. **An unknown publication outcome is not proof that the original image was preserved.** The asynchronous worker can overlap publication enumeration with cleanup after a timeout, and Lua runtime errors do not roll back writes already performed. These failure paths require a durable publication/cleanup protocol and real-worker interleaving and lost-reply tests; a possible partial enumeration race is a source-level concern, not a reproduced failure. Fresh 404 initialization still writes metrics separately and establishes no generation-bound floor. Neither snapshots nor genesis establish authenticated undo/burn coverage, so existing historical data cannot authorize a safe rewind. A healthy original does not request a reimport through `detect` or `auto`.
- In Preview provider-block scanning, a successful but empty or short `datum_info` response can omit bytes without triggering the error-only fallback. Before applying any block in that fetched chunk, the scanner now holds if a returned Handle-carrying output has a datum hash but neither inline bytes nor matching fetched bytes. Inline datums and unrelated non-Handle outputs do not cause this hold. A hash-only on-chain datum whose bytes were never published can therefore hold Preview indefinitely; a missing response is not proof of a provider defect. [CIP-32](https://cips.cardano.org/cip/CIP-32) describes hash-only datums whose values are communicated off-chain or become public when consumed. The current converter discards the datum hash when it lacks bytes; the stored UTxO type has no datum-hash field, and the Handle repository derives `has_datum` from bytes. Removing the hold without an explicit hash-only state and recovery path would conflate unknown bytes with no datum, while settings and personalization labels may require decoding the missing bytes. A later successful lookup can let the held cursor retry, but no source guarantees that the preimage will become available. This prevents the demonstrated datum-less Handle write and cursor advance; it is a source-completeness hold, not proof that the supplied hash is authentic, that the provider returned every output, or that legacy publication is atomic. Other networks retain their prior behavior.
- The unwired observed-range prototype also rejects a repeated consumed outpoint within or across transactions and blocks. This catches a contradictory listing; it does not prove that the input list is complete or authentic. Reference inputs are distinct from consumed inputs. The check is not wired to the active scanner.
- After the import the cursor is the snapshot's. If it is more than `DEMETER_MAX_RESUME_SLOTS` (3,600 slots) behind tip, the candidate's provider block scan can attempt catchup. It requires the block transaction count, a matching complete hash listing, and unique contiguous transaction indexes; it pauses rather than applying a block with missing or contradictory ordering evidence. An unwired bounded-range admission helper also brackets a full listing with matching canonical-height observations of both the supplied start at the first header's preceding height and the target, checks consecutive heights and rejects dependencies on later blocks. It currently holds when that inferred start height is not positive; genesis needs separate qualification. These observations are separate calls to a trusted provider, not an atomic chain snapshot, and cannot prove source completeness, finality or exclude a later reorg. The unwired helper also requires every returned output to carry its enclosing transaction hash and a unique nonnegative output index within that transaction. The converter constructs the UTxO ID from those fields, but their presence in deployed Koios responses has not been qualified: any nonempty output lacking them would hold that range. Transaction array presence does not prove complete outputs or datum content, and actual provider response shapes must be qualified before wiring. The Blockfrost fallback refuses missing UTxO input/output arrays or missing amount arrays on non-collateral outputs and consumed inputs rather than fabricating empty lists. It also holds a failed contract or missing/non-boolean validity because failed-contract collateral effects are not qualified by the normal-input/output converter. The [Blockfrost OpenAPI project](https://github.com/blockfrost/openapi) describes `valid_contract`, and a [transaction UTxO schema mirror](https://apis.io/schemas/cardano/tx-content-utxo/) describes input/output and amount fields; these are structural contracts, not proof that a response is complete or canonical. The active scanner holds a fetched chunk when its final `block_txs` listing reports a nonempty block hash outside the requested chunk, repeats a nonempty transaction hash, or has more rows for a block than its supplied transaction count; it also holds when `tx_info` repeats a nonempty hash or returns one not requested for that chunk. Listing duplicates are checked before detail fetching; duplicate and unrequested detail hashes and contradictory listed/detail block hashes are checked before block effects, including on missing-row fallback results. The Blockfrost fallback refuses a transaction or UTxO response whose supplied `hash` contradicts the requested transaction, but accepts a missing or null response hash and normalizes its output hash from the request. Block association is checked only when both sides provide it; empty transaction identities are not validated by these checks. They do not establish complete or correctly matched rows. The Koios path and output/datum completeness are not qualified by these checks. The upstream Koios `tx_info` SQL on both [`main`](https://github.com/cardano-community/koios-artifacts/blob/main/files/grest/rpc/transactions/tx_info.sql) and [`patch/v1.4.3`](https://github.com/cardano-community/koios-artifacts/blob/patch/v1.4.3/files/grest/rpc/transactions/tx_info.sql) returns top-level `valid_contract` from `tx.valid_contract`; this corrects the narrower evidence from the community Go model. The `main` implementation explicitly maps failed transactions to consumed collateral inputs and a collateral-return output, suppressing mint effects; it also notes db-sync stores no redeemers of a failed transaction, so an empty `plutus_contracts` array cannot establish success. The patch branch constructs these fields through db-sync tables instead; the SQL alone does not prove that every deployed Koios instance uses either version or that all historical rows are complete. [CIP-40](https://cips.cardano.org/cip/CIP-40) describes collateral consumption and return on phase-2 failure. The unwired observed-range admission prototype now refuses any transaction without explicit boolean `valid_contract: true`, including failed transactions whose collateral effects are unqualified. This applies only to that prototype, not to `admitCompleteProviderRange` by itself. The active provider-block scanner does not enforce Koios's top-level validity and failed-collateral effects remain unqualified. A candidate guard was not retained because supported response shapes and availability across all environments have not been established; the Blockfrost fallback continues to require its own explicit `valid_contract: true` and now carries that fact into its normalized transaction. Code on a source branch does not prove a particular provider response or prevent later reorganization. Once within range the candidate holds instead of handing off to unproven filtered WatchTx. Catchup still uses non-atomic legacy block effects and is not qualified for deployment.
- The actual Preview handler has a synthetic publication-failure characterization with a fake persistence sink. If the mocked cursor metrics write throws after accepting a converted Handle output, the fake sink retains the output while its cursor and ledger remain at the starting state. If the subsequent mocked ledger write throws instead, the fake output and cursor advance but the ledger remains empty. The happy control writes all three. These demonstrate caller ordering with fake persistence, not a real Valkey partial-write, concurrent reader, lost-reply, or recovery result. They are unsafe characterizations, not contracts to preserve.
- Active Preview provider-block processing does not reject a transaction solely because `valid_contract` is false. A synthetic actual-handler fake-HTTP characterization supplies identical normal input and Handle output data with `valid_contract: true` and `false`, plus a separate synthetic `collateral_inputs` field: both reach the mocked repository with the normal input removal and output add, and reach ledger/cursor calls; the collateral field is not used in those selected calls. This is an unsafe behavior characterization, not a contract to preserve, and not proof of Koios's deployed response shape or failed-transaction effects. A future explicit-false hold would be availability containment, not collateral reconstruction, and requires operator acceptance of the stall tradeoff and qualified provider semantics; missing/unknown validity is separately unqualified.
- Preview provider-block catchup verifies supplied datum bytes against the returned hash for Handle-bearing outputs before processing the fetched chunk, including inline bytes when both inline bytes and a hash are supplied. Malformed or mismatched supplied bytes hold; an absent hash-only preimage remains a separate availability hold. The actual-handler fake-HTTP regression first reproduced mismatched bytes reaching the mocked repository and cursor, then passed after the guard; matching bytes proceed. A two-block fake-HTTP case also holds selected effects in the first block when the later block's datum is mismatched or its lookup is unresolved; this is chunk prevalidation, not atomic publication or proof about other chunks. This checks consistency with the provider-supplied hash, not that the hash itself or the complete output list is authentic. Other networks retain their prior behavior. Hashing uses the root-exported `blake2b` from locked `@koralabs/kora-labs-common` 6.21.8; the installed export matches an independent BLAKE2b-256 vector, but the canonical packaged build has not been qualified in an authorized independent builder.
- The scanner associates `datum_info` rows by exact, case-sensitive `datum_hash` strings. A fake row with matching bytes but differently cased key, or with a `hash` field instead of `datum_hash`, is ignored and causes the Preview unresolved-datum hold. Historical third-party [Koios Python examples](https://pypi.org/project/koios-api/1.0.10/) and the [community Go client](https://pkg.go.dev/github.com/cardano-community/koios-go-client/v3#DatumInfo) describe `hash` in datum-info rows. These references are not retained raw responses from the deployed Preview service and do not establish its current contract or capitalization; the mismatch is an availability risk to qualify, not proof of an actual provider defect. No provider was queried.
- **Proposed wire qualification, not permission to probe:** first obtain an operator-named Preview endpoint, identity, exact request budget/rate, authorized fixtures, and evidence location; do not select production or use shared keys without that grant. The operator must supply historical Preview transaction hashes for an explicitly successful and a failed script transaction, with independently established validity/effects, plus an output with a previously disclosed datum preimage (ideally one inline and one hash-only). One Koios `POST /tx_info` can request the two hashes using the scanner's actual flags: `{"_tx_hashes":["<success>","<failed>"],"_inputs":true,"_withdrawals":false,"_certs":false,"_governance":false,"_scripts":true,"_bytecode":true,"_metadata":true,"_assets":true}`. One `POST /datum_info` can request the disclosed hashes as `{"_datum_hashes":["<hash>" ]}`. Inspect exact field names, capitalization, inline/hash association, validity and input/output/collateral shapes; independently hash returned bytes. An empty datum response establishes neither the row schema nor that an off-chain preimage exists. If separately authorized, Blockfrost-compatible `GET /txs/<id>` and `GET /txs/<id>/utxos` for each of the two transactions add at most four calls for comparison, not independent chain authentication. The active fallback refuses a failed transaction after its `/txs/<id>` response and does not fetch its `/utxos`; the proposed failed-transaction UTxO request is comparative evidence, not a reproduction of that caller. Preview's compatible helper may route through Demeter REST, so record the actual endpoint and operator identity. Record bounded raw responses, status, relevant rate-limit headers, timestamp and request bodies only in an approved evidence location; never record credentials. Stop on any rate-limit signal until its stated reset, and do not retry beyond the grant. Two transactions and provider agreement cannot prove complete streams, all validity/collateral behavior, finality, or atomic publication; authenticated chain evidence and a broader qualified sample remain necessary.
- Provider-block catchup now holds a fetched chunk before its datum lookup and block application if two returned details explicitly marked `valid_contract: true` repeat the same syntactically valid `hash:index` normal input. This is a contradiction check, not provider validity or output-completeness qualification: unknown validity and malformed inputs are not admitted by it, but neither are they rejected by this check, and conflicts across fetched chunks are not covered. Handler tests use fake provider responses and mocked persistence.
- The hosted Demeter entry point `scanDemeterBlocks` rejects the filtered stream before opening a connection because that stream lacks complete-transaction and parent proof. Its currently unreachable conversion/buffering code drops `successful === false` transactions altogether and treats an absent success flag as indexable; dropping a failed transaction is not proof that collateral effects are irrelevant. A synthetic plain-object characterization checks those behaviors, not the deployed provider's field presence or semantics. The locally installed generated `@utxorpc/spec` 0.18.1 declares `successful` as a proto3 boolean and separately declares collateral inputs and return; its decoder defaults an omitted scalar to false, and explicit false serializes identically to omission. Thus the synthetic undefined case is not representative of a normally decoded instance of this installed schema. The installed `@utxorpc/sdk` 0.8.2 depends on that generated spec; the hosted caller uses its underlying `watchTx` response and passes the Cardano transaction to the buffering converter. An offline test feeds that real buffer a locally serialized-and-decoded failed transaction with a collateral input: the resulting block contains no transaction; a successful control retains its normal input. This demonstrates the direct buffer's limitation, not a reachable admitted stream or actual provider behavior. This local package does not establish the deployed server's schema, data or compatibility. Do not remove the stream admission hold until completeness, ordering, validity and collateral are established together.
- Retained provider evidence: `handle.me/static/lib/e2eFixtures/fixtures/blockfrostResponses.json` was introduced in commit `7891fb09` (2026-09-25); its accompanying `preflight.test.ts` labels the records real Blockfrost answers captured that date. These are address/asset fixture-preflight responses, including `data_hash` and `inline_datum`, not retained scanner `block_txs`/`tx_info` or Blockfrost transaction/UTxO fallback responses. The claim of capture is repository provenance, not independently verified provider origin or deployed-version compatibility. `ownUtxos.ts` consumes inline datum first, otherwise a datum hash; its test exercises the two serialization branches. None establishes scanner pagination, ordering, validity/collateral, complete output lists or current hosted-provider behavior.
- In Preview, before changing a cursor or planning a rollback, require the provider block window to end at the observed tip and have consecutive heights, increasing slots and matching parent hashes. Height order alone is not proof of a single chain. If the cursor is orphaned but neither UTxOs nor a burn journal identify work to repair, refuse rather than jumping over unscanned replacement blocks. This is containment, not proof that the burn journal covers the whole rollback. When a rollback finds orphaned UTxOs or journaled fork burns, require a previously scanned canonical predecessor. With the scanner's `KOIOS_API_BEARER_TOKEN`, require a matching tip before and after counted unspent Handle-token and applied-parent reads. Current-tip absence cannot prove absence at the predecessor: an owner there may have been burned later. Until historical state is provable, refuse the rewind if any affected Handle has no current owner, including orphan-only mints; this is containment and may require separate recovery. A proved canonical replacement must not be newer than the rewind point: replay, not repair, applies later transactions. Missing/held/conflicting evidence preserves the cursor and indexes; restore a verified pre-fork snapshot when the needed history or intersection is not retained.
- The Preview rewind queues invalidated UTxOs, Handle/index changes, block ledger, root invalidation and cursor together under a Valkey lease watch. Lease loss before commit leaves the original base and successor's lease intact. Root publication is lease-fenced, and forward scanning resumes from the predecessor. The separate snapshot import also preserves the original image until its fenced staging publication succeeds.

The sideload lease-loss regression originally exercised an in-place importer: after the progress write it expected an empty cursor, intact successor lease, `detect` reporting reimport needed, and `auto` resuming. Staged publication removes that destructive progress write. The updated test steals the lease immediately before publication and requires the entire original base and successor lease to survive, `detect` to report no repair needed, and explicit `reimport` to succeed after the successor releases ownership. Disabling both scanner-owner checks in the snapshot fence and publication script makes this test fail because the unauthorized import succeeds; restoring them passes. Separate staged-publication tests cover loss at the first staged write and at publication.

Evidence (Node 26.7.0, real Valkey fixture, fixture-backed snapshot and provider HTTP; Demeter gRPC faked; no live provider): `lambdas/scannerSideload.e2e.test.ts` (cold rebuild and refusals), `lambdas/scannerDeepCatchup.e2e.test.ts` (import, deep catch-up and Demeter hand-off), `lambdas/scannerRollbackAfterImport.e2e.test.ts` (orphan projection, surviving owner, forward replay and refusal), `workers/snapshotTransactions.node-test.mjs` (second client takes lease after WATCH).

Burn records are retained by the oldest retained scanned-block slot, not by a count of burn entries: one block can burn multiple Handles. This prevents trimming inside the retained window but does not establish that the journal covered that window in the first place.

An **unwired** `assertUndoHistoryCoverage` prototype checks a supplied generation, floor, target and descending undo-header chain from head through target all the way to floor for structural consistency. It permits slot zero as a structural boundary; whether genesis can use that representation remains unqualified. It performs no store reads or writes and does not verify undo payloads or burn coverage. A read-only check cannot protect a rewind from a concurrent lease, cursor, snapshot generation or trim change: import, floor establishment, trim and rewind still need atomic fenced transitions. This prototype does not make the current rollback path safe or authorize recovery.

Not established: arbitrary historical rollback or burns predating the retained burn journal, pre-fork spends not retained in the projection, atomic scanner-lease fencing across ordinary forward block application, actual Demeter/Koios behavior or permissions, mainnet-size snapshots and memory, exact serving rollback custody, or actual-box import/recovery. Snapshot import replaces the namespace and does not reconstruct the prior burn journal; it cannot prove burns that occurred before the imported snapshot or before this journal was installed. The scoped `asset_utxos` and tip bracket are consistency checks, not a historical ledger snapshot.

---

### Cause: OOM during snapshot reimport (legacy AWS; on the boxes staging preserves the previous image, and operators must not write metrics by hand)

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

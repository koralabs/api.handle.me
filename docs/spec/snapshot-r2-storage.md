# R2-only snapshot storage

## Root cause and contract

The snapshot client previously called a shared object-store factory only inside the publish handler. Missing R2 settings could select ambient AWS/S3 behavior, or surface only after the worker started. The reader and stale-snapshot check also retained an AWS website fallback. This change corrects configuration at startup and removes those fallback paths; it is not an IAM or credential-retirement operation.

The R2-only contract introduced in common6.21.1 is retained in the installed, pinned npmjs6.21.2 tarball. Package.json and package-lock.json use the actual published version, resolved URL and publisher integrity recorded in [API Plaintext Bootstrap](./api-plaintext-bootstrap.md). No linked package or unpublished version is used.

The real shared `objectStoreConfig()` validates nonblank R2_ENDPOINT, R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY; KORA_OBJECT_STORE may be absent or r2 only. It returns an explicit endpoint, credentials and region auto. App.initialize validates before routes/listening. RedisHandlesStore.initialize validates before starting a cache worker (including scanner startup). Snapshot module initialization captures this configuration before a handler can run. Errors propagate; no logging-and-continuing fallback is added.

SNAPSHOT_BUCKET selects the R2 bucket; its existing api.handle.me bucket-name default is transport-independent. SNAPSHOT_BASE_URL must explicitly identify the R2 bucket public URL when reading/restoring/checking snapshot age. The reader and failure-age check share getSnapshotUrl; no AWS URL is synthesized. Existing gzip/deflate format, verification, snapshot admission fences, archive retention, key layout and worker schedules are unchanged.

## Conditional publication

The publisher validates the proposed image and reads the current body and quoted ETag together from the origin. It refuses an invalid current image, missing ETag, or non-advancing slot. Only an explicit NoSuchKey/404 permits conditional creation. It creates the timestamped archive with If-None-Match: * before replacing current with If-Match on the observed ETag (or If-None-Match: * on first creation). A failed condition stops the attempt. An ambiguous outcome is not replayed; an archive alone does not prove promotion. Readers retain the same fixed key. Invalid or forked state requires separate recovery, not an unconditional overwrite.

Each snapshot SDK operation has one attempt. Its transport and the public snapshot read share provider wait state within the loaded module only, including the failure-age probe. Known holds use monotonic elapsed time and the longest applicable interval. For absolute waits, use the longer interval measured from a single canonical provider Date and the client clock. An unresolved absolute wait, a failed error-body read or JSON parse, or throttling without a usable wait blocks that instance even after shorter known hints expire. This is not cross-worker admission, an atomic Valkey/storage fence, or permission to clear a hold on restart. All writers must use the same conditional protocol; deployment requires verified origin semantics and coordination with existing shared admission.

## Tests

- App startup rejects each missing/blank credential setting and the retired s3 selector before listening; removing real factory validation makes those tests fail.
- Snapshot module imports reject missing settings without invoking a worker; moving validation back into the handler makes those tests fail.
- URL tests cover trailing slashes and absent/empty/whitespace settings; reinstating AWS defaults fails those assertions.
- The real SDK client performs PUT, GET byte comparison, public-reader byte comparison, DELETE and confirmed404 against an owned local HTTPS server. Only its ephemeral certificate is trusted; TLS verification stays enabled. Endpoint/credential/region signing and persisted bytes are asserted. No SDK client/factory mock replaces this behavior. HTTPS matches actual R2 and avoids the SDK HTTP handler's dynamic-import limitation in Jest's VM.
- Existing real Valkey integration/native transaction tests are retained. Test setup uses explicit dummy R2 settings under the network/AWS guard, never workstation credentials or live R2.

## Production SDK packaging

The API Rollup configuration bundles `@aws-sdk/client-s3`; it is not an external. This preview build first installs the runtime-only `rollup.package.json` manifest into dist for the actual externals, then Rollup bundles application dependencies from the root lock-installed graph. The built `dist/lambdas/snapshot.js` successfully imports and constructs its explicit R2 client even with bare S3-package resolution deliberately blocked. Therefore this consumer does not need a speculative devDependency-to-dependency move. The verified artifact result is recorded with the rollout receipts.

## Deployment verification

The snapshot module exports createSnapshotObjectStoreClient, SNAPSHOT_BUCKET and the three SDK commands for installed-client verification without calling its business handler. After each normal Actions environment deploy, verify both boxes using that installed module and its configured bucket: PUT one `_verify/<env>-<box>-<epoch>.txt`, GET and compare bytes, DELETE, then GET confirming404. Record environment, box, deployment ID, bucket, scratch key and results; never print endpoint or credentials. Do not run a scanner/snapshot handler. Box access is coordinated with infrastructure ownership.

KMS hydration, JWT and metadata bootstrap retirement remain separate and held pending the actual two-box dependency census. No IAM, AWS table, financial, signing or contract operation is part of this change.

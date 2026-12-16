import { AssetNameLabel, asyncForEach, bech32FromHex, buildHolderInfo, HANDLE_POLICIES, IndexNames, LockedLambdaReason, LogCategory, Logger, MintingData, Network, NETWORK, StoredHandle, UTxOFunctionName, UTxOWithTxInfo } from '@koralabs/kora-labs-common';
import { WHITELISTED_API_KEYS } from '../config';
import { reportCoveragePause } from './scannerPause';
import { assertBlockDependenciesOrdered, assertObservedInputReferences, hasDuplicateSuccessfulInputs, hasMismatchedPreviewHandleDatum, hasUnresolvedPreviewHandleDatum, orderCompleteBlockTransactions, readBurnHandles } from './scannerBlockState';
import { BlockProjection } from '../stores/redis/blockProjection';
import { assertPreviewCanonicalWindow, readPreviewRewind } from './previewRewind';
import { scannerBudgetMs, SCANNER_MAX_WORK_MS } from './scannerBudget';
import { BlockfrostBlock, KoiosAssetUTxO, KoiosDatumInfo, KoiosTxInfo } from '../interfaces/provider.interface';
import { HandlesRepository } from '../repositories/handlesRepository';
import { getHandleNameFromAssetName } from '../services/ogmios/utils';
import { registerSnapshotScannerOwner, unregisterSnapshotScannerOwner } from '../utils/snapshotOwnership';
import { isRegistryLabel } from '../utils/assetLabelRegistry';
import { getHandlesStore } from '../stores/redis';
import { acknowledgeBlockPublication, fenceBlockPublicationFinalization, readPendingBlockPublication } from '../stores/redis/blockProjection';
import { getApiMptRebuildPendingKey, getApiMptRootHashKey, getApiScannerLeaseKey, getApiScannerRecoveryKey } from '../stores/redis/keys';
import { DemeterDeadlineError, DemeterRollbackError, DemeterSourceProofError, isDemeterScannerEnabled, scanDemeterBlocks } from '../services/demeter/utxorpc.service';
import { blockfrostApiCall, buildUTxOsFromKoiosTxs, canonicalJsonStringify, defaultKoiosSettings, fetchBlockfrostDatumCbor, fetchBlockfrostTxHashes, fetchBlockfrostTxInfo, fetchKoios, fetchPaginatedResults } from '../utils/helpers';
import { isRequestDeadlineError, RequestDeadlineError } from '../utils/requestDeadline';
import { ProviderSourceProofError } from '../utils/providerSourceProofError';
import { buildAndStoreMptRootHash, getChainMintingDataRootHash } from '../utils/snapshotVerification';

type ScannerStore = ReturnType<typeof getHandlesStore>;

let storeInstance: ScannerStore | undefined;
let handlesRepoInstance: HandlesRepository | undefined;
let initialized = false;

const getStore = (): ScannerStore => {
    if (!storeInstance) storeInstance = getHandlesStore();
    return storeInstance;
};

const getHandlesRepo = (): HandlesRepository => {
    if (!handlesRepoInstance) handlesRepoInstance = new HandlesRepository(getStore());
    return handlesRepoInstance;
};

const createLazyProxy = <T extends object>(factory: () => T): T => new Proxy({} as T, {
    get: (_target, property) => {
        const instance = factory();
        const value = Reflect.get(instance, property, instance);
        return typeof value === 'function' ? value.bind(instance) : value;
    },
    set: (_target, property, value) => Reflect.set(factory(), property, value)
});

const store = createLazyProxy(getStore);
const handlesRepo = createLazyProxy(getHandlesRepo);

const SCANNER_LEASE_KEY = getApiScannerLeaseKey();
const SCANNER_RECOVERY_KEY = getApiScannerRecoveryKey();
const MPT_REBUILD_PENDING_KEY = getApiMptRebuildPendingKey();
const SCANNER_LEASE_TTL_MS = 60_000;
const SCANNER_LEASE_HEARTBEAT_MS = 20_000;
const KOIOS_RETRY_DELAYS_MS = [500, 1_500, 4_000];
const KOIOS_TX_INFO_SOFT_BODY_LIMIT = 3_000;
const KOIOS_BLOCK_TXS_SOFT_BODY_LIMIT = 3_000;
const KOIOS_MAX_ROWS = 1_000; // Koios's per-response row cap (paginate with ?offset=)
// CloudWatch failures on 2026-02-16 showed tx_info batches failing at 66-71 hashes.
const KOIOS_TX_INFO_MAX_HASHES_PER_BATCH = 35;
const scannerKoiosTxInfoSettings = { ...defaultKoiosSettings, _scripts: true, _bytecode: true };
const KOIOS_TX_INFO_MAX_RPS = 6;
const KOIOS_TX_INFO_MIN_INTERVAL_MS = Math.ceil(1000 / KOIOS_TX_INFO_MAX_RPS);
const KOIOS_TX_INFO_MAX_RETRIES = KOIOS_RETRY_DELAYS_MS.length;
const KOIOS_DATUM_INFO_SOFT_BODY_LIMIT = 3_000;
const KOIOS_DATUM_INFO_MAX_RPS = 6;
const KOIOS_DATUM_INFO_MIN_INTERVAL_MS = Math.ceil(1000 / KOIOS_DATUM_INFO_MAX_RPS);
const KOIOS_DATUM_INFO_MAX_RETRIES = KOIOS_RETRY_DELAYS_MS.length;
const KOIOS_BLOCK_TXS_MAX_RPS = 6;
const KOIOS_BLOCK_TXS_MIN_INTERVAL_MS = Math.ceil(1000 / KOIOS_BLOCK_TXS_MAX_RPS);
const KOIOS_BLOCK_TXS_MAX_RETRIES = KOIOS_RETRY_DELAYS_MS.length;
const KOIOS_ASSET_UTXOS_MAX_RPS = 6;
const KOIOS_ASSET_UTXOS_MIN_INTERVAL_MS = Math.ceil(1000 / KOIOS_ASSET_UTXOS_MAX_RPS);
const KOIOS_ASSET_UTXOS_MAX_RETRIES = KOIOS_RETRY_DELAYS_MS.length;
const SCANNER_MAX_BLOCKS_PER_INVOCATION = 720;
const SCANNER_BLOCK_PREFETCH_CHUNK_SIZE = 30;
const SCANNER_HARD_DEADLINE_MS = SCANNER_MAX_WORK_MS;
// Demeter WatchTx only resumes reliably from a recent intersect: from ~1h back it streams at
// once, but from a cursor ~58h old (SFO preview after its 2026-10 power outage) every request sat
// silent ~100s and was cancelled (CANCEL 0x8), forever. A cursor further behind than this catches
// up through the provider block scan, then hands back to Demeter near tip.
const DEMETER_MAX_RESUME_SLOTS = 3_600;

class ScannerDeadlineError extends RequestDeadlineError {
    constructor(step: string, elapsed: number) {
        super(`Scanner work deadline prevents ${step} after ${elapsed}ms`);
        this.name = 'ScannerDeadlineError';
    }
}

let scannerDeadline = 0;
let scannerStartedAt = 0;
const ensureDeadlineSet = () => {
    if (!scannerDeadline) {
        scannerStartedAt = Date.now();
        scannerDeadline = scannerStartedAt + SCANNER_HARD_DEADLINE_MS;
    }
};
const checkDeadline = (step: string, earliestStartAt = Date.now()) => {
    ensureDeadlineSet();
    if (earliestStartAt >= scannerDeadline) {
        throw new ScannerDeadlineError(step, Date.now() - scannerStartedAt);
    }
};
const ROLLBACK_20_SLOT_WINDOW = 400; // 20 blocks * ~20 seconds per block
const RECOVERY_REASON_ROLLBACK = 'rollback';
const RECOVERY_REASON_REINDEX = 'reindex';
const LOCK_REASON_SNAPSHOT = 'SNAPSHOT' as LockedLambdaReason;

const staleLockTimeouts: Partial<Record<LockedLambdaReason, number>> = {
    [LockedLambdaReason.SCANNING]: 10 * 60 * 1000,
    [LockedLambdaReason.ROLLBACK]: 10 * 60 * 1000,
    [LockedLambdaReason.REINDEX]: 10 * 60 * 1000,
    [LockedLambdaReason.UTXO_IMPORT]: 10 * 60 * 1000,
    [LOCK_REASON_SNAPSHOT]: 10 * 60 * 1000
};

const ensureInitialized = async () => {
    if (initialized) return;
    await handlesRepo.initialize();
    initialized = true;
};

const acquireScannerLease = (owner: string): boolean => {
    const result = store.redisClientCall('set', SCANNER_LEASE_KEY, owner, {
        conditionalSet: 'onlyIfDoesNotExist',
        expiry: { type: 'PX', count: SCANNER_LEASE_TTL_MS }
    });
    if (result === 'OK') registerSnapshotScannerOwner(owner);
    return result === 'OK';
};

// Atomic compare-and-pexpire via Lua. A non-atomic GET + PEXPIRE would let a
// stale owner reach in during the TOCTOU window and extend a freshly-acquired
// lease belonging to another invocation.
const LEASE_RENEW_SCRIPT = "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('PEXPIRE', KEYS[1], ARGV[2]) else return 0 end";
const LEASE_RELEASE_SCRIPT = "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end";

class UnresolvedBlockPublicationError extends Error {
    constructor(reason: string) { super(`Scanner finalization held: ${reason}`); }
}

const reconcilePendingPublication = (owner: string): boolean => {
    const pending = readPendingBlockPublication(store);
    if (!pending || acknowledgeBlockPublication(store, pending, owner) === 'published') return true;
    Logger.log({ message: `Scanner publication ${pending.id} remains unresolved; holding the cursor.`, category: LogCategory.WARN, event: 'scannerLambda.publicationUnresolved' });
    return false;
};

const renewScannerLease = (owner: string): boolean => {
    const result = store.redisClientCall('customCommand', [
        'EVAL', LEASE_RENEW_SCRIPT, '1', SCANNER_LEASE_KEY, owner, `${SCANNER_LEASE_TTL_MS}`
    ]);
    return Number(result) === 1;
};

const releaseScannerLease = (owner: string): void => {
    try {
        store.redisClientCall('customCommand', [
            'EVAL', LEASE_RELEASE_SCRIPT, '1', SCANNER_LEASE_KEY, owner
        ]);
    } finally {
        unregisterSnapshotScannerOwner(owner);
    }
};

const setRecoveryFlag = (reason: string): void => {
    store.redisClientCall('set', SCANNER_RECOVERY_KEY, reason);
};

const getRecoveryFlag = (): string | undefined => {
    return store.redisClientCall('get', SCANNER_RECOVERY_KEY);
};

const getWhitelistedApiKeys = (): string[] => WHITELISTED_API_KEYS.split(',').map((key) => key.trim()).filter(Boolean);
// A Koios Retry-After is law: the shared helper registers it at response receipt for
// every caller, including terminal retries and tip failures, not only local retries.
const getKoiosRetryDelay = (attempt: number, error?: any): number =>
    Math.max(KOIOS_RETRY_DELAYS_MS[attempt], Number(error?.retryAfterMs ?? 0));
const koiosAdmission = (minIntervalMs = 0) => ({
    minIntervalMs,
    beforeStart: (earliestStartAt = Date.now()) => checkDeadline('provider_request_admission', earliestStartAt)
});

const clearRecoveryFlag = (): void => {
    store.redisClientCall('del', [SCANNER_RECOVERY_KEY]);
};

const setMptRebuildPending = (): void => {
    store.redisClientCall('set', MPT_REBUILD_PENDING_KEY, '1');
};

const isMptRebuildPending = (): boolean => {
    return !!store.redisClientCall('get', MPT_REBUILD_PENDING_KEY);
};

const clearMptRebuildPending = (): void => {
    store.redisClientCall('del', [MPT_REBUILD_PENDING_KEY]);
};

const previewLease = (owner?: string) => NETWORK.toLowerCase() === 'preview' ? owner : undefined;
const ownsScannerState = (owner?: string) => !previewLease(owner) || store.redisClientCall('get', SCANNER_LEASE_KEY) === owner;
const publishScannerState = (owner: string | undefined, write: () => void) => {
    const lease = previewLease(owner);
    if (lease) store.pipeline(write, lease);
    else write();
};

const rebuildPendingMpt = (owner?: string, clearPending = true) => buildAndStoreMptRootHash(store, hash => {
    publishScannerState(owner, () => {
        store.setMptRootHash(hash);
        if (clearPending) clearMptRebuildPending();
    });
});

const getUTxOIndexHandlers = () => ({
    [UTxOFunctionName.ADD_UTXO]: handlesRepo.addUTxO.bind(handlesRepo),
    [UTxOFunctionName.UPDATE_HANDLE_INDEXES]: handlesRepo.updateHandleIndexes.bind(handlesRepo)
});

const isLockStale = (reason: LockedLambdaReason, lockTimestamp?: number): boolean => {
    if (!lockTimestamp) return false;
    const timeout = staleLockTimeouts[reason];
    if (!timeout) return false;
    return Date.now() - lockTimestamp > timeout;
};

const getKoiosBatches = (
    list: string[],
    keyName: string,
    {
        maxBodyLength,
        maxItemsPerBatch = Infinity,
        payload = {} as Record<string, unknown>
    }: {
        maxBodyLength: number;
        maxItemsPerBatch?: number;
        payload?: Record<string, unknown>;
    }
) => {
    const batchedList: string[][] = [];
    let batch: string[] = [];

    for (const item of list) {
        const nextBatch = [...batch, item];
        const exceedsBodyLimit = JSON.stringify({ [keyName]: nextBatch, ...payload }).length > maxBodyLength;
        const exceedsItemLimit = nextBatch.length > maxItemsPerBatch;

        if (batch.length && (exceedsBodyLimit || exceedsItemLimit)) {
            batchedList.push(batch);
            batch = [item];
            continue;
        }

        batch = nextBatch;
    }

    if (batch.length) {
        batchedList.push(batch);
    }

    return batchedList;
};

const delayMs = async (milliseconds: number) => {
    checkDeadline('scanner_wait', Date.now() + milliseconds);
    await new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
    checkDeadline('scanner_wait_done');
};

const getTxInfoBody = (hashBatch: string[]) => JSON.stringify({ _tx_hashes: hashBatch, ...scannerKoiosTxInfoSettings });

const getDatumInfoBody = (hashBatch: string[]) => JSON.stringify({ _datum_hashes: hashBatch });

const getBlockTxsBody = (hashBatch: string[]) => JSON.stringify({ _block_hashes: hashBatch });

const getKoiosDebugCurl = (path: string, body: string) => {
    const host = NETWORK.toLowerCase() === 'mainnet' ? 'api' : NETWORK.toLowerCase();
    return `curl -v --http1.1 'https://${host}.koios.rest/api/v1/${path}' -H 'Content-Type: application/json' -H 'Authorization: Bearer <YOUR_KOIOS_BEARER_TOKEN>' --data-binary '${body}'`;
};

const getEventHeader = (event: any, headerName: string): string | undefined => {
    const headers = event?.headers as Record<string, string | undefined> | undefined;
    if (!headers) return undefined;
    const searchHeader = headerName.toLowerCase();
    for (const [header, value] of Object.entries(headers)) {
        if (header.toLowerCase() === searchHeader) return value;
    }
    return undefined;
};

const isFunctionUrlEvent = (event: any): boolean => Boolean(event?.requestContext?.http);

const parseBooleanValue = (value: unknown): boolean => {
    if (typeof value === 'boolean') return value;
    if (typeof value !== 'string') return false;
    return ['1', 'true', 'yes'].includes(value.trim().toLowerCase());
};

const shouldTriggerReindexShortcut = (event: any): boolean => {
    if (!isFunctionUrlEvent(event)) return false;

    const path = `${event?.rawPath ?? event?.requestContext?.http?.path ?? ''}`.trim();
    if (path === '/reindex' || path === '/scanner/reindex') return true;

    if (parseBooleanValue(event?.queryStringParameters?.reindex)) return true;

    if (!event?.body) return false;

    let rawBody = `${event.body}`;
    if (event?.isBase64Encoded) {
        rawBody = Buffer.from(rawBody, 'base64').toString('utf8');
    }

    try {
        const parsedBody = JSON.parse(rawBody);
        return parseBooleanValue(parsedBody?.reindex);
    } catch {
        return false;
    }
};

const isWhitelistedScannerShortcutRequest = (event: any): boolean => {
    const apiKey = getEventHeader(event, 'api-key');
    return !!apiKey && getWhitelistedApiKeys().includes(apiKey);
};

const buildFunctionUrlResponse = (statusCode: number, body: { message: string; [key: string]: unknown }) => {
    return {
        isBase64Encoded: false,
        statusCode,
        headers: {
            'content-type': 'application/json'
        },
        body: JSON.stringify(body)
    };
};

const isRetriableKoiosError = (error: any): boolean => {
    const message = `${error?.message ?? ''} ${error?.cause?.message ?? ''}`.toLowerCase();
    const koiosResponseMessage = `${error?.koiosResponse?.message ?? error?.koiosResponse?.error ?? ''}`.toLowerCase();
    const code = `${error?.code ?? ''}`.toLowerCase();
    const koiosCode = `${error?.koiosResponse?.code ?? ''}`.toLowerCase();
    const causeCode = `${error?.cause?.code ?? ''}`.toLowerCase();
    const status = Number(error?.status ?? error?.statusCode ?? error?.status_code ?? error?.koiosResponse?.status ?? error?.koiosResponse?.status_code);

    if ([429, 502, 503, 504].includes(status)) return true;
    if (koiosCode === 'pgrst003') return true;
    if (code === 'und_err_socket' || causeCode === 'und_err_socket') return true;
    if (message.includes('terminated')) return true;
    if (message.includes('socket')) return true;
    if (message.includes('econnreset')) return true;
    if (message.includes('fetch failed')) return true;
    if (message.includes('aborted')) return true;
    if (message.includes('timed out')) return true;
    if (message.includes('gateway timeout')) return true;
    if (message.includes('too many requests')) return true;
    if (message.includes('payload too large')) return true;
    if (message.includes('timed out acquiring connection from connection pool')) return true;
    if (koiosResponseMessage.includes('gateway timeout')) return true;
    if (koiosResponseMessage.includes('too many requests')) return true;
    if (koiosResponseMessage.includes('payload too large')) return true;
    if (koiosResponseMessage.includes('timed out acquiring connection from connection pool')) return true;

    return false;
};

const fetchTxInfoBatchWithRetryAndSplit = async (hashBatch: string[], attempt = 0, admission = koiosAdmission(KOIOS_TX_INFO_MIN_INTERVAL_MS)): Promise<KoiosTxInfo[]> => {
    checkDeadline('tx_info_retry');
    const body = getTxInfoBody(hashBatch);
    try {
        const txInfo = (await fetchKoios(`tx_info`, 'POST', body, admission)) as KoiosTxInfo[] | null | { [key: string]: any };
        if (!txInfo) return [];
        if (!Array.isArray(txInfo)) {
            const error: any = new Error(`Unexpected tx_info response type`);
            error.koiosResponse = txInfo;
            throw error;
        }
        return txInfo;
    } catch (error: any) {
        const retriable = isRetriableKoiosError(error);
        Logger.local({
            message: `tx_info request failed. retriable=${retriable} attempt=${attempt + 1}/${KOIOS_TX_INFO_MAX_RETRIES + 1} hashCount=${hashBatch.length} bodyLength=${body.length} firstHash=${hashBatch[0] ?? ''} lastHash=${hashBatch[hashBatch.length - 1] ?? ''} code=${error?.code ?? ''} causeCode=${error?.cause?.code ?? ''} error=${error?.message ?? error} cause=${error?.cause?.message ?? ''} curl="${getKoiosDebugCurl('tx_info', body)}"`,
            category: LogCategory.INFO,
            event: 'scannerLambda.koiosTxInfo.requestFailed'
        });

        if (!retriable) throw error;

        if (attempt < KOIOS_TX_INFO_MAX_RETRIES) {
            const backoff = getKoiosRetryDelay(attempt, error);
            await delayMs(backoff);
            return fetchTxInfoBatchWithRetryAndSplit(hashBatch, attempt + 1, admission);
        }

        if (hashBatch.length <= 1) throw error;

        const midpoint = Math.ceil(hashBatch.length / 2);
        const leftBatch = hashBatch.slice(0, midpoint);
        const rightBatch = hashBatch.slice(midpoint);
        Logger.local({
            message: `Splitting tx_info batch after retries. originalCount=${hashBatch.length} leftCount=${leftBatch.length} rightCount=${rightBatch.length}`,
            category: LogCategory.INFO,
            event: 'scannerLambda.koiosTxInfo.splitBatch'
        });

        const [leftTxInfo, rightTxInfo] = [await fetchTxInfoBatchWithRetryAndSplit(leftBatch, 0, admission), await fetchTxInfoBatchWithRetryAndSplit(rightBatch, 0, admission)];
        return [...leftTxInfo, ...rightTxInfo];
    }
};

const fetchDatumInfoBatchWithRetry = async (hashBatch: string[], attempt = 0, admission = koiosAdmission(KOIOS_DATUM_INFO_MIN_INTERVAL_MS)): Promise<KoiosDatumInfo[]> => {
    checkDeadline('datum_info_retry');
    const body = getDatumInfoBody(hashBatch);
    try {
        const datumInfo = (await fetchKoios(`datum_info`, 'POST', body, admission)) as KoiosDatumInfo[] | null | { [key: string]: any };
        if (!datumInfo) return [];
        if (!Array.isArray(datumInfo)) {
            const error: any = new Error(`Unexpected datum_info response type`);
            error.koiosResponse = datumInfo;
            throw error;
        }
        return datumInfo;
    } catch (error: any) {
        const retriable = isRetriableKoiosError(error);
        Logger.local({
            message: `datum_info request failed. retriable=${retriable} attempt=${attempt + 1}/${KOIOS_DATUM_INFO_MAX_RETRIES + 1} hashCount=${hashBatch.length} bodyLength=${body.length} firstHash=${hashBatch[0] ?? ''} lastHash=${hashBatch[hashBatch.length - 1] ?? ''} code=${error?.code ?? ''} causeCode=${error?.cause?.code ?? ''} error=${error?.message ?? error} cause=${error?.cause?.message ?? ''} curl="${getKoiosDebugCurl('datum_info', body)}"`,
            category: LogCategory.INFO,
            event: 'scannerLambda.koiosDatumInfo.requestFailed'
        });

        if (!retriable) throw error;

        if (attempt < KOIOS_DATUM_INFO_MAX_RETRIES) {
            const backoff = getKoiosRetryDelay(attempt, error);
            await delayMs(backoff);
            return fetchDatumInfoBatchWithRetry(hashBatch, attempt + 1, admission);
        }

        throw error;
    }
};

const getBatchedTxInfo = async (txHashes: string[]) => {
    const batchedTxHashes = getKoiosBatches(txHashes, '_tx_hashes', {
        maxBodyLength: KOIOS_TX_INFO_SOFT_BODY_LIMIT,
        maxItemsPerBatch: KOIOS_TX_INFO_MAX_HASHES_PER_BATCH,
        payload: scannerKoiosTxInfoSettings
    });
    // tx_info (with scripts + bytecode) takes ~4.5s per batch; one at a time, a 1000-tx mainnet chunk
    // took ~140s and the scanner fell ~25 min behind tip. Keep up to KOIOS_TX_INFO_MAX_RPS batches in
    // flight, still starting at most KOIOS_TX_INFO_MAX_RPS per second. Results keep batch order.
    const results: KoiosTxInfo[][] = new Array(batchedTxHashes.length);
    let next = 0;
    let failure: { error: unknown } | undefined;
    const admission = koiosAdmission(KOIOS_TX_INFO_MIN_INTERVAL_MS);
    const checkBudget = admission.beforeStart;
    admission.beforeStart = (earliestStartAt) => {
        if (failure) throw failure.error;
        checkBudget(earliestStartAt);
    };
    const worker = async () => {
        while (next < batchedTxHashes.length && !failure) {
            const i = next++;
            try {
                results[i] = (await fetchTxInfoBatchWithRetryAndSplit(batchedTxHashes[i], 0, admission)) ?? [];
            } catch (error) {
                failure ??= { error };
            }
        }
    };
    // Drain already-started reads before releasing this invocation's lease;
    // no queued batch may borrow the next invocation's renewed work budget.
    await Promise.all(Array.from({ length: Math.min(KOIOS_TX_INFO_MAX_RPS, batchedTxHashes.length) }, worker));
    if (failure) throw failure.error;
    return results.flat();
};

const extractDatumHashes = (txInfo: KoiosTxInfo[]): string[] => [...new Set(
    txInfo.flatMap((tx) =>
        (tx.outputs ?? []).flatMap((output) => {
            if (output.inline_datum?.bytes || !output.datum_hash) return [];
            return [output.datum_hash];
        })
    )
)];

const recordDatumRow = (row: KoiosDatumInfo, byHash: Map<string, string>, observed: Map<string, string>) => {
    if (!row?.datum_hash || !row?.bytes) return;
    const hashKey = /^[a-f0-9]{64}$/i.test(row.datum_hash) ? row.datum_hash.toLowerCase() : row.datum_hash;
    const byteKey = /^(?:[a-f0-9]{2})+$/i.test(row.bytes) ? row.bytes.toLowerCase() : row.bytes;
    const previous = observed.get(hashKey);
    if (previous !== undefined && previous !== byteKey) {
        throw new ProviderSourceProofError('Provider returned conflicting datum bytes for the same hash');
    }
    observed.set(hashKey, byteKey);
    byHash.set(row.datum_hash, row.bytes);
};

const getBatchedDatumInfo = async (txInfo: KoiosTxInfo[]) => {
    const datumHashes = extractDatumHashes(txInfo);

    const datumInfoByHash = new Map<string, string>();
    const observedBytesByHash = new Map<string, string>();
    if (!datumHashes.length) return datumInfoByHash;

    const batchedDatumHashes = getKoiosBatches(datumHashes, '_datum_hashes', {
        maxBodyLength: KOIOS_DATUM_INFO_SOFT_BODY_LIMIT
    });

    // We must NOT replace the shared helper. Its internal start-delay can
    // leave rejections unobserved, so pace through actual request admission
    // instead. Stop queued batches on failure and drain already-started reads.
    let captured: { error: unknown } | undefined;
    const admission = koiosAdmission(KOIOS_DATUM_INFO_MIN_INTERVAL_MS);
    const checkBudget = admission.beforeStart;
    admission.beforeStart = (earliestStartAt) => {
        if (captured) throw captured.error;
        checkBudget(earliestStartAt);
    };
    await asyncForEach(batchedDatumHashes, async (hashBatch) => {
        try {
            const datumInfo = await fetchDatumInfoBatchWithRetry(hashBatch, 0, admission);
            datumInfo.forEach(datum => recordDatumRow(datum, datumInfoByHash, observedBytesByHash));
        } catch (error) {
            if (!captured || error instanceof ProviderSourceProofError) captured = { error };
        }
    });
    if (captured) throw captured.error;

    return datumInfoByHash;
};


const fetchBlockTxHashBatchWithRetry = async (hashBatch: string[], attempt = 0): Promise<{ block_hash: string; tx_hash: string }[]> => {
    checkDeadline('block_txs_retry');
    const body = getBlockTxsBody(hashBatch);
    try {
        // Koios caps every response at KOIOS_MAX_ROWS rows. A 30-block mainnet chunk often holds more
        // txs than that, so an unpaged request silently drops the tail and the coverage check below
        // pauses the scan at that block on every invocation (mainnet, 2026-10-11). Page until short.
        const rows: { block_hash: string; tx_hash: string }[] = [];
        for (let offset = 0; ; offset += KOIOS_MAX_ROWS) {
            const page = ((await fetchKoios(offset ? `block_txs?offset=${offset}` : 'block_txs', 'POST', body, koiosAdmission())) ?? []) as { block_hash: string; tx_hash: string }[];
            rows.push(...page.map((tx) => ({ block_hash: tx.block_hash, tx_hash: tx.tx_hash })));
            if (page.length < KOIOS_MAX_ROWS) return rows;
        }
    } catch (error: any) {
        const retriable = isRetriableKoiosError(error);
        Logger.local({
            message: `block_txs request failed. retriable=${retriable} attempt=${attempt + 1}/${KOIOS_BLOCK_TXS_MAX_RETRIES + 1} hashCount=${hashBatch.length} bodyLength=${body.length} firstHash=${hashBatch[0] ?? ''} lastHash=${hashBatch[hashBatch.length - 1] ?? ''} code=${error?.code ?? ''} causeCode=${error?.cause?.code ?? ''} error=${error?.message ?? error} cause=${error?.cause?.message ?? ''} curl="${getKoiosDebugCurl('block_txs', body)}"`,
            category: LogCategory.INFO,
            event: 'scannerLambda.koiosBlockTxs.requestFailed'
        });

        if (!retriable) throw error;

        if (attempt < KOIOS_BLOCK_TXS_MAX_RETRIES) {
            const backoff = getKoiosRetryDelay(attempt, error);
            await delayMs(backoff);
            return fetchBlockTxHashBatchWithRetry(hashBatch, attempt + 1);
        }

        if (hashBatch.length <= 1) throw error;

        const midpoint = Math.ceil(hashBatch.length / 2);
        const leftBatch = hashBatch.slice(0, midpoint);
        const rightBatch = hashBatch.slice(midpoint);
        Logger.local({
            message: `Splitting block_txs batch after retries. originalCount=${hashBatch.length} leftCount=${leftBatch.length} rightCount=${rightBatch.length}`,
            category: LogCategory.INFO,
            event: 'scannerLambda.koiosBlockTxs.splitBatch'
        });

        const [leftTxHashes, rightTxHashes] = [await fetchBlockTxHashBatchWithRetry(leftBatch), await fetchBlockTxHashBatchWithRetry(rightBatch)];
        return [...leftTxHashes, ...rightTxHashes];
    }
};

const fetchAssetUtxoBatchWithRetry = async (assetList: [string, string][], attempt = 0, admission = koiosAdmission(KOIOS_ASSET_UTXOS_MIN_INTERVAL_MS)): Promise<KoiosAssetUTxO[] | null> => {
    checkDeadline('asset_utxos_retry');
    const body = JSON.stringify({ _asset_list: assetList, _extended: true });
    try {
        return (await fetchKoios(`asset_utxos`, 'POST', body, admission)) as KoiosAssetUTxO[] | null;
    } catch (error: any) {
        const retriable = isRetriableKoiosError(error);
        Logger.local({
            message: `asset_utxos request failed. retriable=${retriable} attempt=${attempt + 1}/${KOIOS_ASSET_UTXOS_MAX_RETRIES + 1} assetCount=${assetList.length} bodyLength=${body.length} code=${error?.code ?? ''} causeCode=${error?.cause?.code ?? ''} error=${error?.message ?? error} cause=${error?.cause?.message ?? ''} curl="${getKoiosDebugCurl('asset_utxos', body)}"`,
            category: LogCategory.INFO,
            event: 'scannerLambda.koiosAssetUtxos.requestFailed'
        });

        if (!retriable || attempt >= KOIOS_ASSET_UTXOS_MAX_RETRIES) throw error;

        const backoff = getKoiosRetryDelay(attempt, error);
        admission.beforeStart?.(Date.now() + backoff);
        await delayMs(backoff);
        return fetchAssetUtxoBatchWithRetry(assetList, attempt + 1, admission);
    }
};

const getBatchedTxHashes = async (blockHashes: string[]) => {
    const batchedBlockHashes = getKoiosBatches(blockHashes, '_block_hashes', {
        maxBodyLength: KOIOS_BLOCK_TXS_SOFT_BODY_LIMIT
    });
    const rows: { block_hash: string; tx_hash: string }[] = [];
    for (const hashBatch of batchedBlockHashes) {
        rows.push(...await fetchBlockTxHashBatchWithRetry(hashBatch));
        if (KOIOS_BLOCK_TXS_MIN_INTERVAL_MS > 0) {
            await delayMs(KOIOS_BLOCK_TXS_MIN_INTERVAL_MS);
        }
    }
    return rows;
};

// ========== Blockfrost per-iteration fallback wrappers ==========

const getBatchedTxHashesWithFallback = async (blockHashes: string[]): Promise<{ block_hash: string; tx_hash: string }[]> => {
    try {
        return await getBatchedTxHashes(blockHashes);
    } catch (error: any) {
        if (isRequestDeadlineError(error)) throw error;
        checkDeadline('block_txs_fallback');
        Logger.log({
            message: `Koios block_txs failed, falling back to Blockfrost: ${error?.message ?? error}`,
            category: LogCategory.WARN,
            event: 'scannerLambda.koiosBlockTxs.fallbackToBlockfrost'
        });
        return fetchBlockfrostTxHashes(blockHashes, koiosAdmission());
    }
};

const getBatchedTxInfoWithFallback = async (txHashes: string[]): Promise<KoiosTxInfo[]> => {
    try {
        return await getBatchedTxInfo(txHashes);
    } catch (error: any) {
        if (isRequestDeadlineError(error)) throw error;
        checkDeadline('tx_info_fallback');
        Logger.log({
            message: `Koios tx_info failed for ${txHashes.length} txs, falling back to Blockfrost: ${error?.message ?? error}`,
            category: LogCategory.WARN,
            event: 'scannerLambda.koiosTxInfo.fallbackToBlockfrost'
        });
        const results: KoiosTxInfo[] = [];
        for (const txHash of txHashes) {
            results.push(await fetchBlockfrostTxInfo(txHash, koiosAdmission()));
        }
        return results;
    }
};

const getBatchedDatumInfoWithFallback = async (txInfo: KoiosTxInfo[]): Promise<Map<string, string>> => {
    try {
        return await getBatchedDatumInfo(txInfo);
    } catch (error: any) {
        if (isRequestDeadlineError(error) || error instanceof ProviderSourceProofError) throw error;
        checkDeadline('datum_info_fallback');
        Logger.log({
            message: `Koios datum_info failed, falling back to Blockfrost: ${error?.message ?? error}`,
            category: LogCategory.WARN,
            event: 'scannerLambda.koiosDatumInfo.fallbackToBlockfrost'
        });
        const datumHashes = extractDatumHashes(txInfo);
        const datumInfoByHash = new Map<string, string>();
        for (const datumHash of datumHashes) {
            const cbor = await fetchBlockfrostDatumCbor(datumHash, koiosAdmission());
            if (cbor) datumInfoByHash.set(datumHash, cbor);
        }
        return datumInfoByHash;
    }
};

const getBatchedUTxOsWithFallback = async (txHashes: string[], txs?: KoiosTxInfo[]) => {
    const txInfo = txs ?? await getBatchedTxInfoWithFallback(txHashes);
    const datumInfoByHash = await getBatchedDatumInfoWithFallback(txInfo);
    const utxos: UTxOWithTxInfo[] = [];
    utxos.push(...buildUTxOsFromKoiosTxs(txInfo, datumInfoByHash));
    return utxos;
};

const filterUTxOToHandleNames = (utxo: UTxOWithTxInfo, handleNames: Set<string>): UTxOWithTxInfo | undefined => {
    const filterAssets = (assets?: [string, string[]][]) =>
        assets?.map(([policy, names]) => {
            const filteredNames = names.filter((assetName) => assetName && handleNames.has(getHandleNameFromAssetName(assetName).name));
            return [policy, filteredNames] as [string, string[]];
        }).filter(([, names]) => names.length > 0);

    const filteredHandles = filterAssets(utxo.handles);
    if (!filteredHandles?.length) return undefined;

    return {
        ...utxo,
        handles: filteredHandles,
        mint: filterAssets(utxo.mint) ?? []
    };
};

const getLatestChainTip = async () => {
    const latestBlockResponse = await blockfrostApiCall('blocks/latest', koiosAdmission());
    if (latestBlockResponse.ok) {
        const latestBlock = await latestBlockResponse.json();
        return {
            hash: `${latestBlock?.hash ?? ''}`,
            slot: Number(latestBlock?.slot ?? 0),
            height: Number(latestBlock?.height ?? 0)
        };
    }

    // Preview's provider is the app-owned Demeter REST port; a failed or empty tip read there is "tip
    // unknown", never a reason to ask hosted Koios.
    if (NETWORK.toLowerCase() === 'preview') return null;

    try {
        const koiosTipResponse = await fetchKoios('tip', 'GET', undefined, koiosAdmission());
        const latestTip = Array.isArray(koiosTipResponse) ? koiosTipResponse[0] : koiosTipResponse;
        if (!latestTip) return null;

        return {
            hash: `${latestTip?.hash ?? ''}`,
            slot: Number(latestTip?.abs_slot ?? 0),
            height: Number(latestTip?.block_height ?? latestTip?.block_no ?? 0)
        };
    } catch (error) {
        if (isRequestDeadlineError(error)) throw error;
        return null;
    }
};

// Cardano's protocol limit for chain rollbacks is 2160 blocks (k), but in practice the deepest
// rollback ever observed is only a few blocks, and the scanner/API cannot meaningfully recover
// from anything beyond ~20 blocks anyway. Scanning the full 2160-block window every periodic
// rollback check costs tens of seconds in tx_info fetches across handle-free blocks for no real
// benefit. 20 blocks matches the practical limit and keeps the periodic check sub-second.
const DEFAULT_ROLLBACK_OFFSET = 20;

// A restored output is published with its datum or not at all. Koios `datum_info` answers only for datums it knows, so
// an unresolved hash is indistinguishable from an unrevealed one: refuse rather than publish an output without it.
const readCompleteDatums = async (txs: KoiosTxInfo[]): Promise<Map<string, string>> => {
    const hashes = extractDatumHashes(txs);
    const byHash = new Map<string, string>();
    const observed = new Map<string, string>();
    if (!hashes.length) return byHash;
    const admission = koiosAdmission(KOIOS_DATUM_INFO_MIN_INTERVAL_MS);
    for (const batch of getKoiosBatches(hashes, '_datum_hashes', { maxBodyLength: KOIOS_DATUM_INFO_SOFT_BODY_LIMIT })) {
        const rows: KoiosDatumInfo[] = await fetchKoios('datum_info', 'POST', getDatumInfoBody(batch), admission, { exactRows: true });
        for (const row of rows) recordDatumRow(row, byHash, observed);
    }
    const missing = hashes.filter(hash => !byHash.has(hash));
    if (missing.length) throw new Error(`Unproved Preview rewind: datum ${missing[0]} did not resolve (${missing.length} of ${hashes.length})`);
    return byHash;
};

async function applyPreviewRewind({ orphanedUtxos, orphanedHandles, burnedHandles = new Set<string>(), staleBurns = [], head, tip, blocks, leaseOwner }: {
    orphanedUtxos: UTxOWithTxInfo[]; orphanedHandles: Set<string>; burnedHandles?: Set<string>; staleBurns?: string[]; head: BlockfrostBlock;
    tip: { hash: string; slot: number; height: number }; blocks: BlockfrostBlock[]; leaseOwner: string;
}) {
    const names = [...new Set([...orphanedHandles, ...burnedHandles])];
    const stored = (store.pipeline(() => names.forEach(name => handlesRepo.getHandle(name))) as (StoredHandle | null)[]).filter((h): h is StoredHandle => !!h);
    // A Handle burned only in the rolled-back range has no local projection. Ask for it by name; the counted
    // read decides whether it is alive on the canonical chain, so absence here never restores anything by itself.
    const askNames = names.map(name => stored.find(h => h.name === name) ?? ({ name } as StoredHandle));
    const { outputs, hasOwner } = await readPreviewRewind(askNames, head, tip, blocks, koiosAdmission(KOIOS_ASSET_UTXOS_MIN_INTERVAL_MS), async ids => {
        const admission = koiosAdmission(KOIOS_TX_INFO_MIN_INTERVAL_MS);
        const txs: KoiosTxInfo[] = [];
        for (const batch of getKoiosBatches(ids, '_tx_hashes', { maxBodyLength: KOIOS_TX_INFO_SOFT_BODY_LIMIT, maxItemsPerBatch: KOIOS_TX_INFO_MAX_HASHES_PER_BATCH, payload: scannerKoiosTxInfoSettings })) {
            txs.push(...await fetchKoios('tx_info', 'POST', getTxInfoBody(batch), admission, { exactRows: true }));
        }
        return txs;
    }, async txs => {
        const datums = await readCompleteDatums(txs);
        if (hasMismatchedPreviewHandleDatum(NETWORK, txs, datums)) throw new Error('Unproved Preview rewind: datum bytes do not match their hash');
        return buildUTxOsFromKoiosTxs(txs, datums);
    });
    const canonicalOutputs = outputs.map(({ affected }) => affected);
    const orphanIds = new Set(orphanedUtxos.map(u => u.id));
    const orphanTxs = new Set(orphanedUtxos.map(u => `${u.tx_id}`));

    const canonicalMintData = handlesRepo.buildMintDataFromUTxOs(canonicalOutputs);
    const mintingData = new Map(canonicalMintData);
    const oldMint = store.pipeline(() => names.forEach(name => handlesRepo.getHandleMintingData(name))) as Set<string>[];
    const removedMint: [string, string][] = [];
    const oldHandles = new Map(stored.map(h => [h.name, h]));
    names.forEach((name, index) => {
        const prior = [...oldMint[index] ?? []].map(raw => ({ raw, mint: JSON.parse(raw) as MintingData }));
        const handle = oldHandles.get(name);
        if (!hasOwner.has(name) && handle && (!orphanIds.has(handle.utxo ?? '') || handle.created_slot_number <= head.slot ||
            !prior.some(({ mint }) => orphanTxs.has(mint.txHash)) || prior.some(({ mint }) => !orphanTxs.has(mint.txHash)))) {
            throw new Error(`Unproved Preview rewind: ${name} is not an orphan-only mint`);
        }
        const retained = prior.flatMap(({ raw, mint }) => {
            if (orphanTxs.has(mint.txHash)) {
                removedMint.push([name, raw]);
                return [];
            }
            if (mint.created_slot > head.slot) throw new Error(`Unproved Preview rewind: ${name} has mint history beyond the predecessor`);
            return [mint];
        });
        mintingData.set(name, [...retained, ...canonicalMintData.get(name) ?? []]);
    });
    if ([...hasOwner.keys()].some(name => !mintingData.get(name)?.length)) throw new Error('Unproved Preview rewind: missing canonical mint history');

    const holderKeys = new Set(stored.map(h => h.holder));
    holderKeys.add(buildHolderInfo('').address);
    for (const utxo of canonicalOutputs) {
        holderKeys.add(buildHolderInfo(utxo.address).address);
        for (const [, assets] of utxo.handles) for (const asset of assets) {
            const { name, assetLabel } = getHandleNameFromAssetName(asset);
            if (assetLabel !== AssetNameLabel.LBL_000) continue;
            const handle = oldHandles.get(name);
            if (!handle) throw new Error(`Unproved Preview rewind: virtual Handle ${name} has no local projection to rebuild`);
            const { projectAttributes } = handlesRepo.buildPersonalizationData(structuredClone(handle), utxo.datum ?? '');
            const raw = projectAttributes?.resolved_addresses?.ada;
            if (!raw) throw new Error('Unproved Preview rewind: missing virtual Handle destination');
            holderKeys.add(buildHolderInfo(bech32FromHex(raw.replace('0x', ''), true)).address);
        }
    }
    const addresses = [...holderKeys];
    const sets = store.pipeline(() => addresses.forEach(holder => store.getValuesFromIndexedSet(IndexNames.HOLDER, holder))) as Set<string>[];
    const holders = new Map(addresses.map((address, index) => [address, sets[index] ?? new Set<string>()]));
    const reset = new Map<string, StoredHandle>();
    const canonicalHashes = new Set(blocks.map(b => b.hash));
    const orphanedHashes = [...store.getScannedBlockHashesInRange(blocks[0].slot, head.slot)].filter(hash => !canonicalHashes.has(hash));

    checkDeadline('preview_rewind_publish');
    // Valkey watches the lease until EXEC. Neither the old projection nor the cursor may
    // change if the evidence becomes unusable or another scanner takes over during planning.
    store.pipeline(() => {
        for (const handle of stored) handlesRepo.removeHandleProjection(handle, holders);
        for (const [name, mint] of removedMint) store.removeValueFromIndexedSet(IndexNames.MINT, name, mint);
        for (const id of orphanIds) handlesRepo.removeUTxO(id);
        for (const [name, mints] of canonicalMintData) for (const mint of mints) store.addValueToIndexedSet(IndexNames.MINT, name, canonicalJsonStringify(mint));
        for (const { full, affected } of outputs) {
            handlesRepo.addUTxO(full);
            handlesRepo.updateHandleIndexes(affected, mintingData, reset, holders, { suppressDoubleMintDetection: true });
        }
        store.rewindScannedBlocks(head.slot, orphanedHashes);
        store.removeHandleBurns(staleBurns);
        store.redisClientCall('del', [getApiMptRootHashKey()]);
        setMptRebuildPending();
        handlesRepo.setMetrics({ currentBlockHash: head.hash, currentSlot: head.slot, tipBlockHash: tip.hash, lastSlot: tip.slot });
    }, leaseOwner);
}

const processRollback = async ({ currentSlot, rollbackOffset = DEFAULT_ROLLBACK_OFFSET, suppressNotify = false, leaseOwner }: { currentSlot: number; rollbackOffset?: number; suppressNotify?: boolean; leaseOwner?: string }) => {
    const rbStartedAt = Date.now();
    const rbBreadcrumb = (step: string, extra = '') => Logger.log({
        message: `[rollback:breadcrumb] ${step} at +${Date.now() - rbStartedAt}ms${extra ? ` | ${extra}` : ''}`,
        category: LogCategory.INFO,
        event: 'scannerLambda.rollback.breadcrumb'
    });

    // ===== PHASE 1: Fetch canonical block metadata (cheap — hashes only, no tx data) =====
    rbBreadcrumb('start', `offset=${rollbackOffset} currentSlot=${currentSlot}`);
    const latestBlock = await getLatestChainTip();
    rbBreadcrumb('getLatestChainTip_done', `height=${latestBlock?.height ?? 'null'}`);
    if (!latestBlock?.height) {
        const { lastSlot = 0 } = handlesRepo.getMetrics();
        handlesRepo.setMetrics({
            lastSlot: Math.max(Number(lastSlot ?? 0), Number(currentSlot ?? 0)),
            tipBlockHash: ''
        });
        Logger.log({
            message: `Unable to fetch latest block while checking rollback. Keeping an unknown tip hash and advancing the observed tip slot lower bound.`,
            category: LogCategory.WARN,
            event: 'scannerLambda.latestBlockUnavailable'
        });
        return;
    }

    const blockHeight = latestBlock.height - rollbackOffset;
    rbBreadcrumb('fetchBlockMetadata_start', `fromHeight=${blockHeight}`);
    const blockList: BlockfrostBlock[] = await fetchPaginatedResults(`blocks/${blockHeight}/next`, Infinity, koiosAdmission());
    rbBreadcrumb('fetchBlockMetadata_done', `blocks=${blockList.length}`);
    const [firstBlock] = blockList;
    if (!firstBlock) return;
    if (NETWORK.toLowerCase() === 'preview' && leaseOwner) assertPreviewCanonicalWindow(blockList, latestBlock);

    const providerBlocks = blockList.filter((b) => b.slot <= currentSlot).sort((a, b) => a.slot - b.slot);
    if (!providerBlocks.length) return;

    // ===== PHASE 2: Find candidates for repair =====
    // A stored UTxO may be stale in two ways:
    //  (1) ORPHANED: its blockHash is not on the canonical chain (chain rollback happened)
    //  (2) DRIFTED:  its blockHash IS canonical, but the chain has since moved the handle
    //                to a newer UTxO that the scanner missed (missed-update bug)
    // We detect (1) here via hash-set comparison. (2) is detected in Phase 4 by comparing
    // each handle's stored tx_hash against its current on-chain tx_hash from asset_utxos.
    // Both types share the same repair path (Phase 5).
    const canonicalBlockHashes = new Set(blockList.map((b) => b.hash));

    const utxoIds = store.getValuesFromOrderedSet(IndexNames.UTXO_SLOT, 0, { start: firstBlock.slot }) as string[];
    const utxos = (store.pipeline(() => {
        utxoIds.forEach((utxoId) => handlesRepo.getUTxO(utxoId));
    }) as UTxOWithTxInfo[]).filter(Boolean);

    const orphanedUtxos = utxos.filter((u) => u.blockHash && !canonicalBlockHashes.has(u.blockHash));
    // Preview only: Handles a rolled-back block burned. They have no stored UTxO, so only the journal can name them.
    const journaledBurns = NETWORK.toLowerCase() === 'preview' && leaseOwner ? store.listHandleBurns(firstBlock.slot, currentSlot) : [];
    const forkBurns = journaledBurns.filter((burn) => !canonicalBlockHashes.has(burn.hash));
    rbBreadcrumb('orphan_check_done', `storedUtxos=${utxos.length} orphaned=${orphanedUtxos.length} forkBurns=${forkBurns.length}`);

    if (!utxos.length && !forkBurns.length) {
        const anchor = `${handlesRepo.getMetrics().currentBlockHash ?? ''}`;
        if (NETWORK.toLowerCase() === 'preview' && leaseOwner && anchor && !canonicalBlockHashes.has(anchor)) {
            throw new Error('Unproved Preview rewind: orphaned cursor with no retained repair evidence');
        }
        // No stored UTxOs in the window — nothing to verify. Update head and return.
        const recoveredHead = providerBlocks[providerBlocks.length - 1];
        handlesRepo.setMetrics({
            currentBlockHash: recoveredHead.hash,
            currentSlot: recoveredHead.slot,
            ...(latestBlock.hash ? { tipBlockHash: latestBlock.hash } : {}),
            ...(latestBlock.slot > 0 ? { lastSlot: latestBlock.slot } : {})
        });
        return;
    }

    // ===== PHASE 3: Compute drift candidates (delta only) =====
    // A handle's stored state can diverge from canonical in exactly two ways within the window:
    //   (a) ORPHANED — a stored UTxO's blockHash is no longer canonical.
    //   (b) MISSED-BLOCK — a canonical block in the window has no stored UTxO from us AND
    //                       contained a handle tx we never indexed.
    // We do NOT broaden to every handle with stored state in the window. On mainnet, that set was
    // ~2000 handles / ~1888 asset_utxos results and blew out the 12-min scanner hard deadline in
    // a tight loop, holding the ROLLBACK lock and stalling the region.
    const orphanedHandles = new Set<string>();
    for (const utxo of orphanedUtxos) {
        for (const assets of utxo.handles ?? []) {
            assets[1].forEach((assetName) => {
                orphanedHandles.add(getHandleNameFromAssetName(assetName).name);
            });
        }
    }

    if (NETWORK.toLowerCase() === 'preview' && leaseOwner && (orphanedUtxos.length || forkBurns.length)) {
        const indexed = store.getScannedBlockHashesInRange(firstBlock.slot, currentSlot);
        const earliestOrphan = Math.min(orphanedUtxos.reduce((slot, utxo) => Math.min(slot, utxo.slot), currentSlot), ...forkBurns.map((burn) => burn.slot));
        const head = providerBlocks.findLast(block => block.slot < earliestOrphan && indexed.has(block.hash));
        if (!head) throw new Error('Unproved Preview rewind: no indexed canonical predecessor');
        if (providerBlocks.some(block => block.slot > head.slot && indexed.has(block.hash)) || utxos.some(utxo => utxo.slot > head.slot && canonicalBlockHashes.has(utxo.blockHash))) {
            throw new Error('Unproved Preview rewind: canonical data has already been applied beyond the predecessor');
        }
        const burnedHandles = new Set(forkBurns.map((burn) => burn.name));
        const staleBurns = journaledBurns.filter((burn) => burn.slot > head.slot || !canonicalBlockHashes.has(burn.hash)).map((burn) => burn.raw);
        await applyPreviewRewind({ orphanedUtxos, orphanedHandles, burnedHandles, staleBurns, head, tip: latestBlock, blocks: blockList, leaseOwner });
        return;
    }

    // "Blocks we have" is the authoritative scanned-blocks ledger — a record of every block the
    // scan loop fully processed, including the majority that carry zero handle txs. Deriving this
    // from stored UTxOs would falsely flag every handle-free canonical block as "missed" and
    // trigger thousands of unnecessary tx_info fetches per check.
    const scannedInWindow = store.getScannedBlockHashesInRange(firstBlock.slot, currentSlot);
    const unseenCanonicalBlocks = providerBlocks.filter((b) => !scannedInWindow.has(b.hash));
    rbBreadcrumb('unseen_blocks_scan', `canonical=${providerBlocks.length} scanned=${scannedInWindow.size} unseen=${unseenCanonicalBlocks.length}`);

    // If our currentBlockHash itself is off-canonical, the chain rolled back through a block we
    // were anchored to. The Phase 2 stored-UTxO orphan check can't see this when the orphaned
    // anchor block carried no handle txs (no stored UTxOs reference it). Skip the missed-handles
    // probe in that case — it can fan out to hundreds of tx_info fetches on a deep gap and burn
    // the Lambda deadline. Forward-scan from the snapped canonical predecessor will naturally
    // re-apply any handle activity in the window.
    const anchorBlockHash = `${handlesRepo.getMetrics().currentBlockHash ?? ''}`;
    const anchorOrphaned = anchorBlockHash !== '' && !canonicalBlockHashes.has(anchorBlockHash);
    if (anchorOrphaned) {
        rbBreadcrumb('anchor_orphaned', `anchor=${anchorBlockHash} skipMissedHandlesProbe=true`);
    }

    const missedBlockHandles = new Set<string>();
    if (!anchorOrphaned && unseenCanonicalBlocks.length) {
        const missedRows = await getBatchedTxHashesWithFallback(unseenCanonicalBlocks.map((b) => b.hash));
        const missedTxHashes = [...new Set(missedRows.map((r) => r.tx_hash))];
        if (missedTxHashes.length) {
            const missedTxInfo = await getBatchedTxInfoWithFallback(missedTxHashes);
            const collectFromAssets = (assets: { policy_id: string; asset_name: string }[] | undefined) => {
                for (const asset of assets ?? []) {
                    if (HANDLE_POLICIES.contains(NETWORK as Network, asset.policy_id)) {
                        missedBlockHandles.add(getHandleNameFromAssetName(asset.asset_name).name);
                    }
                }
            };
            for (const tx of missedTxInfo) {
                collectFromAssets(tx.assets_minted);
                for (const output of tx.outputs ?? []) {
                    collectFromAssets(output.asset_list);
                }
            }
            rbBreadcrumb('missed_block_handles_done', `txs=${missedTxHashes.length} handles=${missedBlockHandles.size}`);
        }
    }

    const candidateHandles = new Set<string>([...orphanedHandles, ...missedBlockHandles]);

    if (!candidateHandles.size) {
        if (NETWORK.toLowerCase() === 'preview' && leaseOwner && anchorOrphaned) {
            throw new Error('Unproved Preview rewind: orphaned cursor with no retained repair evidence');
        }
        // No orphans, no missed-block activity — stored state matches canonical chain.
        const recoveredHead = providerBlocks[providerBlocks.length - 1];
        handlesRepo.setMetrics({
            currentBlockHash: recoveredHead.hash,
            currentSlot: recoveredHead.slot,
            ...(latestBlock.hash ? { tipBlockHash: latestBlock.hash } : {}),
            ...(latestBlock.slot > 0 ? { lastSlot: latestBlock.slot } : {})
        });
        return;
    }

    const candidateHandleList = [...candidateHandles];
    const storedHandles = store
        .pipeline(() => {
            candidateHandleList.forEach((handleName) => handlesRepo.getHandle(handleName));
        })
        .filter(Boolean) as StoredHandle[];

    rbBreadcrumb('candidates_gathered', `orphaned=${orphanedHandles.size} missedBlock=${missedBlockHandles.size} candidates=${candidateHandles.size} stored=${storedHandles.length}`);

    // ===== PHASE 4: Query canonical state for all handles in the window =====
    // Build batched asset_utxos queries for all handles (LBL_222/100/001 for CIP67, raw hex for legacy)
    const batchedHandles: [string, string][][] = [];
    let assetNames: [string, string][] = [];
    for (const storedHandle of storedHandles) {
        const { isCip67 } = getHandleNameFromAssetName(storedHandle.hex);
        assetNames.push([storedHandle.policy, storedHandle.hex]);
        if (isCip67) {
            const hexWithoutLabel = storedHandle.hex.slice(8);
            assetNames.push([storedHandle.policy, `${AssetNameLabel.LBL_100}${hexWithoutLabel}`]);
            assetNames.push([storedHandle.policy, `${AssetNameLabel.LBL_001}${hexWithoutLabel}`]);
        }
        if (JSON.stringify({ _asset_list: assetNames, _extended: true }).length >= 4700) {
            batchedHandles.push(assetNames);
            assetNames = [];
        }
    }
    if (assetNames.length) batchedHandles.push(assetNames);

    // Fetch asset_utxos — returns current on-chain UTxO location for each handle asset
    const handleTxHashes: string[] = [];
    const canonicalTxByHandle = new Map<string, string>();
    rbBreadcrumb('fetchAssetUtxos_start', `batchCount=${batchedHandles.length} handleCount=${storedHandles.length}`);
    let assetFailure: { error: unknown } | undefined;
    const assetAdmission = koiosAdmission(KOIOS_ASSET_UTXOS_MIN_INTERVAL_MS);
    const checkAssetBudget = assetAdmission.beforeStart;
    assetAdmission.beforeStart = (earliestStartAt) => {
        if (assetFailure) throw assetFailure.error;
        checkAssetBudget(earliestStartAt);
    };
    // Observe each rejection immediately (no shared-helper start-delay gap),
    // stop queued admissions and drain active reads before outer lease cleanup.
    await asyncForEach(batchedHandles, async (batch) => {
        try {
            const koiosUtxos = await fetchAssetUtxoBatchWithRetry(batch, 0, assetAdmission);
            if (koiosUtxos !== null) {
                for (const utxo of koiosUtxos) {
                    handleTxHashes.push(utxo.tx_hash);
                    // Extract handle → canonical tx mapping for drift detection
                    for (const asset of utxo.asset_list ?? []) {
                        if (HANDLE_POLICIES.contains(NETWORK as Network, asset.policy_id)) {
                            const { name } = getHandleNameFromAssetName(asset.asset_name);
                            canonicalTxByHandle.set(name, utxo.tx_hash);
                        }
                    }
                }
            }
        } catch (error) {
            assetFailure ??= { error };
        }
    });
    if (assetFailure) throw assetFailure.error;
    rbBreadcrumb('fetchAssetUtxos_done', `handleTxHashes=${handleTxHashes.length}`);

    // ===== PHASE 4b: Identify handles needing repair (orphaned OR drifted) =====
    // orphanedHandles was computed in Phase 3 alongside the missed-block candidate set.
    const driftedHandles = new Set<string>();
    for (const storedHandle of storedHandles) {
        const storedTx = storedHandle.utxo?.split('#')[0];
        const canonicalTx = canonicalTxByHandle.get(storedHandle.name);
        if (canonicalTx && storedTx && storedTx !== canonicalTx) {
            driftedHandles.add(storedHandle.name);
        }
    }
    const handlesToRepair = new Set<string>([...orphanedHandles, ...driftedHandles]);
    rbBreadcrumb('drift_check_done', `orphanedHandles=${orphanedHandles.size} driftedHandles=${driftedHandles.size} toRepair=${handlesToRepair.size}`);

    if (!handlesToRepair.size) {
        // No repairs needed — stored state matches canonical chain.
        const recoveredHead = providerBlocks[providerBlocks.length - 1];
        handlesRepo.setMetrics({
            currentBlockHash: recoveredHead.hash,
            currentSlot: recoveredHead.slot,
            ...(latestBlock.hash ? { tipBlockHash: latestBlock.hash } : {}),
            ...(latestBlock.slot > 0 ? { lastSlot: latestBlock.slot } : {})
        });
        return;
    }

    // ===== PHASE 5: Fetch canonical UTxO data for handles needing repair =====
    rbBreadcrumb('fetchCanonicalUtxos_start');
    const canonicalHandleUTxOs = await getBatchedUTxOsWithFallback([...new Set(handleTxHashes)]);
    rbBreadcrumb('fetchCanonicalUtxos_done', `count=${canonicalHandleUTxOs.length}`);
    const repairCanonicalUTxOs = canonicalHandleUTxOs
        .map((utxo) => filterUTxOToHandleNames(utxo, handlesToRepair))
        .filter((utxo): utxo is UTxOWithTxInfo => !!utxo);

    // ===== PHASE 6: Repair =====
    const affectedStoredHandles = storedHandles.filter((h) => handlesToRepair.has(h.name));
    const repairHandleNames = [...handlesToRepair];

    // Identify stale UTxOs to remove: orphans + drift-source stored UTxOs for affected handles
    const staleUtxoIds = new Set<string>(orphanedUtxos.map((u) => u.id));
    for (const h of affectedStoredHandles) {
        if (driftedHandles.has(h.name) && h.utxo) staleUtxoIds.add(h.utxo);
    }

    const firstStaleHeight = orphanedUtxos.length
        ? Math.min(...orphanedUtxos.map((u) => u.blockNum))
        : latestBlock.height;
    const distanceFromTip = latestBlock.height - firstStaleHeight;
    Logger.log({
        message: `Rollback repair: orphaned=${orphanedHandles.size} drifted=${driftedHandles.size} (${distanceFromTip} blocks from tip)`,
        category: suppressNotify || distanceFromTip <= 20 ? LogCategory.WARN : LogCategory.NOTIFY,
        event: 'scannerLambda.rollbackDetected'
    });

    // Remove mint data created in the orphaned range (only applies if we have orphans —
    // drift is a pure transfer miss and doesn't involve rolled-back mints).
    if (orphanedUtxos.length) {
        const rollbackStartSlot = Math.min(...orphanedUtxos.map((u) => u.slot));
        const handlesMintingData = store.pipeline(() => {
            repairHandleNames.forEach((handleName) => handlesRepo.getHandleMintingData(handleName));
        }) as Set<string>[];
        store.pipeline(() => {
            repairHandleNames.forEach((handleName, index) => {
                const mintingDataSet = handlesMintingData[index];
                if (mintingDataSet) {
                    mintingDataSet.forEach((md) => {
                        const mintingData = JSON.parse(md) as MintingData;
                        if (mintingData.created_slot >= rollbackStartSlot) {
                            store.removeValueFromIndexedSet(IndexNames.MINT, handleName, md);
                        }
                    });
                }
            });
        });
    }

    // Update holders
    const stakeAddresses = affectedStoredHandles.map((h) => buildHolderInfo(h.resolved_addresses.ada).address);
    const holderHandles = store.pipeline(() => {
        stakeAddresses.forEach((address) => store.getValuesFromIndexedSet(IndexNames.HOLDER, address));
    }) as Set<string>[];
    const holdersMap = new Map<string, Set<string>>();
    stakeAddresses.forEach((address, index) => {
        holdersMap.set(address, holderHandles[index]);
    });
    store.pipeline(() => {
        affectedStoredHandles.forEach((handle) => handlesRepo.updateHolder(handle, holdersMap));
    });

    // Remove stale UTxOs (orphaned + drift-source)
    if (staleUtxoIds.size) handlesRepo.removeUTxOs([...staleUtxoIds]);

    // Add canonical UTxOs and minting data
    handlesRepo.addUTxOsWithMintData(repairCanonicalUTxOs);
    handlesRepo.addMintDataFromUTxOs(repairCanonicalUTxOs);

    // Rebuild indexes for affected handles
    const storedHandlesMap = new Map<string, StoredHandle>(affectedStoredHandles.map((h) => [h.name, h]));
    const retrievedMintingData = store.pipeline(() => {
        repairHandleNames.forEach((handleName) => handlesRepo.getHandleMintingData(handleName));
    }) as Set<string>[];
    const mintValueIndex: Map<string, MintingData[]> = new Map();
    retrievedMintingData.forEach((md, i) => {
        mintValueIndex.set(repairHandleNames[i], Array.from(md).map((md) => JSON.parse(md)));
    });
    store.pipeline(() => {
        for (const utxo of repairCanonicalUTxOs) {
            // Rollback repair deliberately replaces a known-stale utxo pointer with the canonical
            // one, so the ordinary double-mint detection would fire on every repair — falsely
            // bumping `handle.amount` and eventually breaking the burn threshold in removeHandle().
            handlesRepo.updateHandleIndexes(utxo, mintValueIndex, storedHandlesMap, undefined, { suppressDoubleMintDetection: true });
        }
    });

    rbBreadcrumb('repair_done', `removedUtxos=${staleUtxoIds.size} addedUtxos=${repairCanonicalUTxOs.length} repairedHandles=${handlesToRepair.size}`);

    // ===== PHASE 6: Update head to last canonical block at or before currentSlot =====
    const recoveredHead = providerBlocks[providerBlocks.length - 1];
    handlesRepo.setMetrics({
        currentBlockHash: recoveredHead.hash,
        currentSlot: recoveredHead.slot,
        ...(latestBlock.hash ? { tipBlockHash: latestBlock.hash } : {}),
        ...(latestBlock.slot > 0 ? { lastSlot: latestBlock.slot } : {})
    });
};

const checkRollback = async ({ leaseOwner }: { leaseOwner?: string } = {}) => {
    const { currentSlot = 0 } = handlesRepo.getMetrics();
    try {
        publishScannerState(leaseOwner, () => handlesRepo.setMetrics({ lockLambdas: LockedLambdaReason.ROLLBACK, lockLambdasTimestamp: Date.now() }));
        // Block metadata fetch covers the full 2160-block window (cheap — hashes only).
        // Only orphaned Handle UTxOs trigger expensive provider calls (targeted).
        await processRollback({ currentSlot, leaseOwner });
        if (previewLease(leaseOwner) && isMptRebuildPending()) await rebuildPendingMpt(leaseOwner);
    } catch (error: any) {
        if (isRequestDeadlineError(error)) {
            Logger.log({
                message: `${error.message}. Rollback incomplete — next invocation will retry.`,
                category: LogCategory.INFO,
                event: 'scannerLambda.deadlineReached'
            });
            return;
        }
        if (isRetriableKoiosError(error)) {
            Logger.log({
                message: `Retriable rollback reconciliation failure (will retry next invocation): ${error?.message ?? error}`,
                category: LogCategory.INFO,
                event: 'scannerLambda.rollbackRetriable'
            });
            return;
        }
        throw error;
    } finally {
        if (ownsScannerState(leaseOwner)) publishScannerState(leaseOwner, () => handlesRepo.setMetrics({ lockLambdas: LockedLambdaReason.UNLOCKED }));
    }
};

const processReindex = async () => {
    setRecoveryFlag(RECOVERY_REASON_REINDEX);
    // Pause the lambdas (cron lock in redis)
    handlesRepo.setMetrics({ lockLambdas: LockedLambdaReason.REINDEX, lockLambdasTimestamp: Date.now() });

    Logger.log({ message: `Repopulating indexes from UTxOs to schema version ${store.getIndexSchemaVersion()}`, category: LogCategory.INFO, event: 'getStartingPoint.repopulateIndexesFromUTxOs' });
    try {
        // This function already chunks at a rate of about 20K every 10 seconds. 300K handles should take about 5 minutes
        store.repopulateIndexesFromUTxOs(getUTxOIndexHandlers());
        await buildAndStoreMptRootHash(store);
        handlesRepo.setMetrics({ indexSchemaVersion: store.getIndexSchemaVersion() });
        clearRecoveryFlag();
    } finally {
        handlesRepo.setMetrics({ lockLambdas: LockedLambdaReason.UNLOCKED });
    }
};

// processRollbackRecovery removed — rollbacks are handled inline in processRollback().
// A failed inline repair retries on the next invocation via the normal scan path.
// Full S3 reimports are only for schema version changes or manual resets, never for rollbacks.

// Snapshot reimport peaks around 7GB working set on mainnet. Below 8GB the
// process Runtime.OutOfMemory's mid-import — Lambda kills it silently, partial
// state remains in Valkey, the next invocation overwrites partial state with
// partial state, and the scanner eventually settles at a corrupt-but-stable
// handle_count short of chain truth (incident 2026-05-15: east landed at
// 237,645 vs west's 265,649). Refuse to start the import in that environment
// so the operator gets a loud signal instead of silent corruption. See
// docs/spec/scanner-recovery-runbook.md.
const SNAPSHOT_REIMPORT_MIN_MEMORY_MB = 8192;

// REIMPORT (snapshot -> UTxO/minting base) and REINDEX (UTxOs -> Handles index) peak around 7GB and
// exceed the self-host fnserver's HARD per-function caps (8192MB / 300s, not configurable). On the
// box they are DEFERRED out of the scheduled scanner and run OUT OF BAND via runSideload() in a
// one-off, memory/time-unconstrained container. KORA_SCANNER_DEFER_IMPORTS=true (set on every box
// scanner) turns the deferral on; it is unset on AWS, where the scanner keeps doing them in-process
// exactly as before. SCAN (tip) is never deferred. See aws-exit/scanner_sideload.sh + the deploy
// auto-detect and the GHA manual trigger that both flow into runSideload.
const deferHeavyImports = () => process.env.KORA_SCANNER_DEFER_IMPORTS?.toLowerCase() === 'true';

// `force` is an operator-requested sideload reimport: replace a healthy base from the verified snapshot
// (e.g. recovery from a cursor no provider retains). Without it a healthy cursor is left alone.
const ensureUTxOsReady = async (force = false) => {
    const { currentBlockHash, currentSlot, utxoSchemaVersion = 0 } = handlesRepo.getMetrics();
    const currentUTxOSchemaVersion = Number(store.getUTxOSchemaVersion());
    if (!force && currentUTxOSchemaVersion <= Number(utxoSchemaVersion) && currentBlockHash && currentSlot) return;

    // AWS Lambda exposes its memory limit (MB) at runtime via this env var.
    // Missing/non-numeric → not running in Lambda (local dev, tests) → skip.
    const lambdaMemoryMb = Number(process.env.AWS_LAMBDA_FUNCTION_MEMORY_SIZE);
    if (Number.isFinite(lambdaMemoryMb) && lambdaMemoryMb > 0 && lambdaMemoryMb < SNAPSHOT_REIMPORT_MIN_MEMORY_MB) {
        Logger.log({
            message: `Snapshot reimport refused: scanner Lambda memory is ${lambdaMemoryMb}MB, need >= ${SNAPSHOT_REIMPORT_MIN_MEMORY_MB}MB. Bump memory + republish + update alias before reimport will proceed (see docs/spec/scanner-recovery-runbook.md). Holding state at currentBlockHash=${currentBlockHash ?? ''} currentSlot=${currentSlot ?? ''}.`,
            category: LogCategory.NOTIFY,
            event: 'scannerLambda.repopulateBlocked.lowMemory'
        });
        return;
    }

    handlesRepo.setMetrics({ lockLambdas: LockedLambdaReason.UTXO_IMPORT, lockLambdasTimestamp: Date.now() });
    Logger.log({
        message: `UTxOs are repopulating. currentBlockHash=${currentBlockHash ?? ''} currentSlot=${currentSlot ?? ''} storedUTxOSchemaVersion=${utxoSchemaVersion} targetUTxOSchemaVersion=${currentUTxOSchemaVersion} lambdaMemoryMb=${lambdaMemoryMb || 'unknown'}`,
        category: LogCategory.WARN,
        event: 'scannerLambda.repopulateUTxOs'
    });
    try {
        await handlesRepo.getStartingPoint(getUTxOIndexHandlers(), force);
    } finally {
        handlesRepo.setMetrics({ lockLambdas: LockedLambdaReason.UNLOCKED });
    }
}

const clearStaleLockIfNeeded = (metrics: ReturnType<HandlesRepository['getMetrics']>) => {
    if (!metrics.lockLambdas || !isLockStale(metrics.lockLambdas, metrics.lockLambdasTimestamp)) return false;

    if (metrics.lockLambdas === LockedLambdaReason.SCANNING) {
        Logger.log({ message: `Scanner lambda has been locked for scanning for over 10 minutes, something is wrong!`, category: LogCategory.NOTIFY, event: 'scannerLambda.lockedTooLong' });
    }

    if (metrics.lockLambdas === LockedLambdaReason.ROLLBACK) {
        Logger.log({ message: `Scanner lambda has been locked for rollback for over 10 minutes, something is wrong!`, category: LogCategory.NOTIFY, event: 'scannerLambda.rollbackLockedTooLong' });
    }

    if (metrics.lockLambdas === LockedLambdaReason.REINDEX) {
        Logger.log({ message: `Scanner lambda has been locked for reindexing for over 10 minutes, something is wrong!`, category: LogCategory.NOTIFY, event: 'scannerLambda.reindexLockedTooLong' });
        setRecoveryFlag(RECOVERY_REASON_REINDEX);
    }

    if (metrics.lockLambdas === LOCK_REASON_SNAPSHOT) {
        Logger.log({ message: `Scanner lambda has been locked for snapshotting for over 10 minutes, something is wrong!`, category: LogCategory.NOTIFY, event: 'scannerLambda.snapshotLockedTooLong' });
    }

    handlesRepo.setMetrics({ lockLambdas: LockedLambdaReason.UNLOCKED });
    return true;
};

const applyScannerBlockEffects = (
    block: { id: string; slot: number },
    blockTxList: KoiosTxInfo[],
    store: ScannerStore,
    handlesRepo: HandlesRepository,
    datumInfoByHash: Map<string, string>
) => {
    assertBlockDependenciesOrdered(blockTxList);
    const builtUTxOs = buildUTxOsFromKoiosTxs(blockTxList, datumInfoByHash);
    const handleNames = builtUTxOs.flatMap((u) => u.handles?.flatMap((h) => h[1].map((assetName) => getHandleNameFromAssetName(assetName).name)) ?? []) ?? [];
    Logger.local(`Processing block ${block.id} at slot ${block.slot} with ${builtUTxOs.length} UTxOs containing ${handleNames.join(', ')} handles from ${blockTxList.length} transactions`);

    const mainBurnNames = new Set<string>();
    const labelBurns = new Map<string, Set<string>>();
    blockTxList.flatMap((tx) => tx.assets_minted ?? [])
        .filter((asset) => BigInt(asset.quantity) < 0n && HANDLE_POLICIES.contains(NETWORK as Network, asset.policy_id))
        .forEach((asset) => {
            const { name, assetLabel, isCip67 } = getHandleNameFromAssetName(asset.asset_name);
            if (isRegistryLabel(assetLabel)) {
                const labels = labelBurns.get(name) ?? new Set<string>();
                labels.add(`${assetLabel}`.toLowerCase());
                labelBurns.set(name, labels);
            } else if (!isCip67 || asset.asset_name.startsWith(AssetNameLabel.LBL_222) || asset.asset_name.startsWith(AssetNameLabel.LBL_000)) {
                mainBurnNames.add(name);
            }
        });

    const burnHandles = readBurnHandles(store, mainBurnNames);

    store.pipeline(() => {
        burnHandles.forEach((burned) => {
            // A full removal leaves no UTxO or Handle behind. Journal it so a later Preview rewind of this block
            // can find the Handle and prove from the canonical chain whether it still exists.
            if (NETWORK.toLowerCase() === 'preview' && burned.amount <= 1) store.recordHandleBurn(block.slot, block.id, burned.name);
            handlesRepo.removeHandle(burned);
        });
    });

    if (labelBurns.size) {
        store.pipeline(() => {
            labelBurns.forEach((labels, name) => {
                labels.forEach((label) => handlesRepo.removeHandleLabel(name, label));
            });
        });
    }

    // A block's handle state is its NET effect: an output created and spent inside this block never
    // survives it. Index handles only from surviving outputs — otherwise a handle moved by tx A and burned
    // by tx B in the same block (chained migrate-then-burn, prep + burn) is re-created from A's
    // already-spent output after its burn was applied above. Mint data still comes from EVERY output, so
    // a handle minted and moved within one block keeps its mint metadata.
    const spentUtxoIds = blockTxList.flatMap((tx) => tx.inputs).map((input) => `${input.tx_hash}#${input.tx_index}`);
    const spentInBlock = new Set(spentUtxoIds);
    const mintingData = handlesRepo.addMintDataFromUTxOs(builtUTxOs);
    handlesRepo.addUTxOsWithMintDataAndUpdateIndexes(builtUTxOs.filter((utxo) => !spentInBlock.has(utxo.id)), mintingData);
    if (spentUtxoIds.length) handlesRepo.removeUTxOs(spentUtxoIds);
};

// This staging-only entry point is deliberately not connected to the live scan path:
// source admission and the publication lifecycle must both be established first.
const stageOrderedScannerBlockEffects = (
    block: { id: string; slot: number },
    blockTxList: KoiosTxInfo[],
    projection: BlockProjection,
    datumInfoByHash = new Map<string, string>()
): void => {
    try {
        assertBlockDependenciesOrdered(blockTxList);
        if (hasDuplicateSuccessfulInputs(blockTxList)) throw new Error('Observed duplicate successful input in staged block');
        assertObservedInputReferences(blockTxList);
        if (hasUnresolvedPreviewHandleDatum(NETWORK, blockTxList, datumInfoByHash)) throw new Error('unresolved Preview Handle datum in staged block');
        if (hasMismatchedPreviewHandleDatum(NETWORK, blockTxList, datumInfoByHash)) throw new Error('Preview Handle datum mismatch in staged block');
        const repository = new HandlesRepository(projection);
        for (const transaction of blockTxList) {
            applyScannerBlockEffects(block, [transaction], projection, repository, datumInfoByHash);
        }
    } catch (error) {
        try {
            projection.discard();
        } catch (cleanupError) {
            throw new AggregateError([error, cleanupError], 'Scanner staging failed and draft cleanup was not confirmed');
        }
        throw error;
    }
};

// The caller must first admit a complete parent-linked block from its source.
// This is not connected to the legacy scan loop until that admission and rewind coverage exist.
const publishStagedScannerBlock = async (
    projection: BlockProjection,
    live: ScannerStore,
    owner: string,
    block: { hash: string; slot: number; previousHash: string },
    tip: { hash: string; slot: number }
): Promise<void> => {
    let ticket: ReturnType<BlockProjection['publicationTicket']>;
    try {
        ticket = projection.publicationTicket(block);
        if (!/^[a-f0-9]{64}$/.test(tip.hash) || !Number.isSafeInteger(tip.slot) || tip.slot < block.slot) throw new Error('Invalid scanner publication tip');
        await projection.computeRoot();
    } catch (error) {
        try {
            projection.discard();
        } catch (cleanupError) {
            throw new AggregateError([error, cleanupError], 'Scanner publication preparation failed and draft cleanup was not confirmed');
        }
        throw error;
    }
    try {
        projection.publish(block, tip);
    } catch (error) {
        if (!projection.hasUnresolvedPublication) {
            try {
                projection.discard();
            } catch (cleanupError) {
                throw new AggregateError([error, cleanupError], 'Scanner publication failed before dispatch and draft cleanup was not confirmed');
            }
        }
        throw error;
    }
    // Acknowledgement atomically cleans the private draft and removes the ticket
    // after proving publication under the lease, including on a later invocation.
    if (acknowledgeBlockPublication(live, ticket, owner) !== 'published') {
        throw new Error('Block publication acknowledgement is unresolved');
    }
    projection.discard();
};

const processScannerBlock = (
    block: { id: string; slot: number },
    blockTxList: KoiosTxInfo[],
    tip: { hash: string; slot: number },
    datumInfoByHash = new Map<string, string>()
) => {
    applyScannerBlockEffects(block, blockTxList, store, handlesRepo, datumInfoByHash);
    handlesRepo.setMetrics({
        currentSlot: block.slot,
        currentBlockHash: block.id,
        tipBlockHash: tip.hash,
        lastSlot: tip.slot
    });
    store.recordScannedBlock(block.slot, block.id);
};

// Blockfrost answers 404 for a block hash that is not on the canonical chain.
const isCanonicalBlockHash = async (hash: string): Promise<boolean | undefined> => {
    const response = await blockfrostApiCall(`blocks/${hash}`, koiosAdmission());
    if (response.status === 404) return false;
    return response.ok ? true : undefined;
};

// Mean Cardano block interval (active slot coefficient 0.05) — used only to size a rollback window.
const AVERAGE_SLOTS_PER_BLOCK = 20;

const scanWithDemeter = async (metrics: ReturnType<HandlesRepository['getMetrics']>, scanBreadcrumb: (step: string, extra?: string) => void) => {
    const start = {
        slot: Number(metrics.currentSlot ?? 0),
        hash: `${metrics.currentBlockHash ?? ''}`
    };
    if (!start.slot || !start.hash) {
        throw new Error('Demeter scan requires a verified snapshot cursor with currentSlot and currentBlockHash');
    }
    const policies = Object.keys(HANDLE_POLICIES[NETWORK.toLowerCase() as Network] ?? {});
    checkDeadline('demeter_watch');
    const timeoutMs = Math.max(1_000, scannerDeadline - Date.now() - 5_000);
    scanBreadcrumb('demeterWatch_start', `from=${start.slot} policies=${policies.length}`);
    let tip: Awaited<ReturnType<typeof scanDemeterBlocks>>;
    try {
        tip = await scanDemeterBlocks(start, policies, timeoutMs, async (demeterBlock, targetTip) => {
            checkDeadline(`demeter block ${demeterBlock.ref.height}`);
            processScannerBlock(
                { id: demeterBlock.ref.hash, slot: demeterBlock.ref.slot },
                demeterBlock.transactions,
                { hash: targetTip.hash, slot: targetTip.slot }
            );
        });
    } catch (error) {
        if (isRequestDeadlineError(error) || error instanceof DemeterSourceProofError) throw error;
        // A resume point on an orphaned fork makes Demeter cancel WatchTx instead of emitting `undo`,
        // so without this the scanner retries the same dead cursor forever (preprod stalled
        // 2026-09-21 -> 09-24 while /health said "current"). Route it into canonical rollback.
        if (!(error instanceof DemeterDeadlineError) && !(error instanceof DemeterRollbackError) && (await isCanonicalBlockHash(start.hash)) === false) {
            throw new DemeterRollbackError({ slot: start.slot, hash: start.hash, height: 0 });
        }
        throw error;
    }
    scanBreadcrumb('demeterWatch_done', `tip=${tip.slot}`);
    store.trimScannedBlocksToRecent(3000);
};

// Returns the first place `blocks` fails to extend the cursor in chain and slot order.
const findForwardChainBreak = (cursorHash: string, cursorSlot: number, blocks: { hash: string; slot: number; previous_block?: string }[]): string | undefined => {
    let expectedParent = cursorHash;
    let previousSlot = cursorSlot;
    const seen = new Set([cursorHash]);
    if (!cursorHash || !Number.isSafeInteger(cursorSlot) || cursorSlot <= 0) return 'invalid stored cursor';
    for (const block of blocks) {
        if (block.previous_block !== expectedParent) {
            return `block ${block.hash} (slot ${block.slot}) reports parent ${block.previous_block ?? 'none'}, expected ${expectedParent}`;
        }
        if (!block.hash || seen.has(block.hash) || !Number.isSafeInteger(block.slot) || block.slot <= previousSlot) {
            return `block ${block.hash} has a repeated identity or invalid slot ${block.slot}`;
        }
        seen.add(block.hash);
        expectedParent = block.hash;
        previousSlot = block.slot;
    }
    return undefined;
};

const scan = async (leaseOwner?: string, onFinalizationFence?: (owner: string) => void) => {
    Logger.local(`Running scan...`);
    const metrics = handlesRepo.getMetrics();
    const scanStartedAt = Date.now();
    const scanBreadcrumb = (step: string, extra = '') => Logger.log({
        message: `[scan:breadcrumb] ${step} at +${Date.now() - scanStartedAt}ms${extra ? ` | ${extra}` : ''}`,
        category: LogCategory.INFO,
        event: 'scannerLambda.scan.breadcrumb'
    });
    const existingLastSlot = Number(metrics.lastSlot ?? 0);
    const startingCurrentSlot = Number(metrics.currentSlot ?? 0);
    // Is scanning fast enough to do this without MAX_TIP_SLOTS? Or a much higher one?
    handlesRepo.setMetrics({ lockLambdas: LockedLambdaReason.SCANNING, lockLambdasTimestamp: Date.now() });
    let fatalScanError: unknown;
    try {
        if (isDemeterScannerEnabled()) {
            const tip = await getLatestChainTip();
            // An unknown tip is not "near tip": sizing the gap as 0 would resume WatchTx from a possibly
            // days-old intersect, which the provider answers with silent cancels. Hold; the cursor stays put.
            if (!tip?.slot) {
                Logger.log({
                    message: 'Chain tip unavailable; holding the Demeter scan without moving the cursor.',
                    category: LogCategory.WARN,
                    event: 'scannerLambda.demeterTipUnavailable'
                });
                return false;
            }
            const gap = tip.slot - startingCurrentSlot;
            if (gap <= DEMETER_MAX_RESUME_SLOTS) {
                await scanWithDemeter(metrics, scanBreadcrumb);
                return;
            }
            // An orphaned cursor needs the deep-gap rollback, not a forward block scan.
            if ((await isCanonicalBlockHash(`${metrics.currentBlockHash ?? ''}`)) === false) {
                throw new DemeterRollbackError({ slot: startingCurrentSlot, hash: `${metrics.currentBlockHash ?? ''}`, height: 0 });
            }
            scanBreadcrumb('demeter_catchup_via_blocks', `gap=${gap} slots > ${DEMETER_MAX_RESUME_SLOTS}`);
        }

        scanBreadcrumb('fetchPaginatedResults_start', `from=${metrics.currentBlockHash}`);
        let bResp: { hash: string; slot: number; confirmations: number; tx_count?: number; previous_block?: string }[] = await fetchPaginatedResults(
            `blocks/${metrics.currentBlockHash}/next`,
            SCANNER_MAX_BLOCKS_PER_INVOCATION + 1,
            koiosAdmission()
        );
        scanBreadcrumb('fetchPaginatedResults_done', `blocks=${bResp.length}`);
        bResp.sort((a, b) => b.confirmations - a.confirmations);
        if (bResp.length > SCANNER_MAX_BLOCKS_PER_INVOCATION) {
            Logger.local({
                message: `Large scanner backlog detected (${bResp.length} blocks). Processing first ${SCANNER_MAX_BLOCKS_PER_INVOCATION} blocks this invocation.`,
                category: LogCategory.INFO,
                event: 'scannerLambda.chunkedBacklog'
            });
            bResp = bResp.slice(0, SCANNER_MAX_BLOCKS_PER_INVOCATION);
        }
        // The cursor only ever advances over complete, directly linked blocks. A successor list with a missing
        // block, a first block that does not extend the cursor, or no parent link would let the cursor skip
        // a block and its transactions for good. Refuse the whole list before anything is fetched or applied.
        if (isDemeterScannerEnabled()) {
            const chainBreak = findForwardChainBreak(`${metrics.currentBlockHash ?? ''}`, startingCurrentSlot, bResp);
            if (chainBreak) {
                Logger.log({
                    message: `Provider successor list is not a contiguous chain from the stored cursor; holding without applying any block: ${chainBreak}`,
                    category: LogCategory.WARN,
                    event: 'scannerLambda.demeterSuccessorGap'
                });
                return false;
            }
        }
        if (!bResp.length) {
            const currentSlot = Number(metrics.currentSlot ?? 0);
            scanBreadcrumb('getLatestChainTip_start', 'no forward blocks');
            const latestBlock = await getLatestChainTip();
            scanBreadcrumb('getLatestChainTip_done', `tip=${latestBlock?.slot ?? 'null'}`);
            if (!latestBlock?.slot) {
                handlesRepo.setMetrics({
                    lastSlot: Math.max(existingLastSlot, currentSlot),
                    tipBlockHash: ''
                });
                Logger.log({
                    message: 'Unable to fetch latest block while checking scanner head. Keeping an unknown tip hash and advancing the observed tip slot lower bound.',
                    category: LogCategory.WARN,
                    event: 'scannerLambda.latestBlockUnavailable'
                });
                return;
            }
            const latestSlot = latestBlock.slot;
            handlesRepo.setMetrics({
                lastSlot: latestSlot,
                tipBlockHash: `${latestBlock?.hash ?? ''}`
            });

            if (latestSlot > currentSlot && metrics.currentBlockHash && currentSlot > 0) {
                scanBreadcrumb('staleHead_rollback_start', `latestSlot=${latestSlot} currentSlot=${currentSlot} gap=${latestSlot - currentSlot}`);
                // Stale-head recovery: currentBlockHash is no longer on the canonical chain and
                // forward scan returned nothing. We need a deeper sweep than the periodic check's
                // default, because the canonical predecessor could be further back. 2160 is the
                // Cardano protocol's rollback limit; anything deeper requires a full S3 reimport.
                await processRollback({ currentSlot, rollbackOffset: 2160, suppressNotify: true, leaseOwner });
                scanBreadcrumb('staleHead_rollback_done');
                return;
            }

            Logger.local(`No new blocks to process from ${metrics.currentBlockHash}`);
            return;
        }
        let tipBlockHash = '';
        let lastSlot = Math.max(existingLastSlot, bResp[bResp.length - 1].slot);
        scanBreadcrumb('getLatestChainTip_start', 'for tip metrics');
        const latestBlock = await getLatestChainTip();
        scanBreadcrumb('getLatestChainTip_done', `tip=${latestBlock?.slot ?? 'null'}`);
        if (latestBlock?.slot) {
            tipBlockHash = `${latestBlock?.hash ?? ''}`;
            lastSlot = Number(latestBlock.slot ?? lastSlot);
        } else {
            Logger.log({
                message: `Unable to fetch latest block while scanning from ${metrics.currentBlockHash}. Keeping an unknown tip hash and advancing the observed tip slot lower bound to ${lastSlot}.`,
                category: LogCategory.WARN,
                event: 'scannerLambda.latestBlockUnavailable'
            });
        }
        // Legacy chunk discovery uses Koios block_txs (Maestro removed 2026-09; all networks scan
        // via Demeter/UTxORPC now, so this legacy path is only a block_txs fallback).

        for (let blockIndex = 0; blockIndex < bResp.length; blockIndex += SCANNER_BLOCK_PREFETCH_CHUNK_SIZE) {
            checkDeadline(`scan_chunk offset=${blockIndex}/${bResp.length}`);
            const blockChunk = bResp.slice(blockIndex, blockIndex + SCANNER_BLOCK_PREFETCH_CHUNK_SIZE);
            scanBreadcrumb('chunk_start', `offset=${blockIndex}/${bResp.length} chunkSize=${blockChunk.length}`);
            scanBreadcrumb('getBatchedTxHashes_start');
            // Keep the per-block mapping returned by Koios block_txs so we can compare its row
            // count to Blockfrost's tx_count below.
            const blockTxRows = await getBatchedTxHashesWithFallback(blockChunk.map((block) => block.hash));
            // Koios can answer 200 with fewer (or zero) rows for a block Blockfrost already lists with
            // N txs. Retrying Koios next invocation just repeats the pause, so read those blocks from
            // Blockfrost now; the coverage check below still halts if Blockfrost is short too.
            const blockTxCounts = blockTxRows.reduce<Map<string, number>>((acc, r) => { acc.set(r.block_hash, (acc.get(r.block_hash) ?? 0) + 1); return acc; }, new Map());
            const shortBlockHashes = blockChunk.filter((block) => typeof block.tx_count === 'number' && (blockTxCounts.get(block.hash) ?? 0) < block.tx_count).map((block) => block.hash);
            if (shortBlockHashes.length) {
                Logger.local({
                    message: `Koios block_txs short for ${shortBlockHashes.length} block(s); reading them from Blockfrost`,
                    category: LogCategory.INFO,
                    event: 'scannerLambda.koiosBlockTxs.shortFallbackToBlockfrost'
                });
                const short = new Set(shortBlockHashes);
                const kept = blockTxRows.filter((r) => !short.has(r.block_hash));
                blockTxRows.length = 0;
                blockTxRows.push(...kept, ...await fetchBlockfrostTxHashes(shortBlockHashes, koiosAdmission()));
            }
            const requestedBlocks = new Set(blockChunk.map(block => block.hash));
            const listedTransactions = new Set<string>();
            for (const row of blockTxRows) {
                if (row?.block_hash && !requestedBlocks.has(row.block_hash)) {
                    throw new ProviderSourceProofError('Unexpected provider block transaction listing in scan chunk');
                }
                if (row?.tx_hash && listedTransactions.has(row.tx_hash)) {
                    throw new ProviderSourceProofError('Duplicate provider transaction listing in scan chunk');
                }
                if (row?.tx_hash) listedTransactions.add(row.tx_hash);
            }
            const blockTxCountByBlock = blockTxRows.reduce<Map<string, number>>((acc, r) => { acc.set(r.block_hash, (acc.get(r.block_hash) ?? 0) + 1); return acc; }, new Map());
            if (blockChunk.some(block => typeof block.tx_count === 'number' && (blockTxCountByBlock.get(block.hash) ?? 0) > block.tx_count)) {
                throw new ProviderSourceProofError('Provider transaction listing exceeds the block transaction count');
            }
            const txHashes = [...new Set(blockTxRows.map((r) => r.tx_hash))];
            scanBreadcrumb('getBatchedTxHashes_done', `txCount=${txHashes.length} source=block_txs`);
            scanBreadcrumb('getBatchedTxInfo_start');
            const txList = await getBatchedTxInfoWithFallback(txHashes);
            // Duplicate detail rows would apply one transaction twice, even if the
            // missing transaction is subsequently filled from Blockfrost.
            const requestedTx = new Set(txHashes);
            const listedBlockByTx = new Map(blockTxRows.filter(row => row?.tx_hash && row.block_hash).map(row => [row.tx_hash, row.block_hash]));
            const receivedTx = new Set<string>();
            const checkTxDetails = (tx: KoiosTxInfo) => {
                if (tx?.tx_hash && !requestedTx.has(tx.tx_hash)) {
                    throw new ProviderSourceProofError('Unexpected provider transaction details in scan chunk');
                }
                if (tx?.tx_hash && receivedTx.has(tx.tx_hash)) {
                    throw new ProviderSourceProofError('Duplicate provider transaction details in scan chunk');
                }
                const listedBlock = listedBlockByTx.get(tx?.tx_hash);
                if (listedBlock && tx?.block_hash && listedBlock !== tx.block_hash) {
                    throw new ProviderSourceProofError('Provider transaction block association contradicts its listing');
                }
                if (tx?.tx_hash) receivedTx.add(tx.tx_hash);
            };
            for (const tx of txList) checkTxDetails(tx);
            // Koios tx_info can return a shortened array; fetch the missing txs from Blockfrost.
            for (const txHash of txHashes) {
                if (receivedTx.has(txHash)) continue;
                checkDeadline('tx_info_short_fallback');
                const fallback = await fetchBlockfrostTxInfo(txHash, koiosAdmission());
                checkTxDetails(fallback);
                txList.push(fallback);
            }
            scanBreadcrumb('getBatchedTxInfo_done', `txInfoCount=${txList.length}`);
            if (hasDuplicateSuccessfulInputs(txList)) {
                throw new ProviderSourceProofError('Provider successful transactions consume the same input in a scan chunk');
            }
            scanBreadcrumb('getBatchedDatumInfo_start');
            const datumInfoByHash = await getBatchedDatumInfoWithFallback(txList);
            scanBreadcrumb('getBatchedDatumInfo_done', `datumCount=${datumInfoByHash.size}`);
            if (hasUnresolvedPreviewHandleDatum(NETWORK, txList, datumInfoByHash)) {
                throw new ProviderSourceProofError('Provider did not resolve a Handle output datum');
            }
            if (hasMismatchedPreviewHandleDatum(NETWORK, txList, datumInfoByHash)) {
                throw new ProviderSourceProofError('Provider Handle output datum bytes do not match their hash');
            }
            const txInfoByBlockHash = new Map<string, KoiosTxInfo[]>();
            for (const tx of txList) {
                const blockHash = tx?.block_hash;
                if (!blockHash) continue;
                const existing = txInfoByBlockHash.get(blockHash) ?? [];
                existing.push(tx);
                txInfoByBlockHash.set(blockHash, existing);
            }
            // block_txs discovery (Koios) and tx-info fetch (Koios) can run at slightly different
            // speeds: /tx_info may respond 200 with a shortened array for a freshly-included tx. If
            // we advanced currentSlot past a block whose tx_info we don't yet have, that tx would be
            // lost forever. Halt the scan at the first block with incomplete coverage so the next
            // invocation retries from currentBlockHash, by which time Koios will have caught up.
            const chunkHasShortResponse = txList.length < txHashes.length;
            for (const b of blockChunk) {
                const receivedTxHashes = (txInfoByBlockHash.get(b.hash) ?? []).map((t) => t.tx_hash);

                // block_txs-vs-Blockfrost cross-check: when Blockfrost lists
                // a block as having N txs but Koios's block_txs returned
                // fewer, the two providers disagree about this block's
                // contents (typically because we're inside the k=2160 reorg
                // window and Blockfrost's chain at this height isn't on
                // Koios's chain). Halting prevents silently advancing on
                // one provider's chain while the other can't see it.
                if (blockTxCountByBlock && typeof b.tx_count === 'number') {
                    const koiosCount = blockTxCountByBlock.get(b.hash) ?? 0;
                    if (koiosCount < b.tx_count) {
                        reportCoveragePause(
                            'scannerLambda.koiosBlockTxs.coverageIncompletePause',
                            b.hash,
                            `block_txs coverage incomplete for block ${b.hash} (slot ${b.slot}); pausing scan, next invocation will resume from currentBlockHash. blockfrost_tx_count=${b.tx_count} koios_block_txs_count=${koiosCount}`
                        );
                        return;
                    }
                }

                // The block_txs path has no per-block expected mapping here: if anything in the chunk
                // is short, halt at the chunk's first block so we don't advance past a block that
                // *might* have contained the missing tx.
                if (chunkHasShortResponse) {
                    reportCoveragePause(
                        'scannerLambda.koiosTxInfo.coverageIncompletePause',
                        b.hash,
                        `tx_info coverage incomplete for block ${b.hash} (slot ${b.slot}); pausing scan, next invocation will resume from currentBlockHash. received=${receivedTxHashes.length}`
                    );
                    return;
                }
                let blockTxList = txInfoByBlockHash.get(b.hash) ?? [];
                if (isDemeterScannerEnabled()) {
                    try {
                        blockTxList = orderCompleteBlockTransactions(
                            { hash: b.hash, slot: b.slot, transactionCount: b.tx_count! },
                            blockTxRows.filter(row => row.block_hash === b.hash).map(row => row.tx_hash),
                            blockTxList
                        );
                    } catch (error: any) {
                        reportCoveragePause('scannerLambda.blockOrdering.coverageIncompletePause', b.hash,
                            `Block transaction order or coverage is unproved for ${b.hash} (slot ${b.slot}): ${error.message}`);
                        return false;
                    }
                }
                processScannerBlock(
                    { id: b.hash, slot: b.slot },
                    blockTxList,
                    { hash: tipBlockHash, slot: lastSlot },
                    datumInfoByHash
                );
            }
        }
        // Keep enough history to cover the deepest rollback check window with margin. 3000
        // entries at ~20s/block is ~16 hours — safely larger than any practical rollback depth.
        store.trimScannedBlocksToRecent(3000);

    } catch (error: any) {
        if (isRequestDeadlineError(error)) {
            Logger.log({
                message: `${error.message}. Pausing this invocation — next invocation will resume from last saved block.`,
                category: LogCategory.INFO,
                event: 'scannerLambda.deadlineReached'
            });
            return false;
        }
        if (error instanceof ProviderSourceProofError) {
            Logger.log({
                message: `${error.message}. Holding the scanner cursor until source proof is available.`,
                category: LogCategory.WARN,
                event: 'scannerLambda.providerSourceProofUnavailable'
            });
            return false;
        }
        if (error instanceof DemeterSourceProofError) {
            Logger.log({
                message: `${error.message}. Holding the scanner cursor until source proof is available.`,
                category: LogCategory.WARN,
                event: 'scannerLambda.demeterSourceProofUnavailable'
            });
            return false;
        }
        if (error instanceof DemeterDeadlineError) {
            Logger.log({
                message: `${error.message}. Pausing this invocation — next invocation will resume from the last complete block.`,
                category: LogCategory.INFO,
                event: 'scannerLambda.demeterDeadlineReached'
            });
            return false;
        }
        if (error instanceof DemeterRollbackError) {
            Logger.log({
                message: `${error.message}. Entering canonical rollback reconciliation.`,
                category: LogCategory.WARN,
                event: 'scannerLambda.demeterRollback'
            });
            // The window must reach back to our cursor, or processRollback finds no canonical block at or
            // below currentSlot and leaves an orphaned anchor in place (a deep gap exceeds 2160 blocks).
            const rollbackSlot = Number(metrics.currentSlot ?? 0);
            const chainTip = await getLatestChainTip();
            const gapBlocks = Math.ceil((Math.max(0, Number(chainTip?.slot ?? 0) - rollbackSlot) / AVERAGE_SLOTS_PER_BLOCK) * 1.5);
            await processRollback({ currentSlot: rollbackSlot, rollbackOffset: Math.max(2160, gapBlocks), suppressNotify: true, leaseOwner });
            return;
        }
        if (isRetriableKoiosError(error)) {
            Logger.log({
                message: `Retriable Koios scanner failure (will retry next invocation): ${error?.message ?? error}`,
                category: LogCategory.INFO,
                event: 'scannerLambda.retriable'
            });
            return false;
        }
        if (error?.message?.startsWith('No minting data found for')) {
            Logger.log({
                message: `Store integrity violation during scan: ${error.message}`,
                category: LogCategory.NOTIFY,
                event: 'scannerLambda.storeIntegrityViolation'
            });
            return false;
        }
        Logger.log({ message: `Error in scanner lambda: ${error.message}`, category: LogCategory.ERROR, event: 'scannerLambda.error' });
        fatalScanError = error;
        throw error;
    } finally {
        // Change the lease token atomically with the ticket check. A PREPARE
        // delayed beyond this point cannot use the old owner during finalization.
        let holdReason: 'pending' | 'lease-lost' | undefined;
        if (leaseOwner) {
            if (!onFinalizationFence) throw new Error('Scanner finalization owner handoff is required');
            const closingOwner = `${leaseOwner}:finalizing`;
            let result: ReturnType<typeof fenceBlockPublicationFinalization>;
            try {
                result = fenceBlockPublicationFinalization(store, leaseOwner, closingOwner);
            } catch (error) {
                if (fatalScanError) throw new AggregateError([fatalScanError, error], 'Scanner finalization fence failed after a scan failure');
                throw error;
            }
            if (result === 'fenced') {
                leaseOwner = closingOwner;
                onFinalizationFence(closingOwner);
            } else holdReason = result;
        } else if (readPendingBlockPublication(store)) holdReason = 'pending';
        if (holdReason) {
            Logger.log({ message: `Scanner finalization held: ${holdReason}.`, category: LogCategory.WARN, event: 'scannerLambda.publicationFinalizationHeld' });
            if (fatalScanError) throw fatalScanError;
            throw new UnresolvedBlockPublicationError(holdReason);
        } else {
            // Rebuild whenever currentSlot changed this invocation — the scan loop
            // advances currentSlot and IndexNames.HANDLE per-block, so any exit
            // path (including a deadline-terminated one) that committed blocks
            // must refresh stored mpt_root_hash, or /mpt-root will report a hash
            // from an earlier handle-set state. Also rebuild when a previous
            // invocation flagged a failed rebuild — retry across invocations until
            // it succeeds, so a transient Valkey blip can't leave a stale hash
            // pinned indefinitely.
            const endingCurrentSlot = Number(handlesRepo.getMetrics().currentSlot ?? 0);
            const slotChanged = endingCurrentSlot !== startingCurrentSlot;
            const rebuildPending = isMptRebuildPending();
            if ((slotChanged || rebuildPending) && ownsScannerState(leaseOwner)) {
                try {
                    scanBreadcrumb('buildMptRootHash_start', rebuildPending ? 'retryPending=true' : '');
                    if (previewLease(leaseOwner)) await rebuildPendingMpt(leaseOwner, rebuildPending);
                    else {
                        await buildAndStoreMptRootHash(store);
                        if (rebuildPending) clearMptRebuildPending();
                    }
                    scanBreadcrumb('buildMptRootHash_done');
                } catch (mptError: any) {
                    if (ownsScannerState(leaseOwner)) publishScannerState(leaseOwner, setMptRebuildPending);
                    Logger.log({
                        message: `Failed to rebuild mpt_root_hash in scan finally: ${mptError?.message ?? mptError}.`,
                        category: LogCategory.ERROR,
                        event: 'scannerLambda.buildMptRootHash.error'
                    });
                }
            }
            if (ownsScannerState(leaseOwner)) publishScannerState(leaseOwner, () => handlesRepo.setMetrics({ lockLambdas: LockedLambdaReason.UNLOCKED }));
        }
    }
};

export const lambdaHandler = async (event: AWSLambda.ALBEvent | AWSLambda.APIGatewayProxyEventV2, context: AWSLambda.Context) => {
    const handlerStartedAt = Date.now();
    scannerStartedAt = handlerStartedAt;
    scannerDeadline = handlerStartedAt + scannerBudgetMs(context?.getRemainingTimeInMillis?.(), deferHeavyImports());
    const logBreadcrumb = (step: string, extra = '') => Logger.log({
        message: `[scanner:breadcrumb] ${step} at +${Date.now() - handlerStartedAt}ms${extra ? ` | ${extra}` : ''}`,
        category: LogCategory.INFO,
        event: 'scannerLambda.breadcrumb'
    });
    logBreadcrumb('handler_start', `timeout=${context?.getRemainingTimeInMillis?.() ?? 'unknown'}ms`);
    store.initialize();
    logBreadcrumb('store_initialized');
    const isReindexShortcut = shouldTriggerReindexShortcut(event);
    let leaseOwner = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const leaseAcquired = acquireScannerLease(leaseOwner);
    if (!leaseAcquired) {
        // Lease is held by another scanner invocation. Scheduled cron ticks just skip.
        // The reindex shortcut used to proceed without the lease, which let it race the
        // scanner on the same Valkey keys (correctness-spiral V3). Refuse with a 409
        // instead so the operator retries after the active scan exits; lease TTL is 60s.
        if (isReindexShortcut) {
            logBreadcrumb('lease_not_acquired_reindex_shortcut_refused');
            return buildFunctionUrlResponse(409, {
                message: 'Scanner is currently active. Retry shortly.',
                shortcut: 'reindex'
            });
        }
        logBreadcrumb('lease_not_acquired_skipping');
        return;
    }

    let heartbeat: NodeJS.Timeout | undefined;
    try {
        // A previous invocation may have lost its publication reply. Resolve its
        // durable marker before initialization, import, rollback, or another scan.
        if (!reconcilePendingPublication(leaseOwner)) {
            if (isReindexShortcut) return buildFunctionUrlResponse(409, { message: 'Scanner publication outcome is unresolved.' });
            return;
        }
        if (leaseAcquired) {
            heartbeat = setInterval(() => {
                try {
                    if (!renewScannerLease(leaseOwner)) {
                        Logger.local('Scanner lease renewal failed, another invocation may take over soon');
                    }
                } catch (error: any) {
                    Logger.log({ message: `Scanner lease heartbeat failed: ${error.message}`, category: LogCategory.ERROR, event: 'scannerLambda.leaseHeartbeat' });
                }
            }, SCANNER_LEASE_HEARTBEAT_MS);
            heartbeat.unref?.();
        }

        checkDeadline('ensure_initialized');
        logBreadcrumb('ensure_initialized_start');
        await ensureInitialized();
        logBreadcrumb('ensure_initialized_done');
        // Self-host: REIMPORT/REINDEX are too big for the fnserver per-fn caps (8192MB/300s) and run
        // OUT OF BAND via runSideload (KORA_SCANNER_DEFER_IMPORTS). The scheduled scanner must NOT
        // attempt them in-process — at 1024MB it OOMs mid-import and leaves a corrupt-but-stable index
        // (the 2026-05-15 incident). Detect a pending heavy op, emit a loud signal for the deploy
        // auto-detect / GHA manual sideload to act on, and skip this cycle. SCAN is unaffected.
        if (deferHeavyImports()) {
            const dm = handlesRepo.getMetrics();
            const reimportNeeded = Number(store.getUTxOSchemaVersion()) > Number(dm.utxoSchemaVersion ?? 0) || !dm.currentBlockHash || !dm.currentSlot;
            const reindexNeeded = Number(store.getIndexSchemaVersion()) > Number(dm.indexSchemaVersion ?? 0);
            const recoveryReindex = (() => { const f = getRecoveryFlag(); return !!f && f !== RECOVERY_REASON_ROLLBACK; })();
            if (shouldTriggerReindexShortcut(event)) {
                return buildFunctionUrlResponse(409, { message: 'REIMPORT/REINDEX is deferred to the sideload on this deployment (KORA_SCANNER_DEFER_IMPORTS). Trigger it via the deploy auto-detect or the GitHub Action sideload option, not the scanner shortcut.' });
            }
            if (reimportNeeded || reindexNeeded || recoveryReindex) {
                Logger.log({
                    message: `Scanner heavy op DEFERRED to sideload: reimport=${reimportNeeded} reindex=${reindexNeeded || recoveryReindex}. The scheduled scanner will not run it in-process (would OOM at the fn memory cap). Run the sideload (deploy auto-detect or GHA manual).`,
                    category: LogCategory.NOTIFY,
                    event: 'scannerLambda.heavyOpDeferred'
                });
                return;
            }
        }
        if (shouldTriggerReindexShortcut(event)) {
            if (!isWhitelistedScannerShortcutRequest(event)) {
                Logger.local({
                    message: 'Rejected scanner reindex shortcut request due to missing/invalid api-key header',
                    category: LogCategory.INFO,
                    event: 'scannerLambda.reindexShortcut.unauthorized'
                });
                return buildFunctionUrlResponse(401, { message: 'Unauthorized' });
            }

            Logger.log({
                message: 'Running scanner reindex shortcut from function URL request',
                category: LogCategory.NOTIFY,
                event: 'scannerLambda.reindexShortcut'
            });
            await processReindex();
            return buildFunctionUrlResponse(200, { message: 'Reindex complete' });
        }

        const metrics = handlesRepo.getMetrics();
        if (metrics.lockLambdas) {
            Logger.local(`Lambda is locked with: ${metrics.lockLambdas}, skipping`);
            if (!clearStaleLockIfNeeded(metrics)) return;
        }

        const recoveryFlag = getRecoveryFlag();
        if (recoveryFlag) {
            if (recoveryFlag === RECOVERY_REASON_ROLLBACK) {
                // Stale rollback flag from a previous failed inline repair.
                // Clear it and let the normal scan path handle rollback detection.
                Logger.log({
                    message: `Clearing stale recovery flag '${recoveryFlag}'. Rollback will be retried via normal scan path.`,
                    category: LogCategory.INFO,
                    event: 'scannerLambda.clearStaleRollbackFlag'
                });
                clearRecoveryFlag();
            } else {
                Logger.log({
                    message: `Recovery flag '${recoveryFlag}' detected. Running index repair before scan.`,
                    category: LogCategory.NOTIFY,
                    event: 'scannerLambda.recoveryFlag'
                });
                await processReindex();
                return;
            }
        }

        // ******** REINDEXING CHECK ********* //
        logBreadcrumb('ensure_utxos_ready_start');
        await ensureUTxOsReady();
        logBreadcrumb('ensure_utxos_ready_done');
        if (Number(store.getIndexSchemaVersion()) > (handlesRepo.getMetrics().indexSchemaVersion ?? 0)) {
            logBreadcrumb('reindex_start');
            await processReindex();
            logBreadcrumb('reindex_done');
            return;
        }

        logBreadcrumb('scan_start');
        if (await scan(leaseOwner, owner => {
            unregisterSnapshotScannerOwner(leaseOwner);
            leaseOwner = owner;
            registerSnapshotScannerOwner(owner);
        }) === false) return;
        logBreadcrumb('scan_done');

        logBreadcrumb('mpt_root_check_start');
        if (handlesRepo.isCaughtUp()) {
            checkDeadline('mpt_root_verification');
            const storedMptRoot = store.getMptRootHash();
            try {
                const chainMptRoot = await getChainMintingDataRootHash();
                if (storedMptRoot && storedMptRoot !== chainMptRoot) {
                    Logger.log({
                        message: `MPT root mismatch at tip: computed=${storedMptRoot}, chain=${chainMptRoot}`,
                        category: LogCategory.NOTIFY,
                        event: 'scannerLambda.mptRootMismatchAtTip'
                    });
                }
            } catch (error: any) {
                Logger.log({
                    message: `Unable to verify MPT root at tip: ${error?.message ?? error}`,
                    category: LogCategory.WARN,
                    event: 'scannerLambda.mptRootVerifyError'
                });
            }
        }

        logBreadcrumb('rollback_check_start');
        if (isDemeterScannerEnabled()) {
            // WatchTx reports canonical undo events and validates the persisted intersection.
            // Running the legacy provider comparison as well would reintroduce the indexer
            // disagreement this source is intended to remove.
            logBreadcrumb('rollback_check_demeter_stream_owned');
        } else {
            const postScanMetrics = handlesRepo.getMetrics();
            const slotsBelow = Number(postScanMetrics.lastSlot ?? 0) - Number(postScanMetrics.currentSlot ?? 0);
            if (slotsBelow > ROLLBACK_20_SLOT_WINDOW) {
                Logger.log({
                    message: `Scanner is ${slotsBelow} slots behind tip, skipping rollback check until caught up`,
                    category: LogCategory.INFO,
                    event: 'scannerLambda.rollbackCheckDeferred'
                });
            } else {
                await checkRollback({ leaseOwner });
            }
        }
        logBreadcrumb('rollback_check_done');

        return {
            isBase64Encoded: false,
            statusCode: 200,
            body: ''
        };
    } catch (error: any) {
        if (error instanceof UnresolvedBlockPublicationError) return;
        if (isRequestDeadlineError(error)) {
            Logger.log({
                message: `${error.message}. Exiting gracefully — next invocation will resume from last saved block.`,
                category: LogCategory.WARN,
                event: 'scannerLambda.deadlineReached'
            });
            return;
        }
        throw error;
    } finally {
        if (heartbeat) clearInterval(heartbeat);
        if (leaseAcquired) {
            try {
                releaseScannerLease(leaseOwner);
            } catch (error: any) {
                Logger.log({ message: `Failed to release scanner lease: ${error.message}`, category: LogCategory.ERROR, event: 'scannerLambda.leaseRelease' });
            }
        }
    }
};

// ── Sideload entry (REIMPORT / REINDEX, out of band) ───────────────────────────────────────────
// Runs the heavy ops OUTSIDE the scheduled scanner and outside the fnserver's per-fn caps (the box
// invokes this in a one-off `docker run --memory 12g` of the scanner image, with
// AWS_LAMBDA_FUNCTION_MEMORY_SIZE set high so ensureUTxOsReady's >=8GB guard passes). It reuses the
// EXACT ensureUTxOsReady (REIMPORT) + processReindex (REINDEX) + lease that the scheduled scanner
// uses — no duplicated import logic. 'detect' only reports what is pending (for the deploy
// auto-detect); 'auto' runs whatever is pending; 'reimport'/'reindex'/'both' force it. Takes the
// scanner lease so it never races a concurrent SCAN.
export type SideloadMode = 'reimport' | 'reindex' | 'both' | 'auto' | 'detect';
export const runSideload = async (mode: SideloadMode = 'auto') => {
    store.initialize();
    const requirements = () => {
        const m = handlesRepo.getMetrics();
        return {
            reimportNeeded: Number(store.getUTxOSchemaVersion()) > Number(m.utxoSchemaVersion ?? 0) || !m.currentBlockHash || !m.currentSlot,
            reindexNeeded: Number(store.getIndexSchemaVersion()) > Number(m.indexSchemaVersion ?? 0)
        };
    };
    if (mode === 'detect') {
        await ensureInitialized();
        return { ...requirements(), ranReimport: false, ranReindex: false, ran: false };
    }
    const owner = `sideload-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    if (!acquireScannerLease(owner)) {
        throw new Error('Scanner lease is held (a scan or another sideload is active). Retry shortly.');
    }
    let ranReimport = false;
    let ranReindex = false;
    try {
        if (!reconcilePendingPublication(owner)) throw new Error('Scanner publication outcome is unresolved');
        await ensureInitialized();
        const { reimportNeeded, reindexNeeded } = requirements();
        if (mode === 'reimport' || mode === 'both' || (mode === 'auto' && reimportNeeded)) {
            Logger.log({ message: 'Sideload: running REIMPORT (ensureUTxOsReady)', category: LogCategory.NOTIFY, event: 'scannerSideload.reimport' });
            await ensureUTxOsReady(mode === 'reimport' || mode === 'both');
            ranReimport = true;
        }
        if (mode === 'reindex' || mode === 'both' || (mode === 'auto' && reindexNeeded)) {
            Logger.log({ message: 'Sideload: running REINDEX (processReindex)', category: LogCategory.NOTIFY, event: 'scannerSideload.reindex' });
            await processReindex();
            ranReindex = true;
        }
        return { reimportNeeded, reindexNeeded, ranReimport, ranReindex, ran: ranReimport || ranReindex };
    } finally {
        releaseScannerLease(owner);
    }
};

export const Internal = {
    checkRollback,
    processScannerBlock,
    stageOrderedScannerBlockEffects,
    publishStagedScannerBlock,
    processRollback,
    processReindex,
    scan,
    acquireScannerLease,
    renewScannerLease,
    releaseScannerLease
};

import { IndexNames, NETWORK } from '@koralabs/kora-labs-common';

const normalizeNetwork = (network = NETWORK) => `${network}`.toLowerCase();

// A snapshot import replays into a private prefix that keeps the same Valkey hash tag (same slot for WATCH/EVAL/RENAME)
// but sits outside getApiNamespaceScanPattern(), so live readers and scans never see it. The replay is fully synchronous.
let snapshotStagePrefix: string | undefined;
export const getApiStagingTag = (owner: string) => `stage:{api:${normalizeNetwork()}}:${owner}`;
export const getApiStagingScanPattern = () => `stage:{api:${normalizeNetwork()}}:*`;
export const withSnapshotStage = <T>(owner: string, replay: () => T): T => {
    snapshotStagePrefix = getApiStagingTag(owner);
    try {
        return replay();
    } finally {
        snapshotStagePrefix = undefined;
    }
};

export const getApiCacheTag = (network = NETWORK) => (snapshotStagePrefix && network === NETWORK ? snapshotStagePrefix : `{api:${normalizeNetwork(network)}}`);

export const getApiCacheKey = (suffix: string, network = NETWORK) => `${getApiCacheTag(network)}:${suffix}`;

export const getApiNamespaceScanPattern = (network = NETWORK) => `${getApiCacheTag(network)}:*`;

export const getApiIndexRootKey = (index: IndexNames, network = NETWORK) => getApiCacheKey(index, network);

export const getApiIndexKey = (index: IndexNames, key: string | number, network = NETWORK) => getApiCacheKey(`${index}:${key}`, network);

export const getApiIndexScanPattern = (index: IndexNames, network = NETWORK) => `${getApiIndexRootKey(index, network)}:*`;

export const extractApiIndexMember = (cacheKey: string, index: IndexNames, network = NETWORK) => {
    const prefix = `${getApiIndexRootKey(index, network)}:`;
    if (!cacheKey.startsWith(prefix)) return undefined;
    return cacheKey.slice(prefix.length);
};

export const getApiMetricsKey = (network = NETWORK) => getApiCacheKey('metrics', network);

export const getApiScannerLeaseKey = (network = NETWORK) => getApiCacheKey('scanner:lease', network);

export const getApiScannerPublicationKey = (network = NETWORK) => getApiCacheKey('scanner:publication_pending', network);

export const getApiScannerRecoveryKey = (network = NETWORK) => getApiCacheKey('scanner:recovery', network);

// Changes atomically with each admitted snapshot, including one that retains the same cursor.
export const getApiSnapshotGenerationKey = (network = NETWORK) => getApiCacheKey('snapshot_loader:generation', network);

export const getApiMptRootHashKey = (network = NETWORK) => getApiCacheKey('mpt_root_hash', network);

// Set when the scan-finally MPT rebuild throws (Valkey blip, deadline overshoot, etc.). The
// next scanner invocation runs the rebuild even if currentSlot did not advance, so a stale
// stored mpt_root_hash doesn't persist past one transient failure.
export const getApiMptRebuildPendingKey = (network = NETWORK) => getApiCacheKey('mpt_rebuild_pending', network);

// WS1 asset-label registry: a derived redis hash (field = handle name, value = sorted hex label
// set) holding ONLY handles with a non-empty registry value. Lets the per-tick MPT root build read
// every label set in one HGETALL instead of fetching all handles.
export const getApiRegistryLabelsKey = (network = NETWORK) => getApiCacheKey('registry_labels', network);

// Sorted set: score=slot, value=blockHash. One entry per block the scanner has processed,
// whether or not that block contained handle txs. Enables processRollback to identify
// truly-missed canonical blocks (vs. blocks we correctly scanned but that had no handle
// activity, which would otherwise be false positives for missed-block drift detection).
export const getApiScannedBlocksKey = (network = NETWORK) => getApiCacheKey('scanned_blocks', network);
// Full-removal burns by (slot, block, name): lets a Preview rewind find Handles a rolled-back block burned, which leave no orphan UTxO.
export const getApiHandleBurnsKey = (network = NETWORK) => getApiCacheKey('handle_burns', network);

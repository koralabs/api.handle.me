import { DeleteObjectsCommand, GetObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { awaitForEach, IndexNames, LockedLambdaReason, LogCategory, Logger, MintingData, UTxOWithTxInfo } from '@koralabs/kora-labs-common';
import { objectStoreConfig } from '@koralabs/kora-labs-common/aws';
import fs from 'fs';
import stdOut from 'node:readline';
import zlib from 'zlib';
import { HandlesRepository } from '../repositories/handlesRepository';
import { getHandlesStore } from '../stores/redis';
import { extractApiIndexMember, getApiIndexScanPattern } from '../stores/redis/keys';
import { buildSnapshotVerification } from '../utils/snapshotVerification';
import { validateSnapshot, VerifiedHandleFileContent } from '../utils/verifiedSnapshot';
import { getSnapshotUrl } from '../config';
import { admitSnapshotClient, assertSnapshotAdmission, fetchSnapshot } from '../utils/snapshotAdmission';

const snapshotObjectStoreConfig = objectStoreConfig();
export const createSnapshotObjectStoreClient = () => admitSnapshotClient(new S3Client({ ...snapshotObjectStoreConfig, maxAttempts: 1 }));
export { PutObjectCommand, GetObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';

// Compare the slot and ETag from one origin read. Never refresh a failed condition and replay a PUT.
async function currentCondition(client: S3Client, key: string, schema: number, slot: number) {
    let result;
    try {
        result = await client.send(new GetObjectCommand({ Bucket: SNAPSHOT_BUCKET, Key: key }));
    } catch (error: any) {
        if (error?.name === 'NoSuchKey' && error.$metadata?.httpStatusCode === 404) return { IfNoneMatch: '*' };
        throw error;
    }
    if (!result.Body || !result.ETag || !/^"[^"\r\n]+"$/.test(result.ETag)) throw new Error('Missing current snapshot or strong ETag');
    const bytes = await result.Body.transformToByteArray();
    const previous: unknown = JSON.parse(zlib.inflateSync(bytes).toString('utf8'));
    validateSnapshot(previous, schema);
    if (previous.slot >= slot) throw new Error('Snapshot does not advance current slot');
    return { IfMatch: result.ETag };
}

declare global {
    interface Console {
        sameLine(msg: string): void;
    }
}
console.sameLine = function (message) {
    stdOut.clearLine(process.stdout, 0); // Clear the current line from the cursor to the right
    stdOut.cursorTo(process.stdout, 0); // Move the cursor to the beginning of the line
    process.stdout.write(message);
};

// Run locally with (note your .env): 
// tsx -r dotenv/config ./lambdas/snapshot.ts local

const LOCK_REASON_SNAPSHOT = 'SNAPSHOT' as LockedLambdaReason;
const LOCKED_LAMBDA_RETRY_DELAY_MS = 15_000;
const LOCKED_LAMBDA_MAX_RETRIES = 4;
const SNAPSHOT_STALE_NOTIFY_WINDOW_MS = 48 * 60 * 60 * 1000;
const SNAPSHOT_RETENTION_DAYS = 5;
const SNAPSHOT_RETENTION_MS = SNAPSHOT_RETENTION_DAYS * 24 * 60 * 60 * 1000;
const SNAPSHOT_SCAN_COUNT = 10_000;
// Bucket names are independent of transport; the client is always explicit R2.
// Self-hosted deployments set SNAPSHOT_BUCKET (e.g. kora-snapshots).
export const SNAPSHOT_BUCKET = process.env.SNAPSHOT_BUCKET || 'api.handle.me';

const delayMs = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const getArchivedSnapshotPrefix = (network: string, utxoSchemaVersion: number) => `${network}/utxo-snapshot/${utxoSchemaVersion}/archive/`;
const getArchivedSnapshotKey = (network: string, utxoSchemaVersion: number, now: Date) => {
    const timestamp = now.toISOString().replace(/[:.]/g, '-');
    return `${getArchivedSnapshotPrefix(network, utxoSchemaVersion)}handles_utxos-${timestamp}.gz`;
};

const waitForUnlockedLambdas = async (handlesRepo: HandlesRepository) => {
    let metrics = handlesRepo.getMetrics();
    await awaitForEach(Array.from({ length: LOCKED_LAMBDA_MAX_RETRIES }), async () => {
        if (!metrics.lockLambdas) return;
        await delayMs(LOCKED_LAMBDA_RETRY_DELAY_MS);
        metrics = handlesRepo.getMetrics();
    });

    return metrics;
};

const maybeNotifyStalePublishedSnapshot = async (network: string, utxoSchemaVersion: number, error: unknown) => {
    try {
        const url = getSnapshotUrl(network, utxoSchemaVersion);
        const response = await fetchSnapshot(url);
        if (response.status !== 200) return;

        const lastModified = response.headers?.get?.('last-modified');
        const lastModifiedAt = lastModified ? Date.parse(lastModified) : Number.NaN;
        if (Number.isNaN(lastModifiedAt) || (Date.now() - lastModifiedAt) <= SNAPSHOT_STALE_NOTIFY_WINDOW_MS) return;

        Logger.log({
            message: `Snapshot generation is failing and published snapshot is older than 48 hours. url=${url} lastModified=${new Date(lastModifiedAt).toISOString()} error=${error instanceof Error ? error.message : error}`,
            category: LogCategory.NOTIFY,
            event: 'snapshot.handler.snapshotStaleAfterFailure'
        });
    } catch {}
};

const pruneExpiredArchivedSnapshots = async (s3Client: S3Client, network: string, utxoSchemaVersion: number, now = Date.now()) => {
    const cutoff = now - SNAPSHOT_RETENTION_MS;
    const prefix = getArchivedSnapshotPrefix(network, utxoSchemaVersion);
    let continuationToken: string | undefined;

    do {
        const response = await s3Client.send(new ListObjectsV2Command({
            Bucket: SNAPSHOT_BUCKET,
            Prefix: prefix,
            ContinuationToken: continuationToken
        }));

        const expiredKeys = (response.Contents ?? [])
            .filter((object) => object.Key && object.LastModified && object.LastModified.getTime() < cutoff)
            .map((object) => ({ Key: object.Key as string }));

        if (expiredKeys.length > 0) {
            await s3Client.send(new DeleteObjectsCommand({
                Bucket: SNAPSHOT_BUCKET,
                Delete: { Objects: expiredKeys }
            }));
        }

        continuationToken = response.IsTruncated ? response.NextContinuationToken : undefined;
    } while (continuationToken);
};

const getRedisItems = async () => {
    const utxos: Map<string, UTxOWithTxInfo | null> = new Map();
    const mints: Map<string, MintingData[] | null> = new Map();
    let handleNames: string[] = [];
    let scannedBlocks: { slot: number; hash: string }[] = [];

    let lastSlot = 0; // Lets hardcode this to 20 blocks ago (from Bf) To avoid recording a rollback to the snapshot
    let lastHash = '';
    let utxoSchemaVersion = 0;

    try {
        const redisHandleStore = getHandlesStore();
        await redisHandleStore.initialize();

        let cursor = '0';
        let totalKeys = 0;

        const metrics = redisHandleStore.getMetrics();
        lastSlot = Number(metrics.currentSlot);
        lastHash = `${metrics.currentBlockHash}`;
        utxoSchemaVersion = Number(metrics.utxoSchemaVersion);
        handleNames = (redisHandleStore.getKeysFromIndex(IndexNames.HANDLE) as string[]).map((handleName) => `${handleName}`);
        // Scanned-blocks ledger — filtered to the snapshot's cutoff slot so we don't ship blocks
        // past lastSlot (which would be inconsistent with the UTxO/mint state frozen at lastSlot).
        scannedBlocks = redisHandleStore.listAllScannedBlocks().filter((b) => b.slot <= lastSlot);

        do {
            const [nextCursor, keys] = redisHandleStore.redisClientCall('scan', cursor, { match: getApiIndexScanPattern(IndexNames.UTXO), count: SNAPSHOT_SCAN_COUNT }) as [string, string[]];
            cursor = nextCursor;

            if (keys && keys.length > 0) {
                totalKeys += keys.length;

                // Log progress every 10k keys
                if (totalKeys % 10000 === 0 || totalKeys % 10000 < keys.length) {
                    console.sameLine(`Progress: ${totalKeys.toLocaleString()} keys scanned (cursor: ${cursor})`);
                }

                // check if keys start with the env-scoped utxo prefix and add the member key
                const pipelineResults: UTxOWithTxInfo[] = redisHandleStore.pipeline(() => {
                    for (const key of keys) {
                        const utxoKey = extractApiIndexMember(`${key}`, IndexNames.UTXO);
                        if (!utxoKey) continue;
                        redisHandleStore.getHashFromIndex(IndexNames.UTXO, utxoKey) as UTxOWithTxInfo | null;
                    }
                });

                for (const item of pipelineResults) {
                    if (item && item?.slot <= lastSlot) utxos.set(item.id, item);
                }
            }
        } while (cursor !== '0');

        do {
            const [nextCursor, keys] = redisHandleStore.redisClientCall('scan', cursor, { match: getApiIndexScanPattern(IndexNames.MINT), count: SNAPSHOT_SCAN_COUNT }) as [string, string[]];
            cursor = nextCursor;

            if (keys && keys.length > 0) {
                totalKeys += keys.length;

                // Log progress every 10k keys
                if (totalKeys % 10000 === 0 || totalKeys % 10000 < keys.length) {
                    console.sameLine(`Progress: ${totalKeys.toLocaleString()} keys scanned (cursor: ${cursor})`);
                }

                // check if keys start with the env-scoped mint prefix and add the member key
                const mintKeys: string[] = [];
                const pipelineResults: (Set<string> | undefined)[] = redisHandleStore.pipeline(() => {
                    for (const key of keys) {
                        const mintKey = extractApiIndexMember(`${key}`, IndexNames.MINT);
                        if (!mintKey) continue;
                        mintKeys.push(mintKey);
                        redisHandleStore.getValuesFromIndexedSet(IndexNames.MINT, mintKey);
                    }
                });
                for (let i = 0; i < pipelineResults.length; i++) {
                    const item = pipelineResults[i];
                    const filteredResults: MintingData[] = item
                        ? Array.from(item)
                              .map((md) => JSON.parse(md))
                              .filter((md) => md.created_slot <= lastSlot)
                        : [];
                    mints.set(mintKeys[i], filteredResults);
                }
            }
        } while (cursor !== '0');
    } catch (error: any) {
        // Don't swallow — the prior NOTIFY-less ERROR + return-partial behavior
        // shipped corrupted snapshots to S3 on any failure (redis down, malformed
        // mint JSON, etc). Halt the snapshot publish; better to skip a run than
        // ship bad state. Matches the dabea7e/6772557 posture.
        Logger.log({
            message: `Snapshot getRedisItems failed: ${error?.message ?? error}`,
            category: LogCategory.NOTIFY,
            event: 'snapshot.getRedisItems'
        });
        throw error;
    }

    Logger.local(`Total UTxOs: ${utxos.size.toLocaleString()}`);
    Logger.local(`Total Mints: ${mints.size.toLocaleString()}`);
    Logger.local(`Total scanned blocks: ${scannedBlocks.length.toLocaleString()}`);

    return {
        utxos,
        mints,
        handleNames,
        scannedBlocks,
        lastSlot,
        lastHash,
        utxoSchemaVersion
    };
};

export const processSnapshot = async (_network: string) => {
    const results = await getRedisItems();

    const fileJson: VerifiedHandleFileContent & { handleNames: string[] } = {
        slot: results.lastSlot,
        hash: results.lastHash,
        utxoSchemaVersion: results.utxoSchemaVersion,
        handleNames: results.handleNames,
        scannedBlocks: results.scannedBlocks,
        utxos: Array.from(results.utxos)
            .map(([_, v]) => v)
            .filter((v): v is UTxOWithTxInfo => v !== null),
        mintingData: Array.from(results.mints).reduce<{ [handle: string]: MintingData[] }>((acc, [k, v]) => {
            if (v !== null) acc[k] = v as unknown as MintingData[];
            return acc;
        }, {})
    };

    return fileJson;
};

export const handler = async (event: any) => {
    const store = getHandlesStore();
    const handlesRepo = new HandlesRepository(store);
    await handlesRepo.initialize();
    const { lockLambdas } = await waitForUnlockedLambdas(handlesRepo);

    if (lockLambdas) {
        // we probably need some recovery checks/notify here
        return {
            statusCode: 200,
            body: ''
        };
    }

    assertSnapshotAdmission();
    const started = Date.now();
    handlesRepo.setMetrics({ lockLambdas: LOCK_REASON_SNAPSHOT, lockLambdasTimestamp: started });
    try {
        const network = `${process.env.NETWORK ?? 'preview'}`.toLowerCase();
        const { handleNames, ...fileJson } = await processSnapshot(network);
        try {
            const verifiedFileJson: VerifiedHandleFileContent = {
                ...fileJson,
                verification: await buildSnapshotVerification(handleNames)
            };

            const { utxoSchemaVersion = 1 } = verifiedFileJson;
            const fileName = `${network}/utxo-snapshot/${utxoSchemaVersion}/handles_utxos.gz`;
            const s3Client = createSnapshotObjectStoreClient();
            const now = new Date(Date.now());
            validateSnapshot(verifiedFileJson, utxoSchemaVersion);
            const condition = await currentCondition(s3Client, fileName, utxoSchemaVersion, verifiedFileJson.slot);

            const compressedBody = zlib.deflateSync(JSON.stringify(verifiedFileJson));
            const upload = { Bucket: SNAPSHOT_BUCKET, Body: compressedBody };
            // Readers consume the fixed key. Never replace it before the archive PUT succeeds.
            const archive = await s3Client.send(new PutObjectCommand({
                ...upload,
                Key: getArchivedSnapshotKey(network, utxoSchemaVersion, now),
                IfNoneMatch: '*'
            }));
            const lock = handlesRepo.getMetrics();
            if (lock.lockLambdas !== LOCK_REASON_SNAPSHOT || lock.lockLambdasTimestamp !== started || Date.now() - started >= 600_000) {
                throw new Error('Snapshot lock expired or changed');
            }
            const current = await s3Client.send(new PutObjectCommand({ ...upload, Key: fileName, ...condition }));

            await pruneExpiredArchivedSnapshots(s3Client, network, utxoSchemaVersion, now.getTime());

            Logger.local(`s3Result ${JSON.stringify([current, archive])}`);

            return {
                statusCode: 200,
                body: ''
            };
        } catch (error) {
            await maybeNotifyStalePublishedSnapshot(network, fileJson.utxoSchemaVersion ?? 1, error);
            throw error;
        };
    } finally {
        const lock = handlesRepo.getMetrics();
        if (lock.lockLambdas === LOCK_REASON_SNAPSHOT && lock.lockLambdasTimestamp === started) {
            handlesRepo.setMetrics({ lockLambdas: LockedLambdaReason.UNLOCKED });
        }
    }
};

if (process.argv[2] === 'local') {
    await (async () => {
        const { handleNames, ...fileData } = await processSnapshot(process.env.NETWORK ?? 'preview');
        const fileJson = JSON.stringify({
            ...fileData,
            verification: await buildSnapshotVerification(handleNames)
        });
        fs.writeFileSync(`tmp/handles_utxos.json`, fileJson);
        fs.writeFileSync(`tmp/handles_utxos.gz`, zlib.deflateSync(fileJson));
    })();
    process.exit();
}

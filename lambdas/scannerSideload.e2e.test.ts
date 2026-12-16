import { LockedLambdaReason } from '@koralabs/kora-labs-common';
import { HandlesRepository } from '../repositories/handlesRepository';
import { RedisHandlesStore } from '../stores/redis';
import { serveSnapshot as serve, snapshotBytes as snapshotBody, snapshotHash, utxo } from './scannerRecoveryFixtures';
import { getApiCacheKey, getApiScannerLeaseKey, getApiScannerRecoveryKey } from '../stores/redis/keys';

// SNAPSHOT_BASE_URL is read at config import time.
process.env.SNAPSHOT_BASE_URL = 'https://snapshots.invalid';
process.env.NETWORK = 'preview';
jest.mock('../utils/helpers');
import * as helpers from '../utils/helpers';
(helpers as jest.Mocked<typeof helpers>).canonicalJsonStringify.mockImplementation((jest.requireActual('../utils/helpers') as typeof helpers).canonicalJsonStringify);

describe('scanner sideload recovery (real Valkey, snapshot over a faked network boundary)', () => {
    const store = new RedisHandlesStore();
    const repo = new HandlesRepository(store);
    const runSideload = (mode: string) => require('./scanner.app').runSideload(mode);

    beforeAll(async () => { await repo.initialize(); });
    afterAll(() => repo.destroy());
    beforeEach(() => {
        store.redisClientCall('del', [getApiScannerRecoveryKey(), getApiScannerLeaseKey(), getApiCacheKey('snapshot_loader:progress')]);
        repo.rollBackToGenesis();
        // A healthy cursor that sits on a fork no provider retains, holding a fork-only handle.
        repo.addUTxOsWithMintDataAndUpdateIndexes([utxo('forkonly', 140, 'fa'.repeat(32))]);
        repo.setMetrics({
            currentSlot: 140, currentBlockHash: 'fa'.repeat(32), lastSlot: 200,
            utxoSchemaVersion: Number(store.getUTxOSchemaVersion()), indexSchemaVersion: Number(store.getIndexSchemaVersion()),
            lockLambdas: LockedLambdaReason.UNLOCKED
        });
    });

    // Invariant: an operator-requested sideload reimport replaces a healthy-but-forked base with the verified snapshot.
    // Failure caught: the request was a silent no-op reporting ranReimport=true, leaving the forked index serving.
    // Negative control: ensureUTxOsReady(false) from runSideload leaves forkonly and the cursor in place.
    it('reimport mode rebuilds a healthy cursor from the snapshot', async () => {
        serve(200, snapshotBody());

        await expect(runSideload('reimport')).resolves.toMatchObject({ ranReimport: true, ranReindex: false });

        expect(repo.getMetrics()).toMatchObject({ currentSlot: 100, currentBlockHash: snapshotHash, lockLambdas: LockedLambdaReason.UNLOCKED });
        expect(repo.getHandle('prefork')?.utxo).toBe(utxo('prefork', 90, 'ef'.repeat(32)).id);
        expect(repo.getHandle('forkonly') ?? null).toBeNull();
        expect(store.redisClientCall('get', getApiScannerLeaseKey()) ?? null).toBeNull();
    });

    // Edge: auto only repairs what is pending; a healthy cursor must not be replaced.
    it('auto mode leaves a healthy cursor untouched', async () => {
        serve(200, snapshotBody());

        await expect(runSideload('auto')).resolves.toMatchObject({ ranReimport: false, ran: false });

        expect(global.fetch).not.toHaveBeenCalled();
        expect(repo.getMetrics()).toMatchObject({ currentSlot: 140, currentBlockHash: 'fa'.repeat(32) });
        expect(repo.getHandle('forkonly')).toBeDefined();
    });

    // Failure: an unavailable snapshot must not turn a forced reimport into a reset to genesis.
    it('forced reimport with no snapshot preserves the existing base and releases the lease', async () => {
        serve(404);

        await expect(runSideload('reimport')).rejects.toThrow('original cache preserved');

        expect(repo.getMetrics()).toMatchObject({ currentSlot: 140, currentBlockHash: 'fa'.repeat(32), lockLambdas: LockedLambdaReason.UNLOCKED });
        expect(repo.getHandle('forkonly')).toBeDefined();
        expect(store.redisClientCall('get', getApiScannerLeaseKey()) ?? null).toBeNull();
    });

    // Failure: another scanner holding the lease blocks the destructive replacement.
    it('refuses a forced reimport while a scan holds the lease', async () => {
        store.redisClientCall('set', getApiScannerLeaseKey(), 'scan-owner');
        serve(200, snapshotBody());

        await expect(runSideload('both')).rejects.toThrow('Scanner lease is held');

        expect(global.fetch).not.toHaveBeenCalled();
        expect(repo.getHandle('forkonly')).toBeDefined();
        store.redisClientCall('del', [getApiScannerLeaseKey()]);
    });

    const expectBaseIntact = () => {
        expect(repo.getMetrics()).toMatchObject({ currentSlot: 140, currentBlockHash: 'fa'.repeat(32) });
        expect(repo.getHandle('forkonly')).toBeDefined();
        expect(repo.getHandle('prefork') ?? null).toBeNull();
    };

    // Invariant: a forced reimport only replaces the base after the whole candidate is proved.
    // Failure caught: clearing the namespace before validating an unproved, corrupt or duplicated snapshot.
    // Negative control: move validateSnapshot after clearNamespace and every row leaves forkonly deleted.
    it.each([
        ['unverified against the chain', () => snapshotBody({ verified: false }), 'Invalid snapshot envelope'],
        ['for another schema', () => snapshotBody({ schemaVersion: 999 }), 'Invalid snapshot envelope'],
        ['with a duplicated UTxO', () => snapshotBody({ duplicateUtxo: true }), 'Invalid or duplicate snapshot UTxO'],
        ['not a compressed snapshot', () => Buffer.from('not a snapshot'), '']
    ])('forced reimport refuses a snapshot %s and keeps the existing base', async (_name, body, message) => {
        serve(200, body());

        await expect(runSideload('reimport')).rejects.toThrow(message);

        expectBaseIntact();
        expect(store.redisClientCall('get', getApiScannerLeaseKey()) ?? null).toBeNull();
        expect(store.redisClientCall('get', getApiCacheKey('snapshot_loader:progress')) ?? null).toBeNull();
    });

    // Failure: the scanner lease changes hands while the snapshot downloads; the claim must notice.
    it('forced reimport keeps the base when another owner takes the lease during download', async () => {
        serve(200, snapshotBody(), () => store.redisClientCall('set', getApiScannerLeaseKey(), 'successor'));

        await expect(runSideload('reimport')).rejects.toThrow('original cache preserved');

        expectBaseIntact();
        expect(store.redisClientCall('get', getApiScannerLeaseKey())).toBe('successor');
    });

    // Losing the lease after staging but before publication must preserve the healthy base and the successor's lease.
    // Negative control: publishing without checking the scanner owner replaces forkonly with prefork.
    it('lease lost before publication preserves the base and permits a later reimport', async () => {
        serve(200, snapshotBody());
        const original = RedisHandlesStore.prototype.redisClientCall;
        let stolen = false;
        const spy = jest.spyOn(RedisHandlesStore.prototype, 'redisClientCall').mockImplementation(function (this: RedisHandlesStore, ...args: any[]) {
            if (!stolen && args[0] === 'snapshotPublish') {
                stolen = true;
                (original as any).call(store, 'set', getApiScannerLeaseKey(), 'successor');
            }
            return (original as any).apply(this, args);
        } as any);
        try {
            await expect(runSideload('reimport')).rejects.toThrow('Snapshot ownership fence lost');
        } finally {
            spy.mockRestore();
        }

        expect(stolen).toBe(true);
        expect(store.redisClientCall('get', getApiScannerLeaseKey())).toBe('successor');
        expectBaseIntact();
        await expect(runSideload('detect')).resolves.toMatchObject({ reimportNeeded: false });

        store.redisClientCall('del', [getApiScannerLeaseKey()]);
        serve(200, snapshotBody());
        await expect(runSideload('reimport')).resolves.toMatchObject({ ranReimport: true });
        expect(repo.getMetrics()).toMatchObject({ currentSlot: 100, currentBlockHash: snapshotHash });
        expect(repo.getHandle('prefork')).toBeDefined();
        expect(repo.getHandle('forkonly') ?? null).toBeNull();
    });
});

import { IndexNames, LockedLambdaReason } from '@koralabs/kora-labs-common';
import { inflateSync } from 'zlib';
import { getApiIndexKey, getApiIndexScanPattern } from '../stores/redis/keys';

const mockAwsSdk = (send = jest.fn().mockResolvedValue('ok')) => {
    jest.doMock('@aws-sdk/client-s3', () => ({
        S3Client: jest.fn(() => ({ send })),
        PutObjectCommand: jest.fn((params) => params),
        ListObjectsV2Command: jest.fn((params) => params),
        DeleteObjectsCommand: jest.fn((params) => params)
    }));
};

const loadSnapshotModule = async (storeFactory: () => any, send?: jest.Mock, repository?: any) => {
    jest.resetModules();
    mockAwsSdk(send);
    jest.doMock('../stores/redis', () => {
        const mockStore = storeFactory();
        return {
            RedisHandlesStore: jest.fn().mockImplementation(() => mockStore),
            getHandlesStore: jest.fn(() => mockStore)
        };
    });
    jest.doMock('../repositories/handlesRepository', () => ({
        HandlesRepository: jest.fn().mockImplementation(() => repository ?? ({
            initialize: jest.fn().mockResolvedValue(undefined),
            getMetrics: jest.fn().mockReturnValue({ lockLambdas: undefined }),
            setMetrics: jest.fn()
        }))
    }));

    let snapshot: any;
    await jest.isolateModulesAsync(async () => {
        snapshot = await import('./snapshot');
    });
    return snapshot;
};

describe('snapshot unit branches', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    it('characterizes a spend during pagination and later verification in published snapshot bytes', async () => {
        const run = async (spendBetweenPages: boolean) => {
            const initialRoot = 'a'.repeat(64);
            const laterRoot = 'b'.repeat(64);
            const first = { id: 'first#0', slot: 5 };
            const spent = { id: 'spent#0', slot: 6 };
            const utxos = new Map([[first.id, first], [spent.id, spent]]);
            let root = initialRoot;
            let pending: string[] = [];
            const events: string[] = [];
            const send = jest.fn().mockResolvedValue({});
            const store = {
                initialize: jest.fn().mockResolvedValue(undefined),
                getMetrics: jest.fn(() => {
                    events.push(`cutoff:${utxos.has(spent.id)}`);
                    return { currentSlot: 10, currentBlockHash: 'head', utxoSchemaVersion: 2 };
                }),
                getKeysFromIndex: jest.fn().mockReturnValue(['alice']),
                listAllScannedBlocks: jest.fn().mockReturnValue([{ slot: 10, hash: 'head' }]),
                redisClientCall: jest.fn((_command: string, cursor: string, options: { match: string }) => {
                    if (options.match === getApiIndexScanPattern(IndexNames.MINT)) return ['0', []];
                    if (cursor === '0') return ['1', [getApiIndexKey(IndexNames.UTXO, first.id)]];
                    if (spendBetweenPages) {
                        utxos.delete(spent.id);
                        root = laterRoot;
                        events.push('spend-and-root-change');
                    }
                    return ['0', utxos.has(spent.id) ? [getApiIndexKey(IndexNames.UTXO, spent.id)] : []];
                }),
                pipeline: jest.fn((commands: () => void) => {
                    pending = [];
                    commands();
                    return pending.map(id => utxos.get(id));
                }),
                getHashFromIndex: jest.fn((index: IndexNames, id: string) => {
                    if (index === IndexNames.UTXO) { pending.push(id); return undefined; }
                    if (index === IndexNames.HANDLE && id === 'handle_root@handle_settings') return { datum: `d879815820${root}` };
                    return undefined;
                }),
                getValuesFromIndexedSet: jest.fn(),
                getAllHandleRegistryLabels: jest.fn(() => { events.push(`verification:${root}`); return {}; }),
                getMptRootHash: jest.fn(() => root)
            };
            const snapshot = await loadSnapshotModule(() => store, send);
            await snapshot.handler({});
            const uploads = send.mock.calls.map(([request]) => request).filter(request => Buffer.isBuffer(request.Body));
            expect(uploads).toHaveLength(2);
            expect(uploads.map(request => request.Key).some((key: string) => key.endsWith('/handles_utxos.gz'))).toBe(true);
            expect(uploads[0].Body.equals(uploads[1].Body)).toBe(true);
            return { body: JSON.parse(inflateSync(uploads[0].Body).toString()), events, first, spent, initialRoot, laterRoot };
        };

        const stable = await run(false);
        const interleaved = await run(true);
        expect(stable.events).toEqual(['cutoff:true', `verification:${stable.initialRoot}`]);
        expect(interleaved.events).toEqual(['cutoff:true', 'spend-and-root-change', `verification:${interleaved.laterRoot}`]);
        expect(stable.body).toMatchObject({ slot: 10, hash: 'head', utxos: [stable.first, stable.spent],
            verification: { snapshotMptRootHash: stable.initialRoot, chainMptRootHash: stable.initialRoot, verifiedAgainstChain: true } });
        // The current implementation publishes the later view as if it belonged to the earlier cutoff.
        expect(interleaved.body).toMatchObject({ slot: 10, hash: 'head', utxos: [interleaved.first],
            verification: { snapshotMptRootHash: interleaved.laterRoot, chainMptRootHash: interleaved.laterRoot, verifiedAgainstChain: true } });
    });

    it.each(['none', 'live', 'archive', 'pending-live'])('characterizes snapshot object writes when %s upload fails', async failed => {
        // A successful object write remains visible in this fake store even if its sibling write fails.
        // A future atomic publication implementation would change the partial-write assertions below.
        const root = 'a'.repeat(64);
        const liveKey = 'preview/utxo-snapshot/2/handles_utxos.gz';
        const oldLive = Buffer.from('previous live object');
        const objects = new Map<string, Buffer>([[liveKey, oldLive]]);
        const store = {
            initialize: jest.fn(),
            getMetrics: jest.fn().mockReturnValue({ currentSlot: 10, currentBlockHash: 'head', utxoSchemaVersion: 2 }),
            getKeysFromIndex: jest.fn().mockReturnValue([]),
            listAllScannedBlocks: jest.fn().mockReturnValue([{ slot: 10, hash: 'head' }]),
            redisClientCall: jest.fn().mockReturnValue(['0', []]),
            getAllHandleRegistryLabels: jest.fn().mockReturnValue({}),
            getMptRootHash: jest.fn().mockReturnValue(root),
            getHashFromIndex: jest.fn().mockReturnValue({ datum: `d879815820${root}` })
        };
        const repository = {
            initialize: jest.fn(),
            getMetrics: jest.fn().mockReturnValue({ lockLambdas: undefined }),
            setMetrics: jest.fn()
        };
        let releasePending: (() => void) | undefined;
        const send = jest.fn((request: { Key?: string; Body?: Buffer }) => {
            if (!request.Key || !request.Body) return Promise.resolve({ Contents: [] });
            const kind = request.Key.includes('/archive/') ? 'archive' : 'live';
            if (failed === 'pending-live' && kind === 'live') {
                const key = request.Key, body = Buffer.from(request.Body);
                return new Promise(resolve => { releasePending = () => { objects.set(key, body); resolve({}); }; });
            }
            if (kind === failed || (failed === 'pending-live' && kind === 'archive')) return Promise.reject(new Error(`${kind} upload failed`));
            objects.set(request.Key, Buffer.from(request.Body));
            return Promise.resolve({});
        });
        const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue({ status: 404 } as Response);
        const snapshot = await loadSnapshotModule(() => store, send, repository);
        if (failed === 'none') await expect(snapshot.handler({})).resolves.toEqual({ statusCode: 200, body: '' });
        else await expect(snapshot.handler({})).rejects.toThrow(`${failed === 'pending-live' ? 'archive' : failed} upload failed`);

        const uploads = send.mock.calls.map(([request]) => request).filter(request => request.Body);
        expect(uploads).toHaveLength(2);
        expect(uploads.some(request => request.Key?.endsWith('/handles_utxos.gz'))).toBe(true);
        expect(uploads.some(request => request.Key?.includes('/archive/handles_utxos-'))).toBe(true);
        const archiveKey = uploads.find(request => request.Key?.includes('/archive/'))!.Key!;
        expect([...objects.keys()].sort()).toEqual((failed === 'archive' || failed === 'pending-live' ? [liveKey] : [archiveKey, liveKey]).sort());
        expect(objects.get(liveKey)!.equals(oldLive)).toBe(failed === 'live' || failed === 'pending-live');
        for (const [key, body] of objects) {
            if (key === liveKey && (failed === 'live' || failed === 'pending-live')) continue;
            expect(JSON.parse(inflateSync(body).toString())).toMatchObject({ slot: 10, hash: 'head', utxos: [],
                verification: { snapshotMptRootHash: root, chainMptRootHash: root, verifiedAgainstChain: true } });
        }
        if (failed === 'none') expect(objects.get(liveKey)!.equals(objects.get(archiveKey)!)).toBe(true);
        expect(repository.setMetrics.mock.calls.map(([metrics]) => metrics.lockLambdas)).toEqual(['SNAPSHOT', LockedLambdaReason.UNLOCKED]);
        expect(fetchSpy).toHaveBeenCalledTimes(failed === 'none' ? 0 : 1);
        if (failed === 'pending-live') {
            // The unresolved sibling can change the live object after the handler has rejected and unlocked.
            expect(releasePending).toBeDefined();
            releasePending!();
            expect(JSON.parse(inflateSync(objects.get(liveKey)!).toString())).toMatchObject({ slot: 10, hash: 'head' });
        }
    });

    it('characterizes overlapping handlers releasing their shared metrics lock', async () => {
        const setup = async (holdUploads: boolean) => {
            const root = 'a'.repeat(64);
            let lock: LockedLambdaReason | undefined;
            const transitions: Array<LockedLambdaReason | undefined> = [];
            const repository = {
                initialize: jest.fn(),
                getMetrics: jest.fn(() => ({ lockLambdas: lock })),
                setMetrics: jest.fn(({ lockLambdas }: { lockLambdas: LockedLambdaReason }) => {
                    transitions.push(lockLambdas);
                    lock = lockLambdas;
                })
            };
            const store = {
                initialize: jest.fn(),
                getMetrics: jest.fn().mockReturnValue({ currentSlot: 10, currentBlockHash: 'head', utxoSchemaVersion: 2 }),
                getKeysFromIndex: jest.fn().mockReturnValue([]),
                listAllScannedBlocks: jest.fn().mockReturnValue([{ slot: 10, hash: 'head' }]),
                redisClientCall: jest.fn().mockReturnValue(['0', []]),
                getAllHandleRegistryLabels: jest.fn().mockReturnValue({}),
                getMptRootHash: jest.fn().mockReturnValue(root),
                getHashFromIndex: jest.fn().mockReturnValue({ datum: `d879815820${root}` })
            };
            const releases: Array<() => void> = [];
            let allUploadsStarted!: () => void;
            const allStarted = new Promise<void>(resolve => { allUploadsStarted = resolve; });
            const send = jest.fn((request: { Body?: Buffer }) => {
                if (!request.Body) return Promise.resolve({ Contents: [] });
                if (!holdUploads) return Promise.resolve({});
                return new Promise(resolve => {
                    releases.push(() => resolve({}));
                    if (releases.length === 4) allUploadsStarted();
                });
            });
            const snapshot = await loadSnapshotModule(() => store, send, repository);
            return { snapshot, releases, allStarted, transitions, getLock: () => lock };
        };

        const sequential = await setup(false);
        await sequential.snapshot.handler({});
        await sequential.snapshot.handler({});
        expect(sequential.transitions).toEqual(['SNAPSHOT', LockedLambdaReason.UNLOCKED, 'SNAPSHOT', LockedLambdaReason.UNLOCKED]);

        const concurrent = await setup(true);
        let finished = 0;
        const first = concurrent.snapshot.handler({}).then(() => { finished++; });
        const second = concurrent.snapshot.handler({}).then(() => { finished++; });
        await concurrent.allStarted;
        expect(concurrent.transitions).toEqual(['SNAPSHOT', 'SNAPSHOT']);
        expect(concurrent.getLock()).toBe('SNAPSHOT');
        concurrent.releases[0]();
        concurrent.releases[1]();
        await Promise.race([first, second]);
        expect(finished).toBe(1);
        expect(concurrent.transitions).toEqual(['SNAPSHOT', 'SNAPSHOT', LockedLambdaReason.UNLOCKED]);
        expect(concurrent.getLock()).toBe(LockedLambdaReason.UNLOCKED);
        concurrent.releases[2]();
        concurrent.releases[3]();
        await Promise.all([first, second]);
        expect(finished).toBe(2);
        expect(concurrent.transitions).toEqual(['SNAPSHOT', 'SNAPSHOT', LockedLambdaReason.UNLOCKED, LockedLambdaReason.UNLOCKED]);
    });

    it('processSnapshot hits progress logging branches during large scans', async () => {
        let scanCall = 0;
        let pipelineCall = 0;
        const writeSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
        const redisClientCall = jest.fn().mockImplementation(() => {
            scanCall += 1;
            if (scanCall === 1) return ['0', Array.from({ length: 10001 }, (_, i) => getApiIndexKey(IndexNames.UTXO, i))];
            if (scanCall === 2) return ['0', Array.from({ length: 10001 }, (_, i) => getApiIndexKey(IndexNames.MINT, i))];
            return ['0', []];
        });

        const snapshot = await loadSnapshotModule(() => ({
            initialize: jest.fn().mockResolvedValue(undefined),
            getMetrics: jest.fn().mockReturnValue({
                currentSlot: 10,
                currentBlockHash: 'head',
                utxoSchemaVersion: 2
            }),
            redisClientCall,
            pipeline: jest.fn().mockImplementation((commands: CallableFunction) => {
                commands();
                pipelineCall += 1;
                if (pipelineCall === 1) {
                    return [{ id: 'u1', slot: 1 }];
                }
                return [new Set([JSON.stringify({ created_slot: 1, txHash: 'tx', metadata: {} })])];
            }),
            getHashFromIndex: jest.fn(),
            getValuesFromIndexedSet: jest.fn(),
            getKeysFromIndex: jest.fn().mockReturnValue(['papagoose']),
            listAllScannedBlocks: jest.fn().mockReturnValue([])
        }));

        const result = await snapshot.processSnapshot('preview');

        expect(result.slot).toBe(10);
        expect(result.hash).toBe('head');
        expect(result.utxos).toHaveLength(1);
        expect(writeSpy).toHaveBeenCalled();
        expect(redisClientCall).toHaveBeenCalledWith('scan', '0', { match: getApiIndexScanPattern(IndexNames.UTXO), count: 10000 });
        expect(redisClientCall).toHaveBeenCalledWith('scan', '0', { match: getApiIndexScanPattern(IndexNames.MINT), count: 10000 });
    });

    // Regression: previously a redis-init failure was caught, logged at ERROR
    // (not NOTIFY), and getRedisItems returned partial/empty state. processSnapshot
    // would then write that partial state to S3, silently shipping a corrupted
    // snapshot. We now throw to halt the snapshot publish.
    it('throws (does not silently return empty) when redis enumeration fails', async () => {
        const snapshot = await loadSnapshotModule(() => ({
            initialize: jest.fn().mockRejectedValue('redis down'),
            getKeysFromIndex: jest.fn().mockReturnValue([]),
            listAllScannedBlocks: jest.fn().mockReturnValue([])
        }));

        await expect(snapshot.processSnapshot('preview')).rejects.toBeDefined();
    });

    // Regression: a corrupt mint JSON used to throw inside .map(JSON.parse) and
    // hit the function-scope catch which logged ERROR and returned PARTIAL state,
    // then processSnapshot wrote it to S3. Now the catch re-throws so the publish
    // is aborted — even one unparseable record halts the whole process.
    it('throws when a mint record cannot be parsed', async () => {
        let scanCall = 0;
        const snapshot = await loadSnapshotModule(() => ({
            initialize: jest.fn().mockResolvedValue(undefined),
            getMetrics: jest.fn().mockReturnValue({
                currentSlot: 10,
                currentBlockHash: 'head',
                utxoSchemaVersion: 2
            }),
            redisClientCall: jest.fn().mockImplementation(() => {
                scanCall += 1;
                if (scanCall === 1) return ['0', []];
                if (scanCall === 2) return ['0', [getApiIndexKey(IndexNames.MINT, 'corruptHandle')]];
                return ['0', []];
            }),
            pipeline: jest.fn().mockImplementation((commands: CallableFunction) => {
                commands();
                return [new Set(['{this is not json'])];
            }),
            getHashFromIndex: jest.fn(),
            getValuesFromIndexedSet: jest.fn(),
            getKeysFromIndex: jest.fn().mockReturnValue(['corruptHandle']),
            listAllScannedBlocks: jest.fn().mockReturnValue([])
        }));

        await expect(snapshot.processSnapshot('preview')).rejects.toThrow(SyntaxError);
    });

    it('handles undefined mint pipeline entries by emitting empty arrays', async () => {
        let scanCall = 0;
        const snapshot = await loadSnapshotModule(() => ({
            initialize: jest.fn().mockResolvedValue(undefined),
            getMetrics: jest.fn().mockReturnValue({
                currentSlot: 10,
                currentBlockHash: 'head',
                utxoSchemaVersion: 2
            }),
            redisClientCall: jest.fn().mockImplementation(() => {
                scanCall += 1;
                if (scanCall === 1) return ['0', [getApiIndexKey(IndexNames.UTXO, '1')]];
                if (scanCall === 2) return ['0', [getApiIndexKey(IndexNames.MINT, '1')]];
                return ['0', []];
            }),
            pipeline: jest.fn().mockImplementation((commands: CallableFunction) => {
                commands();
                return [undefined];
            }),
            getHashFromIndex: jest.fn(),
            getValuesFromIndexedSet: jest.fn(),
            getKeysFromIndex: jest.fn().mockReturnValue(['papagoose']),
            listAllScannedBlocks: jest.fn().mockReturnValue([])
        }));

        const result = await snapshot.processSnapshot('preview');

        expect(result.mintingData).toEqual({ '1': [] });
    });
});

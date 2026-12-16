import { IndexNames, Logger, UTxOFunctionName } from '@koralabs/kora-labs-common';
import { deflateSync } from 'zlib';
import { createHash } from 'crypto';
import { handleEraBoundaries, ORDERED_SLOTS } from '../../config/constants';
import { RedisHandlesStore } from './index';
import { HandlesRepository } from '../../repositories/handlesRepository';
import { getApiCacheKey, getApiCacheTag, getApiMetricsKey, getApiNamespaceScanPattern } from './keys';
import { Worker } from 'worker_threads';

jest.mock('worker_threads', () => {
    const actual = jest.requireActual('worker_threads');
    return {
        ...actual,
        Worker: jest.fn().mockImplementation(() => ({
            on: jest.fn(),
            terminate: jest.fn(),
            postMessage: jest.fn()
        }))
    };
});

describe('RedisHandlesStore critical path tests', () => {
    const originalFetch = global.fetch;
    const originalOrderedSlots = [...ORDERED_SLOTS];
    const network = `${process.env.NETWORK ?? 'preview'}`.toLowerCase();
    const rootKey = (suffix: string) => getApiCacheKey(suffix);
    const snapshotHash = 'cd'.repeat(32);
    const verification = {
        verifiedAgainstChain: true, snapshotMptRootHash: 'ab'.repeat(32),
        chainMptRootHash: 'ab'.repeat(32), network, verifiedAtUtc: '2026-04-18T00:00:00.000Z'
    };
    // Negative controls: accepting invalid envelopes or deleting stale progress must fail
    // both rejection and read-only assertions, even if no replay callbacks execute.
    const originalMetrics = { currentSlot: '9', currentBlockHash: 'ef'.repeat(32), utxoSchemaVersion: '1' };
    const expectReadOnlySnapshotAttempt = (spy: jest.SpyInstance) => {
        expect(spy.mock.calls.map(([cmd]) => cmd)).toEqual(['hgetall', 'hgetall', 'get']);
        expect(spy).toHaveBeenCalledWith('hgetall', getApiMetricsKey());
    };

    afterEach(() => {
        global.fetch = originalFetch;
        ORDERED_SLOTS.splice(0, ORDERED_SLOTS.length, ...originalOrderedSlots);
        (RedisHandlesStore as any)._worker = undefined;
        (RedisHandlesStore as any)._pipeline = undefined;
        jest.restoreAllMocks();
    });

    it('routes store operations and deferred pipeline commands through the dispatch boundary', () => {
        // Invariant: an alternate command transport sees ordinary and batched store operations in order.
        // Negative control: bypassing dispatch for a batch loses the staged writes and this read fails.
        class MemoryStore extends RedisHandlesStore {
            private values = new Map<string, string>();
            protected dispatch(command: string, ...args: any[]): any {
                if (command === 'batch') return args[0].map(([op, values]: [string, any[]]) => this.dispatch(op, ...values));
                if (command === 'set') return this.values.set(args[0], args[1]);
                if (command === 'get') return this.values.get(args[0]);
                throw new Error(`Unexpected command ${command}`);
            }
        }
        const store = new MemoryStore();
        expect(store.getValueFromIndex(IndexNames.HANDLE, 'missing')).toBeUndefined();
        store.setValueOnIndex(IndexNames.HANDLE, 'alice', 'old');
        store.pipeline(() => {
            store.setValueOnIndex(IndexNames.HANDLE, 'alice', 'new');
            store.setValueOnIndex(IndexNames.HANDLE, 'bob', 'other');
        });
        expect(store.getValueFromIndex(IndexNames.HANDLE, 'alice')).toBe('new');
        expect(store.getValueFromIndex(IndexNames.HANDLE, 'bob')).toBe('other');
        expect(() => store.redisClientCall('unexpected')).toThrow('Unexpected command unexpected');
    });

    it('getAllHandleRegistryLabels maps glide HashDataType (field/value Buffer array) to a decoded Record', () => {
        // valkey-glide hgetall returns HashDataType — a { field, value }[] array of GlideString
        // (Buffer) members. Casting it to Record and indexing by handle name yields undefined, so the
        // MPT-root build applied no labels and produced the legacy root. Regression: iterate + decode.
        const store = new RedisHandlesStore();
        jest.spyOn(store as any, 'redisClientCall').mockImplementation((...args: any[]) => {
            const [cmd] = args as [string];
            if (cmd === 'hgetall')
                return [
                    { field: 'elk', value: Buffer.from('00001070') },
                    { field: 'sh_settings_001', value: '00001070' }
                ];
            return undefined;
        });

        const labels = store.getAllHandleRegistryLabels();

        expect(labels.elk).toBe('00001070');
        expect(typeof labels.elk).toBe('string');
        expect(labels.sh_settings_001).toBe('00001070');
        // null-prototype map: a handle named like an Object.prototype member can't resolve to an inherited fn
        expect((labels as any).toString).toBeUndefined();
        expect((labels as any).constructor).toBeUndefined();
    });

    it('initializes a worker once and handles worker lifecycle hooks', () => {
        const store = new RedisHandlesStore();
        const currentNamespaceKeys = [getApiMetricsKey(), rootKey('handle:alpha')];
        const redisSpy = jest.spyOn(store as any, 'redisClientCall').mockImplementation((...args: any[]) => {
            const [cmd] = args as [string];
            if (cmd === 'scan') return ['0', currentNamespaceKeys];
            return undefined;
        });
        const loggerSpy = jest.spyOn(Logger, 'log').mockImplementation(jest.fn());
        const workerCtor = Worker as unknown as jest.Mock;

        expect(store.initialize()).toBe(store);
        expect(workerCtor).toHaveBeenCalledWith('./workers/redisSync.worker.js');

        const worker = (RedisHandlesStore as any)._worker;
        const errorHandler = worker.on.mock.calls.find((call: any[]) => call[0] === 'error')?.[1];
        const exitHandler = worker.on.mock.calls.find((call: any[]) => call[0] === 'exit')?.[1];

        errorHandler('boom');
        exitHandler(1);
        expect(loggerSpy).toHaveBeenCalledWith(expect.objectContaining({ event: 'ValkeySyncWorker.Error' }));
        expect(loggerSpy).not.toHaveBeenCalledWith(expect.objectContaining({ event: 'ValkeySyncWorker.Exit' }));

        exitHandler(2);
        expect(loggerSpy).toHaveBeenCalledWith(expect.objectContaining({ event: 'ValkeySyncWorker.Exit' }));

        store.initialize();
        expect(workerCtor).toHaveBeenCalledTimes(1);

        store.rollBackToGenesis();
        store.destroy();
        expect(redisSpy).toHaveBeenCalledWith('scan', '0', { match: getApiNamespaceScanPattern(), count: 1000 });
        expect(redisSpy).toHaveBeenCalledWith('del', currentNamespaceKeys);
        expect(redisSpy).not.toHaveBeenCalledWith('flushdb');
        expect(redisSpy).toHaveBeenCalledWith('close');
        expect(worker.terminate).toHaveBeenCalled();
        expect((RedisHandlesStore as any)._worker).toBeUndefined();
    });

    it('rollBackToGenesis clears only the current env namespace and leaves sibling env keys untouched', () => {
        const store = new RedisHandlesStore();
        const currentNamespaceKeys = [getApiMetricsKey(), rootKey('handle:alpha')];
        const siblingNamespaceKeys = [getApiCacheKey('metrics', 'MAINNET'), getApiCacheKey('handle:beta', 'MAINNET')];
        const redisSpy = jest.spyOn(store as any, 'redisClientCall').mockImplementation((...args: any[]) => {
            const [cmd, cursor, options] = args as [string, string, { match: string; count: number }];
            if (cmd === 'scan') {
                if (options.match === getApiNamespaceScanPattern()) return ['0', currentNamespaceKeys];
                return ['0', [...currentNamespaceKeys, ...siblingNamespaceKeys]];
            }
            return undefined;
        });

        store.rollBackToGenesis();

        const deleteCalls = redisSpy.mock.calls.filter(([cmd]) => cmd === 'del');
        expect(deleteCalls).toEqual([['del', currentNamespaceKeys]]);
        expect(redisSpy).not.toHaveBeenCalledWith('flushdb');
    });

    it('returns empty results when a pipeline has no commands', () => {
        const store = new RedisHandlesStore();
        const redisSpy = jest.spyOn(store as any, 'redisClientCall').mockImplementation(jest.fn());

        const results = store.pipeline(() => {});

        expect(results).toEqual([]);
        expect(redisSpy).not.toHaveBeenCalled();
    });

    it('falls back to an empty command list when pipeline queue is cleared mid-call', () => {
        const store = new RedisHandlesStore();
        const redisSpy = jest.spyOn(store as any, 'redisClientCall').mockImplementation(jest.fn());

        const result = store.pipeline(() => {
            (RedisHandlesStore as any)._pipeline = undefined;
        });

        expect(result).toEqual([]);
        expect(redisSpy).not.toHaveBeenCalled();
    });

    // Invariant: a reentrant pipeline() call must throw instead of silently
    // resetting the outer queue. The previous behavior (static field
    // overwritten on entry) caused the outer batch's queued commands to be
    // dropped without any signal, which is a silent data-loss bug.
    it('pipeline() throws if invoked while another pipeline is already active', () => {
        const store = new RedisHandlesStore();
        jest.spyOn(store as any, 'redisClientCall').mockImplementation(jest.fn());

        expect(() => {
            store.pipeline(() => {
                store.pipeline(() => {});
            });
        }).toThrow(/pipeline.*already active/i);
    });

    it('rehydrates hgetall results returned from batch pipeline calls', () => {
        const store = new RedisHandlesStore();
        const redisSpy = jest.spyOn(store as any, 'redisClientCall').mockImplementation((...args: any[]) => {
            const [cmd] = args as [string];
            if (cmd === 'batch') {
                return [[{ key: { toString: () => 'name' }, value: { toString: () => '"alpha"' } }], 'ok'];
            }
            return undefined;
        });
        const rehydrateSpy = jest.spyOn(store as any, 'rehydrateObject').mockReturnValue({ name: 'alpha' });

        const result = store.pipeline(() => {
            (RedisHandlesStore as any)._pipeline.push(['hgetall', [rootKey('handle:alpha')]]);
            (RedisHandlesStore as any)._pipeline.push(['set', ['x', '1']]);
        });

        expect(redisSpy).toHaveBeenCalledWith('batch', [
            ['hgetall', [rootKey('handle:alpha')]],
            ['set', ['x', '1']]
        ]);
        expect(rehydrateSpy).toHaveBeenCalledWith(rootKey('handle:alpha'), expect.any(Array));
        expect(result).toEqual([{ name: 'alpha' }, 'ok']);
    });

    it('keeps digit-only UTxO datum bytes as text on direct and batched reads', () => {
        const store = new RedisHandlesStore();
        const datum = '49626967706170610000';
        const outref = `${'ab'.repeat(32)}#2`;
        const fields = [{ field: Buffer.from('datum'), value: Buffer.from(datum) }, { field: 'index', value: '2' }];
        const boundary = store.redisClientCall.bind(store);
        jest.spyOn(store, 'redisClientCall').mockImplementation((cmd, ...args) => {
            if (cmd === 'batch') return [fields];
            if (args[0] === `${rootKey(IndexNames.UTXO)}:${outref}` && cmd === 'hgetall') {
                const queued = (RedisHandlesStore as unknown as { _pipeline?: unknown })._pipeline !== undefined;
                if (!queued) return fields;
            }
            return boundary(cmd, ...args);
        });
        const expected = { datum, index: 2 };
        expect(store.getHashFromIndex(IndexNames.UTXO, outref)).toEqual(expected);
        expect(store.pipeline(() => store.getHashFromIndex(IndexNames.UTXO, outref))).toEqual([expected]);
        // Deleting the typed datum path returns a JSON number and makes both assertions fail.
    });

    it('repopulates indexes from stored UTxOs', () => {
        const store = new RedisHandlesStore();
        jest.spyOn(store as any, 'redisClientCall').mockImplementation((cmd: any) => {
            if (cmd === 'scan') return ['0', []];
            return undefined;
        });
        jest.spyOn(store, 'getValuesFromOrderedSet').mockReturnValue(['utxo#0'] as any);
        jest.spyOn(store, 'getHashFromIndex').mockReturnValue({ id: 'utxo#0', slot: 1 } as any);
        jest.spyOn(store, 'getKeysFromIndex').mockReturnValue(['alpha'] as any);

        let callCount = 0;
        jest.spyOn(store, 'pipeline').mockImplementation((commands: CallableFunction) => {
            callCount += 1;
            commands();
            if (callCount === 1) return [{ id: 'utxo#0', slot: 1, handles: [['policy', ['616c706861']]] }];
            if (callCount === 2) return [new Set([JSON.stringify({ created_slot: 1, metadata: {}, txHash: 'txhash' })])];
            return [];
        });

        const updateHandleIndexes = jest.fn();
        store.repopulateIndexesFromUTxOs({
            [UTxOFunctionName.UPDATE_HANDLE_INDEXES]: updateHandleIndexes
        } as any);

        expect(updateHandleIndexes).toHaveBeenCalledWith(
            expect.objectContaining({ id: 'utxo#0' }),
            expect.objectContaining({
                get: expect.any(Function)
            }),
            expect.any(Map),
            expect.any(Map)
        );
        const mintingDataArg = updateHandleIndexes.mock.calls[0][1] as Map<string, any[]>;
        expect(mintingDataArg.get('alpha')).toEqual([
            expect.objectContaining({
                created_slot: 1,
                txHash: 'txhash'
            })
        ]);
    });

    it('repopulates indexes when mint data lookup returns undefined values', () => {
        const store = new RedisHandlesStore();
        jest.spyOn(store as any, 'redisClientCall').mockImplementation((cmd: any) => {
            if (cmd === 'scan') return ['0', []];
            return undefined;
        });
        jest.spyOn(store, 'getValuesFromOrderedSet').mockReturnValue(['utxo#0'] as any);

        let callCount = 0;
        jest.spyOn(store, 'pipeline').mockImplementation((commands: CallableFunction) => {
            callCount += 1;
            commands();
            if (callCount === 1) {
                return [{ id: 'utxo#0', slot: 1, handles: [['policy', [Buffer.from('alpha').toString('hex')]]] }];
            }
            if (callCount === 2) return [undefined];
            return [];
        });

        const updateHandleIndexes = jest.fn();
        store.repopulateIndexesFromUTxOs({
            [UTxOFunctionName.UPDATE_HANDLE_INDEXES]: updateHandleIndexes
        } as any);

        const mintingDataArg = updateHandleIndexes.mock.calls[0][1] as Map<string, any[]>;
        expect(mintingDataArg.get('alpha')).toEqual([]);
    });

    it('skips undefined utxos returned from pipeline during reindex rebuild', () => {
        const store = new RedisHandlesStore();
        jest.spyOn(store as any, 'redisClientCall').mockImplementation((cmd: any) => {
            if (cmd === 'scan') return ['0', []];
            return undefined;
        });
        jest.spyOn(store, 'getValuesFromOrderedSet').mockReturnValue(['utxo#0', 'utxo#1'] as any);

        let callCount = 0;
        jest.spyOn(store, 'pipeline').mockImplementation((commands: CallableFunction) => {
            callCount += 1;
            commands();
            if (callCount === 1) {
                return [undefined, { id: 'utxo#1', slot: 2, handles: [['policy', [Buffer.from('alpha').toString('hex')]]] }];
            }
            if (callCount === 2) return [new Set([JSON.stringify({ created_slot: 2, metadata: {}, txHash: 'txhash' })])];
            return [];
        });

        const updateHandleIndexes = jest.fn();
        store.repopulateIndexesFromUTxOs({
            [UTxOFunctionName.UPDATE_HANDLE_INDEXES]: updateHandleIndexes
        } as any);

        expect(updateHandleIndexes).toHaveBeenCalledTimes(1);
        expect(updateHandleIndexes.mock.calls[0][0]).toEqual(expect.objectContaining({ id: 'utxo#1' }));
    });

    it('replays snapshot datum fields through the real repository and store serializer', async () => {
        // Invariant: snapshot import retains present datum strings byte-for-byte and does not invent missing fields.
        // Failure caught: omitting a datum during repository/storage replay or parsing digit-only CBOR as a number.
        class MemoryStore extends RedisHandlesStore {
            readonly hashes = new Map<string, Record<string, string>>();
            protected dispatch(cmd: string, ...args: any[]): any {
                if (cmd === 'batch') return args[0].map(([op, values]: [string, any[]]) => this.dispatch(op, ...values));
                if (cmd === 'hgetall') return Object.entries(this.hashes.get(args[0]) ?? {}).map(([field, value]) => ({ field, value }));
                if (cmd === 'hset') { this.hashes.set(args[0], { ...this.hashes.get(args[0]), ...args[1] }); return 1; }
                if (cmd === 'get') return null;
                if (cmd === 'scan') return ['0', []];
                if (cmd === 'snapshotClaim') return true;
                if (cmd === 'snapshotPublish') {
                    const { stageTag, liveTag } = args[0];
                    for (const [key, value] of [...this.hashes]) {
                        if (key.startsWith(`${stageTag}:`)) this.hashes.set(`${liveTag}${key.slice(stageTag.length)}`, { ...value });
                    }
                    return 1;
                }
                if (['zadd', 'sadd', 'del', 'snapshotDropStage', 'snapshotRelease'].includes(cmd)) return 1;
                throw new Error(`Unexpected fake Redis command ${cmd}`);
            }
        }
        const store = new MemoryStore();
        jest.spyOn(store, 'getUTxOSchemaVersion').mockReturnValue(1);
        const repo = new HandlesRepository(store);
        const base = { tx_id: 'ef'.repeat(32), index: 0, slot: 11, address: 'addr_test1xyz', lovelace: 1,
            handles: [], mint: [], metadata: {}, blockHash: 'ab'.repeat(32), blockNum: 1 };
        const utxos = [
            { ...base, id: 'missing#0' },
            { ...base, id: 'empty#0', datum: '' },
            { ...base, id: 'digits#0', datum: '49626967706170610000' },
            { ...base, id: 'inline#0', datum: 'd87980' }
        ];
        const snapshot = { slot: 11, hash: snapshotHash, utxoSchemaVersion: 1, utxos, mintingData: {}, verification };
        const compressed = deflateSync(Buffer.from(JSON.stringify(snapshot)));
        global.fetch = jest.fn().mockResolvedValue({ status: 200, arrayBuffer: async () => compressed }) as any;
        await store.tryPopulateFromS3UTxOs({
            [UTxOFunctionName.ADD_UTXO]: repo.addUTxO.bind(repo),
            [UTxOFunctionName.UPDATE_HANDLE_INDEXES]: repo.updateHandleIndexes.bind(repo)
        } as any);
        const read = (id: string) => store.getHashFromIndex(IndexNames.UTXO, id) as any;
        expect(read('missing#0')).not.toHaveProperty('datum');
        expect(read('empty#0').datum).toBe('');
        expect(read('digits#0').datum).toBe('49626967706170610000');
        expect(read('inline#0').datum).toBe('d87980');
        // Negative control: omitting the inline datum from stored state violates the same readback assertion.
        const inlineKey = getApiCacheKey(`${IndexNames.UTXO}:inline#0`);
        const inline = store.hashes.get(inlineKey);
        expect(inline).toBeDefined();
        delete inline!.datum;
        expect(() => expect(read('inline#0').datum).toBe('d87980')).toThrow();
    });

    it('populates from S3 snapshot and replays UTxOs through callbacks', async () => {
        const store = new RedisHandlesStore();
        const setMetricsSpy = jest.spyOn(store, 'setMetrics').mockImplementation(jest.fn());
        jest.spyOn(store, 'getMetrics').mockReturnValue({ handleCount: 1 } as any);
        jest.spyOn(store, 'getUTxOSchemaVersion').mockReturnValue(1);
        const redisSpy = jest.spyOn(store as any, 'redisClientCall').mockImplementation((...args: any[]) => {
            const [cmd] = args as [string];
            if (cmd === 'scan') return ['0', []];
            if (cmd === 'snapshotClaim') return true;
            if (cmd === 'snapshotPublish') return 1;
            return undefined;
        });

        const snapshot = {
            utxos: [
                {
                    id: 'utxo_s3#0',
                    tx_id: 'ef'.repeat(32),
                    index: 0,
                    slot: 11,
                    address: 'addr_test1xyz',
                    lovelace: 1,
                    handles: [],
                    mint: [],
                    metadata: {},
                    blockHash: 'ab'.repeat(32),
                    blockNum: 1
                }
            ],
            slot: 11,
            hash: 'cd'.repeat(32),
            mintingData: {
                alpha: [{ created_slot: 11, metadata: {}, txHash: 'ef'.repeat(32) }]
            },
            utxoSchemaVersion: 1,
            verification: {
                verifiedAgainstChain: true,
                snapshotMptRootHash: 'ab'.repeat(32),
                chainMptRootHash: 'ab'.repeat(32),
                network,
                verifiedAtUtc: '2026-03-11T00:00:00.000Z'
            }
        };
        const compressed = deflateSync(Buffer.from(JSON.stringify(snapshot)));
        const ab = compressed.buffer.slice(compressed.byteOffset, compressed.byteOffset + compressed.byteLength);

        global.fetch = jest.fn().mockResolvedValue({
            status: 200,
            arrayBuffer: async () => ab
        }) as any;

        const addUtxo = jest.fn();
        const updateHandleIndexes = jest.fn();
        const result = await store.tryPopulateFromS3UTxOs({
            [UTxOFunctionName.ADD_UTXO]: addUtxo,
            [UTxOFunctionName.UPDATE_HANDLE_INDEXES]: updateHandleIndexes
        } as any);

        expect(result).toEqual({ id: 'cd'.repeat(32), slot: 11 });
        expect(addUtxo).toHaveBeenCalledWith(expect.objectContaining({ id: 'utxo_s3#0' }));
        expect(updateHandleIndexes).toHaveBeenCalledWith(
            snapshot.utxos[0], new Map(Object.entries(snapshot.mintingData)), expect.any(Map), expect.any(Map)
        );
        expect(redisSpy).toHaveBeenCalledWith('snapshotClaim', expect.objectContaining({
            originalMetrics: {}, originalProgress: {}, requireEmpty: false
        }));
        expect(setMetricsSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                currentBlockHash: 'cd'.repeat(32),
                currentSlot: 11,
                utxoSchemaVersion: 1
            })
        );
        // Replay targets staging only; the live namespace is replaced by the single fenced publish, never cleared in place.
        expect(redisSpy).not.toHaveBeenCalledWith('scan', '0', { match: getApiNamespaceScanPattern(), count: 1000 });
        expect(redisSpy).toHaveBeenCalledWith('snapshotPublish', expect.objectContaining({ liveTag: getApiCacheTag(), stageTag: expect.stringContaining('stage:') }));
        expect(redisSpy).not.toHaveBeenCalledWith('flushdb');
    });

    it('preserves original metrics when snapshot is not chain-verified', async () => {
        const store = new RedisHandlesStore();
        const redisSpy = jest.spyOn(store as any, 'redisClientCall').mockImplementation((...args: any[]) => {
            const [cmd, key] = args as [string, string];
            if (cmd === 'hgetall') return key === getApiMetricsKey() ? { ...originalMetrics } : {};
            return undefined;
        });
        jest.spyOn(store, 'getUTxOSchemaVersion').mockReturnValue(1);
        const setMetricsSpy = jest.spyOn(store, 'setMetrics').mockImplementation(jest.fn());
        const compressed = deflateSync(Buffer.from(JSON.stringify({
            utxos: [],
            slot: 22,
            hash: snapshotHash,
            mintingData: {},
            utxoSchemaVersion: 1
        })));
        const ab = compressed.buffer.slice(compressed.byteOffset, compressed.byteOffset + compressed.byteLength);

        global.fetch = jest.fn().mockResolvedValue({
            status: 200,
            arrayBuffer: async () => ab
        }) as any;
        const addUtxo = jest.fn();
        const updateHandleIndexes = jest.fn();

        await expect(store.tryPopulateFromS3UTxOs({
            [UTxOFunctionName.ADD_UTXO]: addUtxo,
            [UTxOFunctionName.UPDATE_HANDLE_INDEXES]: updateHandleIndexes
        } as any)).rejects.toThrow('Invalid snapshot envelope, schema or verification');

        expect(addUtxo).not.toHaveBeenCalled();
        expect(updateHandleIndexes).not.toHaveBeenCalled();
        expect(setMetricsSpy).not.toHaveBeenCalled();
        expectReadOnlySnapshotAttempt(redisSpy);
    });

    it('initializes genesis on fresh 404 only after empty-original worker admission', async () => {
        const store = new RedisHandlesStore();
        let admitted = false;
        let metrics: Record<string, string> = { ...originalMetrics };
        const redisSpy = jest.spyOn(store as any, 'redisClientCall').mockImplementation((...args: any[]) => {
            const [cmd, key] = args as [string, string];
            if (cmd === 'hgetall') return key === getApiMetricsKey() ? { ...metrics } : {};
            if (cmd === 'snapshotClaim') return admitted;
            return undefined;
        });
        jest.spyOn(store, 'getUTxOSchemaVersion').mockReturnValue(1);
        const setMetricsSpy = jest.spyOn(store, 'setMetrics').mockImplementation(jest.fn());
        global.fetch = jest.fn().mockResolvedValue({
            status: 404
        }) as any;
        const addUtxo = jest.fn();
        const updateHandleIndexes = jest.fn();

        // Negative controls: neither an existing image nor refused admission permits genesis.
        await expect(store.tryPopulateFromS3UTxOs({} as any)).rejects.toThrow('Snapshot unavailable (404)');
        expectReadOnlySnapshotAttempt(redisSpy);
        expect(setMetricsSpy).not.toHaveBeenCalled();
        metrics = {};
        await expect(store.tryPopulateFromS3UTxOs({} as any)).rejects.toThrow('original image or ownership changed, or a publication ticket is pending');
        expect(setMetricsSpy).not.toHaveBeenCalled();
        admitted = true;
        jest.spyOn(store, 'getMetrics').mockReturnValue({ handleCount: 0 } as any);
        const result = await store.tryPopulateFromS3UTxOs({
            [UTxOFunctionName.ADD_UTXO]: addUtxo,
            [UTxOFunctionName.UPDATE_HANDLE_INDEXES]: updateHandleIndexes
        } as any);

        expect(result).toEqual(expect.objectContaining({ id: expect.any(String), slot: expect.any(Number) }));
        expect(addUtxo).not.toHaveBeenCalled();
        expect(updateHandleIndexes).not.toHaveBeenCalled();
        expect(setMetricsSpy).toHaveBeenCalledWith(expect.objectContaining({
            currentBlockHash: result.id,
            currentSlot: result.slot,
            utxoSchemaVersion: 1
        }));
        expect(result).toEqual(handleEraBoundaries[network as keyof typeof handleEraBoundaries]);
        expect(redisSpy).toHaveBeenCalledWith('snapshotClaim', expect.objectContaining({
            originalMetrics: {}, originalProgress: {}, requireEmpty: true
        }));
        expect(redisSpy.mock.calls.filter(([cmd]) => ['del', 'hset', 'scan', 'flushdb'].includes(String(cmd))))
            .toEqual([['del', [rootKey('snapshot_loader:progress')]]]);
    });

    it('preserves original metrics when snapshot schema version mismatches', async () => {
        const store = new RedisHandlesStore();
        const redisSpy = jest.spyOn(store as any, 'redisClientCall').mockImplementation((...args: any[]) => {
            const [cmd, key] = args as [string, string];
            if (cmd === 'hgetall') return key === getApiMetricsKey() ? { ...originalMetrics } : {};
            return undefined;
        });
        jest.spyOn(store, 'getUTxOSchemaVersion').mockReturnValue(2);
        const setMetricsSpy = jest.spyOn(store, 'setMetrics').mockImplementation(jest.fn());
        const compressed = deflateSync(Buffer.from(JSON.stringify({
            utxos: [],
            slot: 22,
            hash: snapshotHash,
            mintingData: {},
            verification,
            utxoSchemaVersion: 1
        })));
        const ab = compressed.buffer.slice(compressed.byteOffset, compressed.byteOffset + compressed.byteLength);

        global.fetch = jest.fn().mockResolvedValue({
            status: 200,
            arrayBuffer: async () => ab
        }) as any;
        const addUtxo = jest.fn();
        const updateHandleIndexes = jest.fn();

        await expect(store.tryPopulateFromS3UTxOs({
            [UTxOFunctionName.ADD_UTXO]: addUtxo,
            [UTxOFunctionName.UPDATE_HANDLE_INDEXES]: updateHandleIndexes
        } as any)).rejects.toThrow('Invalid snapshot envelope, schema or verification');

        expect(addUtxo).not.toHaveBeenCalled();
        expect(updateHandleIndexes).not.toHaveBeenCalled();
        expect(setMetricsSpy).not.toHaveBeenCalled();
        expectReadOnlySnapshotAttempt(redisSpy);
    });

    // Invariant: replacing snapshot bytes must refuse stale cursors without deleting the
    // original image. The old delete-and-restart expectation authorized destructive recovery.
    // Negative control: deleting progress or admitting a mismatched marker fails this test.
    it('tryPopulateFromS3UTxOs preserves stale progress when snapshot hash changes', async () => {
        const store = new RedisHandlesStore();
        let staleDigest = '';
        const hgetAllCalls: any[] = [];
        const delCalls: any[] = [];
        const hsetCalls: any[] = [];
        const redisSpy = jest.spyOn(store as any, 'redisClientCall').mockImplementation((...args: any[]) => {
            const [cmd] = args as [string];
            if (cmd === 'hgetall') {
                hgetAllCalls.push(args);
                return args[1] === getApiMetricsKey() ? { ...originalMetrics } :
                    { mdIdx: '0', utxoIdx: '0', utxoSchemaVersion: '1', snapshotHash: 'ef'.repeat(32), snapshotDigest: staleDigest };
            }
            if (cmd === 'del') { delCalls.push(args); return 1; }
            if (cmd === 'hset') { hsetCalls.push(args); return 1; }
            if (cmd === 'scan') return ['0', []];
            return undefined;
        });
        jest.spyOn(store, 'getUTxOSchemaVersion').mockReturnValue(1);
        const setMetricsSpy = jest.spyOn(store, 'setMetrics').mockImplementation(jest.fn());
        jest.spyOn(store, 'getMetrics').mockReturnValue({ handleCount: 0 } as any);

        const snapshot = {
            utxos: [],
            slot: 11,
            hash: snapshotHash,
            mintingData: {},
            utxoSchemaVersion: 1,
            verification: {
                verifiedAgainstChain: true,
                snapshotMptRootHash: 'ab'.repeat(32),
                chainMptRootHash: 'ab'.repeat(32),
                network,
                verifiedAtUtc: '2026-04-18T00:00:00.000Z'
            }
        };
        const compressed = deflateSync(Buffer.from(JSON.stringify(snapshot)));
        const ab = compressed.buffer.slice(compressed.byteOffset, compressed.byteOffset + compressed.byteLength);
        global.fetch = jest.fn().mockResolvedValue({ status: 200, arrayBuffer: async () => ab }) as any;

        staleDigest = createHash('sha256').update(compressed).digest('hex');
        const addUtxo = jest.fn();
        const updateHandleIndexes = jest.fn();
        await expect(store.tryPopulateFromS3UTxOs({
            [UTxOFunctionName.ADD_UTXO]: addUtxo,
            [UTxOFunctionName.UPDATE_HANDLE_INDEXES]: updateHandleIndexes
        } as any)).rejects.toThrow('Snapshot progress does not match');

        expect(delCalls).toEqual([]);
        expect(hsetCalls).toEqual([]);
        expect(setMetricsSpy).not.toHaveBeenCalled();
        expectReadOnlySnapshotAttempt(redisSpy);
        expect(addUtxo).not.toHaveBeenCalled();
        expect(updateHandleIndexes).not.toHaveBeenCalled();
    });

    // Invariant: exact compressed-byte digest + schema/hash/cursors resume without clearing.
    // Negative control below changes only the digest; accepting it must fail before replay.
    it('tryPopulateFromS3UTxOs replays a matching progress marker from the start into staging', async () => {
        const store = new RedisHandlesStore();
        let snapshotDigest = '';
        const delCalls: any[] = [];
        const scanCalls: any[] = [];
        const redisSpy = jest.spyOn(store as any, 'redisClientCall').mockImplementation((...args: any[]) => {
            const [cmd] = args as [string];
            if (cmd === 'hgetall') {
                return args[1] === getApiMetricsKey() ? { ...originalMetrics } :
                    { mdIdx: '1', utxoIdx: '0', utxoSchemaVersion: '1', snapshotHash, snapshotDigest };
            }
            if (cmd === 'del') { delCalls.push(args); return 1; }
            if (cmd === 'scan') { scanCalls.push(args); return ['0', []]; }
            if (cmd === 'snapshotClaim') return true;
            if (cmd === 'snapshotPublish') return 1;
            return undefined;
        });
        jest.spyOn(store, 'getUTxOSchemaVersion').mockReturnValue(1);
        jest.spyOn(store, 'setMetrics').mockImplementation(jest.fn());
        jest.spyOn(store, 'getMetrics').mockReturnValue({ handleCount: 0 } as any);

        const snapshot = {
            utxos: [{ id: 'resume#0', tx_id: 'ef'.repeat(32), index: 0, slot: 11,
                address: 'addr_test1xyz', lovelace: 1, handles: [], mint: [],
                blockHash: 'ab'.repeat(32), blockNum: 1 }],
            slot: 11,
            hash: snapshotHash,
            mintingData: { alpha: [{ created_slot: 11, txHash: 'ef'.repeat(32) }] },
            utxoSchemaVersion: 1,
            verification: {
                verifiedAgainstChain: true,
                snapshotMptRootHash: 'ab'.repeat(32),
                chainMptRootHash: 'ab'.repeat(32),
                network,
                verifiedAtUtc: '2026-04-18T00:00:00.000Z'
            }
        };
        const compressed = deflateSync(Buffer.from(JSON.stringify(snapshot)));
        const ab = compressed.buffer.slice(compressed.byteOffset, compressed.byteOffset + compressed.byteLength);
        global.fetch = jest.fn().mockResolvedValue({ status: 200, arrayBuffer: async () => ab }) as any;

        const addUtxo = jest.fn();
        const updateHandleIndexes = jest.fn();
        snapshotDigest = '00'.repeat(32);
        await expect(store.tryPopulateFromS3UTxOs({} as any)).rejects.toThrow('Snapshot progress does not match');
        expectReadOnlySnapshotAttempt(redisSpy);
        redisSpy.mockClear();
        snapshotDigest = createHash('sha256').update(compressed).digest('hex');
        const result = await store.tryPopulateFromS3UTxOs({
            [UTxOFunctionName.ADD_UTXO]: addUtxo,
            [UTxOFunctionName.UPDATE_HANDLE_INDEXES]: updateHandleIndexes
        } as any);

        expect(result).toEqual({ id: snapshotHash, slot: 11 });
        expect(addUtxo).toHaveBeenCalledTimes(1);
        expect(addUtxo).toHaveBeenCalledWith(snapshot.utxos[0]);
        expect(updateHandleIndexes).toHaveBeenCalledWith(snapshot.utxos[0],
            new Map(Object.entries(snapshot.mintingData)), expect.any(Map), expect.any(Map));
        // The marker is only validated and removed by the publish script; replay starts at chunk 0 and never writes live progress.
        expect(delCalls).toEqual([]);
        expect(scanCalls.map(call => call[2].match)).toEqual([expect.stringContaining('stage:')]);
        expect(redisSpy).not.toHaveBeenCalledWith('hset', rootKey('snapshot_loader:progress'), expect.anything());
        expect(redisSpy).toHaveBeenCalledWith('snapshotPublish', expect.objectContaining({ originalProgress: expect.objectContaining({ mdIdx: '1' }) }));
    });

    it('getStartingPoint uses snapshot path when schema/version requires refresh', async () => {
        const store = new RedisHandlesStore();
        jest.spyOn(store, 'getMetrics').mockReturnValue({
            utxoSchemaVersion: 0,
            currentSlot: 0,
            currentBlockHash: ''
        } as any);
        jest.spyOn(store, 'getUTxOSchemaVersion').mockReturnValue(1);
        const snapshotSpy = jest.spyOn(store, 'tryPopulateFromS3UTxOs').mockResolvedValue({ id: 'snapshot_hash', slot: 25 });

        const startingPoint = await store.getStartingPoint({} as any, false);

        expect(snapshotSpy).toHaveBeenCalled();
        expect(startingPoint).toEqual({ id: 'snapshot_hash', slot: 25 });
    });

    it('getStartingPoint uses default failed=false and schema fallback values', async () => {
        const store = new RedisHandlesStore();
        jest.spyOn(store, 'getMetrics').mockReturnValue({
            currentSlot: 5,
            currentBlockHash: 'existing_hash'
        } as any);
        jest.spyOn(store, 'getUTxOSchemaVersion').mockReturnValue(1);
        const snapshotSpy = jest.spyOn(store, 'tryPopulateFromS3UTxOs').mockResolvedValue({ id: 'snapshot_hash', slot: 25 });

        const startingPoint = await store.getStartingPoint({} as any);

        expect(snapshotSpy).toHaveBeenCalled();
        expect(startingPoint).toEqual({ id: 'snapshot_hash', slot: 25 });
    });

    it('getStartingPoint repopulates indexes when only index schema changed', async () => {
        const store = new RedisHandlesStore();
        jest.spyOn(store, 'getMetrics').mockReturnValue({
            indexSchemaVersion: 1,
            utxoSchemaVersion: 2,
            currentSlot: 99,
            currentBlockHash: 'current_hash'
        } as any);
        jest.spyOn(store, 'getUTxOSchemaVersion').mockReturnValue(2);
        jest.spyOn(store, 'getIndexSchemaVersion').mockReturnValue(3);
        const repopulateSpy = jest.spyOn(store, 'repopulateIndexesFromUTxOs').mockImplementation(jest.fn());
        const setMetricsSpy = jest.spyOn(store, 'setMetrics').mockImplementation(jest.fn());

        const startingPoint = await store.getStartingPoint({} as any, false);

        expect(repopulateSpy).toHaveBeenCalled();
        expect(setMetricsSpy).toHaveBeenCalledWith({ indexSchemaVersion: 3 });
        expect(startingPoint).toEqual({ id: 'current_hash', slot: 99 });
    });

    it('repopulates indexes when index schema fallback defaults to zero', async () => {
        const store = new RedisHandlesStore();
        jest.spyOn(store, 'getMetrics').mockReturnValue({
            utxoSchemaVersion: 2,
            currentSlot: 99,
            currentBlockHash: 'current_hash'
        } as any);
        jest.spyOn(store, 'getUTxOSchemaVersion').mockReturnValue(2);
        jest.spyOn(store, 'getIndexSchemaVersion').mockReturnValue(1);
        const repopulateSpy = jest.spyOn(store, 'repopulateIndexesFromUTxOs').mockImplementation(jest.fn());
        const setMetricsSpy = jest.spyOn(store, 'setMetrics').mockImplementation(jest.fn());

        const startingPoint = await store.getStartingPoint({} as any);

        expect(repopulateSpy).toHaveBeenCalled();
        expect(setMetricsSpy).toHaveBeenCalledWith({ indexSchemaVersion: 1 });
        expect(startingPoint).toEqual({ id: 'current_hash', slot: 99 });
    });

    // Returning null previously allowed the legacy caller to interpret refusal as genesis.
    // Negative control: catching this error and returning null makes rejects.toThrow fail.
    it('getStartingPoint propagates failed retry snapshot error without mutating the original', async () => {
        const store = new RedisHandlesStore();
        const redisSpy = jest.spyOn(store as any, 'redisClientCall').mockImplementation((...args: any[]) => {
            const [cmd, key] = args;
            if (cmd === 'hgetall') return key === getApiMetricsKey() ? { ...originalMetrics } : {};
            return undefined;
        });
        global.fetch = jest.fn().mockRejectedValue(new Error('network down'));

        await expect(store.getStartingPoint({} as any, true)).rejects.toThrow('network down');
        expectReadOnlySnapshotAttempt(redisSpy);
    });

    it('getStartingPoint returns retry snapshot point when failed path succeeds', async () => {
        const store = new RedisHandlesStore();
        jest.spyOn(store, 'tryPopulateFromS3UTxOs').mockResolvedValue({ id: 'retry_hash', slot: 123 });

        const startingPoint = await store.getStartingPoint({} as any, true);

        expect(startingPoint).toEqual({ id: 'retry_hash', slot: 123 });
    });

    it('getStartingPoint returns null on failed path when snapshots are disabled', async () => {
        let startingPoint: { id: string; slot: number } | null = { id: 'unexpected', slot: -1 };

        await jest.isolateModulesAsync(async () => {
            jest.doMock('../../config', () => ({
                ...jest.requireActual('../../config'),
                NODE_ENV: 'test',
                DISABLE_HANDLES_SNAPSHOT: 'true'
            }));
            const { RedisHandlesStore: IsolatedStore } = await import('./index');
            const isolatedStore = new IsolatedStore();
            startingPoint = await isolatedStore.getStartingPoint({} as any, true);
            jest.dontMock('../../config');
        });

        expect(startingPoint).toBeNull();
    });

    it('getStartingPoint returns null on initial bootstrap when snapshots are disabled', async () => {
        let startingPoint: { id: string; slot: number } | null = { id: 'unexpected', slot: -1 };
        let snapshotCalls = 0;

        await jest.isolateModulesAsync(async () => {
            jest.doMock('../../config', () => ({
                ...jest.requireActual('../../config'),
                NODE_ENV: 'test',
                DISABLE_HANDLES_SNAPSHOT: 'true'
            }));
            const { RedisHandlesStore: IsolatedStore } = await import('./index');
            const isolatedStore = new IsolatedStore();
            jest.spyOn(isolatedStore, 'getMetrics').mockReturnValue({
                utxoSchemaVersion: 0,
                currentSlot: 0,
                currentBlockHash: ''
            } as any);
            jest.spyOn(isolatedStore, 'tryPopulateFromS3UTxOs').mockImplementation(async () => {
                snapshotCalls += 1;
                return { id: 'snapshot_hash', slot: 25 };
            });
            startingPoint = await isolatedStore.getStartingPoint({} as any, false);
            jest.dontMock('../../config');
        });

        expect(startingPoint).toBeNull();
        expect(snapshotCalls).toBe(0);
    });

    it('parses ordered-slot indexes and ordered-slot lookups', () => {
        const store = new RedisHandlesStore();
        ORDERED_SLOTS.push(IndexNames.SLOT);
        const redisSpy = jest.spyOn(store as any, 'redisClientCall').mockImplementation((...args: any[]) => {
            const [cmd] = args as [string];
            if (cmd === 'zrangeWithScores') {
                return [{ score: 10, element: { toString: () => '10|{"id":"some_handle"}' } }];
            }
            return [];
        });

        const fullIndex = store.getIndex(IndexNames.SLOT);
        const slotValues = store.getValuesFromOrderedSet(IndexNames.SLOT, 10);

        expect(fullIndex.get(10)).toEqual({ id: 'some_handle' });
        expect(slotValues).toEqual([{ id: 'some_handle' }]);
        expect(redisSpy).toHaveBeenCalledWith('zrangeWithScores', rootKey('slot'), expect.any(Object));
    });

    it('uses sort with default alpha and set/hash helper methods', () => {
        const store = new RedisHandlesStore();
        const redisSpy = jest.spyOn(store as any, 'redisClientCall').mockImplementation((...args: any[]) => {
            const [cmd, key] = args as [string, string];
            if (cmd === 'sort' && key === rootKey('handle')) return ['a', 'b'];
            if (cmd === 'sort' && key === rootKey('holder')) return ['1', '2'];
            if (cmd === 'get') return 'value';
            return [];
        });
        jest.spyOn(store, 'getHashFromIndex').mockImplementation((index: IndexNames, key: string | number) => {
            if (index === IndexNames.HANDLE && key === 'a') return { id: 'alpha' } as any;
            if (index === IndexNames.HANDLE && key === 'b') return undefined;
            return undefined;
        });

        const index = store.getIndex(IndexNames.HANDLE, { orderBy: 'ASC' } as any);
        const keys = store.getKeysFromIndex(IndexNames.HOLDER, { orderBy: 'ASC' } as any);
        const value = store.getValueFromIndex(IndexNames.RARITY, 'basic');
        store.setValueOnIndex(IndexNames.RARITY, 'basic', '1');

        expect(index).toEqual(new Map([['a', { id: 'alpha' }]]));
        expect(keys).toEqual([1, 2]);
        expect(value).toBe('value');
        expect(redisSpy).toHaveBeenCalledWith('sort', rootKey('handle'), expect.objectContaining({ isAlpha: true }));
        expect(redisSpy).toHaveBeenCalledWith('set', rootKey('rarity:basic'), '1');
    });

    it('uses smembers and keeps string values for handle keys without sort options', () => {
        const store = new RedisHandlesStore();
        const redisSpy = jest.spyOn(store as any, 'redisClientCall').mockImplementation((...args: any[]) => {
            const [cmd] = args as [string];
            if (cmd === 'smembers') return ['1', 'alpha'];
            return [];
        });

        const keys = store.getKeysFromIndex(IndexNames.HANDLE);

        expect(keys).toEqual(['1', 'alpha']);
        expect(redisSpy).toHaveBeenCalledWith('smembers', rootKey('handle'), undefined);
    });

    it('handles ordered-set add/remove and schema-version getters', () => {
        const store = new RedisHandlesStore();
        ORDERED_SLOTS.push(IndexNames.SLOT);
        const redisSpy = jest.spyOn(store as any, 'redisClientCall').mockImplementation(jest.fn());
        process.env.UTXO_SCHEMA_VERSION = '9';
        process.env.INDEX_SCHEMA_VERSION = '4';

        store.addValueToOrderedSet(IndexNames.SLOT, 15, 'handle_name');
        store.removeValuesFromOrderedSet(IndexNames.SLOT, 15);
        store.addValueToOrderedSet(IndexNames.HOLDER, 1, 'holder');
        store.removeValuesFromOrderedSet(IndexNames.HOLDER, 'holder');

        expect(store.getUTxOSchemaVersion()).toBe(9);
        expect(store.getIndexSchemaVersion()).toBe(4);
        expect(redisSpy).toHaveBeenCalledWith('zremRangeByScore', rootKey('slot'), { value: 15, isInclusive: true }, { value: 15, isInclusive: true });
        expect(redisSpy).toHaveBeenCalledWith('zremRangeByScore', rootKey('slot'), '-', { value: 15, isInclusive: false });
        expect(redisSpy).toHaveBeenCalledWith('zrem', rootKey('holder'), 'holder');
    });

    it('rehydrates hash objects with json and non-json values', () => {
        const store = new RedisHandlesStore();
        jest.spyOn(store as any, 'redisClientCall').mockImplementation((...args: any[]) => {
            const [cmd] = args as [string];
            if (cmd === 'hgetall') {
                return [
                    { field: { toString: () => 'name' }, value: { toString: () => 'alpha' } },
                    { field: { toString: () => 'enabled' }, value: { toString: () => 'true' } },
                    { field: { toString: () => 'raw' }, value: { toString: () => 'plain-value' } }
                ];
            }
            return undefined;
        });

        const value = store.getHashFromIndex(IndexNames.HANDLE, 'alpha');

        expect(value).toEqual({ name: 'alpha', enabled: true, raw: 'plain-value' });
    });

    it('reads a single hash field from an index record', () => {
        const store = new RedisHandlesStore();
        const redisSpy = jest.spyOn(store as any, 'redisClientCall').mockImplementation((...args: any[]) => {
            const [cmd] = args as [string];
            if (cmd === 'hget') {
                return { toString: () => '000de140616c706861' };
            }
            return undefined;
        });

        const value = (store as any).getHashFieldFromIndex(IndexNames.HANDLE, 'alpha', 'hex');

        expect(value).toBe('000de140616c706861');
        expect(redisSpy).toHaveBeenCalledWith('hget', rootKey('handle:alpha'), 'hex');
    });

    it('formats metrics and primitive hash fields before saving', () => {
        const store = new RedisHandlesStore();
        const redisSpy = jest.spyOn(store as any, 'redisClientCall').mockImplementation((...args: any[]) => {
            const [cmd, key] = args as [string, string];
            if (cmd === 'scard' && key === rootKey('handle')) return 9;
            if (cmd === 'scard' && key === rootKey('holder')) return 4;
            return undefined;
        });

        store.setMetrics({ currentSlot: 1, currentBlockHash: 'abc' });
        (store as any).saveObjectToCache('custom:key', { count: 1, active: true, label: 'x' });
        expect(store.count()).toBe(9);
        expect(store.holderCount()).toBe(4);
        expect(redisSpy).toHaveBeenCalledWith('hset', getApiMetricsKey(), { currentSlot: '1', currentBlockHash: 'abc' });
        expect(redisSpy).toHaveBeenCalledWith('hset', 'custom:key', { count: '1', active: 'true', label: 'x' });
    });

    it('throws when trying to save non-object values into hash cache', () => {
        const store = new RedisHandlesStore();
        jest.spyOn(store as any, 'redisClientCall').mockImplementation(jest.fn());

        expect(() => (store as any).saveObjectToCache('bad:key', ['not', 'object'])).toThrow('saveObjectToCache only supports plain objects');
    });

    it('removes set values and prunes meta indexes when sets are emptied', () => {
        const store = new RedisHandlesStore();
        const redisSpy = jest.spyOn(store as any, 'redisClientCall').mockImplementation((...args: any[]) => {
            const [cmd] = args as [string];
            if (cmd === 'scard') return 0;
            return undefined;
        });

        store.removeValueFromIndexedSet(IndexNames.HANDLE, 'alpha', 'handle-id');

        expect(redisSpy).toHaveBeenCalledWith('srem', rootKey('handle:alpha'), ['handle-id']);
        expect(redisSpy).toHaveBeenCalledWith('srem', rootKey('handle'), ['alpha']);
    });

    it('adds meta keys when writing to indexed sets under meta indexes', () => {
        const store = new RedisHandlesStore();
        const redisSpy = jest.spyOn(store as any, 'redisClientCall').mockImplementation(jest.fn());

        store.addValueToIndexedSet(IndexNames.HANDLE, 'alpha', 'alpha-id');

        expect(redisSpy).toHaveBeenCalledWith('sadd', rootKey('handle:alpha'), ['alpha-id']);
        expect(redisSpy).toHaveBeenCalledWith('sadd', rootKey('handle'), ['alpha']);
    });

    it('removes handle meta entries without scard checks on hash keys', () => {
        const store = new RedisHandlesStore();
        (RedisHandlesStore as any)._pipeline = [];
        const redisSpy = jest.spyOn(store as any, 'redisClientCall').mockImplementation(jest.fn());

        store.removeKeyFromIndex(IndexNames.HANDLE, 'alpha');

        expect(redisSpy).toHaveBeenCalledWith('del', [rootKey('handle:alpha')]);
        expect(redisSpy).toHaveBeenCalledWith('srem', rootKey('handle'), ['alpha']);
        expect(redisSpy).not.toHaveBeenCalledWith('scard', rootKey('handle:alpha'));
    });

    it('repopulates indexes when scan returns deletable keys', () => {
        const store = new RedisHandlesStore();
        const scannedKeys = Array.from({ length: 100000 }, (_, index) => rootKey(`character:${index}`));
        const consoleSpy = jest.spyOn(console, 'log').mockImplementation(jest.fn());
        let scanCount = 0;
        const redisSpy = jest.spyOn(store as any, 'redisClientCall').mockImplementation((...args: any[]) => {
            const [cmd] = args as [string];
            if (cmd === 'scan') {
                scanCount += 1;
                return scanCount === 1 ? ['0', scannedKeys] : ['0', []];
            }
            return undefined;
        });
        jest.spyOn(store, 'getValuesFromOrderedSet').mockReturnValue([] as any);
        jest.spyOn(store, 'getKeysFromIndex').mockReturnValue([] as any);
        jest.spyOn(store, 'pipeline').mockImplementation((commands: CallableFunction) => {
            commands();
            return [];
        });

        store.repopulateIndexesFromUTxOs({
            [UTxOFunctionName.UPDATE_HANDLE_INDEXES]: jest.fn()
        } as any);

        expect(redisSpy).toHaveBeenCalledWith('del', [rootKey(IndexNames.HOLDER_COUNT)]);
        expect(redisSpy).toHaveBeenCalledWith('del', scannedKeys);
        expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('Deleted: 100,000 keys'));
    });

    it('logs scan deletion progress when modulo threshold is crossed by key batch size', () => {
        const store = new RedisHandlesStore();
        const keysA = Array.from({ length: 99999 }, (_, index) => rootKey(`character:${index}`));
        const keysB = Array.from({ length: 5 }, (_, index) => rootKey(`character:b${index}`));
        const consoleSpy = jest.spyOn(console, 'log').mockImplementation(jest.fn());
        let scanCount = 0;
        jest.spyOn(store as any, 'redisClientCall').mockImplementation((...args: any[]) => {
            const [cmd] = args as [string];
            if (cmd === 'scan') {
                scanCount += 1;
                if (scanCount === 1) return ['1', keysA];
                if (scanCount === 2) return ['0', keysB];
                return ['0', []];
            }
            return undefined;
        });
        jest.spyOn(store, 'getValuesFromOrderedSet').mockReturnValue([] as any);
        jest.spyOn(store, 'getKeysFromIndex').mockReturnValue([] as any);
        jest.spyOn(store, 'pipeline').mockImplementation((commands: CallableFunction) => {
            commands();
            return [];
        });

        store.repopulateIndexesFromUTxOs({
            [UTxOFunctionName.UPDATE_HANDLE_INDEXES]: jest.fn()
        } as any);

        expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('Deleted: 100,004 keys'));
    });

    it('handles repopulation with no indexed UTxO slots', () => {
        const store = new RedisHandlesStore();
        const consoleSpy = jest.spyOn(console, 'log').mockImplementation(jest.fn());
        const updateHandleIndexes = jest.fn();
        jest.spyOn(store as any, 'redisClientCall').mockImplementation((...args: any[]) => {
            const [cmd] = args as [string];
            if (cmd === 'scan') return ['0', []];
            return undefined;
        });
        jest.spyOn(store, 'getValuesFromOrderedSet').mockReturnValue(undefined as any);
        jest.spyOn(store, 'getKeysFromIndex').mockReturnValue([] as any);
        jest.spyOn(store, 'pipeline').mockImplementation((commands: CallableFunction) => {
            commands();
            return [];
        });

        store.repopulateIndexesFromUTxOs({
            [UTxOFunctionName.UPDATE_HANDLE_INDEXES]: updateHandleIndexes
        } as any);

        expect(updateHandleIndexes).not.toHaveBeenCalled();
        expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('Added: 0 keys'));
    });

    it('uses smembers when retrieving index keys without sort options', () => {
        const store = new RedisHandlesStore();
        const redisSpy = jest.spyOn(store as any, 'redisClientCall').mockImplementation((...args: any[]) => {
            const [cmd, key] = args as [string, string];
            if (cmd === 'smembers' && key === rootKey('handle')) return ['alpha'];
            return [];
        });
        jest.spyOn(store, 'getHashFromIndex').mockReturnValue({ id: 'alpha' } as any);

        const index = store.getIndex(IndexNames.HANDLE);

        expect(index).toEqual(new Map([['alpha', { id: 'alpha' }]]));
        expect(redisSpy).toHaveBeenCalledWith('smembers', rootKey('handle'), undefined);
    });

    it('uses sorted indexed-set lookup with default alpha', () => {
        const store = new RedisHandlesStore();
        const redisSpy = jest.spyOn(store as any, 'redisClientCall').mockImplementation((...args: any[]) => {
            const [cmd] = args as [string];
            if (cmd === 'sort') return ['beta', 'alpha'];
            return [];
        });

        const values = store.getValuesFromIndexedSet(IndexNames.HOLDER, 'stake1', { orderBy: 'ASC' } as any);

        expect(values).toEqual(new Set(['beta', 'alpha']));
        expect(redisSpy).toHaveBeenCalledWith('sort', rootKey('holder:stake1'), expect.objectContaining({ isAlpha: true }));
    });

    it('adds holder hashes to ordered holder index', () => {
        const store = new RedisHandlesStore();
        jest.spyOn(store as any, 'redisClientCall').mockImplementation(jest.fn());
        const addValueToOrderedSetSpy = jest.spyOn(store, 'addValueToOrderedSet').mockImplementation(jest.fn());

        store.setHashOnIndex(IndexNames.HOLDER, 'stake1', { handles: ['a', 'b'] } as any);

        expect(addValueToOrderedSetSpy).toHaveBeenCalledWith(IndexNames.HOLDER, 2, 'stake1');
    });

    it('uses ordered-set start and end defaults for asc and desc queries', () => {
        const store = new RedisHandlesStore();
        const redisSpy = jest.spyOn(store as any, 'redisClientCall').mockImplementation((...args: any[]) => {
            const [cmd] = args as [string];
            if (cmd === 'zrange') return ['holder_a'];
            return [];
        });

        store.getValuesFromOrderedSet(IndexNames.HOLDER, 0);
        store.getValuesFromOrderedSet(IndexNames.HOLDER, 0, { orderBy: 'DESC' } as any);

        expect(redisSpy).toHaveBeenNthCalledWith(
            1,
            'zrange',
            rootKey('holder'),
            expect.objectContaining({
                start: { value: -Infinity },
                end: { value: Infinity }
            }),
            { reverse: false }
        );
        expect(redisSpy).toHaveBeenNthCalledWith(
            2,
            'zrange',
            rootKey('holder'),
            expect.objectContaining({
                start: { value: Infinity },
                end: { value: -Infinity }
            }),
            { reverse: true }
        );
    });

    it('converts numeric ordered-set values and supports numeric zrem keys', () => {
        const store = new RedisHandlesStore();
        const redisSpy = jest.spyOn(store as any, 'redisClientCall').mockImplementation((...args: any[]) => {
            const [cmd] = args as [string];
            if (cmd === 'zrange') return ['42'];
            return undefined;
        });

        const values = store.getValuesFromOrderedSet(IndexNames.HOLDER, 0);
        store.removeValuesFromOrderedSet(IndexNames.HOLDER, 7);

        expect(values).toEqual([42]);
        expect(redisSpy).toHaveBeenCalledWith('zrem', rootKey('holder'), '7');
    });

    it('reads ordered-set scores for members', () => {
        const store = new RedisHandlesStore();
        const redisSpy = jest.spyOn(store as any, 'redisClientCall').mockImplementation((...args: any[]) => {
            const [cmd] = args as [string];
            if (cmd === 'zmscore') return ['4', null, '11'];
            return [];
        });

        const scores = store.getScoresFromOrderedSet(IndexNames.HOLDER_COUNT, ['holder_a', 'holder_b', 'holder_c']);

        expect(scores).toEqual([4, 0, 11]);
        expect(redisSpy).toHaveBeenCalledWith('zmscore', rootKey('holdercount'), ['holder_a', 'holder_b', 'holder_c']);
    });

    it('builds metrics from defaults when cache is empty', () => {
        const store = new RedisHandlesStore();
        jest.spyOn(store as any, 'rehydrateObjectFromCache').mockReturnValue(undefined);
        jest.spyOn(store, 'count').mockReturnValue(9);
        jest.spyOn(store, 'holderCount').mockReturnValue(4);

        expect(store.getMetrics()).toEqual({ handleCount: 9, holderCount: 4 });
    });

    it('rehydrates nested references stored as key pointers', () => {
        const store = new RedisHandlesStore();
        jest.spyOn(store as any, 'rehydrateObjectFromCache').mockImplementation((...args: any[]) => {
            const [key] = args as [string];
            if (key === 'parent:child') return { nested: true };
            return undefined;
        });

        const result = (store as any).rehydrateObject('parent', [
            {
                field: { toString: () => 'child' },
                value: { toString: () => 'parent:child' }
            }
        ]);

        expect(result).toEqual({ child: { nested: true } });
    });

    it('handles missing hash fields and key-based field names during rehydration', () => {
        const store = new RedisHandlesStore();

        expect((store as any).rehydrateObject('missing:key', undefined)).toBeUndefined();
        expect(
            (store as any).rehydrateObject('parent', [
                {
                    key: { toString: () => 'alt' },
                    value: { toString: () => '1' }
                }
            ])
        ).toEqual({ alt: 1 });
    });

    it('stringifies nested bigint values when saving objects', () => {
        const store = new RedisHandlesStore();
        const redisSpy = jest.spyOn(store as any, 'redisClientCall').mockImplementation(jest.fn());

        (store as any).saveObjectToCache('bigint:key', { details: { total: BigInt(2) } });

        expect(redisSpy).toHaveBeenCalledWith('hset', 'bigint:key', {
            details: '{"total":"2"}'
        });
    });

    it('handles redis worker timeout and reply error branches', () => {
        const store = new RedisHandlesStore();
        const loggerSpy = jest.spyOn(Logger, 'log').mockImplementation(jest.fn());
        const atomicsSpy = jest.spyOn(Atomics, 'wait');

        (RedisHandlesStore as any)._worker = {
            postMessage: jest.fn()
        };

        atomicsSpy.mockReturnValueOnce('timed-out' as never);
        expect(() => store.redisClientCall('get', 'key')).toThrow('GlideClient get timed out');

        atomicsSpy.mockReturnValueOnce('ok' as never);
        (RedisHandlesStore as any)._worker.postMessage = ({ id, reply }: any) => {
            reply.postMessage({ id: id + 1, ok: true, result: 'wrong-id' });
        };
        expect(store.redisClientCall('get', 'key')).toBeUndefined();
        expect(loggerSpy).toHaveBeenCalledWith(expect.objectContaining({ event: 'redisClientCall.incorrectMessageResponse' }));

        atomicsSpy.mockReturnValueOnce('ok' as never);
        (RedisHandlesStore as any)._worker.postMessage = ({ id, reply }: any) => {
            reply.postMessage({ id, ok: false, result: 'fallback', error: { message: 'worker-failed' } });
        };
        expect(() => store.redisClientCall('get', 'key')).toThrow('worker-failed');
        expect(loggerSpy).toHaveBeenCalledWith(expect.objectContaining({ event: 'redisClientCall.errorFromPostMessage' }));
    });

    it('reports unexpected custom command errors without exposing a worker payload', () => {
        // Invariant: unexpected Lua transport failures still emit ERROR while staged data never reaches logs or callers.
        // Removing redaction exposes the unique secret carried by a legacy or malformed worker error.
        const store = new RedisHandlesStore();
        const log = jest.spyOn(Logger, 'log').mockImplementation(() => undefined);
        jest.spyOn(Atomics, 'wait').mockReturnValue('ok' as never);
        const secret = 'private-undo-image';
        (RedisHandlesStore as any)._worker = { postMessage: ({ id, reply }: any) => reply.postMessage({ id, ok: false, error: { message: `failed EVAL ${secret}` } }) };
        expect(() => store.redisClientCall('customCommand', ['EVAL', secret])).toThrow('Valkey customCommand failed');
        expect(log).toHaveBeenCalledWith(expect.objectContaining({ event: 'redisClientCall.errorFromPostMessage', message: 'Valkey customCommand failed' }));
        expect(JSON.stringify(log.mock.calls)).not.toContain(secret);
    });

    it('queues calls during pipeline mode and returns successful worker results', () => {
        const store = new RedisHandlesStore();
        (RedisHandlesStore as any)._pipeline = [];

        const queuedResult = store.redisClientCall('get', 'queued-key');
        expect(queuedResult).toBeUndefined();
        expect((RedisHandlesStore as any)._pipeline).toEqual([['get', ['queued-key']]]);

        (RedisHandlesStore as any)._pipeline = undefined;
        jest.spyOn(Atomics, 'wait').mockReturnValue('ok' as never);
        (RedisHandlesStore as any)._worker = {
            postMessage: ({ id, reply }: any) => {
                reply.postMessage({ id, ok: true, result: 'ok-value' });
            }
        };

        const result = store.redisClientCall('get', 'live-key');
        expect(result).toBe('ok-value');
    });

    it('throws default worker failure message when postMessage error payload is missing', () => {
        const store = new RedisHandlesStore();
        const loggerSpy = jest.spyOn(Logger, 'log').mockImplementation(jest.fn());
        const atomicsSpy = jest.spyOn(Atomics, 'wait');

        (RedisHandlesStore as any)._worker = {
            postMessage: ({ id, reply }: any) => {
                reply.postMessage({ id, ok: false, result: 'fallback' });
            }
        };

        atomicsSpy.mockReturnValueOnce('ok' as never);
        expect(() => store.redisClientCall('get', 'key')).toThrow('GlideClient get failed');
        expect(loggerSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                event: 'redisClientCall.errorFromPostMessage',
                message: 'GlideClient get failed'
            })
        );
    });

    it('always clears pipeline state when a pipeline callback throws', () => {
        const store = new RedisHandlesStore();

        expect(() => {
            store.pipeline(() => {
                throw new Error('pipeline failure');
            });
        }).toThrow('pipeline failure');

        expect((RedisHandlesStore as any)._pipeline).toBeUndefined();
    });
});

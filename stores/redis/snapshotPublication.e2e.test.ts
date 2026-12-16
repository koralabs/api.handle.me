import { deflateSync } from 'zlib';
import { IndexNames, NETWORK, UTxOFunctionName } from '@koralabs/kora-labs-common';
import { registerSnapshotScannerOwner, unregisterSnapshotScannerOwner } from '../../utils/snapshotOwnership';
import { RedisHandlesStore } from './index';
import { getApiCacheTag, getApiIndexKey, getApiMetricsKey, getApiScannerLeaseKey, getApiScannerRecoveryKey, getApiSnapshotGenerationKey } from './keys';

// Real RedisHandlesStore + real Valkey sync worker + disposable local Valkey; only the snapshot HTTP body is faked.
const DIGIT_ONLY_DATUM = '49626967706170610000';
const OWNER = 'scanner-original';
const FOREIGN = '{api:mainnet}:foreign';
const STAGE_PATTERN = `stage:${getApiCacheTag()}:*`;

const snapshot = (datum: unknown = DIGIT_ONLY_DATUM) => ({ slot: 20, hash: 'ab'.repeat(32), utxoSchemaVersion: 1,
    utxos: [{ id: 'new#0', tx_id: 'cd'.repeat(32), index: 0, blockHash: 'ab'.repeat(32), blockNum: 1, slot: 10,
        address: 'addr_test1xyz', lovelace: 100, handles: [], mint: [], metadata: {}, datum }],
    mintingData: {}, verification: { verifiedAgainstChain: true, snapshotMptRootHash: 'ef'.repeat(32),
        chainMptRootHash: 'ef'.repeat(32), network: NETWORK.toLowerCase(), verifiedAtUtc: '2026-10-18T00:00:00Z' } });

describe('snapshot import publication against a real Valkey', () => {
    const store = new RedisHandlesStore();
    const call = (cmd: string, ...args: any[]) => store.redisClientCall(cmd, ...args);
    const handlers = {
        [UTxOFunctionName.ADD_UTXO]: (utxo: any) => store.setHashOnIndex(IndexNames.UTXO, utxo.id, utxo),
        [UTxOFunctionName.UPDATE_HANDLE_INDEXES]: () => {}
    } as any;
    const originalFetch = global.fetch;

    const scanAll = (match: string): string[] => {
        const keys: string[] = [];
        let cursor = '0';
        do {
            const [next, page] = call('scan', cursor, { match, count: 1000 });
            cursor = String(next);
            keys.push(...page.map(String));
        } while (cursor !== '0');
        return keys.sort();
    };
    const dump = (key: string) => {
        const type = String(call('type', key));
        if (type === 'hash') return [type, call('hgetall', key).map((e: any) => [String(e.field), String(e.value)]).sort()];
        if (type === 'set') return [type, call('smembers', key).map(String).sort()];
        if (type === 'zset') return [type, call('zrangeWithScores', key, { start: 0, end: -1 })];
        return [type, String(call('get', key))];
    };
    const image = () => Object.fromEntries([...scanAll(`${getApiCacheTag()}:*`), ...scanAll(STAGE_PATTERN), FOREIGN].map(key => [key, dump(key)]));
    const respond = (value: unknown) => { global.fetch = jest.fn().mockResolvedValue({ status: 200, arrayBuffer: async () => deflateSync(JSON.stringify(value)) }) as any; };
    const wipe = () => {
        const keys = [...scanAll(`${getApiCacheTag()}:*`), ...scanAll(STAGE_PATTERN), FOREIGN];
        if (keys.length) call('del', keys);
    };
    // Lose (or disturb) the loader's fenced state exactly when the store is about to make the given call.
    const interleave = (trigger: (cmd: string, args: any[]) => boolean, act: () => void) => {
        const real = store.redisClientCall.bind(store);
        let fired = false;
        jest.spyOn(store, 'redisClientCall').mockImplementation((cmd: string, ...args: any[]) => {
            if (!fired && (store as any).snapshotFence && (cmd === 'batch' || !(RedisHandlesStore as any)._pipeline) && trigger(cmd, args)) {
                fired = true;
                const fence = (store as any).snapshotFence;
                // The successor is another process: it writes unfenced and outside this store's queued pipeline.
                const queued = (RedisHandlesStore as any)._pipeline;
                (store as any).snapshotFence = undefined;
                (RedisHandlesStore as any)._pipeline = undefined;
                try { act(); } finally { (store as any).snapshotFence = fence; (RedisHandlesStore as any)._pipeline = queued; }
            }
            return real(cmd, ...args);
        });
        return () => fired;
    };

    beforeAll(() => { store.initialize(); });
    beforeEach(() => {
        jest.spyOn(store, 'getUTxOSchemaVersion').mockReturnValue(1);
        jest.spyOn(store, 'getIndexSchemaVersion').mockReturnValue(1);
        wipe();
        registerSnapshotScannerOwner(OWNER);
        call('set', getApiScannerLeaseKey(), OWNER);
        call('set', getApiScannerRecoveryKey(), 'recovery-original');
        call('set', FOREIGN, 'keep');
        call('hset', getApiMetricsKey(), { currentSlot: '7', currentBlockHash: 'original' });
        store.setHashOnIndex(IndexNames.UTXO, 'original#0', { id: 'original#0', datum: 'a0' } as any);
        respond(snapshot());
    });
    afterEach(() => { global.fetch = originalFetch; unregisterSnapshotScannerOwner(OWNER); jest.restoreAllMocks(); });
    afterAll(() => { wipe(); store.destroy(); });

    // Invariant: a valid import replaces the cache, preserves datum bytes, keeps control keys and leaves no staging behind.
    // Failure mode: JSON-parsing digit-only datum bytes into a Number, or leaking staging/loader keys.
    it('publishes a valid snapshot with the datum byte-exact and no staging residue', async () => {
        expect(await store.tryPopulateFromS3UTxOs(handlers)).toEqual({ id: snapshot().hash, slot: 20 });
        expect(String(call('hget', getApiIndexKey(IndexNames.UTXO, 'new#0'), 'datum'))).toBe(DIGIT_ONLY_DATUM);
        expect((store.getHashFromIndex(IndexNames.UTXO, 'new#0') as any).datum).toBe(DIGIT_ONLY_DATUM);
        expect(call('exists', [getApiIndexKey(IndexNames.UTXO, 'original#0')])).toBe(0);
        expect(Object.fromEntries(call('hgetall', getApiMetricsKey()).map((e: any) => [String(e.field), String(e.value)])))
            .toMatchObject({ currentSlot: '20', currentBlockHash: snapshot().hash });
        expect(scanAll(STAGE_PATTERN)).toEqual([]);
        expect(scanAll(`${getApiCacheTag()}:snapshot_loader:*`)).toEqual([getApiSnapshotGenerationKey()]);
        expect(String(call('get', getApiSnapshotGenerationKey()))).toMatch(/^[a-f0-9-]{36}$/);
        expect(String(call('get', getApiScannerLeaseKey()))).toBe(OWNER);
        expect(String(call('get', getApiScannerRecoveryKey()))).toBe('recovery-original');
        expect(String(call('get', FOREIGN))).toBe('keep');
    });

    // Invariant: a numeric (precision-lossy) datum is refused before ownership is claimed.
    // Failure mode: admitting the body and rewriting the cache with a corrupted datum.
    it('refuses a numeric datum before claiming and leaves the whole image untouched', async () => {
        respond(snapshot(49626967706170610000));
        const before = image();
        await expect(store.tryPopulateFromS3UTxOs(handlers)).rejects.toThrow('Invalid or duplicate snapshot UTxO');
        expect(image()).toEqual(before);
    });

    // Invariant: losing the lease at ANY write boundary preserves the prior image and cursor, and never touches the successor.
    // Failure mode (stock): the live namespace is cleared in place before the first replay write, so a later fence refusal strands an empty cache.
    it.each([
        ['first fenced write after admission', (cmd: string) => cmd === 'batch' || cmd === 'hset'],
        ['publication', (cmd: string) => cmd === 'snapshotPublish']
    ])('late ownership loss at %s preserves the prior image and cursor', async (_name, trigger) => {
        const before = image();
        const lease = getApiScannerLeaseKey(); // resolved now: during replay the key builders point at staging
        const fired = interleave(trigger, () => call('set', lease, 'successor'));
        await expect(store.tryPopulateFromS3UTxOs(handlers)).rejects.toThrow(/ownership fence|ownership changed|fence lost/i);
        expect(fired()).toBe(true);
        const after = image();
        expect(after[getApiScannerLeaseKey()]).toEqual(['string', 'successor']);
        after[getApiScannerLeaseKey()] = before[getApiScannerLeaseKey()];
        expect(after).toEqual(before);
        expect(String(call('hget', getApiMetricsKey(), 'currentSlot'))).toBe('7');
    });

    // Invariant: publication re-checks the original metrics image atomically.
    // Failure mode: overwriting a cache that moved on (scanner progress) between claim and swap.
    it('refuses to publish when the original metrics changed after admission', async () => {
        const metrics = getApiMetricsKey();
        const fired = interleave(cmd => cmd === 'snapshotPublish', () => call('hset', metrics, { currentSlot: '8' }));
        await expect(store.tryPopulateFromS3UTxOs(handlers)).rejects.toThrow(/original image changed/);
        expect(fired()).toBe(true);
        expect(String(call('hget', getApiMetricsKey(), 'currentSlot'))).toBe('8');
        expect(call('exists', [getApiIndexKey(IndexNames.UTXO, 'original#0')])).toBe(1);
        expect(call('exists', [getApiIndexKey(IndexNames.UTXO, 'new#0')])).toBe(0);
        expect(scanAll(STAGE_PATTERN)).toEqual([]);
    });
});

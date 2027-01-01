import { createHash } from 'crypto';
import { deflateSync } from 'zlib';
import { IndexNames, NETWORK, UTxOFunctionName } from '@koralabs/kora-labs-common';
import { registerSnapshotScannerOwner, unregisterSnapshotScannerOwner } from '../../utils/snapshotOwnership';
import { RedisHandlesStore } from './index';
import { getApiCacheTag, getApiIndexKey, getApiMetricsKey, getApiScannerLeaseKey, getApiScannerRecoveryKey } from './keys';

const snapshot = () => ({ slot: 20, hash: 'ab'.repeat(32), utxoSchemaVersion: 1,
    utxos: [{ id: 'test#0', tx_id: 'cd'.repeat(32), index: 0, blockHash: 'ab'.repeat(32), blockNum: 1,
        slot: 10, address: 'addr_test1xyz', lovelace: 100, handles: [], mint: [], metadata: {} }],
    mintingData: {}, verification: { verifiedAgainstChain: true, snapshotMptRootHash: 'ef'.repeat(32),
        chainMptRootHash: 'ef'.repeat(32), network: NETWORK.toLowerCase(), verifiedAtUtc: '2026-10-18T00:00:00Z' } });
const progressKey = `${getApiCacheTag()}:snapshot_loader:progress`;
const originalFetch = global.fetch;

function fixture() {
    const db = new Map<string, any>([
        [getApiMetricsKey(), { currentSlot: '7', currentBlockHash: 'original', handleCount: '1' }],
        [getApiIndexKey(IndexNames.UTXO, 'original#0'), { id: 'original#0' }],
        [getApiScannerLeaseKey(), 'scanner-original'], [getApiScannerRecoveryKey(), 'recovery-original']
    ]);
    registerSnapshotScannerOwner('scanner-original');
    const store = new RedisHandlesStore();
    const calls: string[] = [];
    const run = (cmd: string, ...args: any[]): any => {
        calls.push(cmd);
        if (cmd === 'hgetall') return Object.entries(db.get(args[0]) ?? {}).map(([field, value]) => ({ field, value }));
        if (cmd === 'get') return db.get(args[0]) ?? null;
        if (cmd === 'scard') return db.get(args[0])?.size ?? 0;
        if (cmd === 'snapshotClaim') {
            // Real atomic admission is exercised against Valkey in workers/snapshotTransactions.node-test.mjs.
            const { requireEmpty, dataRoots } = args[0];
            return !requireEmpty || ![...db.keys()].some(key => dataRoots.some((root: string) => key === root || key.startsWith(`${root}:`)));
        }
        if (cmd === 'snapshotRelease') return 1;
        if (cmd === 'scan') return ['0', [...db.keys()]];
        if (cmd === 'hset') { db.set(args[0], { ...db.get(args[0]), ...args[1] }); return 1; }
        if (cmd === 'del') { for (const key of args[0]) db.delete(key); return args[0].length; }
        if (cmd === 'sadd') { const value = db.get(args[0]) ?? new Set(); for (const item of args[1]) value.add(item); db.set(args[0], value); return 1; }
        if (cmd === 'batch') return args[0].map(([method, values]: any) => run(method, ...values));
        throw new Error(`Unimplemented database boundary ${cmd}`);
    };
    jest.spyOn(store, 'redisClientCall').mockImplementation(run);
    jest.spyOn(store, 'getUTxOSchemaVersion').mockReturnValue(1);
    jest.spyOn(store, 'getIndexSchemaVersion').mockReturnValue(1);
    const handlers = { [UTxOFunctionName.ADD_UTXO]: (utxo: any) => store.setHashOnIndex(IndexNames.UTXO, utxo.id, utxo),
        [UTxOFunctionName.UPDATE_HANDLE_INDEXES]: () => {} } as any;
    const bytes = deflateSync(JSON.stringify(snapshot()));
    const respond = (value: any = snapshot()) => {
        const compressed = deflateSync(JSON.stringify(value));
        global.fetch = jest.fn().mockImplementation(async () => new Response(compressed));
    };
    respond();
    return { store, db, calls, handlers, bytes, respond, image: () => structuredClone([...db]) };
}
afterEach(() => { global.fetch = originalFetch; unregisterSnapshotScannerOwner('scanner-original'); jest.restoreAllMocks(); });

// Invariant: late invalid DTOs cannot erase old data or metrics, even with valid publisher metadata.
// Restoring clear-before-fetch makes these exact-image assertions fail.
it.each(['schema', 'root', 'late-utxo', 'mint-data', 'decode', 'resume404', 'fresh404-with-original'])('preserves the complete original on %s rejection', async kind => {
    const f = fixture();
    const value: any = snapshot();
    if (kind === 'schema') value.utxoSchemaVersion = 2;
    if (kind === 'root') { delete value.verification.snapshotMptRootHash; delete value.verification.chainMptRootHash; }
    if (kind === 'late-utxo') value.utxos.push({ ...value.utxos[0], id: 'late', lovelace: -1 });
    if (kind === 'mint-data') value.mintingData.alpha = [{ txHash: 'bad', created_slot: 10 }];
    f.respond(value);
    if (kind === 'decode') global.fetch = jest.fn().mockImplementation(async () => new Response('bad gzip'));
    if (kind === 'resume404') f.db.set(progressKey, { mdIdx: '0', utxoIdx: '0', snapshotHash: value.hash });
    if (kind.includes('404')) global.fetch = jest.fn().mockImplementation(async () => new Response(null, { status: 404 }));
    const before = f.image();
    await expect(f.store.tryPopulateFromS3UTxOs(f.handlers)).rejects.toThrow();
    expect(f.image()).toEqual(before);
    expect(f.calls).not.toContain('snapshotClaim');
});

// Invariant: array-shaped Glide progress is decoded and strictly bounded by the complete payload.
// Removing digest/cursor checks makes these invalid resumptions mutate the original.
it.each(['-1', 'NaN', '0.5', '2', ''])('refuses invalid Glide resume cursor %s without mutation', async cursor => {
    const f = fixture();
    f.db.set(progressKey, { mdIdx: '0', utxoIdx: cursor, utxoSchemaVersion: '1', snapshotHash: snapshot().hash,
        snapshotDigest: createHash('sha256').update(f.bytes).digest('hex') });
    const before = f.image();
    await expect(f.store.tryPopulateFromS3UTxOs(f.handlers)).rejects.toThrow(/progress/);
    expect(f.image()).toEqual(before);
});

// Invariant: rejected original-image admission does not invoke any cache mutations.
// Replacing admission with unconditional success causes this test to rewrite metrics.
it('preserves a changed original when admission refuses', async () => {
    const f = fixture();
    const wire = (f.store.redisClientCall as jest.Mock).getMockImplementation()!;
    jest.spyOn(f.store, 'redisClientCall').mockImplementation((cmd, ...args) => cmd === 'snapshotClaim' ? false : wire(cmd, ...args));
    const before = f.image();
    await expect(f.store.tryPopulateFromS3UTxOs(f.handlers)).rejects.toThrow(/ownership changed/);
    expect(f.image()).toEqual(before);
});

// A missing boundary must not turn an empty cache into an unresumable original.
// Without the pre-claim check Preprod persists { slot: 0, id: '' } and refuses the next 404.
it('requires usable genesis on a fresh 404 and preserves controls', async () => {
    const f = fixture();
    f.db.delete(getApiMetricsKey());
    f.db.delete(getApiIndexKey(IndexNames.UTXO, 'original#0'));
    global.fetch = jest.fn().mockImplementation(async () => new Response(null, { status: 404 }));
    if (NETWORK.toLowerCase() === 'preprod') {
        const before = f.image();
        await expect(f.store.tryPopulateFromS3UTxOs(f.handlers)).rejects.toThrow(/no usable genesis/i);
        expect(f.image()).toEqual(before);
        expect(f.calls).not.toContain('snapshotClaim');
        expect(f.calls).not.toContain('scan');
        f.respond();
    }
    const result = await f.store.tryPopulateFromS3UTxOs(f.handlers);
    if (NETWORK.toLowerCase() === 'preprod') expect(result).toEqual({ id: snapshot().hash, slot: 20 });
    expect(result.slot).toBeGreaterThan(0);
    expect(result.id).toMatch(/^[a-f0-9]{64}$/i);
    expect(f.db.get(getApiMetricsKey())).toMatchObject({ currentSlot: String(result.slot), currentBlockHash: result.id });
    expect(f.db.get(getApiScannerLeaseKey())).toBe('scanner-original');
    if (NETWORK.toLowerCase() !== 'preprod') expect(f.calls).not.toContain('scan');
});

// Legacy Preprod wrote zero/empty metrics. Refusal must leave them intact for a later verified retry.
// Requiring empty metrics for a valid 200 would strand this restart indefinitely.
it('recovers an already persisted legacy cursor only when a verified snapshot arrives', async () => {
    const f = fixture();
    f.db.delete(getApiIndexKey(IndexNames.UTXO, 'original#0'));
    f.db.set(getApiMetricsKey(), { currentSlot: '0', currentBlockHash: '', utxoSchemaVersion: '1', indexSchemaVersion: '1' });
    const before = f.image();
    global.fetch = jest.fn(async () => new Response(null, { status: 404 }));
    await expect(f.store.getStartingPoint(f.handlers)).rejects.toThrow('Snapshot unavailable (404)');
    expect(f.image()).toEqual(before);
    f.respond({ ...snapshot(), verification: { ...snapshot().verification, chainMptRootHash: '12'.repeat(32) } });
    await expect(f.store.getStartingPoint(f.handlers)).rejects.toThrow();
    expect(f.image()).toEqual(before);
    expect(f.calls).not.toContain('snapshotClaim');
    f.respond();
    await expect(f.store.getStartingPoint(f.handlers)).resolves.toEqual({ slot: 20, id: snapshot().hash });
    expect(f.db.get(getApiMetricsKey())).toMatchObject({ currentSlot: '20', currentBlockHash: snapshot().hash });
    expect(f.db.get(getApiIndexKey(IndexNames.UTXO, 'test#0'))).toMatchObject({ lovelace: '100' });
    expect(f.db.get(getApiScannerRecoveryKey())).toBe('recovery-original');
    expect(f.db.get(getApiScannerLeaseKey())).toBe('scanner-original');
    expect(f.db.has(progressKey)).toBe(false);
});

// An empty cursor is not proof of an empty data namespace. Dropping the worker's empty-data
// check lets an unorderable snapshot silently replace surviving UTxOs.
it('does not wipe surviving data behind a legacy zero cursor', async () => {
    const f = fixture();
    f.db.set(getApiMetricsKey(), { currentSlot: '0', currentBlockHash: '', utxoSchemaVersion: '1', indexSchemaVersion: '1' });
    const before = f.image();
    await expect(f.store.getStartingPoint(f.handlers)).rejects.toThrow(/original cache preserved/);
    expect(f.image()).toEqual(before);
    expect(f.calls).not.toContain('del');
});

// A verified file is not proof of forward progress. Without a cursor check a failed-resume
// retry or a schema refresh replaces newer data with a stale or conflicting snapshot.
it.each(['older', 'fork', 'zero', 'schema-refresh'])('refuses %s snapshot without touching the cached image', async kind => {
    const f = fixture();
    f.db.set(getApiMetricsKey(), { currentSlot: '20', currentBlockHash: 'ef'.repeat(32),
        utxoSchemaVersion: kind === 'schema-refresh' ? '0' : '1', indexSchemaVersion: '1' });
    if (kind === 'zero') f.db.set(getApiMetricsKey(), { currentSlot: '0', currentBlockHash: '', utxoSchemaVersion: '1' });
    const before = f.image();
    const slot = kind === 'zero' ? 0 : kind === 'fork' ? 20 : 19;
    f.respond({ ...snapshot(), slot, utxos: kind === 'zero' ? [] : snapshot().utxos });
    await expect(f.store.getStartingPoint(f.handlers, kind !== 'schema-refresh')).rejects.toThrow(/snapshot cursor/i);
    expect(f.image()).toEqual(before);
    expect(f.calls).not.toContain('snapshotClaim');
});

// A schema refresh may rebuild exactly the same block. Rejecting all equal slots would strand it.
it('allows a verified schema refresh at the identical cursor', async () => {
    const f = fixture();
    f.db.set(getApiMetricsKey(), { currentSlot: '20', currentBlockHash: snapshot().hash, utxoSchemaVersion: '0' });
    await expect(f.store.getStartingPoint(f.handlers)).resolves.toEqual({ slot: 20, id: snapshot().hash });
    expect(f.db.get(getApiMetricsKey())).toMatchObject({ utxoSchemaVersion: '1', currentSlot: '20', currentBlockHash: snapshot().hash });
    expect(f.db.get(getApiIndexKey(IndexNames.UTXO, 'test#0'))).toMatchObject({ lovelace: '100' });
});

// Invariant: observing another invocation's scanner token is not ownership.
// Removing the registration check makes this invocation clear the cache.
it('refuses an unowned scanner lease without touching the original', async () => {
    const f = fixture();
    unregisterSnapshotScannerOwner('scanner-original');
    const before = f.image();
    await expect(f.store.tryPopulateFromS3UTxOs(f.handlers)).rejects.toThrow(/another invocation/);
    expect(f.image()).toEqual(before);
    expect(f.calls).not.toContain('snapshotClaim');
});

// Invariant: valid imports publish replayed UTxOs while preserving scanner/control ownership.
// Broad namespace deletion removes the two control keys and fails these assertions.
it('replays a fully validated snapshot and preserves control keys', async () => {
    const f = fixture();
    expect(await f.store.tryPopulateFromS3UTxOs(f.handlers)).toEqual({ id: snapshot().hash, slot: 20 });
    expect(f.db.get(getApiIndexKey(IndexNames.UTXO, 'test#0'))).toMatchObject({ id: 'test#0', lovelace: '100' });
    expect(f.db.has(getApiIndexKey(IndexNames.UTXO, 'original#0'))).toBe(false);
    expect(f.db.get(getApiScannerLeaseKey())).toBe('scanner-original');
    expect(f.db.get(getApiScannerRecoveryKey())).toBe('recovery-original');
    expect(f.db.get(getApiMetricsKey())).toMatchObject({ currentSlot: '20', currentBlockHash: snapshot().hash });
    expect(f.db.has(progressKey)).toBe(false);
});

import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import { types } from 'util';
import { deflateSync } from 'zlib';
import { HANDLE_POLICIES, IndexNames, NETWORK, UTxOFunctionName } from '@koralabs/kora-labs-common';
import { HandlesRepository } from '../../repositories/handlesRepository';
import { registerSnapshotScannerOwner, unregisterSnapshotScannerOwner } from '../../utils/snapshotOwnership';
import { RedisHandlesStore } from './index';
import { getApiCacheTag, getApiIndexKey, getApiIndexRootKey, getApiMetricsKey, getApiScannedBlocksKey, getApiScannerLeaseKey, getApiScannerRecoveryKey } from './keys';

const snapshot = () => ({ slot: 20, hash: 'ab'.repeat(32), utxoSchemaVersion: 1,
    utxos: [{ id: 'test#0', tx_id: 'cd'.repeat(32), index: 0, blockHash: 'ab'.repeat(32), blockNum: 1,
        slot: 10, address: 'addr_test1xyz', lovelace: 100, handles: [], mint: [], metadata: {} }],
    mintingData: {}, verification: { verifiedAgainstChain: true, snapshotMptRootHash: 'ef'.repeat(32),
        chainMptRootHash: 'ef'.repeat(32), network: NETWORK.toLowerCase(), verifiedAtUtc: '2026-10-18T00:00:00Z' } });
const progressKey = `${getApiCacheTag()}:snapshot_loader:progress`;
const originalFetch = global.fetch;

function fixture(options: { realPipeline?: boolean; publishMode?: 'fail-before' | 'lost-after' | 'unknown-return' | 'refused' | 'pending-missing-metrics' } = {}) {
    const db = new Map<string, any>([
        [getApiMetricsKey(), { currentSlot: '7', currentBlockHash: 'original', handleCount: '1' }],
        [getApiIndexKey(IndexNames.UTXO, 'original#0'), { id: 'original#0' }],
        [getApiScannerLeaseKey(), 'scanner-original'], [getApiScannerRecoveryKey(), 'recovery-original']
    ]);
    registerSnapshotScannerOwner('scanner-original');
    const store = new RedisHandlesStore();
    const calls: string[] = [];
    let publishMode = options.publishMode;
    const writes: { cmd: string; args: any[] }[] = [];
    const writeBatches: { cmd: string; args: any[] }[][] = [];
    let activeBatch: { cmd: string; args: any[] }[] | undefined;
    let stagedAtPublication: [string, any][] = [];
    const run = (cmd: string, ...args: any[]): any => {
        calls.push(cmd);
        if ((typeof args[0] === 'string' && args[0].startsWith('stage:') && !['hgetall', 'hget', 'get', 'smembers', 'scard', 'zrange', 'zrangeWithScores', 'snapshotDropStage'].includes(cmd)) ||
            (cmd === 'del' && Array.isArray(args[0]) && args[0].some((key: string) => key.startsWith('stage:')))) {
            const entry = { cmd, args: structuredClone(args) };
            writes.push(entry);
            if (activeBatch) activeBatch.push(entry); else writeBatches.push([entry]);
        }
        if (cmd === 'hgetall') return Object.entries(db.get(args[0]) ?? {}).map(([field, value]) => ({ field, value }));
        if (cmd === 'get') return db.get(args[0]) ?? null;
        if (cmd === 'scard') return db.get(args[0])?.size ?? 0;
        if (cmd === 'snapshotClaim') return true; // Real atomic admission is exercised against Valkey in workers/snapshotTransactions.node-test.mjs.
        if (cmd === 'snapshotRelease') return 1;
        if (cmd === 'scan') return ['0', [...db.keys()].filter(key => key.startsWith(args[1].match.slice(0, -1)))];
        if (cmd === 'snapshotDropStage') { for (const key of [...db.keys()]) if (key.startsWith(`${args[0]}:`)) db.delete(key); return 1; }
        // The real fenced swap is exercised against Valkey by the loopback HTTP harness; here it only moves this owner's staged keys.
        if (cmd === 'snapshotPublish') {
            const { liveTag, stageTag, liveRoots } = args[0];
            stagedAtPublication = structuredClone([...db].filter(([key]) => key.startsWith(`${stageTag}:`)));
            if (publishMode === 'fail-before') throw new Error('modeled unknown publication reply');
            if (publishMode === 'unknown-return') return undefined;
            if (publishMode === 'refused') return -2;
            if (publishMode === 'pending-missing-metrics') {
                db.set(`${liveTag}:snapshot_loader:publication_pending`, 'other-ticket');
                db.delete(`${stageTag}:metrics`);
                return -1;
            }
            for (const key of [...db.keys()]) if (liveRoots.some((root: string) => key === root || key.startsWith(`${root}:`))) db.delete(key);
            for (const key of [...db.keys()]) if (key.startsWith(`${stageTag}:`)) { db.set(`${liveTag}:${key.slice(stageTag.length + 1)}`, db.get(key)); db.delete(key); }
            if (publishMode === 'lost-after') throw new Error('modeled unknown publication reply');
            return 1;
        }
        if (cmd === 'hset') { db.set(args[0], { ...db.get(args[0]), ...args[1] }); return 1; }
        if (cmd === 'del') { for (const key of args[0]) db.delete(key); return args[0].length; }
        if (cmd === 'sadd') { const value = db.get(args[0]) ?? new Set(); for (const item of args[1]) value.add(item); db.set(args[0], value); return 1; }
        if (cmd === 'srem') { const value = db.get(args[0]); if (value) for (const item of args[1]) value.delete(item); return 1; }
        if (cmd === 'smembers') return db.get(args[0]) ?? new Set();
        if (cmd === 'zrem') { const value = db.get(args[0]); if (value) value.delete(args[1]); return 1; }
        if (cmd === 'zadd') { const value = db.get(args[0]) ?? new Map(); for (const item of args[1]) value.set(item.element, item.score); db.set(args[0], value); return 1; }
        if (cmd === 'zremRangeByScore') { const value = db.get(args[0]); if (value) for (const [member, score] of value) if (score === args[1].value) value.delete(member); return 1; }
        if (cmd === 'batch') {
            const batch: { cmd: string; args: any[] }[] = [];
            activeBatch = batch;
            try { return args[0].map(([method, values]: any) => run(method, ...values)); }
            finally { activeBatch = undefined; if (batch.length) writeBatches.push(batch); }
        }
        throw new Error(`Unimplemented database boundary ${cmd}`);
    };
    if (options.realPipeline) jest.spyOn(store as any, 'dispatch').mockImplementation(run as (...args: unknown[]) => any);
    else jest.spyOn(store, 'redisClientCall').mockImplementation(run);
    jest.spyOn(store, 'getUTxOSchemaVersion').mockReturnValue(1);
    jest.spyOn(store, 'getIndexSchemaVersion').mockReturnValue(1);
    const handlers = { [UTxOFunctionName.ADD_UTXO]: (utxo: any) => store.setHashOnIndex(IndexNames.UTXO, utxo.id, utxo),
        [UTxOFunctionName.UPDATE_HANDLE_INDEXES]: () => {} } as any;
    const bytes = deflateSync(JSON.stringify(snapshot()));
    const respond = (value: any = snapshot()) => {
        const compressed = deflateSync(JSON.stringify(value));
        global.fetch = jest.fn().mockResolvedValue({ status: 200, arrayBuffer: async () => compressed });
    };
    respond();
    return { store, db, calls, writes, writeBatches, handlers, bytes, respond,
        setPublishMode: (mode: typeof publishMode) => { publishMode = mode; },
        stagedAtPublication: () => stagedAtPublication, image: () => structuredClone([...db]) };
}
afterEach(() => { global.fetch = originalFetch; unregisterSnapshotScannerOwner('scanner-original'); jest.restoreAllMocks(); });

function verifyCapturedReplayWithTicket(writes: { cmd: string; args: any[] }[], batches: { cmd: string; args: any[] }[][], staged: [string, any][]) {
    const quote = (value: unknown) => `"${[...Buffer.from(String(value))].map(byte => `\\${String(byte).padStart(3, '0')}`).join('')}"`;
    const bound = (value: any) => typeof value === 'object' && value !== null
        ? `${value.isInclusive === false ? '(' : ''}${value.value}` : String(value);
    const encodeOperation = ({ cmd, args }: { cmd: string; args: any[] }) => {
        const match = /^stage:\{api:preview\}:[^:]+/.exec(args[0]);
        if (!match) throw new Error('Captured write is outside Preview staging');
        const key = args[0].slice(match[0].length);
        let items: unknown[];
        if (cmd === 'hset') items = Object.entries(args[1]).flatMap(([field, value]) => [field, value]);
        else if (cmd === 'sadd' || cmd === 'srem') items = args[1];
        else if (cmd === 'zadd') items = args[1].flatMap(({ score, element }: any) => [score, element]);
        else if (cmd === 'zrem') items = Array.isArray(args[1]) ? args[1] : [args[1]];
        else if (cmd === 'zremRangeByScore' || cmd === 'zremRangeByRank') items = [bound(args[1]), bound(args[2])];
        else throw new Error(`Unsupported captured snapshot write: ${cmd}`);
        const redisCommand = ({ zremRangeByScore: 'ZREMRANGEBYSCORE', zremRangeByRank: 'ZREMRANGEBYRANK' } as Record<string, string>)[cmd] ?? cmd.toUpperCase();
        return `{cmd=${quote(redisCommand)},key=${quote(key)},args={${items.map(quote).join(',')}}}`;
    };
    expect(batches.flat()).toEqual(writes);
    const operations = writes.map(encodeOperation);
    const batchSource = batches.map(batch => `{${batch.map(encodeOperation).join(',')}}`).join(',');
    const expected = staged.map(([fullKey, value]) => {
        const match = /^stage:\{api:preview\}:[^:]+/.exec(fullKey);
        if (!match) throw new Error('Staged key is outside Preview staging');
        const kind = types.isSet(value) ? 'set' : types.isMap(value) ? 'zset' : 'hash';
        const entries: [unknown, unknown][] = types.isSet(value) ? [...value].map(member => [member, true])
            : types.isMap(value) ? [...value] : Object.entries(value);
        return `{key=${quote(fullKey.slice(match[0].length))},kind=${quote(kind)},values={${entries.map(([key, val]) => `[${quote(key)}]=${val === true ? 'true' : kind === 'zset' ? Number(val) : quote(val)}`).join(',')}}}`;
    });
    const source = `local replay=dofile('stores/redis/snapshotStageBatch.fake-replay.lua')\nreplay({${operations.join(',')}},{${expected.join(',')}},{${batchSource}})\n`;
    const result = spawnSync('lua', ['-'], { input: source, encoding: 'utf8' });
    expect({ status: result.status, stdout: result.stdout, stderr: result.stderr }).toEqual({ status: 0,
        stdout: 'captured replay sealed including 3 absent targets; unsupported, partial and late controls held\n', stderr: '' });
}

// Invariant: late invalid DTOs cannot erase old data or metrics, even with valid publisher metadata.
// Restoring clear-before-fetch makes these exact-image assertions fail.
it.each(['schema', 'root', 'late-utxo', 'numeric-datum', 'mint-data', 'decode', 'resume404', 'fresh404-with-original'])('preserves the complete original on %s rejection', async kind => {
    const f = fixture();
    const value: any = snapshot();
    if (kind === 'schema') value.utxoSchemaVersion = 2;
    if (kind === 'root') { delete value.verification.snapshotMptRootHash; delete value.verification.chainMptRootHash; }
    if (kind === 'late-utxo') value.utxos.push({ ...value.utxos[0], id: 'late', lovelace: -1 });
    if (kind === 'numeric-datum') value.utxos[0].datum = 49626967706170610000; // precision-lossy JSON number, not the CBOR hex string
    if (kind === 'mint-data') value.mintingData.alpha = [{ txHash: 'bad', created_slot: 10 }];
    f.respond(value);
    if (kind === 'decode') global.fetch = jest.fn().mockResolvedValue({ status: 200, arrayBuffer: async () => Buffer.from('bad gzip') });
    if (kind === 'resume404') f.db.set(progressKey, { mdIdx: '0', utxoIdx: '0', snapshotHash: value.hash });
    if (kind.includes('404')) global.fetch = jest.fn().mockResolvedValue({ status: 404 });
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

// Invariant: an unknown publication result never authorizes deleting remaining private staging.
// Restoring unconditional finally cleanup removes the pre-publication evidence and fails these assertions.
it.each(['fail-before', 'unknown-return', 'lost-after'] as const)('unknown publication %s retains any remaining staging', async mode => {
    const f = fixture({ realPipeline: true, publishMode: mode });
    await expect(f.store.tryPopulateFromS3UTxOs(f.handlers)).rejects.toThrow(mode === 'unknown-return' ? 'outcome unknown' : 'modeled unknown publication reply');
    expect(f.stagedAtPublication().length).toBeGreaterThan(0);
    const staged = [...f.db.keys()].filter(key => key.startsWith('stage:'));
    if (mode === 'lost-after') expect(staged).toEqual([]); // the fake swap already moved the data
    else {
        expect(staged.sort()).toEqual(f.stagedAtPublication().map(([key]) => key).sort());
        for (const [key, value] of f.stagedAtPublication()) expect(f.db.get(key)).toEqual(value);
    }
    expect(f.calls).not.toContain('snapshotDropStage');
    expect(f.calls.at(-1)).toBe('snapshotRelease'); // fake boundary records the release request only
    expect(f.db.get(getApiMetricsKey()).currentBlockHash).toBe(mode === 'lost-after' ? snapshot().hash : 'original');
});

// Invariant: a successor must not erase private evidence retained by an uncertain prior attempt.
// Replacing the owner-specific SCAN pattern with the old all-stage pattern deletes these exact keys and fails the test.
it('a later import preserves staged evidence from an unknown prior outcome', async () => {
    const f = fixture({ realPipeline: true, publishMode: 'fail-before' });
    await expect(f.store.tryPopulateFromS3UTxOs(f.handlers)).rejects.toThrow('modeled unknown publication reply');
    const retained = f.stagedAtPublication();
    expect(retained.length).toBeGreaterThan(0);
    f.setPublishMode(undefined);
    const result = await f.store.tryPopulateFromS3UTxOs(f.handlers);
    expect(result.id).toBe(snapshot().hash);
    for (const [key, value] of retained) expect(f.db.get(key)).toEqual(value);
    expect(f.db.get(getApiMetricsKey()).currentBlockHash).toBe(snapshot().hash);
});

it('characterizes pending-ticket stage cleanup after a modeled missing-metrics reply', async () => {
    // Unsafe characterization: a pending ticket does not prevent this fake cleanup request.
    // Preserving stage on an unresolved pending attempt must replace the deletion assertion.
    const f = fixture({ realPipeline: true, publishMode: 'pending-missing-metrics' });
    await expect(f.store.tryPopulateFromS3UTxOs(f.handlers)).rejects.toThrow();
    const pending = `${getApiCacheTag()}:snapshot_loader:publication_pending`;
    expect(f.db.get(pending)).toBe('other-ticket');
    const staged = f.stagedAtPublication();
    expect(staged.some(([key]) => key.startsWith(`stage:${getApiCacheTag()}:`) && !key.endsWith(':metrics'))).toBe(true);
    expect(f.calls).toContain('snapshotDropStage');
    expect([...f.db.keys()].filter(key => key.startsWith(`stage:${getApiCacheTag()}:`))).toEqual([]);
    expect(f.db.get(getApiMetricsKey())).toMatchObject({ currentBlockHash: 'original', currentSlot: '7' });
});

// This fake refusal exercises current cleanup behavior, not safe custody under a pending ticket.
it('cleans private staging after a definite ticket refusal', async () => {
    const f = fixture({ realPipeline: true, publishMode: 'refused' });
    await expect(f.store.tryPopulateFromS3UTxOs(f.handlers)).rejects.toThrow('held by a pending publication ticket');
    expect(f.calls).toContain('snapshotDropStage');
    expect([...f.db.keys()].filter(key => key.startsWith('stage:'))).toEqual([]);
    expect(f.db.get(getApiMetricsKey()).currentBlockHash).toBe('original');
});

// Invariant: only an absent original may initialize genesis; control keys are not data.
// Requiring a snapshot for all404 breaks this supported empty boot edge case.
it('initializes fresh404 genesis with no original data and preserves controls', async () => {
    const f = fixture();
    f.db.delete(getApiMetricsKey());
    f.db.delete(getApiIndexKey(IndexNames.UTXO, 'original#0'));
    global.fetch = jest.fn().mockResolvedValue({ status: 404 });
    const result = await f.store.tryPopulateFromS3UTxOs(f.handlers);
    expect(result.slot).toBeGreaterThan(0);
    expect(f.db.get(getApiMetricsKey())).toMatchObject({ currentSlot: String(result.slot), currentBlockHash: result.id });
    expect(f.db.get(getApiScannerLeaseKey())).toBe('scanner-original');
    expect(f.calls).not.toContain('scan');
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

// Invariant: actual repository replay preserves the snapshot UTxO, mint set,
// scanned-block order and metrics across their different Redis types.
// Omitting any of these writes makes the corresponding state assertion fail.
it('replays real repository writes for a representative snapshot over the fake transport', async () => {
    const f = fixture();
    const value: any = snapshot();
    value.mintingData.alice = [{ created_slot: 10, txHash: 'cd'.repeat(32), metadata: {} }];
    value.scannedBlocks = [{ slot: 10, hash: 'ab'.repeat(32) }];
    f.respond(value);
    const repository = new HandlesRepository(f.store);
    const handlers = { [UTxOFunctionName.ADD_UTXO]: repository.addUTxO.bind(repository),
        [UTxOFunctionName.UPDATE_HANDLE_INDEXES]: repository.updateHandleIndexes.bind(repository) } as any;
    expect(await f.store.tryPopulateFromS3UTxOs(handlers)).toEqual({ id: value.hash, slot: value.slot });
    expect(f.db.get(getApiIndexKey(IndexNames.UTXO, 'test#0'))).toMatchObject({ id: 'test#0', lovelace: '100' });
    expect(f.db.get(getApiIndexRootKey(IndexNames.UTXO_SLOT))).toEqual(new Map([['test#0', 10]]));
    expect([...f.db.get(getApiIndexKey(IndexNames.MINT, 'alice'))].map(item => JSON.parse(item))).toEqual(value.mintingData.alice);
    expect(f.db.get(getApiScannedBlocksKey())).toEqual(new Map([['ab'.repeat(32), 10]]));
    expect(f.db.get(getApiMetricsKey())).toMatchObject({ currentSlot: '20', currentBlockHash: value.hash });
});

// Invariant: real replay of a Handle-bearing UTxO restores the Handle's owner
// and its search indexes, not just the UTxO. Removing updateHandleIndexes
// leaves these observable Handle and index assertions empty.
it('replays a Handle-bearing snapshot through the real repository over the fake transport', async () => {
    const f = fixture({ realPipeline: true });
    const value: any = snapshot();
    const address = 'addr_test1qzdzhdzf9ud8k2suzryvcdl78l3tfesnwp962vcuh99k8z834r3hjynmsy2cxpc04a6dkqxcsr29qfl7v9cmrd5mm89qfmc97q';
    const policy = Object.keys(HANDLE_POLICIES.preview)[0];
    const token = '000de140616c696365';
    value.utxos[0].address = address;
    value.utxos[0].handles = [[policy, [token]]];
    value.utxos[0].mint = [[policy, [token]]];
    value.mintingData.alice = [{ created_slot: 10, txHash: 'cd'.repeat(32), metadata: {} }];
    f.respond(value);
    const repository = new HandlesRepository(f.store);
    const handlers = { [UTxOFunctionName.ADD_UTXO]: repository.addUTxO.bind(repository),
        [UTxOFunctionName.UPDATE_HANDLE_INDEXES]: repository.updateHandleIndexes.bind(repository) } as any;
    expect(await f.store.tryPopulateFromS3UTxOs(handlers)).toEqual({ id: value.hash, slot: value.slot });
    expect(f.db.get(getApiIndexKey(IndexNames.UTXO, 'test#0'))).toMatchObject({ id: 'test#0', address });
    expect(f.db.get(getApiIndexKey(IndexNames.HANDLE, 'alice'))).toMatchObject({ name: 'alice', utxo: 'test#0' });
    expect(f.db.get(getApiIndexKey(IndexNames.ADDRESS, address))).toContain('alice');
    expect(f.db.get(getApiIndexRootKey(IndexNames.SLOT))).toEqual(new Map([['alice', 10]]));
    expect(f.db.get(getApiMetricsKey())).toMatchObject({ currentSlot: '20', currentBlockHash: value.hash });
    expect(f.calls).toEqual(expect.arrayContaining(['hset', 'sadd', 'srem', 'zadd', 'zrem']));
    expect(f.writeBatches.some(batch => batch.length > 1)).toBe(true);
    expect(f.writeBatches.length).toBeGreaterThan(1);
    verifyCapturedReplayWithTicket(f.writes, f.writeBatches, f.stagedAtPublication());

    // Negative control: the real repository refuses to replay this Handle when
    // its required minting data is absent, before the fake publisher is called.
    const missing = fixture({ realPipeline: true });
    const incomplete = structuredClone(value); incomplete.mintingData = {};
    missing.respond(incomplete);
    const missingRepo = new HandlesRepository(missing.store);
    const missingHandlers = { [UTxOFunctionName.ADD_UTXO]: missingRepo.addUTxO.bind(missingRepo),
        [UTxOFunctionName.UPDATE_HANDLE_INDEXES]: missingRepo.updateHandleIndexes.bind(missingRepo) } as any;
    await expect(missing.store.tryPopulateFromS3UTxOs(missingHandlers)).rejects.toThrow('No minting data found for alice');
    expect(missing.calls).not.toContain('snapshotPublish');
    expect(missing.db.get(getApiIndexKey(IndexNames.UTXO, 'original#0'))).toEqual({ id: 'original#0' });
    expect(missing.db.get(getApiMetricsKey())).toMatchObject({ currentSlot: '7', currentBlockHash: 'original' });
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

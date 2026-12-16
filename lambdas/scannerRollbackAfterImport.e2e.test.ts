import { IndexNames, LockedLambdaReason } from '@koralabs/kora-labs-common';
import { HandlesRepository } from '../repositories/handlesRepository';
import { RedisHandlesStore } from '../stores/redis';
import { getApiCacheKey, getApiScannerLeaseKey, getApiScannerRecoveryKey } from '../stores/redis/keys';
import { buildHandleSetMptRootHash } from '../utils/snapshotVerification';
import { address, hex, koiosMintTx, policy, preforkBlockHash, serveSnapshot, snapshotBytes, snapshotHash, utxo } from './scannerRecoveryFixtures';

process.env.SNAPSHOT_BASE_URL = 'https://snapshots.invalid';
process.env.NETWORK = 'preview';
process.env.SCANNER_CHAIN_SOURCE = 'demeter';
process.env.KOIOS_API_BEARER_TOKEN = 'offline-rewind';
jest.mock('../services/demeter/utxorpc.service', () => ({ ...jest.requireActual('../services/demeter/utxorpc.service'), scanDemeterBlocks: jest.fn() }));
import * as demeter from '../services/demeter/utxorpc.service';

const { lambdaHandler } = require('./scanner');
const { runSideload } = require('./scanner.app');
const scanDemeterBlocks = demeter.scanDemeterBlocks as jest.Mock;

// Canonical chain: the snapshot's own pre-fork block (slot 90) survives; the snapshot cursor block (slot 100) does not.
const replacement = { hash: 'a2'.repeat(32), slot: 100, height: 901, tx_count: 1, previous_block: preforkBlockHash };
const canonical = [
    { hash: preforkBlockHash, slot: 90, height: 900, tx_count: 0 },
    replacement,
    { hash: 'c1'.repeat(32), slot: 5000, height: 902, tx_count: 0, previous_block: replacement.hash },
    { hash: 'c2'.repeat(32), slot: 9100, height: 903, tx_count: 0, previous_block: 'c1'.repeat(32) }
];

describe('scanner rollback after a snapshot import (real Valkey; provider and snapshot HTTP fixtures)', () => {
    const store = new RedisHandlesStore();
    const repo = new HandlesRepository(store);
    const orphan = utxo('forkonly', 100, snapshotHash);
    const oldest = canonical[0];
    const tip = canonical.at(-1)!;
    const replayed = koiosMintTx('replayed', replacement.hash, replacement.slot, replacement.height);
    let replay = false;
    let partial = false;
    let brokenParent = false;
    let lost = false;
    let tipReads = 0;
    let assetUtxos: unknown[] = [];
    let tipMoved = false;
    let applied = true;
    let held = false;
    let canonicalParent = oldest;
    const movedTxHash = 'f0'.repeat(32);
    const movedTx = () => {
        const tx = koiosMintTx('forkonly', canonicalParent.hash, canonicalParent.slot, canonicalParent.height);
        return { ...tx, valid_contract: applied, tx_hash: movedTxHash, outputs: tx.outputs.map((o) => ({ ...o, tx_hash: movedTxHash })) };
    };
    const proof = () => ({ tx_hash: movedTxHash, tx_index: 0, address, block_height: canonicalParent.height, value: '1000000', is_spent: false,
        asset_list: [{ policy_id: policy, asset_name: hex('forkonly'), quantity: '1' }] });
    const tick = () => lambdaHandler({} as AWSLambda.ALBEvent, {} as AWSLambda.Context);
    const projection = () => ({ handle: repo.getHandle('forkonly'), output: repo.getUTxO(orphan.id),
        holder: [...store.getValuesFromIndexedSet(IndexNames.ADDRESS, address) ?? []].sort(), mint: [...repo.getHandleMintingData('forkonly')],
        ledger: store.listAllScannedBlocks(), current: repo.getMetrics().currentBlockHash, slot: repo.getMetrics().currentSlot, root: store.getMptRootHash() });

    beforeAll(async () => { await repo.initialize(); });
    afterAll(() => repo.destroy());
    beforeEach(async () => {
        store.redisClientCall('del', [getApiScannerRecoveryKey(), getApiScannerLeaseKey(), getApiCacheKey('snapshot_loader:progress')]);
        repo.rollBackToGenesis();
        scanDemeterBlocks.mockReset();
        assetUtxos = [];
        replay = partial = brokenParent = lost = tipMoved = held = false;
        applied = true;
        canonicalParent = oldest;
        tipReads = 0;
        serveSnapshot(200, snapshotBytes());
        await runSideload('reimport');
        // The snapshot's cursor block was later rolled back; a scan already applied a Handle from it.
        repo.addUTxOsWithMintDataAndUpdateIndexes([orphan]);
        store.recordScannedBlock(90, preforkBlockHash);
        store.recordScannedBlock(100, snapshotHash);
        store.setMptRootHash(await buildHandleSetMptRootHash(['prefork', 'forkonly']));
        jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
            const url = new URL(String(input));
            let result: unknown;
            let status = 200;
            if (url.hostname === 'cardano-preview.blockfrost-m1.dmtr.host') {
                const [, , segment, sub] = url.pathname.split('/');
                if (url.pathname === '/blocks/latest') result = { ...tip, confirmations: 0 };
                else if (sub === 'next' && /^-?\d+$/.test(segment)) result = canonical.filter((b) => b.height >= Number(segment)).map((b, i) => ({ ...b, ...(brokenParent && b.hash === replacement.hash ? { previous_block: 'ff'.repeat(32) } : {}), confirmations: 50 - i }));
                else if (segment === snapshotHash) status = 404;
                else if (sub === 'next' && canonical.some((b) => b.hash === segment)) result = replay && segment === preforkBlockHash ? [replacement] : [];
                else if (canonical.some((b) => b.hash === segment)) result = { hash: segment };
            } else if (url.hostname === 'preview.koios.rest') {
                if (url.pathname === '/api/v1/tip') {
                    if (++tipReads === 2 && lost) {
                        store.redisClientCall('set', getApiScannerLeaseKey(), 'successor');
                        repo.setMetrics({ lockLambdas: LockedLambdaReason.REINDEX, lockLambdasTimestamp: 98765 });
                    }
                    result = [{ hash: tipReads === 2 && tipMoved ? 'd0'.repeat(32) : tip.hash, abs_slot: tip.slot, block_no: tip.height }];
                } else if (url.pathname === '/api/v1/asset_utxos') {
                    expect(new Headers(init?.headers).get('prefer')).toBe('count=exact');
                    const { _asset_list } = JSON.parse(String(init?.body));
                    expect(_asset_list).toContainEqual([policy, hex('forkonly')]);
                    expect(_asset_list).toContainEqual([policy, Buffer.from('forkonly').toString('hex')]);
                    if (held) return new Response('{"message":"quota held"}', { status: 429, headers: { 'Retry-After': '60' } });
                    result = assetUtxos;
                }
                else if (url.pathname === '/api/v1/block_txs') result = replay ? [{ block_hash: replacement.hash, tx_hash: replayed.tx_hash }] : [];
                else if (url.pathname === '/api/v1/tx_info') result = replay ? [replayed] : [movedTx()];
            }
            if (status === 404) return new Response('{}', { status });
            if (result === undefined) throw new Error(`unexpected fixture request: ${url}`);
            const headers = new Headers({ 'Content-Type': 'application/json' });
            if (new Headers(init?.headers).get('prefer') === 'count=exact' && Array.isArray(result)) {
                const missing = partial && url.pathname.endsWith('/asset_utxos');
                headers.set('content-range', missing ? '*/1' : result.length ? `0-${result.length - 1}/${result.length}` : '*/0');
            }
            return new Response(JSON.stringify(result), { headers });
        });
    });
    afterEach(() => jest.restoreAllMocks());

    // Invariant: a rebuilt cursor on a fork the provider no longer has rewinds to the canonical predecessor and drops
    // only that fork's state; snapshot Handles on canonical blocks survive.
    // Failure caught: resuming Demeter from a dead intersect, or keeping fork-only Handles after the rewind.
    // Negative control: stock removes the fork-only UTxO but leaves the Handle pointing at it.
    // Note: an orphaned cursor reaches this rewind by two routes (the canonical-hash check, or the empty forward
    // scan's stale-head fallback); the test pins the outcome, not which route fired.
    it('rewinds the orphaned snapshot cursor and removes fork-only Handles', async () => {
        expect(repo.getHandle('forkonly')?.utxo).toBe(orphan.id);
        await tick();

        expect(scanDemeterBlocks).not.toHaveBeenCalled();
        expect(repo.getMetrics()).toMatchObject({ currentSlot: 90, currentBlockHash: preforkBlockHash, lockLambdas: LockedLambdaReason.UNLOCKED });
        expect(repo.getUTxO(utxo('forkonly', 100, snapshotHash).id) ?? null).toBeNull();
        expect(repo.getHandle('prefork')?.utxo).toBe(utxo('prefork', 90, preforkBlockHash).id);
        expect(repo.getHandle('forkonly') ?? null).toBeNull();
        expect(projection()).toMatchObject({ holder: ['prefork'], mint: [], ledger: [{ slot: 90, hash: preforkBlockHash }], root: await buildHandleSetMptRootHash(['prefork']) });
        expect(store.getValuesFromOrderedSet(IndexNames.UTXO_SLOT, 100)).not.toContain(orphan.id);
        expect(store.getScoresFromOrderedSet(IndexNames.HOLDER_COUNT, [repo.getHandle('prefork')!.holder])).toEqual([1]);

        // Replay must start at the shared predecessor, including the previously unseen block at the old slot.
        replay = true;
        await tick();
        expect(repo.getHandle('replayed')).toMatchObject({ amount: 1, utxo: `${replayed.tx_hash}#0` });
        expect(projection()).toMatchObject({ holder: ['prefork', 'replayed'], current: replacement.hash, slot: 100,
            root: await buildHandleSetMptRootHash(['prefork', 'replayed']) });
        const after = projection();
        await tick();
        expect(projection()).toEqual(after);
    });

    // A height-contiguous mixed-fork response must never change the cursor or projection.
    // Negative control: removing the parent-link check lets the orphaned Handle be deleted.
    it('refuses a rollback window with an unrelated parent at a consecutive height', async () => {
        const before = projection();
        brokenParent = true;
        await expect(tick()).rejects.toThrow('incomplete canonical block window');
        expect(projection()).toEqual(before);
    });

    // An empty projection is not evidence that an unrelated block belongs to the canonical chain.
    // Negative control: moving validation after the no-UTxO fast path advances the cursor to the false predecessor.
    it('preserves the cursor on a mixed-fork window even when there are no UTxOs to repair', async () => {
        repo.rollBackToGenesis();
        repo.setMetrics({ currentSlot: 100, currentBlockHash: snapshotHash, lastSlot: 9100,
            utxoSchemaVersion: Number(store.getUTxOSchemaVersion()), indexSchemaVersion: Number(store.getIndexSchemaVersion()),
            lockLambdas: LockedLambdaReason.UNLOCKED });
        const before = projection();
        brokenParent = true;
        await expect(tick()).rejects.toThrow('incomplete canonical block window');
        expect(projection()).toEqual(before);
    });

    // An orphaned cursor with no retained UTxO or burn evidence must not skip replacement blocks.
    // Negative control: remove the orphaned-cursor guard; the handler succeeds and moves the cursor.
    it('refuses an empty rewind when the cursor is orphaned and repair evidence is absent', async () => {
        repo.rollBackToGenesis();
        repo.setMetrics({ currentSlot: 100, currentBlockHash: snapshotHash, lastSlot: 9100,
            utxoSchemaVersion: Number(store.getUTxOSchemaVersion()), indexSchemaVersion: Number(store.getIndexSchemaVersion()),
            lockLambdas: LockedLambdaReason.UNLOCKED });
        const before = projection();
        await expect(tick()).rejects.toThrow('orphaned cursor with no retained repair evidence');
        expect(projection()).toEqual(before);
    });

    // Failure: the Handle is also found on chain at a different output; the rewind must follow the chain, not delete it.
    it('keeps a fork-only Handle that the chain still holds at another output', async () => {
        assetUtxos = [proof()];

        await tick();

        expect(repo.getMetrics()).toMatchObject({ currentSlot: 90, currentBlockHash: preforkBlockHash });
        expect(repo.getHandle('forkonly')).toMatchObject({ utxo: `${movedTxHash}#0`, created_slot_number: 90, updated_slot_number: 90, amount: 1 });
        expect(repo.getUTxO(orphan.id) ?? null).toBeNull();
        expect(repo.getHandle('prefork')?.utxo).toBe(utxo('prefork', 90, preforkBlockHash).id);
        expect(projection().root).toBe(await buildHandleSetMptRootHash(['prefork', 'forkonly']));
    });

    // Invariant: proof refusal leaves the old cursor, UTxO, holder, minting data and root together.
    // Negative control: treating a partial count, moved anchor or unapplied parent as authoritative changes the projection.
    it.each(['partial result', 'moving tip', 'unapplied parent', 'future output'] as const)('preserves the index and cursor on %s', async (fault) => {
        const before = projection();
        if (fault === 'partial result') partial = true;
        if (fault === 'moving tip') tipMoved = true;
        if (fault === 'unapplied parent') { applied = false; assetUtxos = [proof()]; }
        if (fault === 'future output') { canonicalParent = replacement; assetUtxos = [proof()]; }
        await expect(tick()).rejects.toThrow(/complete counted response|canonical tip differ|applied canonical parent|beyond the rewind predecessor/);
        expect(projection()).toEqual(before);
    });

    // Invariant: a scanner that loses its lease just before publication cannot change data or the successor's lock.
    // Negative control: the same proof succeeds after normal reacquisition, so the first failure is ownership only.
    it('leaves the entire projection and successor lock intact on lease loss, then can rewind on re-entry', async () => {
        const before = projection();
        lost = true;
        await expect(tick()).rejects.toThrow('Scanner rewind ownership fence lost');
        expect(projection()).toEqual(before);
        expect(repo.getMetrics()).toMatchObject({ lockLambdas: LockedLambdaReason.REINDEX, lockLambdasTimestamp: 98765 });
        expect(store.redisClientCall('get', getApiScannerLeaseKey())).toBe('successor');
        const reads = tipReads;
        await tick();
        expect(tipReads).toBe(reads);
        expect(projection()).toEqual(before);
        // The successor ended its turn. Let a subsequent invocation plan from the original cursor.
        store.redisClientCall('del', [getApiScannerLeaseKey()]);
        repo.setMetrics({ lockLambdas: LockedLambdaReason.UNLOCKED });
        lost = false;
        await tick();
        expect(projection()).toMatchObject({ current: preforkBlockHash, slot: 90, holder: ['prefork'], mint: [], root: await buildHandleSetMptRootHash(['prefork']) });
        expect(repo.getHandle('forkonly') ?? null).toBeNull();
        expect(repo.getUTxO(orphan.id) ?? null).toBeNull();
    });

    // Invariant: a provider hold is not absence. Turning 429 into [] or retrying changes
    // the cursor or dispatch count instead of preserving the pre-rewind projection.
    it('stops without retry or publication on a counted-read hold', async () => {
        const before = projection();
        held = true;
        await expect(tick()).rejects.toMatchObject({ status: 429, retryAfterMs: 60_000 });
        expect(tipReads).toBe(1);
        const calls = jest.mocked(global.fetch).mock.calls.map(([url]) => String(url));
        expect(calls.filter(url => url.endsWith('/asset_utxos'))).toHaveLength(1);
        expect(projection()).toEqual(before);
    });
});

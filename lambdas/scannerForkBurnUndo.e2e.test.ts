import { IndexNames, LockedLambdaReason } from '@koralabs/kora-labs-common';
import { createHash } from 'node:crypto';
import { HandlesRepository } from '../repositories/handlesRepository';
import { RedisHandlesStore } from '../stores/redis';
import { getApiCacheKey, getApiScannerLeaseKey, getApiScannerRecoveryKey } from '../stores/redis/keys';
import { buildHandleSetMptRootHash } from '../utils/snapshotVerification';
import { address, hex, koiosMintTx, policy, txIdOf, utxo } from './scannerRecoveryFixtures';

process.env.NETWORK = 'preview';
process.env.SCANNER_CHAIN_SOURCE = 'demeter';
process.env.KOIOS_API_BEARER_TOKEN = 'offline-fork-burn';
// Only the UTxO RPC stream (gRPC) is faked; the burn is applied by the real scanner block path and undone by the real rewind.
jest.mock('../services/demeter/utxorpc.service', () => ({ ...jest.requireActual('../services/demeter/utxorpc.service'), scanDemeterBlocks: jest.fn() }));
import * as demeter from '../services/demeter/utxorpc.service';

const { lambdaHandler } = require('./scanner');
const scanDemeterBlocks = demeter.scanDemeterBlocks as jest.Mock;
const h = (label: string) => createHash('sha256').update(label).digest('hex');
const REST = 'cardano-preview.blockfrost-m1.dmtr.host';
const tick = () => lambdaHandler({} as AWSLambda.ALBEvent, {} as AWSLambda.Context);
const json = (body: unknown, extra: Record<string, string> = {}, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...extra } });
const burnTx = (name: string, spent: string, block: { hash: string; slot: number; height: number }) => ({
    tx_hash: txIdOf(`burn-${name}`), block_hash: block.hash, block_height: block.height, absolute_slot: block.slot,
    inputs: [{ tx_hash: spent, tx_index: 0 }], reference_inputs: [], outputs: [], metadata: {},
    assets_minted: [{ policy_id: policy, asset_name: hex(name), quantity: '-1', decimals: 0, fingerprint: 'fixture' }]
});

describe('Preview rewind of a rolled-back burn (real scanner, real rewind, owned Valkey, counted provider fixtures)', () => {
    const store = new RedisHandlesStore();
    const repo = new HandlesRepository(store);
    // K is canonical history, C a canonical block after it, F the fork block that burned a Handle, R its canonical replacement.
    const K = { hash: h('K'), slot: 90, height: 900, tx_count: 0 };
    const C = { hash: h('C'), slot: 100, height: 901, tx_count: 0, previous_block: K.hash };
    const R = { hash: h('R'), slot: 120, height: 902, tx_count: 0, previous_block: C.hash };
    const T = { hash: h('T'), slot: 3000, height: 903, tx_count: 0, previous_block: R.hash };
    const F = { hash: h('F'), slot: 120, height: 902 };
    const canonical = [K, C, R, T];
    let calls: { host: string; path: string; body?: any }[];
    let faults: { partial?: boolean; held?: boolean; empty?: boolean; beyond?: boolean; datum?: 'resolved' | 'missing' | 'uncounted' };
    let tipReads: number;

    const koios = (path: string) => calls.filter((c) => c.host === 'preview.koios.rest' && c.path === `/api/v1/${path}`);
    const ledger = () => store.listAllScannedBlocks().map((b: any) => b.hash);
    const burnJournal = () => store.listHandleBurns(0, 10_000).map((b: any) => [b.name, b.hash]);
    const projection = () => ({ burnme: repo.getHandle('burnme') ?? null, utxo: repo.getUTxO(`${txIdOf('burnme')}#0`) ?? null, keep: repo.getHandle('keep') ?? null,
        holder: [...store.getValuesFromIndexedSet(IndexNames.ADDRESS, address) ?? []].sort(), mint: [...repo.getHandleMintingData('burnme')],
        ledger: ledger(), journal: burnJournal(), current: repo.getMetrics().currentBlockHash, slot: repo.getMetrics().currentSlot, root: store.getMptRootHash() });
    const alive = (name: string, block = K, datumHash?: string) => {
        const tx: any = { ...koiosMintTx(name, block.hash, block.slot, block.height), valid_contract: true };
        if (datumHash) tx.outputs = tx.outputs.map((o: any) => ({ ...o, datum_hash: datumHash }));
        return tx;
    };

    beforeAll(async () => { await repo.initialize(); });
    afterAll(() => repo.destroy());
    afterEach(() => jest.restoreAllMocks());

    beforeEach(async () => {
        store.redisClientCall('del', [getApiScannerRecoveryKey(), getApiScannerLeaseKey(), getApiCacheKey('snapshot_loader:progress'), getApiCacheKey('handle_burns')]);
        repo.rollBackToGenesis();
        scanDemeterBlocks.mockReset();
        calls = []; faults = {}; tipReads = 0;
        // State at the canonical head C: `keep` and `burnme` exist, both minted in K.
        repo.addUTxOsWithMintDataAndUpdateIndexes([utxo('keep', 90, K.hash), utxo('burnme', 90, K.hash)]);
        store.recordScannedBlock(K.slot, K.hash); store.recordScannedBlock(C.slot, C.hash);
        repo.setMetrics({ currentSlot: C.slot, currentBlockHash: C.hash, lastSlot: C.slot, utxoSchemaVersion: Number(store.getUTxOSchemaVersion()), indexSchemaVersion: Number(store.getIndexSchemaVersion()), lockLambdas: LockedLambdaReason.UNLOCKED });
        jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
            const url = new URL(String(input));
            const body = init?.body ? JSON.parse(String(init.body)) : undefined;
            calls.push({ host: url.hostname, path: url.pathname, body });
            if (url.hostname === REST) {
                const [, , seg, sub] = url.pathname.split('/');
                if (url.pathname === '/blocks/latest') return json({ ...T, confirmations: 0 });
                if (sub === 'next' && /^-?\d+$/.test(seg)) return json(canonical.filter((x) => x.height >= Number(seg)).map((x, i) => ({ ...x, confirmations: 50 - i })));
                if (sub === 'next') return json([]);
                if (seg === F.hash) return json({}, {}, 404);
                return json({ hash: seg });
            }
            if (url.hostname === 'preview.koios.rest') {
                if (url.pathname === '/api/v1/tip') { tipReads += 1; return json([{ hash: T.hash, abs_slot: T.slot, block_no: T.height }], { 'content-range': '0-0/1' }); }
                if (url.pathname === '/api/v1/asset_utxos') {
                    if (faults.held) return json({ message: 'quota held' }, { 'Retry-After': '60' }, 429);
                    const asked = new Set(body._asset_list.map(([, a]: [string, string]) => a));
                    const live = faults.empty || !asked.has(hex('burnme')) ? [] : [{ tx_hash: txIdOf('burnme'), tx_index: 0, address, block_height: faults.beyond ? R.height : K.height, value: '1000000', is_spent: false,
                        asset_list: [{ policy_id: policy, asset_name: hex('burnme'), quantity: '1' }] }];
                    return json(live, { 'content-range': faults.partial ? '*/1' : live.length ? `0-${live.length - 1}/${live.length}` : '*/0' });
                }
                if (url.pathname === '/api/v1/tx_info') return json([alive('burnme', K, faults.datum ? h('burnme-datum') : undefined)], { 'content-range': '0-0/1' });
                if (url.pathname === '/api/v1/datum_info') {
                    const rows = faults.datum === 'resolved' ? [{ datum_hash: h('burnme-datum'), bytes: 'd87980' }] : [];
                    return json(rows, faults.datum === 'uncounted' ? {} : { 'content-range': rows.length ? `0-${rows.length - 1}/${rows.length}` : '*/0' });
                }
            }
            return new Response(`unexpected fixture request ${url}`, { status: 500 });
        });
        // The fork block F burns `burnme`; it is applied by the real scanner block path from the stored cursor C.
        scanDemeterBlocks.mockImplementationOnce(async (_s: any, _p: string[], _t: number, onBlock: any) => {
            await onBlock({ ref: { hash: F.hash, slot: F.slot, height: F.height }, transactions: [burnTx('burnme', txIdOf('burnme'), F)] }, { hash: F.hash, slot: F.slot });
            return { hash: F.hash, slot: F.slot };
        });
        await tick();
        expect(repo.getHandle('burnme') ?? null).toBeNull();
        expect(repo.getMetrics()).toMatchObject({ currentSlot: F.slot, currentBlockHash: F.hash });
        calls = [];
        scanDemeterBlocks.mockReset();
        scanDemeterBlocks.mockRejectedValueOnce(new demeter.DemeterRollbackError({ slot: F.slot, hash: F.hash, height: F.height }));
    });

    // Every burn within the retained block window must survive, even if one block has many burns.
    // Negative control: trim the journal by the same rank count as the block ledger; burn-a is lost.
    it('retains all burns in the retained block window, not merely one per block', () => {
        store.recordHandleBurn(90, K.hash, 'old-burn');
        store.recordHandleBurn(100, C.hash, 'burn-a');
        store.recordHandleBurn(100, C.hash, 'burn-b');
        store.recordHandleBurn(120, F.hash, 'burn-c');

        store.trimScannedBlocksToRecent(2);

        expect(store.listAllScannedBlocks()).toEqual([{ slot: 100, hash: C.hash }, { slot: 120, hash: F.hash }]);
        expect(burnJournal()).toEqual([['burn-a', C.hash], ['burn-b', C.hash], ['burn-c', F.hash], ['burnme', F.hash]]);
    });

    // Invariant: undoing a block that burned a Handle restores it only when counted canonical evidence shows it alive and
    // unspent at or before the predecessor, with its prior mint history, holder, root and a clean journal.
    // Failure caught: the burn leaves no orphan UTxO, so the rewind found no candidate and the Handle stayed missing forever.
    it('restores a Handle the rolled-back block burned, from counted canonical evidence', async () => {
        expect(burnJournal()).toEqual([['burnme', F.hash]]);

        await tick();

        expect(repo.getMetrics()).toMatchObject({ currentSlot: C.slot, currentBlockHash: C.hash, lockLambdas: LockedLambdaReason.UNLOCKED });
        expect(repo.getHandle('burnme')).toMatchObject({ amount: 1, utxo: `${txIdOf('burnme')}#0`, created_slot_number: K.slot });
        expect(repo.getUTxO(`${txIdOf('burnme')}#0`)).toBeTruthy();
        expect(repo.getHandle('keep')).toBeTruthy();
        expect([...repo.getHandleMintingData('burnme')]).toHaveLength(1);
        expect(projection()).toMatchObject({ holder: ['burnme', 'keep'], ledger: [K.hash, C.hash], journal: [], root: await buildHandleSetMptRootHash(['burnme', 'keep']) });
        expect(koios('asset_utxos')).toHaveLength(1);
        expect(koios('asset_utxos')[0].body._asset_list).toContainEqual([policy, hex('burnme')]);
        expect(scanDemeterBlocks).toHaveBeenCalledTimes(1);
    });

    // Absence at the current tip cannot distinguish an orphan-only Handle from one burned after the predecessor.
    // Without the refusal, this test advances the cursor and discards the journal despite missing historical evidence.
    it('preserves the projection when current absence cannot prove predecessor absence', async () => {
        faults.empty = true;
        const before = projection();

        await expect(tick()).rejects.toThrow('Unproved Preview rewind: current absence does not prove predecessor absence');

        expect(projection()).toEqual(before);
        expect(repo.getMetrics()).toMatchObject({ currentSlot: F.slot, currentBlockHash: F.hash });
        expect(scanDemeterBlocks).toHaveBeenCalledTimes(1);
    });

    // A burn in a canonical block is not undone, and is never asked about.
    it('leaves a Handle burned in a canonical block burned while restoring the fork-burned one', async () => {
        repo.addUTxOsWithMintDataAndUpdateIndexes([utxo('canonburn', 90, K.hash)]);
        const canonicalBurn = burnTx('canonburn', txIdOf('canonburn'), C);
        scanDemeterBlocks.mockReset();
        // Re-apply the history as: C burned canonburn (canonical), then F burned burnme (fork). Cursor goes back to K first.
        repo.setMetrics({ currentSlot: K.slot, currentBlockHash: K.hash });
        store.redisClientCall('del', [getApiCacheKey('handle_burns'), getApiCacheKey('scanned_blocks')]);
        store.recordScannedBlock(K.slot, K.hash);
        repo.addUTxOsWithMintDataAndUpdateIndexes([utxo('burnme', 90, K.hash)]);
        scanDemeterBlocks.mockImplementationOnce(async (_s: any, _p: string[], _t: number, onBlock: any) => {
            await onBlock({ ref: { hash: C.hash, slot: C.slot, height: C.height }, transactions: [canonicalBurn] }, { hash: C.hash, slot: C.slot });
            await onBlock({ ref: { hash: F.hash, slot: F.slot, height: F.height }, transactions: [burnTx('burnme', txIdOf('burnme'), F)] }, { hash: F.hash, slot: F.slot });
            return { hash: F.hash, slot: F.slot };
        });
        await tick();
        expect(burnJournal()).toEqual([['canonburn', C.hash], ['burnme', F.hash]]);
        calls = [];
        scanDemeterBlocks.mockRejectedValueOnce(new demeter.DemeterRollbackError({ slot: F.slot, hash: F.hash, height: F.height }));

        await tick();

        expect(repo.getMetrics()).toMatchObject({ currentSlot: C.slot, currentBlockHash: C.hash });
        expect(repo.getHandle('burnme')).toBeTruthy();
        expect(repo.getHandle('canonburn') ?? null).toBeNull();
        expect(koios('asset_utxos')[0].body._asset_list.map(([, a]: [string, string]) => a)).not.toContain(hex('canonburn'));
        expect(burnJournal()).toEqual([['canonburn', C.hash]]);
    });

    // Incomplete, held, beyond-predecessor or datum-short evidence keeps the pre-undo projection and journal exactly, and the stream is not resumed.
    it.each([
        ['an uncounted partial response', () => { faults.partial = true; }, /complete counted response/],
        ['a live output beyond the predecessor', () => { faults.beyond = true; }, /beyond the rewind predecessor/],
        ['an unresolved datum hash', () => { faults.datum = 'missing'; }, /datum .* did not resolve/],
        ['an uncounted datum answer', () => { faults.datum = 'uncounted'; }, /complete counted response/]
    ])('keeps the projection and journal on %s', async (_name, fault, message) => {
        fault();
        const before = projection();

        await expect(tick()).rejects.toThrow(message);

        expect(projection()).toEqual(before);
        expect(before.burnme).toBeNull();
        expect(before.journal).toEqual([['burnme', F.hash]]);
        expect(scanDemeterBlocks).toHaveBeenCalledTimes(1);
        expect(store.redisClientCall('get', getApiScannerLeaseKey()) ?? null).toBeNull();
    });

    it('publishes a restored output together with its resolved datum', async () => {
        faults.datum = 'resolved';

        await tick();

        expect(repo.getUTxO(`${txIdOf('burnme')}#0`)).toMatchObject({ datum: 'd87980' });
        expect(repo.getHandle('burnme')).toBeTruthy();
        expect(koios('datum_info')).toHaveLength(1);
    });

    // Last on purpose: the shared Koios limiter remembers the stated 60-second hold for the rest of this process.
    it('keeps the projection and journal and dispatches once on a stated provider hold', async () => {
        faults.held = true;
        const before = projection();

        await expect(tick()).rejects.toMatchObject({ status: 429, retryAfterMs: 60_000 });

        expect(projection()).toEqual(before);
        expect(koios('asset_utxos')).toHaveLength(1);
        expect(tipReads).toBe(1);
    });
});

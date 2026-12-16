import { IndexNames, LockedLambdaReason } from '@koralabs/kora-labs-common';
import { createHash } from 'node:crypto';
import { HandlesRepository } from '../repositories/handlesRepository';
import { RedisHandlesStore } from '../stores/redis';
import { getApiCacheKey, getApiScannerLeaseKey, getApiScannerRecoveryKey } from '../stores/redis/keys';
import { buildHandleSetMptRootHash } from '../utils/snapshotVerification';
import { address, hex, koiosMintTx, policy, txIdOf, utxo } from './scannerRecoveryFixtures';

process.env.NETWORK = 'preview';
process.env.SCANNER_CHAIN_SOURCE = 'demeter';
process.env.KOIOS_API_BEARER_TOKEN = 'offline-combined';
// Only the UTxO RPC stream (gRPC) is faked; handler, lease, fences and Valkey are real. Provider HTTP is a counted fixture.
jest.mock('../services/demeter/utxorpc.service', () => ({ ...jest.requireActual('../services/demeter/utxorpc.service'), scanDemeterBlocks: jest.fn() }));
import * as demeter from '../services/demeter/utxorpc.service';

const { lambdaHandler } = require('./scanner');
const scanDemeterBlocks = demeter.scanDemeterBlocks as jest.Mock;
const h = (label: string) => createHash('sha256').update(label).digest('hex');
const REST = 'cardano-preview.blockfrost-m1.dmtr.host';
const tick = () => lambdaHandler({} as AWSLambda.ALBEvent, {} as AWSLambda.Context);
const json = (body: unknown, extra: Record<string, string> = {}, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...extra } });

describe('combined Preview scanner recovery: tip admission + successor continuity + v3 rewind (real handler, real Valkey, counted provider fixtures)', () => {
    const store = new RedisHandlesStore();
    const repo = new HandlesRepository(store);
    let calls: { host: string; path: string; body?: any }[];
    let sources: Record<string, any>;

    beforeAll(async () => { await repo.initialize(); });
    afterAll(() => repo.destroy());
    afterEach(() => jest.restoreAllMocks());
    const koiosCalls = (path: string) => calls.filter((c) => c.host.endsWith('koios.rest') && c.path === `/api/v1/${path}`);
    const ledger = () => store.listAllScannedBlocks().map((b: any) => b.hash);
    const reset = () => {
        store.redisClientCall('del', [getApiScannerRecoveryKey(), getApiScannerLeaseKey(), getApiCacheKey('snapshot_loader:progress')]);
        repo.rollBackToGenesis();
        scanDemeterBlocks.mockReset();
        calls = [];
    };
    const cursorIs = (slot: number, hash: string) => expect(repo.getMetrics()).toMatchObject({ currentSlot: slot, currentBlockHash: hash, lockLambdas: LockedLambdaReason.UNLOCKED });

    // ───────────────────────────── deep catch-up ─────────────────────────────
    describe('deep catch-up (gap 7,200 slots > Demeter resume limit)', () => {
        const c0 = { slot: 100, hash: h('c0') };
        const b = (n: number, slot: number, parent: string, tx_count: number) => ({ hash: h(`b${n}`), slot, height: 1000 + n, previous_block: parent, tx_count, confirmations: 100 - n });
        const b1 = b(1, 1000, c0.hash, 1), b2 = b(2, 4000, b1.hash, 2), b3 = b(3, 7300, b2.hash, 0);
        const alphaMint = koiosMintTx('alpha', b1.hash, b1.slot, b1.height);
        const alphaMove = (() => {
            const m = koiosMintTx('alpha', b2.hash, b2.slot, b2.height); const t = txIdOf('alpha-move');
            return { ...m, tx_hash: t, block_height: b2.height, inputs: [{ tx_hash: alphaMint.tx_hash, tx_index: 0 }], assets_minted: [], outputs: m.outputs.map((o) => ({ ...o, tx_hash: t })) };
        })();
        const beta = (() => { const m = koiosMintTx('beta', b2.hash, b2.slot, b2.height); m.block_height = b2.height; m.outputs[0].datum_hash = h('beta-datum') as any; return m; })();
        const txsByBlock: Record<string, any[]> = { [b1.hash]: [alphaMint], [b2.hash]: [alphaMove, beta], [b3.hash]: [] };
        let tip: any;
        let modes: { skipB2?: boolean; shortBlockTxs?: boolean; shortTxInfo?: boolean; restHoldOnce?: number };

        beforeEach(() => {
            reset();
            modes = {};
            tip = { ...b3, confirmations: 0 };
            repo.addUTxOsWithMintDataAndUpdateIndexes([utxo('keep', 90, h('k'))]);
            repo.setMetrics({ currentSlot: c0.slot, currentBlockHash: c0.hash, lastSlot: c0.slot, utxoSchemaVersion: Number(store.getUTxOSchemaVersion()), indexSchemaVersion: Number(store.getIndexSchemaVersion()), lockLambdas: LockedLambdaReason.UNLOCKED });
            let held = false;
            jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
                const url = new URL(String(input));
                const body = init?.body ? JSON.parse(String(init.body)) : undefined;
                calls.push({ host: url.hostname, path: url.pathname, body });
                if (url.hostname === REST) {
                    const [, , seg, sub] = url.pathname.split('/');
                    if (url.pathname === '/blocks/latest') return json(tip);
                    if (sub === 'next' && seg === c0.hash) {
                        if (modes.restHoldOnce && !held) { held = true; return json({ message: 'hold' }, { 'Retry-After': String(modes.restHoldOnce) }, 429); }
                        return json(modes.skipB2 ? [b1, b3] : [b1, b2, b3]);
                    }
                    if (sub === 'next') return json([]);
                    if (sub === 'txs') return json((txsByBlock[seg] ?? []).slice(0, modes.shortBlockTxs ? 1 : 99).map((t) => t.tx_hash));
                    if (url.pathname.startsWith('/txs/')) return json({}, {}, 404);
                    return json({ hash: seg });
                }
                if (url.hostname === 'preview.koios.rest') {
                    if (url.pathname === '/api/v1/block_txs') return json(body._block_hashes.flatMap((hash: string) => (txsByBlock[hash] ?? []).slice(0, modes.shortBlockTxs ? 1 : 99).map((t) => ({ block_hash: hash, tx_hash: t.tx_hash }))));
                    if (url.pathname === '/api/v1/tx_info') {
                        const all = Object.values(txsByBlock).flat().filter((t) => body._tx_hashes.includes(t.tx_hash));
                        return json(modes.shortTxInfo ? all.slice(0, all.length - 1) : all);
                    }
                    if (url.pathname === '/api/v1/datum_info') return json(body._datum_hashes.map((d: string) => ({ datum_hash: d, bytes: 'd87980' })));
                }
                return new Response(`unexpected fixture request ${url}`, { status: 500 });
            });
        });

        // Invariant: complete counted blocks are applied in chain order from the stored cursor, then Demeter resumes from the exact frontier.
        // Failure caught: applying blocks out of order (alpha would end at its first output), skipping the datum, or resuming from the wrong point.
        it('applies complete counted blocks in order and hands the exact frontier to the stream', async () => {
            await tick();

            expect(scanDemeterBlocks).not.toHaveBeenCalled();
            cursorIs(b3.slot, b3.hash);
            expect(repo.getHandle('alpha')?.utxo).toBe(`${alphaMove.tx_hash}#0`);
            expect(repo.getUTxO(`${alphaMint.tx_hash}#0`) ?? null).toBeNull();
            expect(repo.getUTxO(`${beta.tx_hash}#0`)).toMatchObject({ datum: 'd87980', blockHash: b2.hash });
            expect(repo.getHandle('keep')).toBeDefined();
            expect(ledger()).toEqual([b1.hash, b2.hash, b3.hash]);
            expect(store.getMptRootHash()).toBe(await buildHandleSetMptRootHash(['keep', 'alpha', 'beta']));
            expect([koiosCalls('block_txs').length, koiosCalls('tx_info').length, koiosCalls('datum_info').length, koiosCalls('tip').length, koiosCalls('asset_utxos').length]).toEqual([1, 1, 1, 0, 0]);
            expect(koiosCalls('tx_info')[0].body._tx_hashes).toEqual([alphaMint.tx_hash, alphaMove.tx_hash, beta.tx_hash]);
            expect(store.redisClientCall('get', getApiScannerLeaseKey()) ?? null).toBeNull();

            const gamma = koiosMintTx('gamma', h('d1'), 7400, 1004);
            tip = { hash: h('d1'), slot: 7400, height: 1004, confirmations: 0 };
            scanDemeterBlocks.mockImplementationOnce(async (_start: any, _p: string[], _t: number, onBlock: any) => {
                await onBlock({ ref: { hash: h('d1'), slot: 7400, height: 1004 }, transactions: [gamma] }, { hash: h('d1'), slot: 7400 });
                return { hash: h('d1'), slot: 7400 };
            });
            await tick();
            expect(scanDemeterBlocks.mock.calls[0][0]).toEqual({ slot: b3.slot, hash: b3.hash });
            cursorIs(7400, h('d1'));
            expect(repo.getHandle('gamma')).toBeDefined();
            expect(ledger()).toEqual([b1.hash, b2.hash, b3.hash, h('d1')]);
        });

        // Ancestry: b3 names b2 as its parent but the provider omitted b2, so nothing is requested or applied, not even b1.
        it('refuses a successor list with a missing block before any transaction read', async () => {
            modes.skipB2 = true;

            await tick();

            cursorIs(c0.slot, c0.hash);
            expect(repo.getHandle('alpha') ?? null).toBeNull();
            expect(ledger()).toEqual([]);
            expect(calls.filter((c) => c.host.endsWith('koios.rest'))).toEqual([]);
            expect(scanDemeterBlocks).not.toHaveBeenCalled();
        });

        // Failure: block b2 lists 2 transactions but both providers return 1. b1 is complete and stays; nothing of b2 is published.
        it('pauses at a block whose transaction count is incomplete and publishes nothing of it', async () => {
            modes.shortBlockTxs = true;

            await tick();

            cursorIs(b1.slot, b1.hash);
            expect(repo.getHandle('alpha')?.utxo).toBe(`${alphaMint.tx_hash}#0`);
            expect(repo.getHandle('beta') ?? null).toBeNull();
            expect(repo.getUTxO(`${alphaMove.tx_hash}#0`) ?? null).toBeNull();
            expect(ledger()).toEqual([b1.hash]);
            expect(scanDemeterBlocks).not.toHaveBeenCalled();
        });

        // Failure: tx_info omits one counted transaction and the fallback cannot supply it; the whole chunk is refused before any block is applied.
        it('refuses the whole chunk when a counted transaction cannot be read', async () => {
            modes.shortTxInfo = true;

            await expect(tick()).rejects.toThrow();

            cursorIs(c0.slot, c0.hash);
            expect(repo.getHandle('alpha') ?? null).toBeNull();
            expect(ledger()).toEqual([]);
            expect(store.redisClientCall('get', getApiScannerLeaseKey()) ?? null).toBeNull();
        });

        // Hold: a stated Retry-After on the successor page is honored before the retry, then the chunk applies in order.
        it('waits out a stated successor-page hold before applying', async () => {
            modes.restHoldOnce = 2;
            const started = Date.now();

            await tick();

            const nexts = calls.filter((c) => c.host === REST && c.path === `/blocks/${c0.hash}/next`);
            expect(nexts.length).toBeGreaterThanOrEqual(2);
            expect(Date.now() - started).toBeGreaterThanOrEqual(2000);
            cursorIs(b3.slot, b3.hash);
            expect(repo.getHandle('alpha')?.utxo).toBe(`${alphaMove.tx_hash}#0`);
        });

        // Tip admission: no REST tip means hold at the cursor with no hosted request at all.
        it('holds at the cursor with no Koios request when the tip is unavailable', async () => {
            jest.mocked(global.fetch).mockImplementation(async (input) => { const u = new URL(String(input)); calls.push({ host: u.hostname, path: u.pathname }); return new Response('{}', { status: 503 }); });

            await tick();

            cursorIs(c0.slot, c0.hash);
            expect(calls).toEqual([{ host: REST, path: '/blocks/latest' }]);
            expect(scanDemeterBlocks).not.toHaveBeenCalled();
        });
    });

    // ───────────────────────────── typed undo ─────────────────────────────
    describe('typed undo (Demeter stream reports a rollback at the stored cursor)', () => {
        const K = { hash: h('K'), slot: 90, height: 900, tx_count: 0 };
        const R = { hash: h('R'), slot: 120, height: 901, tx_count: 1, previous_block: K.hash };
        const T = { hash: h('T'), slot: 3000, height: 902, tx_count: 0, previous_block: R.hash };
        const canonical = [K, R, T];
        const F = h('F');
        const replayed = koiosMintTx('replayed', R.hash, R.slot, R.height);
        let faults: { partial?: boolean; held?: boolean; noTip?: boolean; lose?: boolean };
        let tipReads: number;

        const projection = () => ({ forkonly: repo.getHandle('forkonly') ?? null, fork: repo.getUTxO(utxo('forkonly', 120, F).id) ?? null, keep: repo.getHandle('keep'),
            holder: [...store.getValuesFromIndexedSet(IndexNames.ADDRESS, address) ?? []].sort(), mint: [...repo.getHandleMintingData('forkonly')],
            ledger: ledger(), current: repo.getMetrics().currentBlockHash, slot: repo.getMetrics().currentSlot, root: store.getMptRootHash() });
        const undo = () => scanDemeterBlocks.mockRejectedValueOnce(new demeter.DemeterRollbackError({ slot: 120, hash: F, height: 901 }));

        beforeEach(async () => {
            reset();
            faults = {}; tipReads = 0;
            repo.addUTxOsWithMintDataAndUpdateIndexes([utxo('keep', 90, K.hash), utxo('forkonly', 120, F)]);
            store.recordScannedBlock(90, K.hash); store.recordScannedBlock(120, F);
            store.setMptRootHash(await buildHandleSetMptRootHash(['keep', 'forkonly']));
            repo.setMetrics({ currentSlot: 120, currentBlockHash: F, lastSlot: 3000, utxoSchemaVersion: Number(store.getUTxOSchemaVersion()), indexSchemaVersion: Number(store.getIndexSchemaVersion()), lockLambdas: LockedLambdaReason.UNLOCKED });
            jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
                const url = new URL(String(input));
                calls.push({ host: url.hostname, path: url.pathname, body: init?.body ? JSON.parse(String(init.body)) : undefined });
                if (url.hostname === REST) {
                    const [, , seg, sub] = url.pathname.split('/');
                    if (url.pathname === '/blocks/latest') return faults.noTip ? json({}, {}, 503) : json({ ...T, confirmations: 0 });
                    if (sub === 'next' && /^-?\d+$/.test(seg)) return json(canonical.filter((x) => x.height >= Number(seg)).map((x, i) => ({ ...x, confirmations: 50 - i })));
                    if (sub === 'next') return json([]);
                    if (seg === F) return json({}, {}, 404);
                    return json({ hash: seg });
                }
                if (url.hostname === 'preview.koios.rest') {
                    if (url.pathname === '/api/v1/tip') {
                        if (++tipReads === 2 && faults.lose) { store.redisClientCall('set', getApiScannerLeaseKey(), 'successor'); repo.setMetrics({ lockLambdas: LockedLambdaReason.REINDEX, lockLambdasTimestamp: 98765 }); }
                        return json([{ hash: T.hash, abs_slot: T.slot, block_no: T.height }], { 'content-range': '0-0/1' });
                    }
                    if (url.pathname === '/api/v1/asset_utxos') {
                        if (faults.held) return json({ message: 'quota held' }, { 'Retry-After': '60' }, 429);
                        return json([], { 'content-range': faults.partial ? '*/1' : '*/0' });
                    }
                }
                return new Response(`unexpected fixture request ${url}`, { status: 500 });
            });
        });

        // Invariant: after a typed undo the cursor, ledger, holder, mint history and root all return to the shared ancestor together,
        // and the next tick resumes the stream from that ancestor (never from the undone point) and applies the replacement block.
        // Failure caught: stock removes the UTxO but leaves the Handle, or resumes WatchTx from the undone intersect.
        it('rewinds to the shared ancestor with every projection row, then replays from it', async () => {
            undo();
            await tick();

            expect(scanDemeterBlocks).toHaveBeenCalledTimes(1);
            expect(scanDemeterBlocks.mock.calls[0][0]).toEqual({ slot: 120, hash: F });
            cursorIs(K.slot, K.hash);
            expect(projection()).toMatchObject({ forkonly: null, fork: null, holder: ['keep'], mint: [], ledger: [K.hash], root: await buildHandleSetMptRootHash(['keep']) });
            expect(repo.getHandle('keep')).toBeDefined();

            scanDemeterBlocks.mockImplementationOnce(async (_s: any, _p: string[], _t: number, onBlock: any) => {
                await onBlock({ ref: { hash: R.hash, slot: R.slot, height: R.height }, transactions: [replayed] }, { hash: T.hash, slot: T.slot });
                return { hash: T.hash, slot: T.slot };
            });
            await tick();

            expect(scanDemeterBlocks.mock.calls[1][0]).toEqual({ slot: K.slot, hash: K.hash });
            cursorIs(R.slot, R.hash);
            expect(repo.getHandle('replayed')).toMatchObject({ amount: 1, utxo: `${replayed.tx_hash}#0` });
            expect(ledger()).toEqual([K.hash, R.hash]);
            expect(store.getMptRootHash()).toBe(await buildHandleSetMptRootHash(['keep', 'replayed']));
        });

        // Incomplete proof keeps the entire pre-undo projection, and the stream is not resumed in the same tick.
        it('keeps the projection and does not resume the stream on an uncounted partial response', async () => {
            const before = projection();
            faults.partial = true; undo();

            await expect(tick()).rejects.toThrow(/complete counted response/);

            expect(projection()).toEqual(before);
            expect(scanDemeterBlocks).toHaveBeenCalledTimes(1);
            expect(koiosCalls('asset_utxos')).toHaveLength(1);
            expect(store.redisClientCall('get', getApiScannerLeaseKey()) ?? null).toBeNull();
        });

        // Publication fence: a successor taking the lease before publication keeps its lease and lock, and nothing changes.
        it('does not publish after the lease is lost, and can rewind on re-entry', async () => {
            const before = projection();
            faults.lose = true; undo();
            await expect(tick()).rejects.toThrow('Scanner rewind ownership fence lost');
            expect(projection()).toEqual(before);
            expect(store.redisClientCall('get', getApiScannerLeaseKey())).toBe('successor');
            expect(repo.getMetrics()).toMatchObject({ lockLambdas: LockedLambdaReason.REINDEX, lockLambdasTimestamp: 98765 });

            store.redisClientCall('del', [getApiScannerLeaseKey()]);
            repo.setMetrics({ lockLambdas: LockedLambdaReason.UNLOCKED });
            faults.lose = false; undo();
            await tick();
            cursorIs(K.slot, K.hash);
            expect(repo.getHandle('forkonly') ?? null).toBeNull();
        });

        // Tip admission: an undo with no REST tip cannot size or prove a rewind; it holds with no hosted request and re-enters later.
        it('holds the undo without any Koios request when the REST tip is unavailable, then rewinds on re-entry', async () => {
            const before = projection();
            faults.noTip = true; undo();

            await tick();

            expect(koiosCalls('tip')).toHaveLength(0);
            expect(koiosCalls('asset_utxos')).toHaveLength(0);
            expect(projection()).toMatchObject({ current: before.current, slot: before.slot, forkonly: before.forkonly, ledger: before.ledger, root: before.root });

            faults.noTip = false; undo();
            await tick();
            cursorIs(K.slot, K.hash);
            expect(repo.getHandle('forkonly') ?? null).toBeNull();
        });

        // Last on purpose: the shared Koios limiter remembers the stated 60-second hold for the rest of this process,
        // which is the behavior under test; any later Koios dispatch in this file would wait it out.
        it('keeps the projection, dispatches once and never retries early on a stated provider hold', async () => {
            const before = projection();
            faults.held = true; undo();

            await expect(tick()).rejects.toMatchObject({ status: 429, retryAfterMs: 60_000 });

            expect(projection()).toEqual(before);
            expect(scanDemeterBlocks).toHaveBeenCalledTimes(1);
            expect(koiosCalls('asset_utxos')).toHaveLength(1);
            expect(tipReads).toBe(1);
            expect(store.redisClientCall('get', getApiScannerLeaseKey()) ?? null).toBeNull();
        });
    });
});

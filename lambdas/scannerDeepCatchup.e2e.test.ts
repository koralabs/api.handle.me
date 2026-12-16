import { LockedLambdaReason } from '@koralabs/kora-labs-common';
import { HandlesRepository } from '../repositories/handlesRepository';
import { RedisHandlesStore } from '../stores/redis';
import { getApiCacheKey, getApiScannerLeaseKey, getApiScannerRecoveryKey } from '../stores/redis/keys';
import { koiosMintTx, serveSnapshot, snapshotBytes, snapshotHash } from './scannerRecoveryFixtures';

process.env.SNAPSHOT_BASE_URL = 'https://snapshots.invalid';
process.env.NETWORK = 'preview';
process.env.SCANNER_CHAIN_SOURCE = 'demeter';
// Only the UTxO RPC stream is faked (a gRPC boundary); stream selection and block commits are real.
jest.mock('../services/demeter/utxorpc.service', () => ({ ...jest.requireActual('../services/demeter/utxorpc.service'), scanDemeterBlocks: jest.fn() }));
import * as demeter from '../services/demeter/utxorpc.service';

const { lambdaHandler } = require('./scanner');
const { runSideload } = require('./scanner.app');
const scanDemeterBlocks = demeter.scanDemeterBlocks as jest.Mock;

// Chain after the snapshot cursor (slot 100): three provider blocks, ~7200 slots, beyond the 3600-slot Demeter resume limit.
const chain = [
    { hash: 'b1'.repeat(32), slot: 1000, height: 1001, tx_count: 0, previous_block: snapshotHash },
    { hash: 'b2'.repeat(32), slot: 4000, height: 1002, tx_count: 1, previous_block: 'b1'.repeat(32) },
    { hash: 'b3'.repeat(32), slot: 7300, height: 1003, tx_count: 0, previous_block: 'b2'.repeat(32) }
];
const demeterBlock = { hash: 'd1'.repeat(32), slot: 7400, height: 1004 };

describe('scanner deep catch-up after a cold rebuild (real Valkey; provider and snapshot HTTP fixtures)', () => {
    const store = new RedisHandlesStore();
    const repo = new HandlesRepository(store);
    let tip = chain[2];
    let requests: string[] = [];

    beforeAll(async () => { await repo.initialize(); });
    afterAll(() => repo.destroy());
    beforeEach(async () => {
        store.redisClientCall('del', [getApiScannerRecoveryKey(), getApiScannerLeaseKey(), getApiCacheKey('snapshot_loader:progress')]);
        repo.rollBackToGenesis();
        tip = chain[2];
        requests = [];
        scanDemeterBlocks.mockReset();
        jest.spyOn(global, 'fetch').mockImplementation(async (input) => {
            const url = new URL(String(input));
            requests.push(url.pathname);
            let result: unknown;
            if (url.hostname === 'cardano-preview.blockfrost-m1.dmtr.host') {
                const [, , segment, sub] = url.pathname.split('/');
                if (url.pathname === '/blocks/latest') result = { ...tip, confirmations: 0 };
                else if (sub === 'next' && segment === snapshotHash) result = chain.map((b, i) => ({ ...b, confirmations: chain.length - i + 20 }));
                else if (sub === 'next') result = [];
                else if (chain.some((b) => b.hash === segment) || segment === snapshotHash) result = { hash: segment };
            } else if (url.hostname.endsWith('.koios.rest')) {
                if (url.pathname === '/api/v1/block_txs') result = [{ block_hash: chain[1].hash, tx_hash: koiosMintTx('caughtup', chain[1].hash, chain[1].slot, chain[1].height).tx_hash }];
                else if (url.pathname === '/api/v1/tx_info') result = [koiosMintTx('caughtup', chain[1].hash, chain[1].slot, chain[1].height)];
            }
            if (result === undefined) return new Response('unexpected fixture request', { status: 500 });
            return new Response(JSON.stringify(result), { headers: { 'Content-Type': 'application/json' } });
        });
        // Cold rebuild: the snapshot itself is served by a second fetch fixture layer.
        const providerFetch = global.fetch;
        serveSnapshot(200, snapshotBytes());
        await runSideload('reimport');
        global.fetch = providerFetch;
        expect(repo.getMetrics()).toMatchObject({ currentSlot: 100, currentBlockHash: snapshotHash });
        requests = [];
    });
    afterEach(() => jest.restoreAllMocks());

    // Invariant: a cold-rebuilt cursor far behind tip catches up through the provider block scan, then hands the
    // exact block it reached to the Demeter stream, with imported and caught-up state intact.
    // Failure caught: Demeter resuming from a 7200-slot-old intersect (silent stream, forever), a hand-off from the
    // wrong cursor, or the block scan dropping the snapshot's Handles.
    // Negative control: set DEMETER_MAX_RESUME_SLOTS above the gap and the first scan calls scanDemeterBlocks.
    it('catches up by provider blocks, then resumes Demeter from the block it reached', async () => {
        await lambdaHandler({} as AWSLambda.ALBEvent, {} as AWSLambda.Context);

        expect(scanDemeterBlocks).not.toHaveBeenCalled();
        expect(requests).toContain(`/blocks/${snapshotHash}/next`);
        expect(repo.getMetrics()).toMatchObject({ currentSlot: 7300, currentBlockHash: chain[2].hash, lockLambdas: LockedLambdaReason.UNLOCKED });
        expect(repo.getHandle('caughtup')?.utxo).toBe(`${koiosMintTx('caughtup', '', 0, 0).tx_hash}#0`);
        expect(repo.getHandle('prefork')).toBeDefined();

        tip = { ...demeterBlock, tx_count: 1, previous_block: chain[2].hash };
        scanDemeterBlocks.mockImplementationOnce(async (start: any, _policies: string[], _timeout: number, onBlock: any) => {
            await onBlock({ ref: demeterBlock, transactions: [koiosMintTx('viastream', demeterBlock.hash, demeterBlock.slot, demeterBlock.height)] }, { hash: demeterBlock.hash, slot: demeterBlock.slot });
            return { hash: demeterBlock.hash, slot: demeterBlock.slot };
        });
        await lambdaHandler({} as AWSLambda.ALBEvent, {} as AWSLambda.Context);

        expect(scanDemeterBlocks).toHaveBeenCalledTimes(1);
        expect(scanDemeterBlocks.mock.calls[0][0]).toEqual({ slot: 7300, hash: chain[2].hash });
        expect(repo.getMetrics()).toMatchObject({ currentSlot: 7400, currentBlockHash: demeterBlock.hash, lockLambdas: LockedLambdaReason.UNLOCKED });
        for (const name of ['prefork', 'caughtup', 'viastream']) expect(repo.getHandle(name)).toBeDefined();
    });

    // Failure: a provider that cannot show the block range must leave the rebuilt cursor where it is, not skip ahead.
    it('keeps the imported cursor when the provider returns no blocks for the gap', async () => {
        jest.spyOn(global, 'fetch').mockImplementation(async (input) => {
            const url = new URL(String(input));
            const body = url.pathname === '/blocks/latest' ? { ...chain[2], confirmations: 0 } : url.pathname.endsWith('/next') ? [] : { hash: snapshotHash };
            return new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
        });

        await lambdaHandler({} as AWSLambda.ALBEvent, {} as AWSLambda.Context).catch(() => undefined);

        expect(scanDemeterBlocks).not.toHaveBeenCalled();
        expect(repo.getMetrics()).toMatchObject({ currentSlot: 100, currentBlockHash: snapshotHash });
        expect(repo.getHandle('caughtup') ?? null).toBeNull();
    });
});

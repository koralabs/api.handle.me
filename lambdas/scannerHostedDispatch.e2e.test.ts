import { LockedLambdaReason } from '@koralabs/kora-labs-common';
import { HandlesRepository } from '../repositories/handlesRepository';
import { RedisHandlesStore } from '../stores/redis';
import { getApiCacheKey, getApiScannerLeaseKey, getApiScannerRecoveryKey } from '../stores/redis/keys';

process.env.NETWORK = 'preview';
process.env.SCANNER_CHAIN_SOURCE = 'demeter';
// Only the UTxO RPC stream is faked (gRPC); stream selection, handler, lease and Valkey state are real.
jest.mock('../services/demeter/utxorpc.service', () => ({ ...jest.requireActual('../services/demeter/utxorpc.service'), scanDemeterBlocks: jest.fn() }));
import * as demeter from '../services/demeter/utxorpc.service';

const { lambdaHandler } = require('./scanner');
const { runSideload } = require('./scanner.app');
const scanDemeterBlocks = demeter.scanDemeterBlocks as jest.Mock;

const cursor = { slot: 100, hash: 'aa'.repeat(32) };
const demeterRest = 'cardano-preview.blockfrost-m1.dmtr.host';

describe('Preview scanner hosted dispatch (real handler/sideload, real Valkey, host-recording fixtures)', () => {
    const store = new RedisHandlesStore();
    const repo = new HandlesRepository(store);
    let hosts: string[] = [];
    let restLatest: () => Response;

    beforeAll(async () => { await repo.initialize(); });
    afterAll(() => repo.destroy());
    beforeEach(() => {
        store.redisClientCall('del', [getApiScannerRecoveryKey(), getApiScannerLeaseKey(), getApiCacheKey('snapshot_loader:progress')]);
        repo.rollBackToGenesis();
        repo.setMetrics({
            currentSlot: cursor.slot, currentBlockHash: cursor.hash, lastSlot: cursor.slot,
            utxoSchemaVersion: Number(store.getUTxOSchemaVersion()), indexSchemaVersion: Number(store.getIndexSchemaVersion()),
            lockLambdas: LockedLambdaReason.UNLOCKED
        });
        scanDemeterBlocks.mockReset();
        hosts = [];
        // The hosted Koios tip, if ever asked, answers with a tip 7,200 slots ahead.
        jest.spyOn(global, 'fetch').mockImplementation(async (input) => {
            const url = new URL(String(input));
            hosts.push(`${url.hostname}${url.pathname}`);
            if (url.hostname === demeterRest && url.pathname === '/blocks/latest') return restLatest();
            if (url.hostname.endsWith('.koios.rest') && url.pathname === '/api/v1/tip') {
                return new Response(JSON.stringify([{ hash: 'bb'.repeat(32), abs_slot: cursor.slot + 7200, block_no: 3000 }]), { headers: { 'Content-Type': 'application/json' } });
            }
            return new Response('{}', { status: 503 });
        });
    });
    afterEach(() => jest.restoreAllMocks());

    const hostedKoios = () => hosts.filter((h) => h.includes('.koios.rest'));
    const expectHeldCursor = () => {
        expect(repo.getMetrics()).toMatchObject({ currentSlot: cursor.slot, currentBlockHash: cursor.hash, lockLambdas: LockedLambdaReason.UNLOCKED });
        expect(scanDemeterBlocks).not.toHaveBeenCalled();
        expect(store.redisClientCall('get', getApiScannerLeaseKey()) ?? null).toBeNull();
    };

    // Invariant: a Preview scan whose app-owned tip read fails holds at its cursor and asks no hosted provider.
    // Failure caught: the scheduled handler reaching preview.koios.rest/tip on a Demeter REST outage.
    // Stock control: on the unpatched tree this test records the hosted tip request.
    it('holds without a hosted Koios tip when Demeter REST has no tip', async () => {
        restLatest = () => new Response('{}', { status: 503 });

        await lambdaHandler({} as AWSLambda.ALBEvent, {} as AWSLambda.Context).catch(() => undefined);

        expect(hostedKoios()).toEqual([]);
        expect(hosts).toEqual([`${demeterRest}/blocks/latest`]);
        expectHeldCursor();
    });

    // Partial answer: HTTP 200 whose body has no slot. Stock sizes this as gap 0 and resumes WatchTx from the
    // cursor; the hold refuses instead.
    it.each([['an empty object', {}], ['a zero slot', { slot: 0, hash: 'cc'.repeat(32), height: 5 }]])('holds when Demeter REST answers %s', async (_name, body) => {
        restLatest = () => new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });

        await lambdaHandler({} as AWSLambda.ALBEvent, {} as AWSLambda.Context).catch(() => undefined);

        expect(hostedKoios()).toEqual([]);
        expectHeldCursor();
    });

    // Control that must hold before and after: a complete near-tip answer still reaches the stream.
    it('resumes the stream for a complete near-tip answer', async () => {
        restLatest = () => new Response(JSON.stringify({ slot: cursor.slot + 50, hash: 'dd'.repeat(32), height: 5 }), { headers: { 'Content-Type': 'application/json' } });
        scanDemeterBlocks.mockResolvedValue({ slot: cursor.slot + 50, hash: 'dd'.repeat(32) });

        await lambdaHandler({} as AWSLambda.ALBEvent, {} as AWSLambda.Context);

        expect(scanDemeterBlocks).toHaveBeenCalledTimes(1);
        expect(scanDemeterBlocks.mock.calls[0][0]).toEqual(cursor);
        expect(hostedKoios()).toEqual([]);
    });

    // Takeover: a live lease owned by another invocation ends this tick before any provider is asked.
    it('makes no provider request when another invocation holds the lease', async () => {
        restLatest = () => new Response('{}', { status: 503 });
        store.redisClientCall('set', getApiScannerLeaseKey(), 'other-owner');

        await lambdaHandler({} as AWSLambda.ALBEvent, {} as AWSLambda.Context);

        expect(hosts).toEqual([]);
        expect(store.redisClientCall('get', getApiScannerLeaseKey())).toBe('other-owner');
        store.redisClientCall('del', [getApiScannerLeaseKey()]);
    });

    // Sideload: detect, reindex and auto (with a pending reindex) are Valkey-only; none dispatches to any host.
    it.each(['detect', 'reindex', 'auto'])('sideload %s makes no outbound request', async (mode) => {
        restLatest = () => new Response('{}', { status: 503 });
        if (mode === 'auto') repo.setMetrics({ indexSchemaVersion: 0 });

        const result = await runSideload(mode);

        expect(hosts).toEqual([]);
        if (mode === 'auto') expect(result).toMatchObject({ ranReindex: true, ranReimport: false });
        expect(store.redisClientCall('get', getApiScannerLeaseKey()) ?? null).toBeNull();
    });
});

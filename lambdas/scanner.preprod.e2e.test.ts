// The real Preprod scanner, helpers and Demeter stream consumer against a real Valkey.
// Only the network is faked: HTTP (Demeter REST, Koios) and the UTxO RPC client.
import type { UTxOWithTxInfo } from '@koralabs/kora-labs-common';

Object.assign(process.env, {
    NETWORK: 'preprod',
    SCANNER_CHAIN_SOURCE: 'demeter',
    DEMETER_UTXORPC_ENDPOINT: 'rpc-test.invalid',
    DEMETER_UTXORPC_API_KEY: 'rpc-key',
    KOIOS_API_BEARER_TOKEN: 'koios-token',
    BLOCKFROST_API_KEY: 'hosted-key'
});

const rpc: { tip: { slot: number; hash: string }; watched: number[]; watch: (cursorSlot: number) => AsyncIterable<unknown> } = {
    tip: { slot: 0, hash: '' }, watched: [], watch: async function* () { /* replaced per test */ }
};
jest.mock('@utxorpc/sdk', () => ({
    CardanoSyncClient: class { readTip = async () => rpc.tip; },
    CardanoWatchClient: class {
        inner = { watchTx: (request: { intersect: { slot: bigint }[] }) => { rpc.watched.push(Number(request.intersect[0].slot)); return rpc.watch(Number(request.intersect[0].slot)); } };
    }
}));

const { IndexNames, LockedLambdaReason } = require('@koralabs/kora-labs-common') as typeof import('@koralabs/kora-labs-common');
const { HandlesRepository } = require('../repositories/handlesRepository') as typeof import('../repositories/handlesRepository');
const { RedisHandlesStore } = require('../stores/redis') as typeof import('../stores/redis');
const { getApiScannerRecoveryKey } = require('../stores/redis/keys') as typeof import('../stores/redis/keys');
const { lambdaHandler } = require('./scanner') as typeof import('./scanner');

const DEMETER = 'cardano-preprod.blockfrost-m1.dmtr.host';
const policy = 'f0ff48bbb7bbe9d59a40f1ce90e9e9d0ff5002ec48f232b49ca0fb9a';
const handleHex = '000de140726f6c6c6261636b';
const address = 'addr_test1qzdzhdzf9ud8k2suzryvcdl78l3tfesnwp962vcuh99k8z834r3hjynmsy2cxpc04a6dkqxcsr29qfl7v9cmrd5mm89qfmc97q';

type Block = { height: number; slot: number; hash: string; tx_count: number };
const hashOf = (height: number) => height.toString(16).padStart(64, '0');
const chainOf = (count: number): Block[] => Array.from({ length: count + 1 }, (_, i) => ({ height: 5000 + i, slot: 100_000 + i * 20, hash: hashOf(5000 + i), tx_count: 0 }));

let chain: Block[] = [];
let calls: string[] = [];
let unexpected: string[] = [];
let override: (path: string, host: string) => Response | Error | undefined;
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers });

const asset = { policy_id: policy, asset_name: handleHex, quantity: '1', decimals: 0, fingerprint: 'fixture' };
const metadata = { '721': { [policy]: { [handleHex]: { name: '$rollback', image: 'ipfs://rollback', mediaType: 'image/png', og: 0, og_number: 0, rarity: 'basic', length: 8, characters: 'letters', numeric_modifiers: '', version: 1 } } } };
const canonicalTx = (block: Block) => ({
    tx_hash: 'canonical_tx', block_hash: block.hash, block_height: block.height, absolute_slot: block.slot,
    inputs: [], reference_inputs: [], assets_minted: [asset], metadata,
    outputs: [{ tx_hash: 'canonical_tx', tx_index: 0, value: '1000000', payment_addr: { bech32: address, cred: '' }, asset_list: [asset], datum_hash: null, stake_addr: null, inline_datum: null, reference_script: null }]
});
const storedUtxo = (block: { slot: number; hash: string; height: number }): UTxOWithTxInfo => ({
    id: 'stale_tx#0', tx_id: 'stale_tx', index: 0, slot: block.slot, blockHash: block.hash, blockNum: block.height, address, lovelace: 1_000_000,
    handles: [[policy, [handleHex]]], mint: [[policy, [handleHex]]], metadata
}) as UTxOWithTxInfo;

const fixtureFetch = async (input: unknown, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const path = url.pathname.replace('/api/v1/', '/');
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const demeter = url.hostname === DEMETER;
    if (!demeter && url.hostname !== 'preprod.koios.rest' || demeter && headers['dmtr-api-key'] !== 'rest-key') {
        unexpected.push(url.href);
        throw new Error(`Unexpected fixture request: ${url.href}`);
    }
    calls.push(`${demeter ? 'demeter' : 'koios'} ${path}${url.searchParams.has('page') ? `?page=${url.searchParams.get('page')}` : ''}`);
    const replaced = override(path, url.hostname);
    if (replaced instanceof Error) throw replaced;
    if (replaced) return replaced;
    const tip = chain[chain.length - 1];
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (!demeter) {
        if (path === '/tip') return json([{ hash: tip.hash, abs_slot: tip.slot, block_height: tip.height }]);
        if (path === '/block_txs') return json([]);
        return json({ message: `no fixture for ${path} ${JSON.stringify(body)}` }, 400);
    }
    if (path === '/blocks/latest') return json(tip);
    const [, id, next] = path.match(/^\/blocks\/([^/]+?)(\/next)?$/) ?? [];
    const height = /^\d{1,10}$/.test(id ?? '') ? Number(id) : chain.find((block) => block.hash === id)?.height;
    if (height === undefined) return json({ status_code: 404 }, 404);
    if (!next) return json(chain.find((block) => block.height === height));
    const page = Number(url.searchParams.get('page'));
    return json(chain.filter((block) => block.height > height).slice((page - 1) * 100, page * 100).map((block) => ({ ...block, confirmations: tip.height - block.height })));
};

const idle = (block: Block) => ({ action: { case: 'idle', value: { hash: Buffer.from(block.hash, 'hex'), slot: BigInt(block.slot), height: BigInt(block.height) } } });
const demeterCalls = () => calls.filter((call) => call.startsWith('demeter')).map((call) => call.slice(8).replace(/0{40,}/, ''));

describe('Preprod scanner on Demeter REST', () => {
    const originalFetch = global.fetch;
    const store = new RedisHandlesStore();
    const repo = new HandlesRepository(store);
    const run = () => lambdaHandler({} as AWSLambda.ALBEvent, {} as AWSLambda.Context);
    const cursor = () => { const { currentSlot, currentBlockHash } = repo.getMetrics(); return { currentSlot, currentBlockHash }; };
    const at = (block: { slot: number; hash: string }) => ({ currentSlot: block.slot, currentBlockHash: block.hash });
    const startAt = (block: { slot: number; hash: string }) => repo.setMetrics({
        ...at(block), lastSlot: block.slot, tipBlockHash: block.hash, lockLambdas: LockedLambdaReason.UNLOCKED,
        utxoSchemaVersion: Number(store.getUTxOSchemaVersion()), indexSchemaVersion: Number(store.getIndexSchemaVersion())
    });

    beforeAll(async () => { await repo.initialize(); });
    afterAll(() => { global.fetch = originalFetch; repo.destroy(); });
    beforeEach(() => {
        store.redisClientCall('del', [getApiScannerRecoveryKey()]);
        repo.rollBackToGenesis();
        process.env.DEMETER_BLOCKFROST_API_KEY = 'rest-key';
        calls = [];
        unexpected = [];
        override = () => undefined;
        rpc.watched = [];
        rpc.watch = async function* (cursorSlot) { yield* chain.filter((block) => block.slot > cursorSlot).map(idle); };
        global.fetch = fixtureFetch as typeof fetch;
    });
    // Every case: no request may leave for blockfrost.io or carry the hosted key.
    afterEach(() => { expect(unexpected).toEqual([]); });

    const useChain = (blocks: Block[]) => { chain = blocks; rpc.tip = { slot: blocks[blocks.length - 1].slot, hash: blocks[blocks.length - 1].hash }; };

    // Invariant: up to 3,600 slots resumes WatchTx; one slot more replays blocks from Demeter REST.
    // Failure caught: a moved boundary, or a tip read that is lost and counted as no gap.
    it('streams from a cursor exactly 3,600 slots behind the Demeter tip', async () => {
        useChain(chainOf(180));
        startAt(chain[0]);
        await run();
        expect(rpc.watched).toEqual([chain[0].slot]);
        expect(demeterCalls()).toEqual(['/blocks/latest']);
        expect(cursor()).toEqual(at(chain[179]));
    });

    it('catches up over REST from a cursor 3,601 slots behind', async () => {
        const blocks = chainOf(180);
        blocks[180].slot += 1;
        useChain(blocks);
        startAt(chain[0]);
        await run();
        expect(rpc.watched).toEqual([]);
        expect(demeterCalls()).toEqual(['/blocks/latest', `/blocks/${chain[0].hash}`.replace(/0{40,}/, ''), '/blocks/1388/next?page=1', '/blocks/1388/next?page=2', '/blocks/latest']);
        expect(cursor()).toEqual(at(chain[180]));
    });

    // Invariant: a long gap is paged in order, capped at 720 blocks, and resumed from the saved cursor.
    // Failure caught: stopping at page one, skipping the tail, or reporting the gap closed after the cap.
    it('pages a long gap over several invocations without skipping blocks', async () => {
        useChain(chainOf(1000));
        startAt(chain[0]);
        await run();
        expect(cursor()).toEqual(at(chain[720]));
        expect(repo.getMetrics().lastSlot).toBe(chain[1000].slot);
        expect(demeterCalls()).toHaveLength(11);
        calls = [];
        await run();
        expect(cursor()).toEqual(at(chain[1000]));
        expect(demeterCalls()).toHaveLength(6);
        expect(rpc.watched).toEqual([]);
    });

    it('does not advance when a later page fails', async () => {
        useChain(chainOf(250));
        startAt(chain[0]);
        override = (path, host) => host === DEMETER && calls.at(-1)?.endsWith('?page=2') ? json({}, 500) : undefined;
        await expect(run()).rejects.toThrow('Blockfrost 500');
        expect(cursor()).toEqual(at(chain[0]));
    });

    // Preprod must not apply incomplete block pages, even when the transaction count is unavailable.
    // Removing the late-404 guard resolves these calls instead of rejecting, allowing recovery on an empty list.
    it.each(['catch-up blocks', 'rollback blocks', 'block transactions'])('preserves the Preprod cursor and UTxO after a late 404 in %s', async (scenario) => {
        useChain(chainOf(250));
        startAt(chain[0]);
        repo.addUTxOsWithMintData([storedUtxo(chain[0])]);
        const before = repo.getUTxO('stale_tx#0');
        override = (path, host) => {
            if (host !== DEMETER && path === '/block_txs') return json({}, 400);
            if (host !== DEMETER) return undefined;
            if (scenario === 'rollback blocks' && path.endsWith('/next')) {
                return calls.at(-1)?.endsWith('?page=2') ? json({}, 404) : json(chain.slice(1, 101));
            }
            if (scenario === 'catch-up blocks' && path.endsWith('/next') && calls.at(-1)?.endsWith('?page=2')) return json({}, 404);
            if (scenario === 'block transactions' && path.endsWith('/txs')) {
                return calls.at(-1)?.endsWith('?page=2') ? json({}, 404) : json(Array.from({ length: 100 }, (_, i) => `tx-${i}`));
            }
            return undefined;
        };
        const { Internal } = require('./scanner.app');
        const operation = scenario === 'rollback blocks' ? Internal.processRollback({ currentSlot: chain[0].slot }) : run();
        await expect(operation).rejects.toThrow('page 2, HTTP 404');
        expect(cursor()).toEqual(at(chain[0]));
        expect(repo.getUTxO('stale_tx#0')).toEqual(before);
        expect(calls.at(-1)).toContain('?page=2');
    });

    // Invariant: a 404 on the cursor means rolled back: the orphaned UTxO is replaced and the cursor returns to a canonical block.
    // Failure caught: an orphaned cursor treated as canonical, on either the stream path or the deep-gap path.
    it.each([['near the tip, after WatchTx is cancelled', 100, 1], ['more than 3,600 slots behind', 400, 0]] as [string, number, number][])('rolls back an orphaned cursor %s', async (_label, length, streams) => {
        useChain(chainOf(length));
        const orphan = { hash: 'ee'.repeat(32), slot: chain[20].slot + 5, height: chain[20].height };
        // The handle moved in an orphaned block and the same move landed again in a later canonical one.
        repo.addUTxOsWithMintDataAndUpdateIndexes([storedUtxo({ hash: 'dd'.repeat(32), slot: chain[5].slot + 5, height: chain[5].height })]);
        startAt(orphan);
        rpc.watch = async function* () { throw new Error('[canceled] http/2 stream closed with error code CANCEL (0x8)'); };
        override = (path) => path === '/asset_utxos' ? json([{ tx_hash: 'canonical_tx', tx_index: 0, asset_list: [asset] }])
            : path === '/tx_info' ? json([canonicalTx(chain[10])]) : undefined;
        await run();
        expect(rpc.watched).toHaveLength(streams);
        expect(repo.getUTxO('stale_tx#0') ?? null).toBeNull();
        expect(repo.getHandle('rollback')?.utxo).toBe('canonical_tx#0');
        expect(cursor()).toEqual(at(chain[20]));
    });

    // Invariant: only a 200 confirms a deep-gap cursor; an error is neither canonical nor rolled back.
    // Failure caught: replaying forward (or rewinding) from an unconfirmed cursor.
    // Negative control: without the hold, `/next` is requested and the cursor moves.
    it.each([
        ['500', () => json({}, 500)], ['403', () => json({}, 403)], ['401', () => json('', 401)], ['429 with no stated wait', () => json({}, 429)],
        ['a timeout', () => Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })]
    ] as [string, () => Response | Error][])('holds the cursor when the canonical check answers %s', async (_label, answer) => {
        useChain(chainOf(400));
        startAt(chain[0]);
        override = (path) => path === `/blocks/${chain[0].hash}` ? answer() : undefined;
        await run();
        expect(demeterCalls()).toHaveLength(2);
        expect(rpc.watched).toEqual([]);
        expect(cursor()).toEqual(at(chain[0]));
    });

    // Invariant: an unreadable tip is an unknown gap. Failure caught: the old `gap = 0`, which opened WatchTx.
    it.each([
        ['both providers fail', 500, {}], ['both providers answer without a slot', 200, {}]
    ] as [string, number, object][])('holds when %s for the tip', async (_label, status, body) => {
        useChain(chainOf(400));
        startAt(chain[0]);
        override = (path) => path === '/blocks/latest' || path === '/tip' ? json(body, status) : undefined;
        await expect(run()).resolves.toBeUndefined();
        expect(demeterCalls()).toEqual(['/blocks/latest']);
        expect(rpc.watched).toEqual([]);
        expect(cursor()).toEqual(at(chain[0]));
    });

    it('uses the Koios tip when the Demeter tip fails', async () => {
        useChain(chainOf(100));
        startAt(chain[0]);
        override = (path) => path === '/blocks/latest' ? json({}, 503) : undefined;
        await run();
        expect(rpc.watched).toEqual([chain[0].slot]);
        expect(cursor()).toEqual(at(chain[99]));
    });

    // A Koios outage uses Demeter REST and still commits the Handle and cursor when CIP-25 is missing at either level.
    // Without the null guards the corresponding cases throw before storing the output or advancing the cursor.
    it.each([
        ['valid metadata', metadata['721'], metadata],
        ['a null CIP-25 label', null, {}],
        ['a null Handle policy', { [policy]: null }, {}]
    ])('indexes a block through Demeter fallbacks with %s during a Koios outage', async (_label, label, expectedMetadata) => {
        const blocks = chainOf(200);
        blocks[1].tx_count = 1;
        useChain(blocks);
        startAt(chain[0]);
        override = (path, host) => {
            if (host !== DEMETER) return path === '/tip' ? undefined : json({ message: 'fixture Koios outage' }, 400);
            const amount = [{ unit: 'lovelace', quantity: '1000000' }, { unit: `${policy}${handleHex}`, quantity: '1' }];
            if (path === `/blocks/${chain[1].hash}/txs`) return json(['tx1']);
            if (path.endsWith('/txs')) return json([]);
            if (path === '/txs/tx1') return json({ block: chain[1].hash, block_height: chain[1].height, slot: chain[1].slot, asset_mint_or_burn_count: 1 });
            if (path === '/txs/tx1/utxos') return json({ inputs: [{ tx_hash: 'seed', output_index: 0, amount: [{ unit: 'lovelace', quantity: '2000000' }] }], outputs: [{ output_index: 0, address, amount, data_hash: 'datum1', inline_datum: null, reference_script_hash: 'script1' }] });
            if (path === '/txs/tx1/metadata') return json([{ label: '721', json_metadata: label }]);
            if (path === '/scripts/script1/cbor') return json({ cbor: '4e4d01000033222220051200120011' });
            if (path === '/scripts/script1') return json({ type: 'plutusV3' });
            if (path === '/scripts/datum/datum1/cbor') return json({ cbor: 'd87980' });
            return undefined;
        };
        await run();
        expect(repo.getUTxO('tx1#0')).toEqual(expect.objectContaining({ blockHash: chain[1].hash, datum: 'd87980', metadata: expectedMetadata, script: expect.objectContaining({ type: 'plutusV3' }) }));
        expect(repo.getHandle('rollback')?.utxo).toBe('tx1#0');
        expect(cursor()).toEqual(at(chain[200]));
        expect(store.getValuesFromOrderedSet(IndexNames.UTXO_SLOT, 0)).toEqual(['tx1#0']);
    });

    // Invariant: deploying before the key reaches the function stops the scanner; it never reads hosted Blockfrost.
    it('sends nothing and changes nothing when the REST key is missing', async () => {
        useChain(chainOf(400));
        startAt(chain[0]);
        delete process.env.DEMETER_BLOCKFROST_API_KEY;
        await expect(run()).rejects.toThrow('DEMETER_BLOCKFROST_API_KEY is required for Preprod');
        expect(calls).toEqual([]);
        expect(rpc.watched).toEqual([]);
        expect(cursor()).toEqual(at(chain[0]));
    });

    // Last on purpose: the stated wait stays registered in this process.
    // Invariant: after a 429 with a wait, this invocation and the next send Demeter nothing more.
    it('does not dispatch to Demeter again inside a stated 429 wait', async () => {
        useChain(chainOf(400));
        startAt(chain[0]);
        override = (path, host) => host === DEMETER ? json({}, 429, { 'Retry-After': '3600' }) : undefined;
        await run();
        await run();
        expect(demeterCalls()).toEqual(['/blocks/latest']);
        expect(rpc.watched).toEqual([]);
        expect(cursor()).toEqual(at(chain[0]));
    });
});

import { LockedLambdaReason } from '@koralabs/kora-labs-common';
import { createHash } from 'node:crypto';
import { HandlesRepository } from '../repositories/handlesRepository';
import { RedisHandlesStore } from '../stores/redis';
import { getApiCacheKey, getApiScannerLeaseKey, getApiScannerRecoveryKey } from '../stores/redis/keys';

process.env.NETWORK = 'preview';
process.env.SCANNER_CHAIN_SOURCE = 'demeter';
jest.mock('../services/demeter/utxorpc.service', () => ({ ...jest.requireActual('../services/demeter/utxorpc.service'), scanDemeterBlocks: jest.fn() }));
import * as demeter from '../services/demeter/utxorpc.service';

const { lambdaHandler } = require('./scanner');
const scanDemeterBlocks = demeter.scanDemeterBlocks as jest.Mock;

const policy = 'f0ff48bbb7bbe9d59a40f1ce90e9e9d0ff5002ec48f232b49ca0fb9a';
const address = 'addr_test1qzdzhdzf9ud8k2suzryvcdl78l3tfesnwp962vcuh99k8z834r3hjynmsy2cxpc04a6dkqxcsr29qfl7v9cmrd5mm89qfmc97q';
const hex = (name: string) => `000de140${Buffer.from(name).toString('hex')}`;
const h = (label: string) => createHash('sha256').update(label).digest('hex');
const cursor = { slot: 100, hash: h('cursor') };
const block = (n: number, slot: number, parent: string, txCount = 0) => ({ hash: h(`b${n}`), slot, height: 1000 + n, previous_block: parent, tx_count: txCount, confirmations: 100 - n });
const mintTx = (name: string, blockHash: string, slot: number) => {
    const asset = { policy_id: policy, asset_name: hex(name), quantity: '1', decimals: 0, fingerprint: 'fixture' };
    const metadata = { '721': { [policy]: { [hex(name)]: { name: `$${name}`, image: 'ipfs://x', mediaType: 'image/png', og: 0, og_number: 0, rarity: 'basic', length: name.length, characters: 'letters', numeric_modifiers: '', version: 1 } } } };
    return { tx_hash: h(name), block_hash: blockHash, block_height: 1002, absolute_slot: slot, inputs: [], reference_inputs: [], assets_minted: [asset], metadata,
        outputs: [{ tx_hash: h(name), tx_index: 0, value: '1000000', payment_addr: { bech32: address, cred: '' }, asset_list: [asset], datum_hash: null, stake_addr: null, inline_datum: null, reference_script: null }] };
};

describe('Demeter deep catch-up successor continuity (real handler, real Valkey, provider HTTP fixtures)', () => {
    const store = new RedisHandlesStore();
    const repo = new HandlesRepository(store);
    let successors: unknown[];
    let hosts: string[];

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
        jest.spyOn(global, 'fetch').mockImplementation(async (input) => {
            const url = new URL(String(input));
            hosts.push(`${url.hostname}${url.pathname}`);
            let result: unknown;
            if (url.hostname === 'cardano-preview.blockfrost-m1.dmtr.host') {
                const [, , segment, sub] = url.pathname.split('/');
                if (url.pathname === '/blocks/latest') result = { hash: h('tip'), slot: 100 + 7200, height: 2000, confirmations: 0 };
                else if (sub === 'next' && segment === cursor.hash) result = successors;
                else if (sub === 'next') result = [];
                else result = { hash: segment };
            } else if (url.hostname.endsWith('.koios.rest')) {
                if (url.pathname === '/api/v1/block_txs') result = [{ block_hash: block(2, 4000, '').hash, tx_hash: h('caughtup') }];
                else if (url.pathname === '/api/v1/tx_info') result = [mintTx('caughtup', block(2, 4000, '').hash, 4000)];
            }
            return result === undefined ? new Response('unexpected', { status: 500 }) : new Response(JSON.stringify(result), { headers: { 'Content-Type': 'application/json' } });
        });
    });
    afterEach(() => jest.restoreAllMocks());

    const expectHeld = () => {
        expect(repo.getMetrics()).toMatchObject({ currentSlot: cursor.slot, currentBlockHash: cursor.hash, lockLambdas: LockedLambdaReason.UNLOCKED });
        expect(repo.getHandle('caughtup') ?? null).toBeNull();
        expect(hosts.filter((x) => x.includes('.koios.rest'))).toEqual([]);
        expect(scanDemeterBlocks).not.toHaveBeenCalled();
        expect(store.redisClientCall('get', getApiScannerLeaseKey()) ?? null).toBeNull();
    };

    // Invariant: the cursor advances only across a directly linked run of provider blocks.
    // Control that must pass before and after: a contiguous successor list applies every block.
    it('applies a contiguous successor list from the cursor', async () => {
        const b1 = block(1, 1000, cursor.hash); const b2 = block(2, 4000, b1.hash, 1); const b3 = block(3, 7300, b2.hash);
        successors = [b1, b2, b3];

        await lambdaHandler({} as AWSLambda.ALBEvent, {} as AWSLambda.Context);

        expect(repo.getMetrics()).toMatchObject({ currentSlot: 7300, currentBlockHash: b3.hash });
        expect(repo.getHandle('caughtup')).toBeDefined();
    });

    // Failure caught: a missing block in the list (b2 absent) lets the cursor jump to b3 and lose b2's mint forever.
    // Stock control: the unpatched handler advances to b3 and publishes nothing for b2.
    // The other rows are the same refusal for a first block that does not extend the cursor and for a list with no parent links.
    it.each([
        ['a missing block in the middle', () => { const b1 = block(1, 1000, cursor.hash); return [b1, block(3, 7300, h('b2'))]; }],
        ['a first block that does not extend the cursor', () => { const b2 = block(2, 4000, h('other-fork'), 1); return [b2, block(3, 7300, b2.hash)]; }],
        ['no parent link', () => { const { previous_block: _unused, ...b1 } = block(1, 1000, cursor.hash); return [b1]; }]
    ])('holds without applying any block for %s', async (_name, build) => {
        successors = build();

        await lambdaHandler({} as AWSLambda.ALBEvent, {} as AWSLambda.Context);

        expectHeld();
    });
});

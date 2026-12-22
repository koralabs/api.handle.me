// Demeter's stream and Koios list the assets of one output in different orders. The real block processing, a real Valkey and the
// real app: whatever the order, what is stored and served must be the same. Addresses and names are synthetic.
import request from 'supertest';

process.env.NETWORK = 'mainnet';

const { AssetNameLabel, bech32FromHex, Logger } = require('@koralabs/kora-labs-common') as typeof import('@koralabs/kora-labs-common');
const { encodeJsonToDatum } = require('@koralabs/kora-labs-common/utils/cbor') as typeof import('@koralabs/kora-labs-common/utils/cbor');
const { HandlesRepository } = require('../handlesRepository') as typeof import('../handlesRepository');
const { RedisHandlesStore } = require('../../stores/redis') as typeof import('../../stores/redis');
const { Internal } = require('../../lambdas/scanner.app') as typeof import('../../lambdas/scanner.app');
const App = (require('../../app') as typeof import('../../app')).default;

const policy = 'f0ff48bbb7bbe9d59a40f1ce90e9e9d0ff5002ec48f232b49ca0fb9a';
const hexOf = (label: string, name: string) => `${label}${Buffer.from(name).toString('hex')}`;
const at = (header: string, hash: string) => bech32FromHex(`${header}${hash}`, false);
const approved = at('71', '7a04600f22a7101eaad5fdb86d0a91c78bf5c8eb29e86799bda830ed');
const ownerKey = at('61', 'b1'.repeat(28));

// Every kind of name, several in one output: legacy, owner (222) with its reference (100), root, NFT and virtual SubHandles.
const names = ['carol', 'zed', 'beta', 'alpha', 'n@alpha', 'v@alpha'];
const assets = [
    hexOf('', 'zed'), hexOf(AssetNameLabel.LBL_222, 'beta'), hexOf(AssetNameLabel.LBL_100, 'beta'), hexOf(AssetNameLabel.LBL_222, 'alpha'),
    hexOf(AssetNameLabel.LBL_222, 'n@alpha'), hexOf(AssetNameLabel.LBL_000, 'v@alpha'), hexOf('', 'carol')
];
const orders: Record<string, string[]> = {
    given: assets,
    reversed: [...assets].reverse(),
    rotated: [...assets.slice(3), ...assets.slice(0, 3)],
    sorted: [...assets].sort()
};

const id = (n: number) => n.toString(16).padStart(64, '0');
type Out = { address: string; assets: string[]; datum?: string };
const tx = (n: number, inputs: string[], outputs: Out[], minted: [string, string][] = []) => ({
    tx_hash: id(n), block_height: n, reference_inputs: [], metadata: {},
    inputs: inputs.map((input) => ({ tx_hash: input.split('#')[0], tx_index: Number(input.split('#')[1]) })),
    assets_minted: minted.map(([asset_name, quantity]) => ({ policy_id: policy, asset_name, quantity })),
    outputs: outputs.map((out, i) => ({
        tx_hash: id(n), tx_index: i, value: '2000000', datum_hash: null, stake_addr: null, reference_script: null,
        payment_addr: { bech32: out.address, cred: '' }, asset_list: out.assets.map((asset_name) => ({ policy_id: policy, asset_name, quantity: '1' })),
        inline_datum: out.datum ? { bytes: out.datum, value: {} } : null
    }))
});

describe('asset order inside one output', () => {
    const store = new RedisHandlesStore();
    const repo = new HandlesRepository(store);
    let app: InstanceType<typeof App>;
    let datum: string;

    beforeAll(async () => {
        if (process.env.REDIS_PORT !== '6381') throw new Error('Integration tests require test Valkey port 6381');
        jest.spyOn(Logger, 'log').mockImplementation(() => undefined);
        app = new App({ disableOgmios: true });
        await app.initialize();
        app.getServer().set('registry', { handlesStore: RedisHandlesStore });
        await repo.initialize();
        datum = await encodeJsonToDatum({
            constructor_0: [
                { name: '$sample', image: 'ipfs://image', mediaType: 'image/png', og: 0, og_number: 0, rarity: 'basic', length: 6, characters: 'letters', numeric_modifiers: '', version: 1 },
                1,
                { resolved_addresses: { ada: `0x61${'1a'.repeat(28)}`, btc: 'btc' }, standard_image: 'ipfs://image', virtual: { expires_time: 99999999999999, public_mint: 0 } }
            ]
        });
    });
    afterAll(() => { repo.destroy(); jest.restoreAllMocks(); });

    const block = (n: number, data: ReturnType<typeof tx>) => {
        const ref = { id: id(1000 + n), slot: 1000 + n };
        Internal.processScannerBlock(ref, [{ ...data, block_hash: ref.id, absolute_slot: ref.slot }] as never, { hash: ref.id, slot: ref.slot });
    };

    const command = (...args: string[]) => store.redisClientCall('customCommand', args) as any;
    /** Every key with its value; unordered Valkey types are sorted. Scanner metrics carry wall-clock times. */
    const dump = () => Object.fromEntries((command('KEYS', '*') as string[]).map(String).filter((key) => !key.includes('metrics')).sort().map((key) => {
        const type = String(command('TYPE', key));
        const read: Record<string, string[]> = { hash: ['HGETALL', key], set: ['SMEMBERS', key], zset: ['ZRANGE', key, '0', '-1', 'WITHSCORES'], list: ['LRANGE', key, '0', '-1'], string: ['GET', key] };
        const value = command(...read[type]);
        const sorted = Array.isArray(value) || value instanceof Set ? [...value].map((entry) => JSON.stringify(entry)).sort() : type === 'hash' ? Object.entries(value).sort() : value;
        return [key, sorted];
    }));

    const served = async () => {
        const get = async (path: string) => {
            const response = await request(app.getServer()).get(path);
            return [path, response.status, response.body] as const;
        };
        const paths = names.flatMap((name) => ['', '/utxo', '/datum', '/reference_token', '/subhandles'].map((part) => `/handles/${encodeURIComponent(name)}${part}`));
        const responses = [];
        for (const path of [...paths, '/handles?records_per_page=100', '/holders?records_per_page=100', `/holders/${approved}`, `/holders/${ownerKey}`]) responses.push(await get(path));
        const mcp = [];
        for (const handle of names) {
            const response = await request(app.getServer()).post('/mcp').set('content-type', 'application/json')
                .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_handle_utxo', arguments: { handle } } });
            mcp.push([handle, response.status, response.body] as const);
        }
        return { responses, mcp };
    };

    // Mint everything into one output, move it, then burn two names while the rest move to a key address. The mint list is permuted too.
    const run = async (order: string[]) => {
        repo.rollBackToGenesis();
        const results = [];
        block(1, tx(1, [], [{ address: approved, assets: order, datum }], order.map((a) => [a, '1'])));
        results.push({ step: 'mint', stored: dump(), ...await served() });
        block(2, tx(2, [`${id(1)}#0`], [{ address: approved, assets: order, datum }]));
        results.push({ step: 'move', stored: dump(), ...await served() });
        const burned = order.filter((a) => a === hexOf('', 'carol') || a === hexOf('', 'zed'));
        const rest = order.filter((a) => !burned.includes(a));
        block(3, tx(3, [`${id(2)}#0`], [{ address: ownerKey, assets: rest, datum }], burned.map((a) => [a, '-1'])));
        results.push({ step: 'burn and move to a key', stored: dump(), ...await served() });
        return results;
    };

    it('stores and serves the same whatever order the source lists them in', async () => {
        const expected = await run(orders.given);
        // Negative control on the fixture: the data really is there to compare.
        expect(Object.keys(expected[0].stored).length).toBeGreaterThan(20);
        expect(expected[0].responses.filter(([, status]) => status === 200).length).toBeGreaterThan(20);
        for (const path of ['/handles/carol', '/handles/zed']) expect(expected[2].responses.find(([p]) => p === path)![1]).toBe(404);
        for (const [label, order] of Object.entries(orders)) {
            const actual = await run(order);
            actual.forEach((step, i) => expect({ label, ...step }).toEqual({ label, ...expected[i] }));
        }
    });
});

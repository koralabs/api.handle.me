// Rollbacks through the real block processing, rollback check and forward scan against a real Valkey.
// Only the chain providers are faked, at the network. Addresses and names are synthetic.
process.env.NETWORK = 'mainnet';
process.env.SCANNER_CHAIN_SOURCE = '';

const { AssetNameLabel, bech32FromHex, IndexNames, Logger } = require('@koralabs/kora-labs-common') as typeof import('@koralabs/kora-labs-common');
const { encodeJsonToDatum } = require('@koralabs/kora-labs-common/utils/cbor') as typeof import('@koralabs/kora-labs-common/utils/cbor');
const { HandlesRepository } = require('../handlesRepository') as typeof import('../handlesRepository');
const { RedisHandlesStore } = require('../../stores/redis') as typeof import('../../stores/redis');
const { Internal } = require('../../lambdas/scanner.app') as typeof import('../../lambdas/scanner.app');

const policy = 'f0ff48bbb7bbe9d59a40f1ce90e9e9d0ff5002ec48f232b49ca0fb9a';
const hexOf = (label: string, name: string) => `${label}${Buffer.from(name).toString('hex')}`;
const at = (header: string, hash: string) => bech32FromHex(`${header}${hash}`, false);
const approved = at('71', '7a04600f22a7101eaad5fdb86d0a91c78bf5c8eb29e86799bda830ed');
const owner = (n: number) => at('01', `${n}`.repeat(56).slice(0, 56) + `${n + 1}`.repeat(56).slice(0, 56));
const [one, two, three, four] = [owner(1), owner(2), owner(3), owner(4)];
const adaHex = (byte: string) => `61${byte.repeat(28)}`;
const datum = async (ada: string, isDefault = false) => encodeJsonToDatum({
    constructor_0: [
        { name: '$sample', image: 'ipfs://original', mediaType: 'image/png', og: 0, og_number: 0, rarity: 'basic', length: 7, characters: 'letters', numeric_modifiers: '', version: 1 },
        1,
        { resolved_addresses: { ada: `0x${adaHex(ada)}` }, standard_image: 'ipfs://original', default: isDefault ? 1 : 0, virtual: { expires_time: 99999999999999, public_mint: 0 } }
    ]
});

const alpha = hexOf(AssetNameLabel.LBL_222, 'alpha');
const alphaRef = hexOf(AssetNameLabel.LBL_100, 'alpha');
const zed = hexOf(AssetNameLabel.LBL_222, 'z');
const beta = hexOf(AssetNameLabel.LBL_222, 'beta');
const doomed = hexOf(AssetNameLabel.LBL_222, 'doomed');
const newbie = hexOf(AssetNameLabel.LBL_222, 'newbie');
const virtual = hexOf(AssetNameLabel.LBL_000, 'v@alpha');

type Out = { address: string; asset: string; datum?: string };
type Tx = { id: string; inputs: string[]; outputs: Out[]; minted: [string, string][] };
type Block = { hash: string; slot: number; height: number; txs: Tx[] };

const tx = (n: number, inputs: string[], outputs: Out[], mint: string[] = [], burn: string[] = []): Tx => ({
    id: n.toString(16).padStart(64, '0'), inputs, outputs,
    minted: [...mint.map((a): [string, string] => [a, '1']), ...burn.map((a): [string, string] => [a, '-1'])]
});
const block = (tag: string, slot: number, height: number, txs: Tx[]): Block => ({ hash: tag.repeat(64), slot, height, txs });

const koiosTx = (t: Tx, b: Block) => ({
    tx_hash: t.id, block_hash: b.hash, absolute_slot: b.slot, block_height: b.height, reference_inputs: [], metadata: {},
    inputs: t.inputs.map((i) => ({ tx_hash: i.split('#')[0], tx_index: Number(i.split('#')[1]) })),
    assets_minted: t.minted.map(([asset_name, quantity]) => ({ policy_id: policy, asset_name, quantity })),
    outputs: t.outputs.map((o, i) => ({
        tx_hash: t.id, tx_index: i, value: '2000000', datum_hash: null, stake_addr: null, reference_script: null,
        payment_addr: { bech32: o.address, cred: '' }, asset_list: [{ policy_id: policy, asset_name: o.asset, quantity: '1' }],
        inline_datum: o.datum ? { bytes: o.datum, value: {} } : null
    }))
});

// The chain both providers serve. `missing` transactions are ones a provider fails to return.
let chain: Block[] = [];
const missing = new Set<string>();
const provider = (url: string, body?: string) => {
    const { pathname, searchParams } = new URL(url);
    const tip = chain[chain.length - 1];
    const meta = (b: Block) => ({ hash: b.hash, slot: b.slot, height: b.height, confirmations: tip.height - b.height, tx_count: b.txs.length });
    const after = pathname.match(/\/blocks\/([^/]+)\/next$/)?.[1];
    if (pathname.endsWith('/blocks/latest')) return [200, meta(tip)];
    if (after) {
        const height = /^\d+$/.test(after) ? Number(after) : chain.find((b) => b.hash === after)?.height;
        if (height === undefined) return [404, {}];
        return [200, Number(searchParams.get('page')) === 1 ? chain.filter((b) => b.height > height).map(meta) : []];
    }
    const single = pathname.match(/\/blocks\/([0-9a-f]{64})$/)?.[1];
    if (single) return chain.some((b) => b.hash === single) ? [200, {}] : [404, {}];
    const request = JSON.parse(body ?? '{}');
    const all = chain.flatMap((b) => b.txs.map((t) => ({ t, b })));
    if (pathname.endsWith('/block_txs')) return [200, all.filter(({ b }) => request._block_hashes.includes(b.hash)).map(({ t, b }) => ({ block_hash: b.hash, tx_hash: t.id }))];
    if (pathname.endsWith('/tx_info')) return [200, all.filter(({ t }) => request._tx_hashes.includes(t.id) && !missing.has(t.id)).map(({ t, b }) => koiosTx(t, b))];
    if (pathname.endsWith('/asset_utxos')) {
        const spent = new Set(all.flatMap(({ t }) => t.inputs));
        const wanted = new Set(request._asset_list.map(([, asset]: string[]) => asset));
        return [200, all.flatMap(({ t }) => t.outputs.map((o, i) => ({ t, o, i })))
            .filter(({ t, o, i }) => wanted.has(o.asset) && !spent.has(`${t.id}#${i}`))
            .map(({ t, o, i }) => ({ tx_hash: t.id, tx_index: i, asset_list: [{ policy_id: policy, asset_name: o.asset }] }))];
    }
    throw new Error(`unexpected provider request ${pathname}`);
};

// ---- the common history, the orphaned branch and the branch that replaced it ----
let mint: Tx, betaMove: Tx, move1: Tx, base: Block, orphans: Block[], replacements: Block[];
let alphaAt: string, alphaRefAt: string, betaAt: string, doomedAt: string, virtualAt: string;
const buildChain = async () => {
    const d = { a1: await datum('a1'), a2: await datum('a2'), b1: await datum('b1', true), b2: await datum('b2') };
    mint = tx(1, [], [
        { address: one, asset: alpha }, { address: approved, asset: alphaRef, datum: d.a1 }, { address: one, asset: zed },
        { address: one, asset: beta }, { address: one, asset: doomed }, { address: approved, asset: virtual, datum: d.a2 }
    ], [alpha, alphaRef, zed, beta, doomed, virtual]);
    [alphaAt, alphaRefAt, , betaAt, doomedAt, virtualAt] = mint.outputs.map((_, i) => `${mint.id}#${i}`);
    base = block('a', 1000, 100, [mint]);

    betaMove = tx(2, [betaAt], [{ address: two, asset: beta }]);
    move1 = tx(3, [alphaAt], [{ address: two, asset: alpha }]);
    orphans = [
        block('b', 1025, 101, [
            betaMove, move1,
            tx(4, [], [{ address: two, asset: newbie }], [newbie]),
            tx(5, [doomedAt], [], [], [doomed]),
            tx(6, [alphaRefAt], [{ address: approved, asset: alphaRef, datum: d.b1 }]),
            tx(7, [virtualAt], [{ address: approved, asset: virtual, datum: d.b2 }])
        ]),
        // A second transfer of the same handle inside the rolled-back range.
        block('c', 1040, 102, [tx(8, [`${move1.id}#0`], [{ address: three, asset: alpha }])])
    ];
    // The same beta transaction lands again at a LOWER slot; alpha goes somewhere else.
    replacements = [
        block('d', 1020, 101, [betaMove]),
        block('e', 1045, 102, [tx(9, [alphaAt], [{ address: four, asset: alpha }])])
    ];
};

describe('rollback', () => {
    const store = new RedisHandlesStore();
    const repo = new HandlesRepository(store);
    const errors: string[] = [];
    const apply = (b: Block) => Internal.processScannerBlock({ id: b.hash, slot: b.slot }, b.txs.map((t) => koiosTx(t, b)) as never, { hash: b.hash, slot: b.slot });

    // Everything the API can read: every key in the network's namespace except run timestamps, rollback records,
    // the derived MPT root and the stake-hash lookup, which only ever grows (an ordinary transfer leaves the old entry too).
    const dump = () => {
        const call = (cmd: string, args: string[]) => store.redisClientCall('customCommand', [cmd, ...args]) as never;
        const out: Record<string, unknown> = {};
        let cursor = '0';
        do {
            const [next, keys] = call('SCAN', [cursor, 'MATCH', '{api:mainnet}:*', 'COUNT', '1000']) as unknown as [unknown, unknown[]];
            cursor = `${next}`;
            for (const raw of keys) {
                const key = `${raw}`;
                if (/:(metrics|block_undo|scanner|mpt_rebuild_pending|mpt_root_hash)\b/.test(key) || key.includes(IndexNames.HASH_OF_STAKE_KEY_HASH)) continue;
                const type = `${call('TYPE', [key])}`;
                const value = type === 'hash' ? call('HGETALL', [key]) as unknown as { field?: unknown; key?: unknown; value: unknown }[]
                    : type === 'set' ? call('SMEMBERS', [key]) : type === 'zset' ? call('ZRANGE', [key, '0', '-1', 'WITHSCORES']) : call('GET', [key]);
                const text = (v: unknown): unknown => v instanceof Set || Array.isArray(v) ? [...v].map(text)
                    : Buffer.isBuffer(v) ? v.toString() : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, text(x)])) : v;
                const normal = text(value);
                out[key] = Array.isArray(normal) ? normal.map((v) => JSON.stringify(v)).sort() : normal;
            }
        } while (cursor !== '0');
        return out;
    };

    const scanned = async (blocks: Block[]) => {
        repo.rollBackToGenesis();
        chain = blocks;
        blocks.forEach(apply);
    };
    // What the box does: the periodic rollback check, then the next scan.
    const recover = async () => {
        await Internal.checkRollback();
        await Internal.scan();
    };
    const state = () => ({
        alpha: repo.getHandle('alpha')?.resolved_addresses.ada,
        beta: repo.getHandle('beta')?.resolved_addresses.ada,
        doomed: repo.getHandle('doomed')?.resolved_addresses.ada,
        newbie: repo.getHandle('newbie')?.resolved_addresses.ada ?? null,
        virtual: repo.getHandle('v@alpha')?.resolved_addresses.ada,
        reference: repo.getHandle('alpha')?.reference_utxo,
        cursor: repo.getMetrics().currentBlockHash
    });
    const expected = () => ({
        alpha: four, beta: two, doomed: one, newbie: null, virtual: bech32FromHex(adaHex('a2'), false), reference: alphaRefAt, cursor: 'e'.repeat(64)
    });

    beforeAll(async () => {
        await repo.initialize();
        await buildChain();
    });
    afterAll(() => { repo.destroy(); });
    beforeEach(() => {
        missing.clear();
        errors.length = 0;
        jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
            const [status, payload] = provider(`${input}`, init?.body as string | undefined);
            return new Response(JSON.stringify(payload), { status: status as number, headers: { 'content-type': 'application/json' } });
        });
        jest.spyOn(Logger, 'log').mockImplementation((entry) => {
            const { category, event } = entry as { category?: string; event?: string };
            if (category === 'ERROR') errors.push(`${event}`);
        });
    });
    afterEach(() => { jest.restoreAllMocks(); });

    it('leaves the store as if the orphaned blocks had never been processed', async () => {
        await scanned([base, ...replacements]);
        const reference = dump();
        expect(state()).toEqual(expected());

        await scanned([base, ...orphans]);
        expect(state()).toEqual(expect.objectContaining({ alpha: three, newbie: two, doomed: undefined, virtual: bech32FromHex(adaHex('b2'), false) }));
        chain = [base, ...replacements];
        await recover();

        expect(state()).toEqual(expected());
        expect(dump()).toEqual(reference);
        expect(store.getValuesFromIndexedSet(IndexNames.HOLDER, repo.getHandle('doomed')!.holder)).toEqual(new Set(['z', 'doomed']));
    });

    it('restores the first state even when a block was applied twice before it was orphaned', async () => {
        await scanned([base]);
        const reference = dump();
        orphans.forEach(apply);
        apply(orphans[1]);
        chain = [base, block('h', 1050, 101, [])];
        await Internal.checkRollback();
        expect(dump()).toEqual(reference);
        expect(repo.getMetrics().currentBlockHash).toBe(base.hash);
    });

    it('falls back to the provider repair for blocks without a record, moving a handle back to an older output', async () => {
        await scanned([base, orphans[1]]);
        (store as { clearBlockUndo?: () => void }).clearBlockUndo?.();
        chain = [base, block('f', 1030, 101, [])];
        await recover();
        expect(repo.getHandle('alpha')).toEqual(expect.objectContaining({ utxo: alphaAt, updated_slot_number: 1000, resolved_addresses: expect.objectContaining({ ada: one }) }));
        expect(repo.getMetrics().currentBlockHash).toBe('f'.repeat(64));
    });

    it('changes nothing and keeps the cursor when the canonical output cannot be read', async () => {
        await scanned([base, orphans[1]]);
        (store as { clearBlockUndo?: () => void }).clearBlockUndo?.();
        chain = [base, block('f', 1030, 101, [])];
        missing.add(mint.id);
        const before = dump();
        await Internal.checkRollback();
        expect(dump()).toEqual(before);
        expect(repo.getMetrics().currentBlockHash).toBe(orphans[1].hash);
        expect(errors).toContain('scannerLambda.rollbackUnresolved');
    });

    it('does not let an out-of-order older output replace a newer one', async () => {
        await scanned([base, orphans[1]]);
        apply(block('g', 1001, 101, [tx(10, [], [{ address: four, asset: alpha }])]));
        expect(repo.getHandle('alpha')?.resolved_addresses.ada).toBe(three);
    });
});

// Reference (LBL_100) and virtual (LBL_000) datums through the real block processing and a real Valkey.
// Addresses, keys and names are synthetic; only the network is faked.
import type { UTxOWithTxInfo as UTxO } from '@koralabs/kora-labs-common';

process.env.NETWORK = 'mainnet';

const { AssetNameLabel, bech32FromHex, IndexNames, Logger } = require('@koralabs/kora-labs-common') as typeof import('@koralabs/kora-labs-common');
const { encodeJsonToDatum } = require('@koralabs/kora-labs-common/utils/cbor') as typeof import('@koralabs/kora-labs-common/utils/cbor');
const { HandlesRepository } = require('../handlesRepository') as typeof import('../handlesRepository');
const { RedisHandlesStore } = require('../../stores/redis') as typeof import('../../stores/redis');
const { Internal } = require('../../lambdas/scanner.app') as typeof import('../../lambdas/scanner.app');
const { buildUTxOsFromKoiosTxs } = require('../../utils/helpers') as typeof import('../../utils/helpers');

const policy = 'f0ff48bbb7bbe9d59a40f1ce90e9e9d0ff5002ec48f232b49ca0fb9a';
const hexOf = (label: string, name: string) => `${label}${Buffer.from(name).toString('hex')}`;
const at = (header: string, hash: string) => bech32FromHex(`${header}${hash}`, false);
const approved = at('71', '7a04600f22a7101eaad5fdb86d0a91c78bf5c8eb29e86799bda830ed');
const otherApproved = at('71', 'acbb75f1996b1f50a4a8719307695b6e280c6c3db0d50207c390b6dd');
const unrelatedScript = at('71', 'dd'.repeat(28));
const ownerKey = at('61', 'b1'.repeat(28));
const otherKey = at('61', 'c2'.repeat(28));
const adaHex = (byte: string) => `61${byte.repeat(28)}`;
const adaOf = (byte: string) => at('61', byte.repeat(28));

const virtualName = 'v@alpha';
const virtualAsset = hexOf(AssetNameLabel.LBL_000, virtualName);
const refName = 'beta';
const refAsset = hexOf(AssetNameLabel.LBL_100, refName);
const ownerAsset = hexOf(AssetNameLabel.LBL_222, refName);

const datum = (ada: string, btc: string, image = 'ipfs://original') => encodeJsonToDatum({
    constructor_0: [
        { name: '$sample', image, mediaType: 'image/png', og: 0, og_number: 0, rarity: 'basic', length: 7, characters: 'letters', numeric_modifiers: '', version: 1 },
        1,
        { resolved_addresses: { ada: `0x${adaHex(ada)}`, btc }, standard_image: image, virtual: { expires_time: 99999999999999, public_mint: 0 } }
    ]
});

let txCount = 0;
let slot = 1000;
const txId = () => (++txCount).toString(16).padStart(64, '0');
type Out = { address: string; asset: string; datum?: string };
const tx = (inputs: string[], outputs: Out[], minted: string[] = []) => {
    const id = txId();
    return {
        id: (i = 0) => `${id}#${i}`,
        data: {
            tx_hash: id, block_height: 1, reference_inputs: [], metadata: {},
            inputs: inputs.map((input) => ({ tx_hash: input.split('#')[0], tx_index: Number(input.split('#')[1]) })),
            assets_minted: minted.map((asset_name) => ({ policy_id: policy, asset_name, quantity: '1' })),
            outputs: outputs.map((out, i) => ({
                tx_hash: id, tx_index: i, value: '2000000', datum_hash: null, stake_addr: null, reference_script: null,
                payment_addr: { bech32: out.address, cred: '' }, asset_list: [{ policy_id: policy, asset_name: out.asset, quantity: '1' }],
                inline_datum: out.datum ? { bytes: out.datum, value: {} } : null
            }))
        }
    };
};

describe('datum custody', () => {
    const store = new RedisHandlesStore();
    const repo = new HandlesRepository(store);
    const alerts: string[] = [];
    const apply = (...txs: ReturnType<typeof tx>[]) => {
        const block = { id: (++slot).toString(16).padStart(64, 'a'), slot };
        Internal.processScannerBlock(block, txs.map(({ data }) => ({ ...data, block_hash: block.id, absolute_slot: block.slot })) as never, { hash: block.id, slot });
        return block;
    };
    const served = (name: string) => {
        const handle = repo.getHandle(name)!;
        const record = handle.reference_utxo ? repo.getUTxO(handle.reference_utxo) : null;
        return {
            ada: handle.resolved_addresses.ada, btc: handle.resolved_addresses.btc, image: handle.standard_image,
            utxo: handle.utxo, reference: handle.reference_utxo, holder: handle.holder, datum: record?.datum
        };
    };
    let original: { virtual: ReturnType<typeof served>; ref: ReturnType<typeof served> };
    let mint: ReturnType<typeof tx>;
    let d0: string;
    let attack: string;

    beforeAll(async () => {
        await repo.initialize();
        d0 = await datum('11', 'btc-original');
        attack = await datum('ee', 'btc-other', 'ipfs://other');
    });
    afterAll(() => { repo.destroy(); });
    beforeEach(() => {
        repo.rollBackToGenesis();
        alerts.length = 0;
        jest.spyOn(Logger, 'log').mockImplementation((entry: any) => { if (entry?.event === 'handle.unverifiedDatum') alerts.push(entry.message); });
        mint = tx([], [{ address: approved, asset: virtualAsset, datum: d0 }, { address: ownerKey, asset: ownerAsset }, { address: approved, asset: refAsset, datum: d0 }], [virtualAsset, ownerAsset, refAsset]);
        apply(mint);
        original = { virtual: served(virtualName), ref: served(refName) };
        expect(original.virtual).toEqual(expect.objectContaining({ ada: adaOf('11'), utxo: mint.id(0), reference: mint.id(0), datum: d0 }));
        expect(original.ref).toEqual(expect.objectContaining({ ada: ownerKey, btc: 'btc-original', image: 'ipfs://original', utxo: mint.id(1), reference: mint.id(2), datum: d0 }));
    });
    afterEach(() => { jest.restoreAllMocks(); });

    const expectUnchanged = () => {
        expect(served(virtualName)).toEqual(original.virtual);
        expect(served(refName)).toEqual(original.ref);
    };
    // Moves both tokens from the given holdings to `address`, each with a datum naming other addresses.
    const move = (from: string[], address: string, withDatum: string | undefined = attack) =>
        tx(from, [{ address, asset: virtualAsset, datum: withDatum }, { address, asset: refAsset, datum: withDatum }]);

    it.each([['another key address', otherKey], ['the owner key address', ownerKey], ['an unrelated script', unrelatedScript]])('keeps the verified values when both tokens go to %s with a new datum', (_label, address) => {
        const first = move([mint.id(0), mint.id(2)], address);
        apply(first);
        expectUnchanged();
        expect(alerts).toHaveLength(2);
        apply(move([first.id(0), first.id(1)], address));
        expectUnchanged();
        expect(alerts).toHaveLength(2);
    });

    // What a box holds today: earlier code followed a datum-less move to a key address without any verdict.
    // The virtual record points at the new output; the reference record still names the removed one.
    const storedToday = () => {
        const moved = move([mint.id(0), mint.id(2)], otherKey, undefined);
        const block = { id: (++slot).toString(16).padStart(64, 'a'), slot };
        for (const utxo of buildUTxOsFromKoiosTxs([{ ...moved.data, block_hash: block.id, absolute_slot: block.slot }] as never)) repo.addUTxO(utxo);
        repo.removeUTxOs([mint.id(0), mint.id(2)]);
        const record = store.getHashFromIndex(IndexNames.HANDLE, virtualName) as object;
        store.setHashOnIndex(IndexNames.HANDLE, virtualName, { ...record, utxo: moved.id(0), reference_utxo: moved.id(0), updated_slot_number: block.slot } as never);
        return moved;
    };

    it.each([['an approved script', approved], ['another key address', otherKey]])('protects tokens already held today, with no rebuild, when they next move to %s', (_label, address) => {
        const held = storedToday();
        const today = { virtual: served(virtualName), ref: served(refName) };
        expect(today.virtual.ada).toBe(adaOf('11'));
        expect((repo.getHandle(virtualName) as { unverified_datum?: boolean }).unverified_datum).toBeUndefined();
        expect((repo.getUTxO(held.id(0)) as { unverified_datum?: boolean }).unverified_datum).toBeUndefined();

        apply(move([held.id(0), held.id(1)], address));

        expect(served(virtualName)).toEqual(expect.objectContaining({ ada: adaOf('11'), utxo: held.id(0), reference: held.id(0), holder: today.virtual.holder }));
        expect(served(refName)).toEqual(today.ref);
        expect(alerts).toHaveLength(2);
    });

    it('answers a personalization read when the reference output is gone or carries no datum', async () => {
        storedToday();
        await expect(repo.getPersonalization(repo.getHandle(refName))).resolves.toBeUndefined();
        const moved = tx([], [{ address: otherKey, asset: hexOf(AssetNameLabel.LBL_100, refName) }]);
        for (const utxo of buildUTxOsFromKoiosTxs([{ ...moved.data, block_hash: 'a'.repeat(64), absolute_slot: ++slot }] as never)) repo.addUTxO(utxo);
        await expect(repo.getPersonalization({ ...repo.getHandle(refName)!, reference_utxo: moved.id(0) })).resolves.toBeUndefined();
    });

    it.each([['without a datum first', undefined], ['with a datum first', 'attack']])('keeps them after the holder sends the tokens on into an approved script, %s', (_label, first) => {
        const out = move([mint.id(0), mint.id(2)], otherKey, first ? attack : undefined);
        apply(out);
        const back = move([out.id(0), out.id(1)], approved);
        apply(back);
        expectUnchanged();
        apply(move([back.id(0), back.id(1)], approved));
        expectUnchanged();
    });

    it('keeps them when the tokens leave and return inside one block', () => {
        const out = move([mint.id(0), mint.id(2)], otherKey, undefined);
        apply(out, move([out.id(0), out.id(1)], approved));
        expectUnchanged();
    });

    it('applies an owner update at the same script and a move to another approved script', async () => {
        const update = move([mint.id(0), mint.id(2)], approved, await datum('33', 'btc-updated', 'ipfs://updated'));
        apply(update);
        expect(served(virtualName)).toEqual(expect.objectContaining({ ada: adaOf('33'), utxo: update.id(0), reference: update.id(0) }));
        expect(served(refName)).toEqual(expect.objectContaining({ ada: ownerKey, btc: 'btc-updated', image: 'ipfs://updated', reference: update.id(1) }));
        const migrate = move([update.id(0), update.id(1)], otherApproved, await datum('44', 'btc-migrated'));
        apply(migrate);
        expect(served(virtualName)).toEqual(expect.objectContaining({ ada: adaOf('44'), utxo: migrate.id(0) }));
        expect(served(refName)).toEqual(expect.objectContaining({ btc: 'btc-migrated', reference: migrate.id(1) }));
        expect(repo.getUTxO(update.id(0)) ?? null).toBeNull();
        expect(alerts).toEqual([]);
    });

    const rescan = () => store.repopulateIndexesFromUTxOs({ addUTxO: repo.addUTxO.bind(repo), updateHandleIndexes: repo.updateHandleIndexes.bind(repo) } as never);

    it('holds through a full rescan, including a later deposit at an approved script', () => {
        const out = move([mint.id(0), mint.id(2)], otherKey);
        apply(out);
        alerts.length = 0;
        rescan();
        expectUnchanged();
        expect(alerts).toEqual(['Rebuild left datums unapplied for 2 handles whose tokens are not held at an approved script.']);
        apply(move([out.id(0), out.id(1)], approved));
        rescan();
        expectUnchanged();
        expect(store.getValuesFromIndexedSet(IndexNames.HOLDER, original.virtual.holder)).toEqual(new Set([virtualName]));
        expect(store.getValuesFromIndexedSet(IndexNames.ADDRESS, adaOf('11'))).toEqual(new Set([virtualName]));
    });

    // What a snapshot holds: every stored output, whatever it is.
    const storedOutputs = () => (store.getValuesFromOrderedSet(IndexNames.UTXO_SLOT, 0) as string[]).map((id) => repo.getUTxO(id)!);
    // The snapshot restore's replay loop: an emptied store, then every snapshot output in slot order.
    const replay = (utxos: UTxO[]) => {
        const mintData = new Map([virtualName, refName].map((name) => [name, Array.from(repo.getHandleMintingData(name)).map((entry) => JSON.parse(entry))]));
        repo.rollBackToGenesis();
        repo.addMintData(mintData);
        const handles = new Map();
        const holders = new Map();
        store.pipeline(() => {
            for (const utxo of [...utxos].sort((a, b) => a.slot - b.slot)) {
                repo.addUTxO(utxo);
                repo.updateHandleIndexes(utxo, mintData, handles, holders);
            }
        });
    };

    it('holds when a snapshot taken after the move is replayed into an empty store', () => {
        const out = move([mint.id(0), mint.id(2)], otherKey);
        apply(out);
        apply(move([out.id(0), out.id(1)], approved));
        replay(storedOutputs());
        expectUnchanged();
    });

    // A clean rebuild from the chain has only unspent outputs, without the verdicts or the spent verified ones.
    it('serves no virtual address and no holder address after a rebuild from unspent outputs alone', () => {
        const out = move([mint.id(0), mint.id(2)], otherKey);
        apply(out);
        const unspent = storedOutputs().filter((utxo) => utxo.id !== mint.id(0) && utxo.id !== mint.id(2)).map(({ unverified_datum, ...utxo }: any) => utxo as UTxO);
        replay(unspent);
        expect(repo.getHandle(virtualName)).toEqual(expect.objectContaining({ unverified_datum: true, utxo: '', resolved_addresses: { ada: '' } }));
        expect(repo.getHandle(refName)).toEqual(expect.objectContaining({ utxo: mint.id(1), resolved_addresses: { ada: ownerKey } }));
    });

    // The real rollback repair, with only the chain providers faked. `canonical` is what the chain now holds.
    const repair = async (orphaned: { slot: number; id: string }, canonicalBlocks: { id: string; slot: number }[], canonical: { data: any }[], blocks: { id: string; slot: number }[]) => {
        process.env.BLOCKFROST_API_KEY = 'fixture';
        const outputs = canonical.flatMap(({ data }, i) => data.outputs.map((out: any) => ({ tx_hash: out.tx_hash, tx_index: out.tx_index, asset_list: out.asset_list })));
        jest.spyOn(global, 'fetch').mockImplementation(async (input) => {
            const path = new URL(String(input)).pathname;
            const body = path.endsWith('/blocks/latest') ? { hash: canonicalBlocks.at(-1)!.id, slot: orphaned.slot + 1, height: 1000 }
                : path.endsWith('/next') ? canonicalBlocks.map((block, i) => ({ hash: block.id, slot: block.slot, height: 990 + i }))
                    : path.endsWith('/asset_utxos') ? outputs
                        : path.endsWith('/tx_info') ? canonical.map(({ data }, i) => ({ ...data, block_hash: blocks[i].id, absolute_slot: blocks[i].slot }))
                            : [];
            return new Response(JSON.stringify(body));
        });
        repo.setMetrics({ currentSlot: orphaned.slot, currentBlockHash: orphaned.id });
        await Internal.processRollback({ currentSlot: orphaned.slot });
    };
    const blockOf = (at: number) => ({ id: at.toString(16).padStart(64, 'a'), slot: at });

    it('restores the verified values when the move itself is rolled back', async () => {
        const mintBlock = blockOf(slot);
        const orphaned = apply(move([mint.id(0), mint.id(2)], otherKey));
        await repair(orphaned, [mintBlock], [mint], [mintBlock]);
        expectUnchanged();
        expect(repo.getHandle(virtualName)).toEqual(expect.objectContaining({ unverified_datum: false }));
    });

    it('keeps holding a deposit that is re-included in another block', async () => {
        const mintBlock = blockOf(slot);
        const out = move([mint.id(0), mint.id(2)], otherKey, undefined);
        const outBlock = apply(out);
        const deposit = move([out.id(0), out.id(1)], approved);
        const orphaned = apply(deposit);
        const reincluded = { id: 'f'.repeat(64), slot: orphaned.slot };
        const still = { data: { ...mint.data, outputs: [mint.data.outputs[1]] } };
        await repair(orphaned, [mintBlock, outBlock, reincluded], [still, deposit], [mintBlock, reincluded]);
        expectUnchanged();
    });

    it('drops the kept output when the handle is burned', () => {
        apply(move([mint.id(0), mint.id(2)], otherKey));
        expect(repo.getUTxO(mint.id(0))).not.toBeNull();
        repo.removeHandle(repo.getHandle(virtualName)!);
        expect(repo.getHandle(virtualName)).toBeNull();
        expect(repo.getUTxO(mint.id(0)) ?? null).toBeNull();
    });

    describe('root SubHandle settings (001)', () => {
        const root = 'beta';
        const settingsAsset = hexOf(AssetNameLabel.LBL_001, root);
        const settingsScript = at('71', '020c5d23c38087ae006e01926cba57ff0022287f9e6fafeb891b77a0');
        const settingsDatum = (pay: string) => encodeJsonToDatum([
            [1, 1, [[1, 5000000]], {}, 1], [1, 1, [[1, 2000000]], {}, 1], 0, 0, 0, 'https://handle.me/$/tou', 0, `0x${adaHex(pay)}`
        ]);
        const paidTo = () => repo.getHandle(root)!.subhandle_settings?.payment_address;
        const moveSettings = (from: string, address: string, withDatum?: string) => tx([from], [{ address, asset: settingsAsset, datum: withDatum }]);
        const deposit = async () => {
            const first = tx([], [{ address: settingsScript, asset: settingsAsset, datum: await settingsDatum('11') }], [settingsAsset]);
            apply(first);
            expect(paidTo()).toContain('11'.repeat(28));
            return first;
        };

        it('applies an owner update at the settings script', async () => {
            const first = await deposit();
            apply(moveSettings(first.id(0), settingsScript, await settingsDatum('33')));
            expect(paidTo()).toContain('33'.repeat(28));
            expect(alerts).toEqual([]);
        });

        it('applies settings migrated to the replacement settings script', async () => {
            const first = await deposit();
            apply(moveSettings(first.id(0), at('71', '8783d8f1f436f97da2a229b4f9cf01163802ed88d8855ef978d2ad55'), await settingsDatum('44')));
            expect(paidTo()).toContain('44'.repeat(28));
            expect(alerts).toEqual([]);
        });

        it('keeps the payment address after the token is taken, re-datumed and sent back', async () => {
            const first = await deposit();
            const taken = moveSettings(first.id(0), otherKey);
            apply(taken);
            const shuffled = moveSettings(taken.id(0), ownerKey, await settingsDatum('ee'));
            apply(shuffled);
            apply(moveSettings(shuffled.id(0), settingsScript, await settingsDatum('ee')));
            expect(paidTo()).toContain('11'.repeat(28));
            expect(alerts).toEqual([expect.stringContaining('left the approved scripts')]);
            expect(served(refName)).toEqual(original.ref);
            expect(repo.getHandle(root)).not.toEqual(expect.objectContaining({ unverified_datum: true }));
        });
    });
});

// The snapshot restore (the recovery path) against a real Valkey; only the download is faked.
import type { UTxOWithTxInfo } from '@koralabs/kora-labs-common';
import { deflateSync } from 'node:zlib';

process.env.NETWORK = 'mainnet';

const { AssetNameLabel, bech32FromHex, IndexNames, UTxOFunctionName } = require('@koralabs/kora-labs-common') as typeof import('@koralabs/kora-labs-common');
const { HandlesRepository } = require('../../repositories/handlesRepository') as typeof import('../../repositories/handlesRepository');
const { RedisHandlesStore } = require('.') as typeof import('.');
const { getApiIndexKey } = require('./keys') as typeof import('./keys');

const policy = 'f0ff48bbb7bbe9d59a40f1ce90e9e9d0ff5002ec48f232b49ca0fb9a';
const hexOf = (label: string, name: string) => `${label}${Buffer.from(name).toString('hex')}`;
const at = (header: string, hash: string) => bech32FromHex(`${header}${hash}`, false);
const approved = at('71', '7a04600f22a7101eaad5fdb86d0a91c78bf5c8eb29e86799bda830ed');
const ownerKey = at('61', 'b1'.repeat(28));
const otherKey = at('61', 'c2'.repeat(28));

const utxo = (n: number, address: string, asset: string, slot: number, minted = true): UTxOWithTxInfo => ({
    id: `${`${n}`.padStart(64, '0')}#0`, tx_id: `${n}`.padStart(64, '0'), index: 0, slot, blockHash: 'a'.repeat(64), blockNum: 1, address, lovelace: 2000000,
    handles: [[policy, [asset]]], mint: minted ? [[policy, [asset]]] : [], burn: [], metadata: {}
}) as UTxOWithTxInfo;

describe('snapshot restore', () => {
    const store = new RedisHandlesStore();
    const repo = new HandlesRepository(store);
    const functions = () => ({ [UTxOFunctionName.ADD_UTXO]: repo.addUTxO.bind(repo), [UTxOFunctionName.UPDATE_HANDLE_INDEXES]: repo.updateHandleIndexes.bind(repo) }) as never;
    const serve = (utxos: UTxOWithTxInfo[], names: string[], slot = 900) => {
        const root = 'b'.repeat(64);
        const snapshot = {
            slot, hash: 'c'.repeat(64), utxoSchemaVersion: Number(store.getUTxOSchemaVersion()), utxos,
            mintingData: Object.fromEntries(names.map((name, i) => [name, [{ created_slot: 1, metadata: {}, txHash: `${i + 1}`.padStart(64, '0') }]])),
            scannedBlocks: [{ slot, hash: 'c'.repeat(64) }],
            verification: { verifiedAgainstChain: true, snapshotMptRootHash: root, chainMptRootHash: root, network: 'mainnet', verifiedAtUtc: new Date().toISOString() }
        };
        jest.spyOn(global, 'fetch').mockResolvedValue(new Response(deflateSync(JSON.stringify(snapshot))));
    };

    beforeAll(async () => { await repo.initialize(); });
    afterAll(() => { repo.destroy(); });
    beforeEach(() => { repo.rollBackToGenesis(); });
    afterEach(() => { jest.restoreAllMocks(); });

    it.each([['an empty store', false], ['a store holding other data', true]])('restores a verified snapshot into %s', async (_label, hasData) => {
        if (hasData) {
            serve([utxo(9, ownerKey, hexOf(AssetNameLabel.LBL_222, 'gone'), 100)], ['gone']);
            await store.tryPopulateFromS3UTxOs(functions());
            expect(repo.getHandle('gone')).not.toBeNull();
        }
        serve([utxo(1, ownerKey, hexOf(AssetNameLabel.LBL_222, 'kept'), 200)], ['kept']);

        await expect(store.tryPopulateFromS3UTxOs(functions())).resolves.toEqual({ slot: 900, id: 'c'.repeat(64) });

        expect(repo.getHandle('kept')).toEqual(expect.objectContaining({ utxo: utxo(1, '', '', 0).id, resolved_addresses: { ada: ownerKey } }));
        expect(repo.getHandle('gone')).toBeNull();
        expect(store.getValuesFromIndexedSet(IndexNames.ADDRESS, ownerKey)).toEqual(new Set(['kept']));
        expect(repo.getMetrics()).toEqual(expect.objectContaining({ currentSlot: 900, currentBlockHash: 'c'.repeat(64) }));
        expect(store.getScannedBlockHashesInRange(0, 1000)).toEqual(new Set(['c'.repeat(64)]));
    });

    // CBOR hex can be all digits. It must be read back as written: the API serves it and snapshots publish it.
    it.each(['4465717569', '49736561666172660000', '4973686565746265000000000000000000000000000000000000000000000000000000000000000000'])('reads back the all-digit datum %s unchanged from a UTxO and a handle record', (datum) => {
        repo.addUTxO({ ...utxo(1, ownerKey, hexOf(AssetNameLabel.LBL_222, 'kept'), 200), datum });
        store.setHashOnIndex(IndexNames.HANDLE, 'kept', { name: 'kept', datum } as never);
        expect(repo.getUTxO(utxo(1, '', '', 0).id)?.datum).toBe(datum);
        expect((store.getHashFromIndex(IndexNames.HANDLE, 'kept') as { datum?: string }).datum).toBe(datum);
    });

    it('reads a stored "null" handle datum as no datum', () => {
        store.redisClientCall('hset', getApiIndexKey(IndexNames.HANDLE, 'x'), { name: 'x', datum: 'null' });
        expect(store.getHashFromIndex(IndexNames.HANDLE, 'x')).toEqual({ name: 'x' });
    });

    // A virtual SubHandle whose token left verified custody: the snapshot holds only the output at the holder.
    it('keeps the verified address of a held virtual SubHandle and never takes the holder address', async () => {
        const name = 'v@alpha';
        const asset = hexOf(AssetNameLabel.LBL_000, name);
        const held = utxo(2, otherKey, asset, 300, false);
        serve([utxo(1, approved, asset, 200)], [name]);
        await store.tryPopulateFromS3UTxOs(functions());
        const verified = { ...repo.getHandle(name)!, resolved_addresses: { ada: ownerKey }, unverified_datum: true };
        store.setHashOnIndex(IndexNames.HANDLE, name, verified as never);

        serve([held], [name]);
        await store.tryPopulateFromS3UTxOs(functions());

        expect(repo.getHandle(name)).toEqual(expect.objectContaining({ resolved_addresses: { ada: ownerKey }, unverified_datum: true }));
        expect(store.getValuesFromIndexedSet(IndexNames.ADDRESS, ownerKey)).toEqual(new Set([name]));
        expect(store.getValuesFromIndexedSet(IndexNames.ADDRESS, otherKey)).toEqual(new Set());

        repo.rollBackToGenesis();
        serve([held], [name]);
        await store.tryPopulateFromS3UTxOs(functions());
        expect(repo.getHandle(name)).toEqual(expect.objectContaining({ resolved_addresses: { ada: '' }, unverified_datum: true }));
    });
});

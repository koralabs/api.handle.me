import { createHash } from 'node:crypto';
import { AssetNameLabel, bech32AddressFromHashes, blake2b, buildHolderInfo, IndexNames, NETWORK, StoredHandle, UTxOWithTxInfo } from '@koralabs/kora-labs-common';
import { encodeJsonToDatum } from '@koralabs/kora-labs-common/utils/cbor';

export const testnet = NETWORK.toLowerCase() !== 'mainnet';
export const policy = 'f0'.repeat(28);
export const owner = 'aa'.repeat(28);
export const stake = 'bb'.repeat(28);
const otherStake = 'cc'.repeat(28);
export const validator = blake2b(Buffer.from('024e4d1001', 'hex'), 28);
const oldValidator = blake2b(Buffer.from('024e4d1002', 'hex'), 28);
export const seller = bech32AddressFromHashes(owner, 'key', stake, 'key', 'addr', testnet);
export const sellerStake = buildHolderInfo(seller).address;
export const sellerEnterprise = bech32AddressFromHashes(owner, 'key', '', 'key', 'addr', testnet);
export const payoutAddress = seller;
export const listingAddress = bech32AddressFromHashes(validator, 'script', stake, 'key', 'addr', testnet);
export const oldListingAddress = bech32AddressFromHashes(oldValidator, 'script', otherStake, 'key', 'addr', testnet);

// A storage-boundary fake: route, controller, script discovery, repository, and CBOR are real.
class MemoryStore {
    public hashes = new Map<string, unknown>();
    public sets = new Map<string, Set<string>>();
    public metrics = { lastSlot: 1000, currentSlot: 1000 };
    public key(index: IndexNames, key: string | number) { return `${index}:${key}`; }
    public getHashFromIndex(index: IndexNames, key: string) { return structuredClone(this.hashes.get(this.key(index, key))); }
    public getValuesFromIndexedSet(index: IndexNames, key: string) { return this.sets.get(this.key(index, key)); }
    public getMetrics() { return this.metrics; }
    public put(index: IndexNames, key: string, value: unknown) { this.hashes.set(this.key(index, key), value); }
    public add(index: IndexNames, key: string, value: string) {
        const values = this.sets.get(this.key(index, key)) ?? new Set<string>();
        values.add(value);
        this.sets.set(this.key(index, key), values);
    }
}

const addressData = {
    constructor_0: [
        { constructor_0: [`0x${owner}`] },
        { constructor_0: [{ constructor_0: [{ constructor_0: [`0x${stake}`] }] }] }
    ]
};
export const datumWith = (amounts: number[] = [3_000_000, 2_000_000], ownerHash = owner, constructor = 'constructor_0') =>
    encodeJsonToDatum({ [constructor]: [amounts.map((amount) => ({ constructor_0: [structuredClone(addressData), amount] })), `0x${ownerHash}`] }, { defaultToText: false });

export const listingTxId = (name: string) => createHash('sha256').update(`marketplace-fixture:${name}`).digest('hex');

export function marketplaceFixture(listingDatum: string, image?: string) {
    const store = new MemoryStore();
    const addScript = (name: string, cbor?: string, type = 'plutus_v2') => {
        store.add(IndexNames.SUBHANDLE, 'handlecontract', name);
        store.put(IndexNames.HANDLE, name, {
            name, hex: Buffer.from(name).toString('hex'), holder: sellerStake,
            resolved_addresses: { ada: seller }, script: cbor ? { cbor, type } : undefined
        });
    };
    const addListing = (name: string, address = listingAddress, datum = listingDatum, label: string = AssetNameLabel.LBL_222, hash = validator, artwork?: string) => {
        const hex = `${label}${Buffer.from(name).toString('hex')}`;
        const txId = listingTxId(name);
        const id = `${txId}#0`;
        store.put(IndexNames.HANDLE, name, { name, hex, policy, utxo: id, holder: sellerStake, image: artwork } as StoredHandle);
        store.put(IndexNames.UTXO, id, {
            id, tx_id: txId, index: 0, slot: 900, blockHash: 'block', blockNum: 1,
            address, lovelace: 2_000_000, datum, handles: [[policy, [hex]]], mint: [], metadata: {}
        } as UTxOWithTxInfo);
        store.add(IndexNames.PAYMENT_KEY_HASH, hash, name);
    };
    addScript('mkpl1@handlecontract', '4e4d1001');
    addScript('mkpl2@handlecontract', '4e4d1002');
    addScript('mkpl3@handlecontract');
    addScript('pers1@handlecontract', '4e4d1003');
    addListing('zebra', oldListingAddress, listingDatum, AssetNameLabel.LBL_222, oldValidator, '');
    addListing('alpha', listingAddress, listingDatum, AssetNameLabel.LBL_222, validator, image);
    return { store, addListing };
}

// Shared fixtures for the scanner recovery e2e suites (cold rebuild, deep catch-up, rollback).
// Only the network boundaries are faked: the snapshot download and the provider HTTP responses.
import { UTxOWithTxInfo } from '@koralabs/kora-labs-common';
import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';

export const policy = 'f0ff48bbb7bbe9d59a40f1ce90e9e9d0ff5002ec48f232b49ca0fb9a';
export const address = 'addr_test1qzdzhdzf9ud8k2suzryvcdl78l3tfesnwp962vcuh99k8z834r3hjynmsy2cxpc04a6dkqxcsr29qfl7v9cmrd5mm89qfmc97q';
export const snapshotHash = 'cd'.repeat(32);
export const preforkBlockHash = 'ef'.repeat(32);
const rootHash = 'ab'.repeat(32);

export const hex = (name: string) => `000de140${Buffer.from(name).toString('hex')}`;
export const txIdOf = (name: string) => createHash('sha256').update(name).digest('hex');

const metadata = (name: string) => ({ '721': { [policy]: { [hex(name)]: { name: `$${name}`, image: 'ipfs://x', mediaType: 'image/png', og: 0, og_number: 0, rarity: 'basic', length: name.length, characters: 'letters', numeric_modifiers: '', version: 1 } } } });

export const utxo = (name: string, slot: number, blockHash: string): UTxOWithTxInfo => ({
    id: `${txIdOf(name)}#0`, tx_id: txIdOf(name), index: 0, slot, blockHash, blockNum: 1000, address, lovelace: 1_000_000,
    handles: [[policy, [hex(name)]]], mint: [[policy, [hex(name)]]], metadata: metadata(name)
}) as UTxOWithTxInfo;

/** A Koios-shaped transaction that mints `name`; the same shape feeds Koios tx_info and the Demeter block conversion. */
export const koiosMintTx = (name: string, blockHash: string, slot: number, height: number) => {
    const asset = { policy_id: policy, asset_name: hex(name), quantity: '1', decimals: 0, fingerprint: 'fixture' };
    return {
        tx_hash: txIdOf(name), block_hash: blockHash, block_height: height, absolute_slot: slot,
        inputs: [], reference_inputs: [], assets_minted: [asset], metadata: metadata(name),
        outputs: [{ tx_hash: txIdOf(name), tx_index: 0, value: '1000000', payment_addr: { bech32: address, cred: '' },
            asset_list: [asset], datum_hash: null, stake_addr: null, inline_datum: null, reference_script: null }]
    };
};

type SnapshotOptions = { verified?: boolean; schemaVersion?: number; duplicateUtxo?: boolean };
/** A snapshot of the pre-fork chain: one Handle at slot 90, cursor at slot 100. */
export const snapshotBytes = ({ verified = true, schemaVersion = Number(process.env.UTXO_SCHEMA_VERSION), duplicateUtxo = false }: SnapshotOptions = {}) => {
    const prefork = utxo('prefork', 90, preforkBlockHash);
    return deflateSync(Buffer.from(JSON.stringify({
        slot: 100, hash: snapshotHash, utxoSchemaVersion: schemaVersion,
        utxos: duplicateUtxo ? [prefork, prefork] : [prefork], mintingData: { prefork: [{ created_slot: 90, txHash: prefork.tx_id }] },
        verification: { verifiedAgainstChain: verified, snapshotMptRootHash: rootHash, chainMptRootHash: verified ? rootHash : 'ba'.repeat(32), network: 'preview', verifiedAtUtc: '2026-01-01T00:00:00.000Z' }
    })));
};

/** Fakes only the snapshot download. */
export const serveSnapshot = (status: number, body?: Buffer, onFetch?: () => void) => {
    global.fetch = jest.fn().mockImplementation(async () => {
        onFetch?.();
        return { status, arrayBuffer: async () => body && body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) };
    }) as any;
};

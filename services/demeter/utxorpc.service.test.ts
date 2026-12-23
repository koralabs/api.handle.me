import { CardanoTxEvent } from '@utxorpc/sdk';
import { bech32 } from 'bech32';
import { buildUTxOsFromKoiosTxs } from '../../utils/helpers';
import { consumeCompleteDemeterBlocks, convertDemeterTx, DemeterBlock, DemeterRollbackError, DemeterTxUnavailableError, getDemeterConfig, isDemeterScannerEnabled } from './utxorpc.service';

const bytes = (hex: string) => new Uint8Array(Buffer.from(hex, 'hex'));
const hash = (byte: string) => bytes(byte.repeat(64));
const policy = 'f0ff48bbb7bbe9d59a40f1ce90e9e9d0ff5002ec48f232b49ca0fb9a';
const address = bytes(`60${'11'.repeat(28)}`);
const coin = (value: bigint) => ({ bigInt: { case: 'int', value } });
const quantity = (value: bigint) => ({ quantity: { case: 'mintCoin', value: coin(value) } });

const block = (slot: number, height: number, byte: string) => ({
    header: { slot: BigInt(slot), height: BigInt(height), hash: hash(byte) }
});

const tx = (byte: string, overrides: Record<string, unknown> = {}) => ({
    successful: true,
    hash: hash(byte),
    inputs: [{ txHash: hash('a'), outputIndex: 2 }],
    referenceInputs: [{ txHash: hash('b'), outputIndex: 3 }],
    outputs: [{
        address,
        coin: coin(3_000_000n),
        assets: [{ policyId: bytes(policy), assets: [{ name: bytes('000de140616c696365'), ...quantity(1n) }] }],
        datum: { hash: hash('c'), originalCbor: bytes('d87980') },
        script: { script: { case: 'plutusV3', value: bytes('4e4d01000033222220051200120011') } }
    }],
    mint: [{
        policyId: bytes(policy),
        assets: [
            { name: bytes('000de140616c696365'), ...quantity(1n) },
            { name: bytes('000643b0616c696365'), ...quantity(-2n) }
        ]
    }],
    auxiliary: {
        metadata: [{
            label: 721n,
            value: {
                metadatum: {
                    case: 'map',
                    value: {
                        pairs: [{
                            key: { metadatum: { case: 'text', value: policy } },
                            value: {
                                metadatum: {
                                    case: 'map',
                                    value: {
                                        pairs: [{
                                            key: { metadatum: { case: 'text', value: 'alice' } },
                                            value: { metadatum: { case: 'text', value: 'ipfs://metadata' } }
                                        }]
                                    }
                                }
                            }
                        }]
                    }
                }
            }
        }]
    },
    ...overrides
});

const apply = (slot: number, height: number, blockByte: string, txByte: string): CardanoTxEvent => ({
    action: 'apply',
    Block: block(slot, height, blockByte),
    Tx: tx(txByte)
} as unknown as CardanoTxEvent);

const idle = (slot: number, height: number, byte: string): CardanoTxEvent => ({
    action: 'idle',
    BlockRef: { slot: BigInt(slot), height: BigInt(height), hash: hash(byte) }
} as unknown as CardanoTxEvent);

const events = async function* (items: CardanoTxEvent[]) {
    yield* items;
};

describe('Demeter UTxORPC conversion', () => {
    it('preserves transaction references, output data, metadata, scripts, mint quantities, and block identity', () => {
        // Invariant: a UTxORPC transaction has the same scanner payload as the existing Koios path.
        // Failure caught: changing any conversion (for example burn sign or script language) breaks these external values.
        const converted = convertDemeterTx(tx('1'), block(100, 50, '2'))!;

        expect(converted).toMatchObject({
            tx_hash: '1'.repeat(64),
            block_hash: '2'.repeat(64),
            block_height: 50,
            absolute_slot: 100,
            inputs: [{ tx_hash: 'a'.repeat(64), tx_index: 2 }],
            reference_inputs: [{ tx_hash: 'b'.repeat(64), tx_index: 3 }],
            assets_minted: [
                expect.objectContaining({ asset_name: '000de140616c696365', quantity: '1', policy_id: policy }),
                expect.objectContaining({ asset_name: '000643b0616c696365', quantity: '-2', policy_id: policy })
            ],
            metadata: { '721': { [policy]: { alice: 'ipfs://metadata' } } }
        });
        expect(converted.outputs[0]).toMatchObject({
            value: '3000000',
            datum_hash: 'c'.repeat(64),
            inline_datum: { bytes: 'd87980' },
            reference_script: { type: 'plutusV3', bytes: '4e4d01000033222220051200120011' },
            asset_list: [expect.objectContaining({ policy_id: policy, asset_name: '000de140616c696365', quantity: '1' })]
        });
        expect(converted.outputs[0].payment_addr.bech32).toMatch(/^addr_test1/);
    });

    it('excludes failed transactions instead of indexing collateral-era outputs or mint data', () => {
        // Invariant: failed on-chain transactions never mutate Handle state.
        // Failure caught: removing the successful check makes this negative control return an indexable transaction.
        expect(convertDemeterTx(tx('1', { successful: false }), block(100, 50, '2'))).toBeNull();
    });

    it('fails closed for a successful transaction without inputs', () => {
        // Invariant: every successful transaction spends something; without its inputs, spent outputs would stay stored.
        // Failure caught: dropping the check yields a row that the scanner applies as spending nothing.
        expect(() => convertDemeterTx(tx('1', { inputs: [] }), block(100, 50, '2'))).toThrow('is missing its inputs');
        expect(() => convertDemeterTx(tx('1', { inputs: undefined }), block(100, 50, '2'))).toThrow('is missing its inputs');
    });

    it('fails closed for unsupported reference-script versions', () => {
        // Invariant: script hashes are never derived with an invented Plutus language tag.
        // Failure caught: a permissive fallback would silently index this V4 script as V2/V3.
        const unsupported = tx('1', {
            outputs: [{ address, coin: coin(1n), assets: [], script: { script: { case: 'plutusV4', value: bytes('01') } } }]
        });
        expect(() => convertDemeterTx(unsupported, block(100, 50, '2'))).toThrow('unsupported reference script type plutusV4');
    });
});

describe('Demeter complete-block buffering', () => {
    it('commits matching transactions in stream order only after the following block begins', async () => {
        // Invariant: all matching transactions from one block are committed atomically and in chain order.
        // Failure caught: processing the first apply eagerly would expose a partial block before the second transaction arrives.
        const committed: DemeterBlock[] = [];
        await consumeCompleteDemeterBlocks(
            events([apply(100, 50, '2', '1'), apply(100, 50, '2', '3'), idle(120, 51, '4')]),
            { slot: 120, hash: '4'.repeat(64) },
            async (value) => { committed.push(value); }
        );

        expect(committed).toHaveLength(1);
        expect(committed[0].ref).toEqual({ slot: 100, height: 50, hash: '2'.repeat(64) });
        expect(committed[0].transactions.map((value) => value.tx_hash)).toEqual(['1'.repeat(64), '3'.repeat(64)]);
    });

    it('deduplicates repeated events without advancing through a skipped block height', async () => {
        // Invariant: Demeter retries are idempotent, while an actual gap halts the scanner.
        // Failure caught: without duplicate suppression this block would contain the same tx twice.
        const committed: DemeterBlock[] = [];
        await consumeCompleteDemeterBlocks(
            events([apply(100, 50, '2', '1'), apply(100, 50, '2', '1'), idle(120, 51, '4')]),
            { slot: 120, hash: '4'.repeat(64) },
            async (value) => { committed.push(value); }
        );
        expect(committed[0].transactions).toHaveLength(1);

        await expect(consumeCompleteDemeterBlocks(
            events([idle(100, 50, '2'), idle(140, 52, '4')]),
            { slot: 160, hash: '5'.repeat(64) },
            async () => undefined
        )).rejects.toThrow('skipped height 51');
    });

    it('halts on undo without committing the incomplete block', async () => {
        // Invariant: rollback events enter canonical recovery; they are never reversed piecemeal.
        // Failure caught: treating undo like apply/idle would advance the persisted scanner cursor on a fork.
        const committed: DemeterBlock[] = [];
        const undo = { ...apply(100, 50, '2', '1'), action: 'undo' } as CardanoTxEvent;
        await expect(consumeCompleteDemeterBlocks(
            events([undo]),
            { slot: 120, hash: '4'.repeat(64) },
            async (value) => { committed.push(value); }
        )).rejects.toBeInstanceOf(DemeterRollbackError);
        expect(committed).toEqual([]);
    });
});

describe('Demeter configuration', () => {
    const originalEnv = process.env;

    beforeEach(() => {
        process.env = { ...originalEnv };
    });

    afterAll(() => {
        process.env = originalEnv;
    });

    it('normalizes a host-only endpoint and enables Demeter only by explicit source selection', () => {
        // Invariant: credentials alone do not cut over a scanner, and Demeter accepts the host format issued by the provider.
        // Failure caught: implicit activation would unexpectedly mutate environments where credentials were staged for shadowing.
        process.env.DEMETER_UTXORPC_ENDPOINT = 'example.demeter.run:443';
        process.env.DEMETER_UTXORPC_API_KEY = 'secret';
        expect(getDemeterConfig()).toEqual({ endpoint: 'https://example.demeter.run:443', apiKey: 'secret' });
        expect(isDemeterScannerEnabled()).toBe(false);
        process.env.SCANNER_CHAIN_SOURCE = 'demeter';
        expect(isDemeterScannerEnabled()).toBe(true);
    });

    it('rejects incomplete credentials', () => {
        // Invariant: an explicitly selected chain source fails closed when its authentication is incomplete.
        // Failure caught: silently falling back here would hide a broken preview cutover.
        delete process.env.DEMETER_UTXORPC_ENDPOINT;
        process.env.DEMETER_UTXORPC_API_KEY = 'secret';
        expect(() => getDemeterConfig()).toThrow('requires DEMETER_UTXORPC_ENDPOINT and DEMETER_UTXORPC_API_KEY');
    });
});

// A Byron output from a public Mainnet transaction: its raw address bytes (tx_cbor) and the string Koios stores (tx_info).
const byron = require('./byron-output.fixture.json') as { txHash: string; addressHex: string; koiosAddress: string };

describe('Demeter and Koios records match', () => {
    const owner = '000de140616c696365';
    const nativeScript = { script: { case: 'native', value: {} } };
    const output = (extra: Record<string, unknown> = {}) => ({ address, coin: coin(3_000_000n), assets: [{ policyId: bytes(policy), assets: [{ name: bytes(owner), ...quantity(1n) }] }], ...extra });
    const streamed = (byte: string, outputs: object[]) => tx(byte, { outputs, mint: [], referenceInputs: [], auxiliary: undefined });
    const koiosTx = (byte: string, blockByte: string, bech32Address: string, referenceScript: object | null = null) => ({
        tx_hash: byte.repeat(64), block_hash: blockByte.repeat(64), block_height: 50, absolute_slot: 100,
        inputs: [{ tx_hash: 'a'.repeat(64), tx_index: 2 }], reference_inputs: [], assets_minted: [], metadata: {},
        outputs: [{
            tx_hash: byte.repeat(64), tx_index: 0, value: '3000000', datum_hash: null, stake_addr: null, payment_addr: { bech32: bech32Address, cred: '' },
            asset_list: [{ policy_id: policy, asset_name: owner, quantity: '1', decimals: 0, fingerprint: '' }], inline_datum: null, reference_script: referenceScript
        }]
    });
    const applyTx = (slot: number, height: number, blockByte: string, value: object) => ({ action: 'apply', Block: block(slot, height, blockByte), Tx: value }) as unknown as CardanoTxEvent;
    const run = async (items: CardanoTxEvent[], readTx?: Parameters<typeof consumeCompleteDemeterBlocks>[3]) => {
        const committed: DemeterBlock[] = [];
        const error = await consumeCompleteDemeterBlocks(events(items), { slot: 160, hash: '4'.repeat(64) }, async (b) => { committed.push(b); }, readTx).then(() => undefined, (e) => e);
        return { committed, error };
    };
    const tipEvent = idle(160, 52, '4');

    it('writes a Byron address as Koios does, giving the same stored record', () => {
        const converted = convertDemeterTx(streamed('1', [output({ address: bytes(byron.addressHex) })]), block(100, 50, '2'))!;
        expect(converted.outputs[0].payment_addr.bech32).toBe(byron.koiosAddress);
        expect(buildUTxOsFromKoiosTxs([converted])).toEqual(buildUTxOsFromKoiosTxs([koiosTx('1', '2', byron.koiosAddress) as never]));
    });

    it('reads each transaction with a native reference script from Koios, in block order', async () => {
        const script = { type: 'timelock', bytes: '8200581c' + '11'.repeat(28) };
        const rendered = bech32.encode('addr_test', bech32.toWords(address), 150);
        const records = Object.fromEntries(['1', '3'].map((byte) => [byte.repeat(64), koiosTx(byte, '2', rendered, script)]));
        const reads: string[] = [];
        const { committed, error } = await run(
            [applyTx(100, 50, '2', streamed('1', [output({ script: nativeScript })])), applyTx(100, 50, '2', streamed('3', [output({ script: nativeScript })])), idle(140, 51, '3'), tipEvent],
            async (txHash) => { reads.push(txHash); return records[txHash] as never; });
        expect(error).toBeUndefined();
        expect(reads).toEqual(['1'.repeat(64), '3'.repeat(64)]);
        expect(buildUTxOsFromKoiosTxs(committed[0].transactions)).toEqual(buildUTxOsFromKoiosTxs(Object.values(records) as never));
        expect(committed[0].transactions[0].outputs[0].reference_script).toEqual(script);
    });

    it('commits nothing of a block whose transaction Koios cannot give, and never invents the script without a reader', async () => {
        const items = [idle(90, 49, '1'), applyTx(100, 50, '2', streamed('1', [output({ script: nativeScript })])), idle(140, 51, '3'), tipEvent];
        for (const readTx of [async () => undefined, async () => koiosTx('1', '9', 'elsewhere') as never]) {
            const { committed, error } = await run(items, readTx);
            expect(error).toBeInstanceOf(DemeterTxUnavailableError);
            expect(committed.map((b) => b.ref.height)).toEqual([49]);
        }
        expect((await run(items)).error.message).toContain('native reference script');
    });
});

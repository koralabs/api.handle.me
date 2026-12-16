import { NETWORK } from '@koralabs/kora-labs-common';
import { fetchBlockfrostTxHashes, fetchBlockfrostTxInfo, fetchBlockfrostDatumCbor } from './helpers';

const jsonResponse = (body: unknown, status = 200, statusText = '') => new Response(JSON.stringify(body), { status, statusText });

describe('Blockfrost fallback functions', () => {
    const originalFetch = global.fetch;
    const originalBlockfrostApiKey = process.env.BLOCKFROST_API_KEY;

    beforeEach(() => {
        process.env.BLOCKFROST_API_KEY = 'test-key';
    });

    afterEach(() => {
        process.env.BLOCKFROST_API_KEY = originalBlockfrostApiKey;
        global.fetch = originalFetch;
        jest.restoreAllMocks();
    });

    describe('fetchBlockfrostTxHashes', () => {
        it('returns tx hashes for multiple blocks via Blockfrost pagination', async () => {
            const fetchMock = jest.fn().mockImplementation(async (url: string) => {
                if (url.includes('blocks/block1/txs')) {
                    return jsonResponse(['tx1', 'tx2']);
                }
                if (url.includes('blocks/block2/txs')) {
                    return jsonResponse(['tx3']);
                }
                return jsonResponse([]);
            });
            global.fetch = fetchMock as any;

            const result = await fetchBlockfrostTxHashes(['block1', 'block2']);

            expect(result).toEqual([
                { block_hash: 'block1', tx_hash: 'tx1' },
                { block_hash: 'block1', tx_hash: 'tx2' },
                { block_hash: 'block2', tx_hash: 'tx3' }
            ]);
        });

        it('returns empty array when blocks have no transactions', async () => {
            global.fetch = jest.fn().mockResolvedValue(jsonResponse([], 404)) as any;

            const result = await fetchBlockfrostTxHashes(['empty-block']);
            expect(result).toEqual([]);
        });
    });

    describe('fetchBlockfrostTxInfo', () => {
        const mockTxData = {
            hash: 'tx_abc',
            block: 'block_hash_abc',
            block_height: 12345,
            index: 3,
            slot: 67890,
            valid_contract: true,
            asset_mint_or_burn_count: 1
        };

        const mockUtxoData = {
            hash: 'tx_abc',
            inputs: [
                {
                    tx_hash: 'prev_tx',
                    output_index: 0,
                    amount: [
                        { unit: 'lovelace', quantity: '5000000' },
                        { unit: 'f0ff48bbb7bbe9d59a40f1ce90e9e9d0ff5002ec48f232b49ca0fb9a68616e646c65', quantity: '1' }
                    ],
                    collateral: false,
                    reference: false
                }
            ],
            outputs: [
                {
                    address: 'addr_test1qz...',
                    output_index: 0,
                    amount: [
                        { unit: 'lovelace', quantity: '2000000' },
                        { unit: 'f0ff48bbb7bbe9d59a40f1ce90e9e9d0ff5002ec48f232b49ca0fb9a68616e646c65', quantity: '1' }
                    ],
                    data_hash: null,
                    inline_datum: null,
                    collateral: false,
                    reference_script_hash: null
                },
                {
                    address: 'addr_test1qz...change',
                    output_index: 1,
                    amount: [
                        { unit: 'lovelace', quantity: '3000000' }
                    ],
                    data_hash: 'datum_hash_123',
                    inline_datum: null,
                    collateral: false,
                    reference_script_hash: null
                }
            ]
        };

        const mockMetadata = [
            {
                label: '721',
                json_metadata: {
                    f0ff48bbb7bbe9d59a40f1ce90e9e9d0ff5002ec48f232b49ca0fb9a: {
                        handle: { name: 'test' }
                    }
                }
            }
        ];

        it('maps Blockfrost tx data to KoiosTxInfo format', async () => {
            const fetchMock = jest.fn().mockImplementation(async (url: string) => {
                if (url.includes('/txs/tx_abc/utxos')) {
                    return jsonResponse(mockUtxoData);
                }
                if (url.includes('/txs/tx_abc/metadata')) {
                    return jsonResponse(mockMetadata);
                }
                if (url.includes('/txs/tx_abc')) {
                    return jsonResponse(mockTxData);
                }
                return jsonResponse({}, 404, 'Not Found');
            });
            global.fetch = fetchMock as any;

            const result = await fetchBlockfrostTxInfo('tx_abc');

            expect(result.tx_hash).toBe('tx_abc');
            expect(result.block_hash).toBe('block_hash_abc');
            expect(result.block_height).toBe(12345);
            expect(result.tx_block_index).toBe(3);
            expect(result.valid_contract).toBe(true);
            expect(result.absolute_slot).toBe(67890);
            expect(result.inputs).toEqual([{ tx_hash: 'prev_tx', tx_index: 0 }]);
            expect(result.outputs).toHaveLength(2);
            expect(result.outputs[0].payment_addr.bech32).toBe('addr_test1qz...');
            expect(result.outputs[0].value).toBe('2000000');
            expect(result.outputs[0].asset_list).toHaveLength(1);
            expect(result.outputs[0].asset_list[0].policy_id).toBe('f0ff48bbb7bbe9d59a40f1ce90e9e9d0ff5002ec48f232b49ca0fb9a');
            expect(result.outputs[0].asset_list[0].asset_name).toBe('68616e646c65');
            expect(result.outputs[1].datum_hash).toBe('datum_hash_123');
            expect(result.metadata).toHaveProperty('721');
        });

        it.each([
            ['transaction', undefined], ['transaction', null], ['utxo', undefined], ['utxo', null]
        ])('retains existing compatibility when %s hash is %p', async (source, hash) => {
            // Invariant: an absent response hash is not newly treated as a contradiction.
            // Requiring the field would reject these pre-existing supported fixtures.
            global.fetch = jest.fn().mockImplementation(async (url: string) => {
                if (url.includes('/utxos')) return jsonResponse({ ...mockUtxoData, hash: source === 'utxo' ? hash : 'tx_abc' });
                if (url.includes('/metadata')) return jsonResponse(mockMetadata);
                return jsonResponse({ ...mockTxData, hash: source === 'transaction' ? hash : 'tx_abc' });
            }) as any;
            const result = await fetchBlockfrostTxInfo('tx_abc');
            expect(result.tx_hash).toBe('tx_abc');
            expect(result.inputs).toEqual([{ tx_hash: 'prev_tx', tx_index: 0 }]);
            expect(result.outputs.map(output => output.tx_index)).toEqual([0, 1]);
        });

        it.each(['transaction', 'utxo'])('rejects contradictory %s identity before mapping effects', async source => {
            // Invariant: fallback effects may not be relabeled with the requested transaction hash
            // when either response explicitly identifies a different transaction.
            // Removing the corresponding identity check returns an apparently valid tx_abc.
            const fetchMock = jest.fn().mockImplementation(async (url: string) => {
                if (url.includes('/utxos')) return jsonResponse({ ...mockUtxoData, hash: source === 'utxo' ? 'foreign_tx' : 'tx_abc' });
                if (url.includes('/metadata')) return jsonResponse(mockMetadata);
                return jsonResponse({ ...mockTxData, hash: source === 'transaction' ? 'foreign_tx' : 'tx_abc' });
            });
            global.fetch = fetchMock as any;
            await expect(fetchBlockfrostTxInfo('tx_abc')).rejects.toThrow(/identity contradicts its request/);
            expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/metadata'))).toBe(false);
            if (source === 'transaction') expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/utxos'))).toBe(false);
        });

        it.each([false, undefined, null, 'true'])('holds unqualified contract validity %p', async (valid_contract) => {
            // Invariant: unsupported or unproved contract effects never become apparent normal transaction effects.
            // Removing the validity check would return the normal outputs for these responses.
            const fetchMock = jest.fn().mockImplementation(async (url: string) =>
                jsonResponse(url.includes('/utxos') ? mockUtxoData : { ...mockTxData, valid_contract }));
            global.fetch = fetchMock as any;
            await expect(fetchBlockfrostTxInfo('tx_abc')).rejects.toThrow('Blockfrost transaction contract validity or effects are unqualified');
            expect(fetchMock.mock.calls.map(([url]) => url)).not.toContain(expect.stringContaining('/utxos'));
        });

        it.each(['missing inputs', 'missing outputs', 'missing input amounts', 'missing output amounts'])(
            'refuses %s instead of fabricating a partial transaction', async (failure) => {
                // Invariant: every normalized transaction has the input/output amounts needed to derive mint and burn effects.
                // Removing the completeness check silently treats an absent list as empty and returns a partial transaction.
                const incomplete = structuredClone(mockUtxoData) as any;
                if (failure === 'missing inputs') delete incomplete.inputs;
                if (failure === 'missing outputs') delete incomplete.outputs;
                if (failure === 'missing input amounts') delete incomplete.inputs[0].amount;
                if (failure === 'missing output amounts') delete incomplete.outputs[0].amount;
                global.fetch = jest.fn().mockImplementation(async (url: string) =>
                    jsonResponse(url.includes('/utxos') ? incomplete : mockTxData)) as any;
                await expect(fetchBlockfrostTxInfo('tx_abc')).rejects.toThrow('Blockfrost transaction UTxO details are incomplete');
            }
        );

        it('does not require amounts for reference inputs or collateral excluded from balance derivation', async () => {
            // Invariant: excluded UTxOs are not used to calculate normal transaction effects.
            // Requiring their amounts would reject this otherwise complete normal transaction.
            const data = structuredClone(mockUtxoData) as any;
            data.inputs.push({ tx_hash: 'reference', output_index: 1, reference: true }, { collateral: true });
            data.outputs.push({ collateral: true });
            global.fetch = jest.fn().mockImplementation(async (url: string) =>
                jsonResponse(url.includes('/utxos') ? data : url.includes('/metadata') ? mockMetadata : mockTxData)) as any;
            const result = await fetchBlockfrostTxInfo('tx_abc');
            expect(result.inputs).toEqual([{ tx_hash: 'prev_tx', tx_index: 0 }]);
            expect(result.reference_inputs).toEqual([{ tx_hash: 'reference', tx_index: 1 }]);
            expect(result.outputs).toHaveLength(2);
            expect(result.assets_minted).toEqual([]);
        });

        it('computes minted assets from input/output difference', async () => {
            const mintUtxoData = {
                hash: 'tx_mint',
                inputs: [
                    {
                        tx_hash: 'prev',
                        output_index: 0,
                        amount: [{ unit: 'lovelace', quantity: '5000000' }],
                        collateral: false,
                        reference: false
                    }
                ],
                outputs: [
                    {
                        address: 'addr_test1...',
                        output_index: 0,
                        amount: [
                            { unit: 'lovelace', quantity: '2000000' },
                            { unit: 'aabb' + '00'.repeat(25) + 'cc', quantity: '3' }
                        ],
                        data_hash: null,
                        inline_datum: null,
                        collateral: false,
                        reference_script_hash: null
                    }
                ]
            };

            const fetchMock = jest.fn().mockImplementation(async (url: string) => {
                if (url.includes('/utxos')) {
                    return jsonResponse(mintUtxoData);
                }
                if (url.includes('/metadata')) {
                    return jsonResponse({}, 404, 'Not Found');
                }
                return jsonResponse({ block: 'b', block_height: 1, slot: 1, valid_contract: true, asset_mint_or_burn_count: 1 });
            });
            global.fetch = fetchMock as any;

            const result = await fetchBlockfrostTxInfo('tx_mint');

            expect(result.assets_minted).toHaveLength(1);
            expect(result.assets_minted[0].quantity).toBe('3');
        });

        it('skips metadata fetch when no assets minted or burned', async () => {
            const noMintUtxoData = {
                hash: 'tx_transfer',
                inputs: [
                    {
                        tx_hash: 'prev',
                        output_index: 0,
                        amount: [{ unit: 'lovelace', quantity: '5000000' }],
                        collateral: false,
                        reference: false
                    }
                ],
                outputs: [
                    {
                        address: 'addr...',
                        output_index: 0,
                        amount: [{ unit: 'lovelace', quantity: '3000000' }],
                        data_hash: null,
                        inline_datum: null,
                        collateral: false,
                        reference_script_hash: null
                    }
                ]
            };

            const fetchMock = jest.fn().mockImplementation(async (url: string) => {
                if (url.includes('/utxos')) {
                    return jsonResponse(noMintUtxoData);
                }
                return jsonResponse({ block: 'b', block_height: 1, slot: 1, valid_contract: true, asset_mint_or_burn_count: 0 });
            });
            global.fetch = fetchMock as any;

            const result = await fetchBlockfrostTxInfo('tx_transfer');

            expect(result.metadata).toEqual({});
            // Should NOT have called /metadata endpoint
            const metadataCalls = (fetchMock as jest.Mock).mock.calls.filter(
                (call: any[]) => call[0].includes('/metadata')
            );
            expect(metadataCalls).toHaveLength(0);
        });

        it('handles inline datums from Blockfrost', async () => {
            const inlineDatumUtxoData = {
                hash: 'tx_datum',
                inputs: [],
                outputs: [
                    {
                        address: 'addr...',
                        output_index: 0,
                        amount: [{ unit: 'lovelace', quantity: '2000000' }],
                        data_hash: null,
                        inline_datum: 'd87980',
                        collateral: false,
                        reference_script_hash: null
                    }
                ]
            };

            const fetchMock = jest.fn().mockImplementation(async (url: string) => {
                if (url.includes('/utxos')) {
                    return jsonResponse(inlineDatumUtxoData);
                }
                return jsonResponse({ block: 'b', block_height: 1, slot: 1, valid_contract: true, asset_mint_or_burn_count: 0 });
            });
            global.fetch = fetchMock as any;

            const result = await fetchBlockfrostTxInfo('tx_datum');

            expect(result.outputs[0].inline_datum).toEqual({ bytes: 'd87980', value: {} });
        });

        it('excludes collateral inputs and outputs', async () => {
            const collateralUtxoData = {
                hash: 'tx_collateral',
                inputs: [
                    { tx_hash: 'real_input', output_index: 0, amount: [{ unit: 'lovelace', quantity: '5000000' }], collateral: false, reference: false },
                    { tx_hash: 'collateral_input', output_index: 1, amount: [{ unit: 'lovelace', quantity: '10000000' }], collateral: true, reference: false }
                ],
                outputs: [
                    { address: 'addr1', output_index: 0, amount: [{ unit: 'lovelace', quantity: '3000000' }], data_hash: null, inline_datum: null, collateral: false, reference_script_hash: null },
                    { address: 'addr2', output_index: 1, amount: [{ unit: 'lovelace', quantity: '7000000' }], data_hash: null, inline_datum: null, collateral: true, reference_script_hash: null }
                ]
            };

            const fetchMock = jest.fn().mockImplementation(async (url: string) => {
                if (url.includes('/utxos')) return jsonResponse(collateralUtxoData);
                return jsonResponse({ block: 'b', block_height: 1, slot: 1, valid_contract: true, asset_mint_or_burn_count: 0 });
            });
            global.fetch = fetchMock as any;

            const result = await fetchBlockfrostTxInfo('tx_collateral');

            expect(result.inputs).toHaveLength(1);
            expect(result.inputs[0].tx_hash).toBe('real_input');
            expect(result.outputs).toHaveLength(1);
            expect(result.outputs[0].payment_addr.bech32).toBe('addr1');
        });

        it('maps reference inputs separately', async () => {
            const refInputUtxoData = {
                hash: 'tx_ref',
                inputs: [
                    { tx_hash: 'normal', output_index: 0, amount: [{ unit: 'lovelace', quantity: '5000000' }], collateral: false, reference: false },
                    { tx_hash: 'ref_script', output_index: 1, amount: [], collateral: false, reference: true }
                ],
                outputs: [
                    { address: 'addr1', output_index: 0, amount: [{ unit: 'lovelace', quantity: '3000000' }], data_hash: null, inline_datum: null, collateral: false, reference_script_hash: null }
                ]
            };

            const fetchMock = jest.fn().mockImplementation(async (url: string) => {
                if (url.includes('/utxos')) return jsonResponse(refInputUtxoData);
                return jsonResponse({ block: 'b', block_height: 1, slot: 1, valid_contract: true, asset_mint_or_burn_count: 0 });
            });
            global.fetch = fetchMock as any;

            const result = await fetchBlockfrostTxInfo('tx_ref');

            expect(result.inputs).toHaveLength(1);
            expect(result.reference_inputs).toHaveLength(1);
            expect(result.reference_inputs[0].tx_hash).toBe('ref_script');
        });
    });

    describe('fetchBlockfrostDatumCbor', () => {
        it('returns datum CBOR for valid hash', async () => {
            global.fetch = jest.fn().mockResolvedValue(jsonResponse({ cbor: 'd87980' })) as any;

            const result = await fetchBlockfrostDatumCbor('datum_hash_abc');

            expect(result).toBe('d87980');
        });

        it('returns null when datum is not found', async () => {
            global.fetch = jest.fn().mockResolvedValue(jsonResponse({}, 404, 'Not Found')) as any;

            const result = await fetchBlockfrostDatumCbor('nonexistent');

            expect(result).toBeNull();
        });

        // Regression: previously a transient 5xx was caught and returned null,
        // making it indistinguishable from "not found" — the caller would persist
        // a null datum on a UTxO that on-chain has one, breaking AGENTS.md's
        // chain-accuracy rule. Now we throw on anything non-404 so the scanner
        // halts (matching dabea7e/6772557 posture).
        it('throws when Blockfrost returns a transient 5xx', async () => {
            global.fetch = jest.fn().mockResolvedValue(jsonResponse({}, 503, 'Service Unavailable')) as any;

            await expect(fetchBlockfrostDatumCbor('hash_abc')).rejects.toThrow(/503/);
        });
    });

    describe('fetchBlockfrostTxInfo reference_script propagation', () => {
        // Regression: the prior catch around the reference-script fetch logged
        // NOTIFY and persisted reference_script=null even though Blockfrost said a
        // hash existed. Now the throw propagates so the scanner halts on
        // chain-accuracy violations rather than shipping a stripped UTxO.
        it('throws when reference_script_hash is set but cbor fetch fails', async () => {
            const fetchMock = jest.fn().mockImplementation(async (url: string) => {
                if (url.includes('/txs/tx_with_ref_script') && !url.includes('/utxos') && !url.includes('/metadata')) {
                    return jsonResponse({ block: 'b', block_height: 1, slot: 1, valid_contract: true, asset_mint_or_burn_count: 0 });
                }
                if (url.includes('/txs/tx_with_ref_script/utxos')) {
                    return jsonResponse({
                        inputs: [],
                        outputs: [{
                            address: 'addr1', output_index: 0,
                            amount: [{ unit: 'lovelace', quantity: '2000000' }],
                            data_hash: null, inline_datum: null, collateral: false,
                            reference_script_hash: 'script_hash_xyz'
                        }]
                    });
                }
                if (url.includes('/scripts/script_hash_xyz/cbor')) {
                    return jsonResponse({}, 503, 'Service Unavailable');
                }
                return jsonResponse({});
            });
            global.fetch = fetchMock as any;

            await expect(fetchBlockfrostTxInfo('tx_with_ref_script')).rejects.toThrow(/503/);
        });
    });
});

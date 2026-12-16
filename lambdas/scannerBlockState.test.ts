import { HANDLE_POLICIES } from '@koralabs/kora-labs-common';
import { KoiosTxInfo } from '../interfaces/provider.interface';
import { admitCompleteProviderRange, admitObservedProviderRange, assertBlockDependenciesOrdered, CompleteProviderBlock, hasDuplicateSuccessfulInputs, hasMismatchedPreviewHandleDatum, hasUnresolvedPreviewHandleDatum, orderCompleteBlockTransactions, ProviderRangeHeader } from './scannerBlockState';

const tx = (hash: string, ...inputs: string[]): KoiosTxInfo => ({
    tx_hash: hash, block_hash: 'block', block_height: 1, valid_contract: true, absolute_slot: 1,
    inputs: inputs.map(tx_hash => ({ tx_hash, tx_index: 0 })), reference_inputs: [],
    outputs: [], assets_minted: [], metadata: {}
});

describe('Preview Handle datum admission', () => {
    it('holds unresolved Preview Handle datums without changing other networks', () => {
        // Invariant: the new hold applies only to Preview Handle outputs, not preprod or mainnet.
        // Removing the network condition makes the same incomplete transaction hold everywhere.
        const policy = Object.keys(HANDLE_POLICIES.preview)[0];
        const transaction = tx('first');
        transaction.outputs = [{ datum_hash: 'datum', asset_list: [{ policy_id: policy, asset_name: 'asset', quantity: '1' }] } as KoiosTxInfo['outputs'][number]];
        expect(hasUnresolvedPreviewHandleDatum('preview', [transaction], new Map())).toBe(true);
        expect(hasUnresolvedPreviewHandleDatum('Preview', [transaction], new Map())).toBe(true);
        expect(hasUnresolvedPreviewHandleDatum('preprod', [transaction], new Map())).toBe(false);
        expect(hasUnresolvedPreviewHandleDatum('mainnet', [transaction], new Map())).toBe(false);
        expect(hasUnresolvedPreviewHandleDatum('preview', [transaction], new Map([['datum', 'd87980']]))).toBe(false);
    });
    it('verifies provided hashed Handle datums, including inline bytes, without inventing absent preimages', () => {
        // Invariant: only bytes matching the supplied hash may be applied for a Preview Handle output.
        // Replacing the hash comparison with a presence check admits the mismatched and malformed controls.
        const policy = Object.keys(HANDLE_POLICIES.preview)[0];
        const hash = '923918e403bf43c34b4ef6b48eb2ee04babed17320d8d1b9ff9ad086e86f44ec';
        const transaction = tx('first');
        transaction.outputs = [{ datum_hash: hash, asset_list: [{ policy_id: policy, asset_name: 'asset', quantity: '1' }] } as KoiosTxInfo['outputs'][number]];
        expect(hasMismatchedPreviewHandleDatum('preview', [transaction], new Map([[hash, 'd87980']]))).toBe(false);
        expect(hasMismatchedPreviewHandleDatum('preview', [transaction], new Map([[hash, 'D87980']]))).toBe(false);
        transaction.outputs[0].datum_hash = hash.toUpperCase();
        expect(hasMismatchedPreviewHandleDatum('preview', [transaction], new Map([[hash.toUpperCase(), 'D87980']]))).toBe(false);
        transaction.outputs[0].datum_hash = hash;
        expect(hasMismatchedPreviewHandleDatum('preview', [transaction], new Map([[hash, 'd87a80']]))).toBe(true);
        expect(hasMismatchedPreviewHandleDatum('preview', [transaction], new Map([[hash, 'zz']]))).toBe(true);
        expect(hasMismatchedPreviewHandleDatum('preview', [transaction], new Map())).toBe(false);
        expect(hasUnresolvedPreviewHandleDatum('preview', [transaction], new Map())).toBe(true);
        expect(hasMismatchedPreviewHandleDatum('preprod', [transaction], new Map([[hash, 'd87a80']]))).toBe(false);
        // Inline bytes are what the converter uses, even if an unrelated map entry disagrees.
        transaction.outputs[0].inline_datum = { bytes: 'd87a80', value: {} };
        expect(hasMismatchedPreviewHandleDatum('preview', [transaction], new Map([[hash, 'd87980']]))).toBe(true);
        transaction.outputs[0].inline_datum = { bytes: 'd87980', value: {} };
        expect(hasMismatchedPreviewHandleDatum('preview', [transaction], new Map([[hash, 'd87a80']]))).toBe(false);
        expect(hasMismatchedPreviewHandleDatum('preview', [transaction], new Map())).toBe(false);
        transaction.outputs[0].datum_hash = 'bad';
        expect(hasMismatchedPreviewHandleDatum('preview', [transaction], new Map())).toBe(true);
        transaction.outputs[0].asset_list[0].policy_id = '0'.repeat(56);
        expect(hasMismatchedPreviewHandleDatum('preview', [transaction], new Map())).toBe(false);
    });
});

describe('explicit successful-input contradictions', () => {
    it('detects duplicate valid outpoints but does not infer unknown or malformed inputs', () => {
        // Invariant: an explicit repeated successful input is a contradiction, not a source completeness proof.
        // Removing the duplicate-set check accepts both the within-transaction and cross-transaction conflict.
        const source = 'a'.repeat(64);
        const one = tx('one', source);
        expect(hasDuplicateSuccessfulInputs([{ ...one, inputs: [...one.inputs, ...one.inputs] }])).toBe(true);
        expect(hasDuplicateSuccessfulInputs([one, tx('two', source)])).toBe(true);
        expect(hasDuplicateSuccessfulInputs([one, { ...tx('two', source), inputs: [{ tx_hash: source, tx_index: 1 }] }])).toBe(false);
        expect(hasDuplicateSuccessfulInputs([one, { ...tx('two', source), valid_contract: undefined }])).toBe(false);
        expect(hasDuplicateSuccessfulInputs([tx('one', 'bad'), tx('two', 'bad')])).toBe(false);
    });
});

describe('complete indexed block transactions', () => {
    const block = { hash: 'block', slot: 1, transactionCount: 2 };
    const first = { ...tx('first'), tx_block_index: 0 };
    const second = { ...tx('second', 'first'), tx_block_index: 1 };

    it('sorts an unordered complete provider response into chain order', () => {
        // Invariant: response order cannot change effects in a chained block.
        // Removing the index-based sort reverses this result and fails the assertion.
        expect(orderCompleteBlockTransactions(block, ['first', 'second'], [second, first]).map(item => item.tx_hash)).toEqual(['first', 'second']);
        expect(orderCompleteBlockTransactions({ ...block, transactionCount: 0 }, [], [])).toEqual([]);
    });

    it.each([
        ['missing details', ['first', 'second'], [first]],
        ['duplicate hashes', ['first', 'first'], [first, second]],
        ['missing index', ['first', 'second'], [first, { ...second, tx_block_index: undefined }]],
        ['duplicate index', ['first', 'second'], [first, { ...second, tx_block_index: 0 }]],
        ['out of range index', ['first', 'second'], [first, { ...second, tx_block_index: 2 }]],
        ['wrong block', ['first', 'second'], [first, { ...second, block_hash: 'other' }]],
        ['wrong slot', ['first', 'second'], [first, { ...second, absolute_slot: 2 }]],
        ['unlisted transaction', ['first', 'other'], [first, second]],
        ['dependency contradicts indexes', ['first', 'second'], [{ ...first, inputs: [{ tx_hash: 'second', tx_index: 0 }] }, second]]
    ])('refuses %s before returning any work', (_label, hashes, transactions) => {
        // Invariant: no incomplete or contradictory index can authorize ordered application.
        // Removing the corresponding validation allows this case to return a list.
        expect(() => orderCompleteBlockTransactions(block, hashes, transactions)).toThrow();
    });
});

describe('complete provider range admission', () => {
    const start = { hash: 'a'.repeat(64), slot: 100 };
    const firstHash = 'b'.repeat(64);
    const target = { hash: 'c'.repeat(64), slot: 140 };
    const firstTx = { ...tx('first'), block_hash: firstHash, absolute_slot: 120, tx_block_index: 0 };
    const secondTx = { ...tx('second', 'first'), block_hash: firstHash, absolute_slot: 120, tx_block_index: 1 };
    const range: CompleteProviderBlock[] = [
        { hash: firstHash, previousHash: start.hash, slot: 120, transactionCount: 2, hashes: ['first', 'second'], transactions: [secondTx, firstTx] },
        { ...target, previousHash: firstHash, transactionCount: 0, hashes: [], transactions: [] }
    ];
    const firstId = '1'.repeat(64);
    const secondId = '2'.repeat(64);
    const observedRange: CompleteProviderBlock[] = [
        { ...range[0], hashes: [firstId, secondId], transactions: [
            { ...secondTx, tx_hash: secondId, block_height: 20, inputs: [{ tx_hash: firstId, tx_index: 0 }] },
            { ...firstTx, tx_hash: firstId, block_height: 20, outputs: [{ tx_hash: firstId, tx_index: 0 } as KoiosTxInfo['outputs'][number]] }
        ] },
        range[1]
    ];

    it('admits the complete parent-linked range in transaction order, including an empty target block', () => {
        // Invariant: an entire provider-backed range is admitted in block and transaction order.
        // Removing index ordering reverses the first result and fails the assertion.
        expect(admitCompleteProviderRange(start, target, range).map(block => [block.hash, block.transactions.map(item => item.tx_hash)]))
            .toEqual([[firstHash, ['first', 'second']], [target.hash, []]]);
        expect(admitCompleteProviderRange(start, start, [])).toEqual([]);
    });

    it('accepts backward cross-block dependencies and rejects an earlier spend of a later transaction', () => {
        // Invariant: an input referencing a transaction in the admitted range must not precede that transaction's block.
        // Removing cross-block dependency checking admits the reversed input in the negative control.
        const later = { ...tx('later', 'first'), block_hash: target.hash, absolute_slot: target.slot, tx_block_index: 0 };
        const ordered = [range[0], { ...range[1], transactionCount: 1, hashes: ['later'], transactions: [later] }];
        expect(admitCompleteProviderRange(start, target, ordered).map(block => block.transactions.map(item => item.tx_hash)))
            .toEqual([['first', 'second'], ['later']]);
        const reversed = [{ ...ordered[0], transactions: [secondTx, { ...firstTx, inputs: [{ tx_hash: 'later', tx_index: 0 }] }] }, ordered[1]];
        expect(() => admitCompleteProviderRange(start, target, reversed)).toThrow('dependency is out of order');
    });

    it('brackets an ordered complete range with a canonical-height observation', async () => {
        // Invariant: no block is exposed until the trusted provider confirms the same bounded target around a complete listing.
        // Removing the second target read fails the call-order assertion and permits a switched target.
        const headers: ProviderRangeHeader[] = range.map((block, index) => ({
            hash: block.hash, previousHash: block.previousHash, slot: block.slot, transactionCount: block.transactionCount, height: 20 + index
        }));
        const calls: string[] = [];
        const admitted = await admitObservedProviderRange(start, headers, async height => {
            calls.push(`height:${height}`);
            return height === 19 ? { ...start, height: 19 } : { ...target, height: 21 };
        }, async () => { calls.push('listing'); return observedRange; });
        expect(calls).toEqual(['height:19', 'height:21', 'listing', 'height:21', 'height:19']);
        expect(admitted.map(block => [block.hash, block.transactions.map(item => item.tx_hash)]))
            .toEqual([[firstHash, [firstId, secondId]], [target.hash, []]]);
    });

    it.each(['same-block', 'cross-block'])('rejects a missing observed predecessor output in %s', async scope => {
        // A normal input referencing an observed range transaction must name one of its supplied outputs.
        // Removing this check admits index 1 despite the observed predecessor having only index 0.
        const listing = structuredClone(observedRange);
        const headers: ProviderRangeHeader[] = listing.map((block, index) => ({
            hash: block.hash, previousHash: block.previousHash, slot: block.slot, transactionCount: block.transactionCount, height: 20 + index
        }));
        let consuming: KoiosTxInfo;
        if (scope === 'same-block') consuming = listing[0].transactions[0];
        else {
            listing[0].transactions[0].inputs = [{ tx_hash: 'd'.repeat(64), tx_index: 0 }];
            consuming = { ...tx('3'.repeat(64)), block_hash: target.hash, block_height: 21, absolute_slot: target.slot,
                tx_block_index: 0, inputs: [{ tx_hash: firstId, tx_index: 0 }] };
            listing[1].transactions = [consuming];
            listing[1].hashes = [consuming.tx_hash];
            listing[1].transactionCount = 1;
            headers[1].transactionCount = 1;
        }
        const admit = () => admitObservedProviderRange(start, headers,
            async height => height === 19 ? { ...start, height: 19 } : { ...target, height: 21 }, async () => listing);
        expect((await admit()).flatMap(block => block.transactions).some(item => item.tx_hash === consuming.tx_hash)).toBe(true);
        consuming.inputs[0].tx_index = 1;
        await expect(admit()).rejects.toThrow('referenced output');
        consuming.inputs[0] = { tx_hash: 'e'.repeat(64), tx_index: 1 };
        consuming.reference_inputs = [{ tx_hash: firstId, tx_index: 1 }];
        expect((await admit()).flatMap(block => block.transactions).some(item => item.tx_hash === consuming.tx_hash)).toBe(true);
    });

    it('allows the same output index in different transactions', async () => {
        // Invariant: output indexes are unique per transaction, not across a block.
        // A block-wide index set would reject this legitimate pair of output zeroes.
        const headers: ProviderRangeHeader[] = range.map((block, index) => ({
            hash: block.hash, previousHash: block.previousHash, slot: block.slot, transactionCount: block.transactionCount, height: 20 + index
        }));
        const listing = structuredClone(observedRange);
        for (const transaction of listing[0].transactions) transaction.outputs = [{ tx_hash: transaction.tx_hash, tx_index: 0 } as KoiosTxInfo['outputs'][number]];
        const admitted = await admitObservedProviderRange(start, headers,
            async height => height === 19 ? { ...start, height: 19 } : { ...target, height: 21 }, async () => listing);
        expect(admitted[0].transactions.map(transaction => [transaction.tx_hash, transaction.outputs[0].tx_index])).toEqual([[firstId, 0], [secondId, 0]]);
    });

    it('admits distinct output indexes from the same source transaction', async () => {
        // Invariant: separate output indexes are distinct UTxOs and may both be consumed.
        // Collapsing an outpoint to its transaction hash would reject this valid range.
        const headers: ProviderRangeHeader[] = range.map((block, index) => ({
            hash: block.hash, previousHash: block.previousHash, slot: block.slot, transactionCount: block.transactionCount, height: 20 + index
        }));
        const listing = structuredClone(observedRange);
        listing[0].transactions[1].inputs = [{ tx_hash: 'e'.repeat(64), tx_index: 0 }];
        listing[0].transactions[0].inputs = [{ tx_hash: 'e'.repeat(64), tx_index: 1 }];
        const admitted = await admitObservedProviderRange(start, headers,
            async height => height === 19 ? { ...start, height: 19 } : { ...target, height: 21 }, async () => listing);
        expect(admitted[0].transactions.map(transaction => transaction.inputs[0].tx_index)).toEqual([0, 1]);
    });

    it('holds when the first header leaves no supported positive start height', async () => {
        // Invariant: admission cannot invent a positive-height starting anchor.
        // Allowing height zero reaches the provider callback instead of holding before it.
        const read = jest.fn();
        await expect(admitObservedProviderRange(start, [{ ...range[0], height: 1 }], read, jest.fn())).rejects.toThrow('start height is not proven');
        expect(read).not.toHaveBeenCalled();
    });

    it('isolates admitted transaction data from later provider mutations', async () => {
        // Invariant: a provider retaining its listing cannot alter admitted transaction inputs or outputs after the listing is read.
        // Removing the deep copy lets the second observation and subsequent source mutation change the admitted data.
        const headers: ProviderRangeHeader[] = range.map((block, index) => ({
            hash: block.hash, previousHash: block.previousHash, slot: block.slot, transactionCount: block.transactionCount, height: 20 + index
        }));
        const source = structuredClone(observedRange);
        let observations = 0;
        const admitted = await admitObservedProviderRange(start, headers, async height => {
            if (height === 19) return { ...start, height: 19 };
            if (++observations === 2) source[0].transactions[0].inputs[0].tx_hash = 'changed-during-observation';
            return { ...target, height: 21 };
        }, async () => source);
        source[0].transactions[0].inputs[0].tx_hash = 'changed-after-admission';
        source[0].transactions[0].outputs.push({} as any);
        expect(admitted[0].transactions[1].inputs).toEqual([{ tx_hash: firstId, tx_index: 0 }]);
        expect(admitted[0].transactions[1].outputs).toEqual([]);
    });

    it.each(['gap', 'wrong-parent', 'missing-header', 'missing-start', 'wrong-start', 'wrong-start-height', 'start-switch', 'missing-anchor', 'wrong-anchor', 'target-switch', 'incomplete-second', 'missing-outputs', 'invalid-input-ref', 'duplicate-input', 'duplicate-input-across-transactions', 'duplicate-input-across-blocks', 'wrong-output-transaction', 'missing-output-transaction', 'invalid-output-index', 'duplicate-output-index', 'wrong-transaction-height', 'failed-contract', 'missing-validity', 'null-validity', 'string-validity'])
    ('holds the complete observed range on %s', async failure => {
        // Invariant: contradictory headers, unproven targets or incomplete later blocks expose no prefix to the scanner.
        // Removing the relevant validation would populate visible, or fail to reject an altered observation.
        let headers: ProviderRangeHeader[] = range.map((block, index) => ({
            hash: block.hash, previousHash: block.previousHash, slot: block.slot, transactionCount: block.transactionCount, height: 20 + index
        }));
        if (failure === 'gap') headers[1] = { ...headers[1], height: 22 };
        if (failure === 'wrong-parent') headers[1] = { ...headers[1], previousHash: start.hash };
        if (failure === 'missing-header') headers = [];
        const listing = structuredClone(observedRange);
        if (failure === 'missing-outputs') (listing[0].transactions[0] as Partial<KoiosTxInfo>).outputs = undefined;
        if (failure === 'invalid-input-ref') listing[0].transactions[0].inputs[0].tx_hash = 'bad-hash';
        if (failure === 'duplicate-input') listing[0].transactions[0].inputs.push({ ...listing[0].transactions[0].inputs[0] });
        if (failure === 'duplicate-input-across-transactions') {
            listing[0].transactions[0].inputs = [{ tx_hash: 'e'.repeat(64), tx_index: 0 }];
            listing[0].transactions[1].inputs = [{ tx_hash: 'e'.repeat(64), tx_index: 0 }];
        }
        if (failure === 'duplicate-input-across-blocks') {
            const id = '3'.repeat(64);
            listing[0].transactions[0].inputs = [{ tx_hash: 'e'.repeat(64), tx_index: 0 }];
            headers[1].transactionCount = 1;
            listing[1].transactionCount = 1;
            listing[1].hashes = [id];
            listing[1].transactions = [{ ...tx(id), block_hash: target.hash, block_height: 21, absolute_slot: target.slot,
                tx_block_index: 0, inputs: [{ tx_hash: 'e'.repeat(64), tx_index: 0 }] }];
        }
        if (['wrong-output-transaction', 'missing-output-transaction', 'invalid-output-index', 'duplicate-output-index'].includes(failure)) {
            const output = { tx_hash: secondId, tx_index: 0 } as KoiosTxInfo['outputs'][number];
            listing[0].transactions[0].outputs = [output];
            if (failure === 'wrong-output-transaction') output.tx_hash = firstId;
            if (failure === 'missing-output-transaction') (output as Partial<typeof output>).tx_hash = undefined;
            if (failure === 'invalid-output-index') output.tx_index = -1;
            if (failure === 'duplicate-output-index') listing[0].transactions[0].outputs.push({ ...output });
        }
        if (failure === 'wrong-transaction-height') listing[0].transactions[0].block_height = 19;
        // A failed transaction may consume collateral even when its normal body does not apply.
        if (failure === 'failed-contract') listing[0].transactions[0].valid_contract = false;
        if (failure === 'missing-validity') delete listing[0].transactions[0].valid_contract;
        if (failure === 'null-validity') (listing[0].transactions[0] as any).valid_contract = null;
        if (failure === 'string-validity') (listing[0].transactions[0] as any).valid_contract = 'true';
        let observations = 0, startObservations = 0;
        const visible: string[] = [];
        await expect((async () => {
            const admitted = await admitObservedProviderRange(start, headers, async height => {
                if (height === 19) {
                    startObservations++;
                    if (failure === 'missing-start') return null;
                    if (failure === 'wrong-start-height') return { ...start, height: 18 };
                    if (failure === 'wrong-start' || (failure === 'start-switch' && startObservations === 2)) return { ...start, hash: 'd'.repeat(64), height: 19 };
                    return { ...start, height: 19 };
                }
                observations++;
                if (failure === 'missing-anchor') return null;
                if (failure === 'wrong-anchor' || (failure === 'target-switch' && observations === 2)) return { ...target, hash: 'd'.repeat(64), height: 21 };
                return { ...target, height: 21 };
            }, async () => failure === 'incomplete-second' ? [listing[0]] : listing);
            admitted.forEach(block => visible.push(block.hash));
        })()).rejects.toThrow(['failed-contract', 'missing-validity', 'null-validity', 'string-validity'].includes(failure)
            ? 'Unproved provider transaction validity or collateral effects' : undefined);
        expect(visible).toEqual([]);
    });

    it('does not expose a valid first block when the target contains a failed transaction', async () => {
        // Invariant: failed-contract evidence in a later block holds the entire observed range.
        // Removing the validity check returns both blocks and populates the visible prefix.
        const headers: ProviderRangeHeader[] = range.map((block, index) => ({
            hash: block.hash, previousHash: block.previousHash, slot: block.slot, transactionCount: index ? 1 : 2, height: 20 + index
        }));
        const failedId = '3'.repeat(64);
        const listing = structuredClone(observedRange);
        listing[1] = { ...listing[1], transactionCount: 1, hashes: [failedId], transactions: [{
            ...tx(failedId), block_hash: target.hash, block_height: 21, absolute_slot: target.slot,
            tx_block_index: 0, valid_contract: false, inputs: [{ tx_hash: '4'.repeat(64), tx_index: 0 }]
        }] };
        const visible: string[] = [];
        await expect((async () => {
            const admitted = await admitObservedProviderRange(start, headers, async height => height === 19 ? { ...start, height: 19 } : { ...target, height: 21 }, async () => listing);
            admitted.forEach(block => visible.push(block.hash));
        })()).rejects.toThrow('Unproved provider transaction validity or collateral effects');
        expect(visible).toEqual([]);
    });

    it.each([
        ['missing first parent', [{ ...range[0], previousHash: '' }, range[1]]],
        ['contradictory successor parent', [range[0], { ...range[1], previousHash: start.hash }]],
        ['missing block transactions', [{ ...range[0], transactions: [firstTx] }, range[1]]],
        ['unindexed transaction', [{ ...range[0], transactions: [firstTx, { ...secondTx, tx_block_index: undefined }] }, range[1]]],
        ['unproven target', [range[0]]],
        ['repeated identity', [range[0], { ...range[1], hash: firstHash }]],
        ['transaction repeated in a later block', [range[0], { ...range[1], transactionCount: 1, hashes: ['first'], transactions: [{ ...firstTx, block_hash: target.hash, absolute_slot: target.slot }] }]]
    ])('refuses %s without applying earlier blocks', (_label, blocks) => {
        // Invariant: a later invalid block cannot cause a validated prefix to advance state.
        // Negative control: applying during validation would append the first block for a bad successor.
        const visible: string[] = [];
        expect(() => {
            const admitted = admitCompleteProviderRange(start, target, blocks);
            admitted.forEach(block => visible.push(block.hash));
        }).toThrow();
        expect(visible).toEqual([]);
    });
});

describe('block transaction dependency ordering', () => {
    it('accepts a complete ordered chain and external inputs', () => {
        // Invariant: a wallet can chain one transaction from the preceding transaction in the block.
        // Negative control: reversing the chained pair must be refused below.
        expect(() => assertBlockDependenciesOrdered([tx('first', 'external'), tx('second', 'first'), tx('third', 'second')])).not.toThrow();
        expect(() => assertBlockDependenciesOrdered([])).not.toThrow();
    });

    it.each([
        ['reversed dependency', [tx('second', 'first'), tx('first')], 'out of order'],
        ['self dependency', [tx('self', 'self')], 'out of order'],
        ['duplicate transaction', [tx('same'), tx('same')], 'duplicate block transaction'],
        ['missing transaction identity', [tx('')], 'duplicate block transaction']
    ])('refuses %s before effects are applied', (_name, transactions, message) => {
        // Invariant: incomplete or dependency-reversed transaction lists cannot be applied to the index.
        // Negative control: removing the corresponding duplicate/dependency check allows this input.
        expect(() => assertBlockDependenciesOrdered(transactions)).toThrow(message);
    });
});

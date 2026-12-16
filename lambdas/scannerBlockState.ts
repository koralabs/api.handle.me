import { HANDLE_POLICIES, IndexNames, Network, StoredHandle } from '@koralabs/kora-labs-common';
import { RedisHandlesStore } from '../stores/redis';
import { KoiosTxInfo } from '../interfaces/provider.interface';
import { datumHashMatches } from './scannerDatumState';

export function hasUnresolvedPreviewHandleDatum(network: string, transactions: KoiosTxInfo[], datums: Map<string, string>): boolean {
    return network.toLowerCase() === 'preview' && transactions.some(tx => (tx.outputs ?? []).some(output =>
        output.datum_hash && !output.inline_datum?.bytes && !datums.has(output.datum_hash) &&
        output.asset_list?.some(asset => HANDLE_POLICIES.contains('preview' as Network, asset.policy_id))
    ));
}

// Verify bytes only when both a hash and a preimage are supplied for a Preview Handle output.
// Missing hash-only preimages remain a separate availability hold, not fabricated bytes.
export function hasMismatchedPreviewHandleDatum(network: string, transactions: KoiosTxInfo[], datums: Map<string, string>): boolean {
    return network.toLowerCase() === 'preview' && transactions.some(tx => (tx.outputs ?? []).some(output => {
        if (!output.datum_hash || !output.asset_list?.some(asset => HANDLE_POLICIES.contains('preview' as Network, asset.policy_id))) return false;
        const bytes = output.inline_datum?.bytes ?? datums.get(output.datum_hash);
        return bytes !== undefined && !datumHashMatches(output.datum_hash, bytes);
    }));
}

// Only explicit successful transactions have qualified normal-input consumption here.
// This catches a contradiction; it does not prove that any provider response is complete.
export function hasDuplicateSuccessfulInputs(transactions: KoiosTxInfo[]): boolean {
    const consumed = new Set<string>();
    for (const tx of transactions) {
        if (tx.valid_contract !== true || !Array.isArray(tx.inputs)) continue;
        for (const input of tx.inputs) {
            if (!input || !/^[a-f0-9]{64}$/.test(input.tx_hash) || !Number.isSafeInteger(input.tx_index) || input.tx_index < 0) continue;
            const outpoint = `${input.tx_hash}:${input.tx_index}`;
            if (consumed.has(outpoint)) return true;
            consumed.add(outpoint);
        }
    }
    return false;
}

// Ordering is trusted only when the provider's complete block listing and indexed
// transaction details agree. Filtered transaction streams cannot supply this proof.
export function orderCompleteBlockTransactions(
    block: { hash: string; slot: number; transactionCount: number },
    hashes: string[],
    transactions: KoiosTxInfo[]
): KoiosTxInfo[] {
    const { hash, slot, transactionCount } = block;
    if (!hash || !Number.isSafeInteger(slot) || slot < 0 || !Number.isSafeInteger(transactionCount) || transactionCount < 0 ||
        hashes.length !== transactionCount || transactions.length !== transactionCount ||
        new Set(hashes).size !== transactionCount || hashes.some(value => !value)) {
        throw new Error('Incomplete block transaction listing');
    }
    const expected = new Set(hashes);
    const ordered: KoiosTxInfo[] = new Array(transactionCount);
    for (const transaction of transactions) {
        const index = transaction.tx_block_index;
        if (transaction.block_hash !== hash || transaction.absolute_slot !== slot || !expected.delete(transaction.tx_hash) ||
            !Number.isSafeInteger(index) || index! < 0 || index! >= transactionCount || ordered[index!]) {
            throw new Error('Contradictory or unindexed block transaction');
        }
        ordered[index!] = transaction;
    }
    if (expected.size || ordered.some(transaction => !transaction)) throw new Error('Incomplete block transaction details');
    assertBlockDependenciesOrdered(ordered);
    return ordered;
}

export interface CompleteProviderBlock {
    hash: string;
    previousHash: string;
    slot: number;
    transactionCount: number;
    hashes: string[];
    transactions: KoiosTxInfo[];
}

// Validate the entire provider-backed range before its caller applies any block. This
// relies on the provider's full block listing; a filtered WatchTx stream is not one.
export function admitCompleteProviderRange(
    start: { hash: string; slot: number },
    target: { hash: string; slot: number },
    blocks: CompleteProviderBlock[]
): { hash: string; previousHash: string; slot: number; transactions: KoiosTxInfo[] }[] {
    const validPoint = (point: { hash: string; slot: number }) =>
        /^[a-f0-9]{64}$/.test(point.hash) && Number.isSafeInteger(point.slot) && point.slot > 0;
    if (!validPoint(start) || !validPoint(target) || target.slot < start.slot) throw new Error('Invalid range boundary');
    let previous = start;
    const seen = new Set([start.hash]);
    const seenTransactions = new Set<string>();
    const admitted = blocks.map(block => {
        if (!validPoint(block) || block.previousHash !== previous.hash || block.slot <= previous.slot || seen.has(block.hash)) {
            throw new Error('Block range does not extend its parent');
        }
        const transactions = orderCompleteBlockTransactions(block, block.hashes, block.transactions);
        for (const transaction of transactions) {
            if (seenTransactions.has(transaction.tx_hash)) throw new Error('Transaction repeated across blocks');
            seenTransactions.add(transaction.tx_hash);
        }
        previous = block;
        seen.add(block.hash);
        return { hash: block.hash, previousHash: block.previousHash, slot: block.slot, transactions };
    });
    if (previous.hash !== target.hash || previous.slot !== target.slot) throw new Error('Block range does not prove its target');
    const producerBlock = new Map<string, number>();
    admitted.forEach((block, index) => block.transactions.forEach(transaction => producerBlock.set(transaction.tx_hash, index)));
    admitted.forEach((block, index) => block.transactions.forEach(transaction => transaction.inputs.forEach(input => {
        const producer = producerBlock.get(input.tx_hash);
        if (producer !== undefined && producer > index) throw new Error('Block range transaction dependency is out of order');
    })));
    return admitted;
}

export interface ProviderRangeHeader {
    hash: string;
    previousHash: string;
    slot: number;
    height: number;
    transactionCount: number;
}

// The canonical-height reader and complete listing are independent requests to
// a trusted provider, not independent consensus or proof against a later reorg.
// This remains unwired until publication and historical rewind are integrated.
export async function admitObservedProviderRange(
    start: { hash: string; slot: number },
    headers: ProviderRangeHeader[],
    readCanonicalAtHeight: (height: number) => Promise<{ hash: string; slot: number; height: number } | null>,
    readCompleteBlocks: (headers: ProviderRangeHeader[]) => Promise<CompleteProviderBlock[]>
): Promise<ReturnType<typeof admitCompleteProviderRange>> {
    if (!start || !/^[a-f0-9]{64}$/.test(start.hash) || !Number.isSafeInteger(start.slot) || start.slot <= 0 || !headers.length) {
        throw new Error('Missing provider range boundary');
    }
    const boundary = { ...start };
    const rangeHeaders = headers.map(header => ({ ...header }));
    let prior = boundary;
    const seen = new Set([boundary.hash]);
    for (const [index, header] of rangeHeaders.entries()) {
        if (!/^[a-f0-9]{64}$/.test(header.hash) || header.previousHash !== prior.hash || seen.has(header.hash) ||
            !Number.isSafeInteger(header.slot) || header.slot <= prior.slot || !Number.isSafeInteger(header.height) || header.height <= 0 ||
            !Number.isSafeInteger(header.transactionCount) || header.transactionCount < 0 ||
            (index > 0 && header.height !== rangeHeaders[index - 1].height + 1)) throw new Error('Invalid provider range headers');
        prior = header;
        seen.add(header.hash);
    }
    const target = rangeHeaders[rangeHeaders.length - 1];
    const startHeight = rangeHeaders[0].height - 1;
    if (startHeight <= 0) throw new Error('Provider range start height is not proven');
    const proveStart = async () => {
        const anchor = await readCanonicalAtHeight(startHeight);
        if (!anchor || anchor.height !== startHeight || anchor.hash !== boundary.hash || anchor.slot !== boundary.slot) {
            throw new Error('Provider range start is not proven');
        }
    };
    const proveTarget = async () => {
        const anchor = await readCanonicalAtHeight(target.height);
        if (!anchor || anchor.height !== target.height || anchor.hash !== target.hash || anchor.slot !== target.slot) {
            throw new Error('Provider range target is not proven');
        }
    };
    await proveStart();
    await proveTarget();
    const blocks = structuredClone(await readCompleteBlocks(rangeHeaders.map(header => ({ ...header }))));
    await proveTarget();
    await proveStart();
    if (!Array.isArray(blocks) || blocks.length !== rangeHeaders.length || blocks.some((block, index) => {
        const header = rangeHeaders[index];
        return !block || block.hash !== header.hash || block.previousHash !== header.previousHash ||
            block.slot !== header.slot || block.transactionCount !== header.transactionCount;
    })) throw new Error('Provider range listing differs from headers');
    const consumed = new Set<string>();
    for (const [index, block] of blocks.entries()) for (const transaction of block.transactions) {
        if (transaction.valid_contract !== true) throw new Error('Unproved provider transaction validity or collateral effects');
        if (transaction.block_height !== rangeHeaders[index].height || !/^[a-f0-9]{64}$/.test(transaction.tx_hash) || !Array.isArray(transaction.inputs) ||
            !Array.isArray(transaction.outputs) || !Array.isArray(transaction.assets_minted) ||
            transaction.inputs.some(input => !input || !/^[a-f0-9]{64}$/.test(input.tx_hash) || !Number.isSafeInteger(input.tx_index) || input.tx_index < 0)) {
            throw new Error('Incomplete provider transaction details');
        }
        for (const input of transaction.inputs) {
            const outpoint = `${input.tx_hash}:${input.tx_index}`;
            if (consumed.has(outpoint)) throw new Error('Provider range spends an input more than once');
            consumed.add(outpoint);
        }
        const outputIndexes = new Set<number>();
        for (const output of transaction.outputs) {
            if (!output || output.tx_hash !== transaction.tx_hash || !Number.isSafeInteger(output.tx_index) || output.tx_index < 0 || outputIndexes.has(output.tx_index)) {
                throw new Error('Contradictory provider transaction output identity');
            }
            outputIndexes.add(output.tx_index);
        }
    }
    const admitted = admitCompleteProviderRange(boundary, target, blocks);
    assertObservedInputReferences(blocks.flatMap(block => block.transactions));
    return admitted;
}

// Only compare inputs with producers actually supplied by the caller; unknown producers remain unproved.
export function assertObservedInputReferences(transactions: KoiosTxInfo[]): void {
    const producers = new Map(transactions.map(transaction => [transaction.tx_hash, transaction]));
    const checked = new Map<string, Set<number>>();
    for (const transaction of transactions) for (const input of transaction.inputs) {
        const producer = producers.get(input.tx_hash);
        if (!producer) continue;
        let indexes = checked.get(input.tx_hash);
        if (!indexes) {
            if (!Array.isArray(producer.outputs)) throw new Error('Unproved observed producer outputs');
            indexes = new Set<number>();
            for (const output of producer.outputs) {
                if (!output || output.tx_hash !== producer.tx_hash || !Number.isSafeInteger(output.tx_index) || output.tx_index < 0 || indexes.has(output.tx_index)) {
                    throw new Error('Unproved observed producer outputs');
                }
                indexes.add(output.tx_index);
            }
            checked.set(input.tx_hash, indexes);
        }
        if (!indexes.has(input.tx_index)) throw new Error('Observed transaction lacks referenced output');
    }
}

// A same-block input must never be applied before the transaction that creates it.
// This does not claim that unrelated transactions are in provider/chain order.
export function assertBlockDependenciesOrdered(transactions: KoiosTxInfo[]): void {
    const positions = new Map<string, number>();
    for (const [index, transaction] of transactions.entries()) {
        if (!transaction.tx_hash || positions.has(transaction.tx_hash) || !Array.isArray(transaction.inputs)) {
            throw new Error('Incomplete or duplicate block transaction');
        }
        positions.set(transaction.tx_hash, index);
    }
    for (const [index, transaction] of transactions.entries()) {
        for (const input of transaction.inputs) {
            const predecessor = positions.get(input.tx_hash);
            if (predecessor !== undefined && predecessor >= index) throw new Error('Block transaction dependency is out of order');
        }
    }
}

// Burn removal needs the stored projection, not the API's derived default-handle view.
// Reading raw hashes keeps one pipeline result per name under synchronous staging.
export function readBurnHandles(store: RedisHandlesStore, names: Iterable<string>): StoredHandle[] {
    return (store.pipeline(() => {
        for (const name of names) store.getHashFromIndex(IndexNames.HANDLE, name);
    }) as (StoredHandle | undefined)[]).filter((handle): handle is StoredHandle => !!handle);
}

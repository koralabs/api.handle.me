import { KoiosTxInfo } from '../interfaces/provider.interface';

/**
 * Every transaction on chain spends at least one input (a failed script tx spends its collateral), and Koios states
 * the lovelace total of the outputs it should list. A row short of either is partial.
 */
export const isCompleteTxInfo = (tx: KoiosTxInfo & { total_output?: string }): boolean =>
    !!tx?.inputs?.length && Array.isArray(tx.outputs) &&
    (tx.total_output === undefined || tx.outputs.reduce((sum, output) => sum + BigInt(output.value), 0n) === BigInt(tx.total_output));

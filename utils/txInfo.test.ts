import { isCompleteTxInfo } from './txInfo';

const row = (over: Record<string, unknown>) => ({ inputs: [{ tx_hash: 'a', tx_index: 0 }], outputs: [{ value: '5' }, { value: '7' }], total_output: '12', ...over }) as never;

describe('isCompleteTxInfo', () => {
    it.each([
        ['a whole row', {}, true],
        ['a failed script tx: collateral as inputs, no collateral return', { outputs: [], total_output: '0' }, true],
        ['a row without a stated total (second source, stream)', { total_output: undefined, outputs: [] }, true],
        ['no inputs', { inputs: [] }, false],
        ['inputs absent', { inputs: undefined }, false],
        ['outputs absent', { outputs: null }, false],
        ['every output lost', { outputs: [] }, false],
        ['one output lost', { outputs: [{ value: '5' }] }, false]
    ])('%s', (_label, over, complete) => {
        expect(isCompleteTxInfo(row(over))).toBe(complete);
    });
});

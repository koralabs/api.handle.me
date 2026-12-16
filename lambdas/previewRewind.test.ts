import { AssetNameLabel, HANDLE_POLICIES, UTxOWithTxInfo } from '@koralabs/kora-labs-common';
import { readPreviewRewind } from './previewRewind';
import { fetchKoios } from '../utils/helpers';

jest.mock('../utils/helpers');

const mockedFetch = jest.mocked(fetchKoios);
const blockHash = (digit: string) => digit.repeat(64);
const head = { hash: blockHash('1'), slot: 100, height: 10 };
const tip = { hash: blockHash('2'), slot: 110, height: 11 };
const blocks = [{ ...head, previous_block: blockHash('0') }, { ...tip, previous_block: head.hash }];

describe('Preview rewind historical absence', () => {
    beforeEach(() => {
        mockedFetch.mockReset();
        mockedFetch.mockImplementation(async (path) => {
            if (path === 'tip') return [{ hash: tip.hash, abs_slot: tip.slot, block_no: tip.height }] as never;
            if (path === 'asset_utxos') return [] as never;
            throw new Error(`unexpected endpoint ${path}`);
        });
    });

    it('accepts an empty affected set without inventing owners', async () => {
        const result = await readPreviewRewind(
            [], head as Parameters<typeof readPreviewRewind>[1], tip,
            blocks as Parameters<typeof readPreviewRewind>[3],
            {} as Parameters<typeof readPreviewRewind>[4], jest.fn(), jest.fn()
        );
        expect(result.outputs).toEqual([]);
        expect([...result.hasOwner]).toEqual([]);
        expect(mockedFetch.mock.calls.map(([path]) => path)).toEqual(['tip', 'tip']);
    });

    it('refuses an invalid canonical window before looking up assets', async () => {
        const broken = [blocks[0], { ...blocks[1], previous_block: blockHash('f') }];
        await expect(readPreviewRewind(
            [], head as Parameters<typeof readPreviewRewind>[1], tip,
            broken as Parameters<typeof readPreviewRewind>[3],
            {} as Parameters<typeof readPreviewRewind>[4], jest.fn(), jest.fn()
        )).rejects.toThrow('Unproved Preview rewind: incomplete canonical block window');
        expect(mockedFetch).not.toHaveBeenCalled();
    });

    it.each([
        ['different predecessor hash', { ...head, hash: blockHash('f') }, blocks],
        ['different predecessor slot', { ...head, slot: 99 }, blocks],
        ['unprovable first-block height', head, [{ ...blocks[0], height: Number.NaN }, blocks[1]]]
    ])('refuses %s before reading any assets', async (_label, predecessor, window) => {
        // Invariant: the rewind predecessor is an exact member of a well-formed canonical window.
        // Removing the membership or numeric validation permits these cases to query and return state.
        await expect(readPreviewRewind(
            [], predecessor as Parameters<typeof readPreviewRewind>[1], tip,
            window as Parameters<typeof readPreviewRewind>[3],
            {} as Parameters<typeof readPreviewRewind>[4], jest.fn(), jest.fn()
        )).rejects.toThrow('Unproved Preview rewind');
        expect(mockedFetch).not.toHaveBeenCalled();
    });

    it('cannot distinguish an older parent against an ancestry not supplied to rewind', async () => {
        // Invariant characterized: old parent hashes are not compared to a canonical ancestor outside the window.
        // The fictional ancestor below is test-only, not evidence that either modeled history is real or feasible.
        const policy = Object.keys(HANDLE_POLICIES.preview)[0];
        const assetName = AssetNameLabel.LBL_222 + Buffer.from('alice').toString('hex');
        const asset = { policy_id: policy, asset_name: assetName, quantity: '1' };
        const txHash = blockHash('a');
        const address = 'addr_test1synthetic';
        const canonicalAncestor = blockHash('3');
        const otherParent = blockHash('4');
        const full = { id: `${txHash}#0`, slot: 90, index: 0, handles: [[policy, [assetName]]], mint: [] } as unknown as UTxOWithTxInfo;
        const run = async (parentBlock: string, height = 9, convert = jest.fn().mockResolvedValue([full])) => {
            mockedFetch.mockClear();
            mockedFetch.mockImplementation(async (path, _method, body) => {
                if (path === 'tip') return [{ hash: tip.hash, abs_slot: tip.slot, block_no: tip.height }] as never;
                if (path === 'asset_utxos') {
                    const requested = JSON.parse(body as string)._asset_list as string[][];
                    return (requested.some(([p, a]) => p === policy && a === assetName)
                        ? [{ tx_hash: txHash, tx_index: 0, block_height: height, address, value: '1000000', is_spent: false, asset_list: [asset] }]
                        : []) as never;
                }
                throw new Error(`unexpected endpoint ${path}`);
            });
            const tx = { tx_hash: txHash, block_hash: parentBlock, block_height: height, absolute_slot: height === 9 ? 90 : head.slot,
                valid_contract: true, outputs: [{ tx_hash: txHash, tx_index: 0, payment_addr: { bech32: address }, value: '1000000', asset_list: [asset] }] };
            const readTxs = jest.fn().mockResolvedValue([tx]);
            const result = await readPreviewRewind([{ name: 'alice' }] as Parameters<typeof readPreviewRewind>[0],
                head as Parameters<typeof readPreviewRewind>[1], tip, blocks as Parameters<typeof readPreviewRewind>[3],
                {} as Parameters<typeof readPreviewRewind>[4], readTxs, convert);
            return { result, requests: mockedFetch.mock.calls.map(([path, method, body]) => [path, method, body]), readTxs, convert };
        };
        const matching = await run(canonicalAncestor);
        const conflicting = await run(otherParent);
        expect(canonicalAncestor).not.toBe(otherParent);
        expect(matching.result).toEqual(conflicting.result);
        expect(matching.result.outputs).toEqual([{ full, affected: full }]);
        expect([...matching.result.hasOwner]).toEqual([['alice', policy]]);
        expect(matching.requests).toEqual(conflicting.requests);
        expect(matching.requests[0][0]).toBe('tip');
        expect(matching.requests.at(-1)?.[0]).toBe('tip');
        expect(matching.requests.some(([path]) => path === 'asset_utxos')).toBe(true);
        expect(matching.convert).toHaveBeenCalledTimes(1);
        expect(conflicting.convert).toHaveBeenCalledTimes(1);
        expect(matching.readTxs).toHaveBeenCalledWith([txHash]);
        expect(conflicting.readTxs).toHaveBeenCalledWith([txHash]);
        // Negative control: moving the contradictory parent into the supplied window makes its hash check fail.
        const rejectedConvert = jest.fn().mockResolvedValue([full]);
        await expect(run(otherParent, head.height, rejectedConvert)).rejects.toThrow('output did not match an applied canonical parent');
        expect(rejectedConvert).not.toHaveBeenCalled();
    });

    it('refuses to infer predecessor absence from an empty current-tip response', async () => {
        // The handle may have existed at head and been burned in the next canonical block.
        // Removing the refusal would return an empty hasOwner map and erase that history.
        const readTxs = jest.fn();
        const convert = jest.fn();
        await expect(readPreviewRewind(
            [{ name: 'burned-later' }] as Parameters<typeof readPreviewRewind>[0],
            head as Parameters<typeof readPreviewRewind>[1], tip,
            blocks as Parameters<typeof readPreviewRewind>[3],
            {} as Parameters<typeof readPreviewRewind>[4], readTxs, convert
        )).rejects.toThrow('Unproved Preview rewind: current absence does not prove predecessor absence');
        expect(readTxs).not.toHaveBeenCalled();
        expect(convert).not.toHaveBeenCalled();
    });
});

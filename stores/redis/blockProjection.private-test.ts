import { HANDLE_POLICIES, IndexNames, LogCategory, Logger, NETWORK, UTxOFunctionName } from '@koralabs/kora-labs-common';
import { KoiosTxInfo } from '../../interfaces/provider.interface';
import { Internal as scannerInternal } from '../../lambdas/scanner.app';
import { HandlesRepository } from '../../repositories/handlesRepository';
import { deflateSync } from 'node:zlib';
import { isSet } from 'node:util/types';
import { registerSnapshotScannerOwner, unregisterSnapshotScannerOwner } from '../../utils/snapshotOwnership';
import { acknowledgeBlockPublication, BlockProjection, fenceBlockPublicationFinalization, readPendingBlockPublication, reconcileBlockPublication } from './blockProjection';
import { RedisHandlesStore } from './index';
import { getApiCacheKey, getApiMetricsKey, getApiMptRootHashKey, getApiScannerLeaseKey, getApiScannerPublicationKey, getApiSnapshotGenerationKey } from './keys';

// Run only in an owned, network-isolated container namespace, never against the default instance.
if (process.env.API_PRIVATE_BLOCK_TEST !== '1' || process.env.REDIS_HOST !== '127.0.0.1' || process.env.REDIS_PORT !== '6381' || process.env.REDIS_USE_TLS !== 'false') {
    throw new Error('block projection test requires an explicitly isolated private Valkey');
}

const start = { hash: 'a1'.repeat(32), slot: 100 };
const block = { hash: 'b2'.repeat(32), slot: 110, previousHash: start.hash };
const tip = { hash: 'c3'.repeat(32), slot: 120 };
const owner = 'owner-A';
const oldRoot = 'a'.repeat(64);

describe('private block staging and publication', () => {
    const live = new RedisHandlesStore();
    beforeAll(() => live.initialize());
    afterAll(() => live.destroy());
    beforeEach(() => {
        live.rollBackToGenesis();
        live.redisClientCall('del', [getApiCacheKey(`scanner:undo:${block.hash}`), getApiCacheKey('snapshot_loader:owner'), getApiSnapshotGenerationKey(), getApiScannerLeaseKey(), getApiScannerPublicationKey()]);
        live.redisClientCall('set', getApiScannerLeaseKey(), owner, { expiry: { type: 'PX', count: 60000 } });
        live.setMetrics({ currentBlockHash: start.hash, currentSlot: start.slot });
        live.setMptRootHash(oldRoot);
        live.setValueOnIndex(IndexNames.HANDLE, 'alice', 'old');
    });
    const stage = async () => {
        const draft = new BlockProjection(live, owner, start);
        expect(draft.getMptRootHash()).toBe(oldRoot);
        draft.pipeline(() => {
            draft.setValueOnIndex(IndexNames.HANDLE, 'alice', 'new');
            expect(draft.getValueFromIndex(IndexNames.HANDLE, 'alice')).toBe('new');
            draft.recordHandleBurn(block.slot, block.hash, 'bob');
        });
        const newRoot = await draft.computeRoot();
        return { draft, newRoot };
    };
    const visible = () => ({
        handle: live.getValueFromIndex(IndexNames.HANDLE, 'alice'), root: live.getMptRootHash(),
        metrics: live.redisClientCall('hgetall', getApiMetricsKey()), ledger: live.getScannedBlockHashesInRange(0, 1000),
        burns: live.listHandleBurns(0, 1000), undo: live.redisClientCall('hget', getApiCacheKey(`scanner:undo:${block.hash}`), 'header')
    });

    it('stages scanner mint and transfer in order, then publishes the real owner projection atomically', async () => {
        // Invariant: the scanner stages a minted Handle and its subsequent transfer before publishing the new owner and cursor.
        // Reversing the input chain is refused; eagerly writing draft effects would change the live pre-publication assertions.
        const firstAddress = 'addr_test1qzdzhdzf9ud8k2suzryvcdl78l3tfesnwp962vcuh99k8z834r3hjynmsy2cxpc04a6dkqxcsr29qfl7v9cmrd5mm89qfmc97q';
        const secondAddress = 'addr_test1qz8zyhdetz270qzfvkym38wx4wsqzx0m49urfu3wjkqsuchs8t4235v9t0x5grxm2hel388ypz0q3fng8k6am5hqzacq0fc746';
        const policy = Object.keys(HANDLE_POLICIES[NETWORK.toLowerCase() as keyof typeof HANDLE_POLICIES] as object)[0];
        const asset = { policy_id: policy, asset_name: '627261766f', quantity: '1', decimals: 0, fingerprint: '' };
        const makeTx = (hash: string, address: string, predecessor?: string): KoiosTxInfo => ({
            tx_hash: hash, block_hash: block.hash, block_height: 1, absolute_slot: block.slot,
            inputs: predecessor ? [{ tx_hash: predecessor, tx_index: 0 }] : [], reference_inputs: [],
            outputs: [{ tx_hash: hash, tx_index: 0, payment_addr: { bech32: address, cred: '' }, value: '1000000', datum_hash: null, stake_addr: null, inline_datum: null, reference_script: null, asset_list: [asset] }],
            assets_minted: predecessor ? [] : [asset], metadata: {}
        });
        const first = makeTx('first', firstAddress);
        const second = makeTx('second', secondAddress, 'first');
        const sample = live.redisClientCall('smembers', getApiCacheKey(IndexNames.HANDLE));
        expect(isSet(sample)).toBe(true);
        const reversed = new BlockProjection(live, owner, start);
        expect(() => scannerInternal.stageOrderedScannerBlockEffects({ id: block.hash, slot: block.slot }, [second, first], reversed)).toThrow('out of order');
        const fenced = new BlockProjection(live, owner, start);
        scannerInternal.stageOrderedScannerBlockEffects({ id: block.hash, slot: block.slot }, [first, second], fenced);
        await fenced.computeRoot();
        live.redisClientCall('set', getApiScannerLeaseKey(), 'successor', { expiry: { type: 'PX', count: 60000 } });
        expect(() => fenced.publish(block, tip)).toThrow('outcome is unknown');
        expect(live.getHashFromIndex(IndexNames.HANDLE, 'bravo')).toBeUndefined();
        expect(live.getMetrics()).toMatchObject({ currentBlockHash: start.hash, currentSlot: start.slot });
        expect(readPendingBlockPublication(live)).toBeNull();
        live.redisClientCall('set', getApiScannerLeaseKey(), owner, { expiry: { type: 'PX', count: 60000 } });
        const draft = new BlockProjection(live, owner, start);
        scannerInternal.stageOrderedScannerBlockEffects({ id: block.hash, slot: block.slot }, [first, second], draft);
        const staged = new HandlesRepository(draft);
        expect(staged.getUTxO('first#0')).toBeUndefined();
        expect(staged.getUTxO('second#0')).toMatchObject({ address: secondAddress });
        expect(draft.getHashFromIndex(IndexNames.HANDLE, 'bravo')).toMatchObject({ utxo: 'second#0', resolved_addresses: { ada: secondAddress } });
        expect(live.getHashFromIndex(IndexNames.HANDLE, 'bravo')).toBeUndefined();
        expect(live.getMetrics()).toMatchObject({ currentBlockHash: start.hash, currentSlot: start.slot });
        const root = await draft.computeRoot();
        const ticket = draft.publicationTicket(block);
        draft.publish(block, tip);
        expect(live.getHashFromIndex(IndexNames.HANDLE, 'bravo')).toMatchObject({ utxo: 'second#0', resolved_addresses: { ada: secondAddress } });
        expect(live.getHashFromIndex(IndexNames.UTXO, 'first#0')).toBeUndefined();
        expect(live.getHashFromIndex(IndexNames.UTXO, 'second#0')).toMatchObject({ address: secondAddress });
        expect(live.getMptRootHash()).toBe(root);
        expect(live.getMetrics()).toMatchObject({ currentBlockHash: block.hash, currentSlot: block.slot });
        expect(live.getScannedBlockHashesInRange(0, 1000)).toEqual(new Set([block.hash]));
        expect(live.redisClientCall('hget', getApiCacheKey(`scanner:undo:${block.hash}`), 'header')).toContain(block.hash);
        expect(readPendingBlockPublication(live)).toEqual(ticket);
        expect(acknowledgeBlockPublication(live, ticket, owner)).toBe('published');
        expect(readPendingBlockPublication(live)).toBeNull();
        draft.discard();
    });

    it('publishes projection, root, burn, ledger, cursor and undo together', async () => {
        // Invariant: readers see the old tuple until the complete new block is published.
        // Negative control: applying the stage to live keys eagerly changes the first assertion.
        const { draft, newRoot } = await stage();
        expect(visible()).toMatchObject({ handle: 'old', root: oldRoot, burns: [] });
        draft.publish(block, tip);
        expect(live.getValueFromIndex(IndexNames.HANDLE, 'alice')).toBe('new');
        expect(live.getMptRootHash()).toBe(newRoot);
        expect(live.getMetrics()).toMatchObject({ currentBlockHash: block.hash, currentSlot: block.slot });
        expect(live.getScannedBlockHashesInRange(0, 1000)).toEqual(new Set([block.hash]));
        expect(live.listHandleBurns(0, 1000)).toEqual([expect.objectContaining({ name: 'bob', hash: block.hash, slot: block.slot })]);
        expect(live.redisClientCall('hget', getApiCacheKey(`scanner:undo:${block.hash}`), 'header')).toContain(block.hash);
        draft.discard();
    });

    it('fences a delayed PREPARE before permitting scanner finalization', async () => {
        // Invariant: after the finalization fence, a publication carrying the old owner cannot reserve or change the live block.
        // Without the token swap, the delayed PREPARE and PUBLISH would commit and change the live tuple.
        const { draft } = await stage();
        const before = visible();
        expect(fenceBlockPublicationFinalization(live, owner, `${owner}:finalizing`)).toBe('fenced');
        expect(live.redisClientCall('get', getApiScannerLeaseKey())).toBe(`${owner}:finalizing`);
        expect(() => new BlockProjection(live, `${owner}:finalizing`, start)).toThrow('Invalid projection owner');
        expect(() => draft.publish(block, tip)).toThrow('outcome is unknown');
        expect(readPendingBlockPublication(live)).toBeNull();
        expect(visible()).toEqual(before);
    });

    it('does not change the lease when a publication is already pending', async () => {
        // Invariant: a prepared or committed ticket prevents finalization from fencing out reconciliation.
        // Ignoring the ticket would swap the owner and fail the lease assertion.
        const { draft } = await stage();
        const ticket = draft.publicationTicket(block);
        draft.publish(block, tip);
        expect(fenceBlockPublicationFinalization(live, owner, `${owner}:finalizing`)).toBe('pending');
        expect(live.redisClientCall('get', getApiScannerLeaseKey())).toBe(owner);
        expect(readPendingBlockPublication(live)).toEqual(ticket);
        expect(acknowledgeBlockPublication(live, ticket, owner)).toBe('published');
    });

    it('finalizes and acknowledges a staged scanner block through the real worker', async () => {
        // Invariant: finalization publishes the staged root and cursor and clears only its proven ticket under the lease.
        // Skipping acknowledgement leaves the ticket present, while skipping publication leaves the old visible tuple.
        const { draft, newRoot } = await stage();
        await scannerInternal.publishStagedScannerBlock(draft, live, owner, block, tip);
        expect(live.getValueFromIndex(IndexNames.HANDLE, 'alice')).toBe('new');
        expect(live.getMptRootHash()).toBe(newRoot);
        expect(live.getMetrics()).toMatchObject({ currentBlockHash: block.hash, currentSlot: block.slot });
        expect(readPendingBlockPublication(live)).toBeNull();
        expect(() => draft.getMptRootHash()).toThrow('Projection was discarded');
    });

    it('acknowledges a proven publication under the lease before publishing its successor', async () => {
        // Invariant: the next block can publish only after the exact committed ticket is acknowledged by the lease owner.
        // Negative controls: a different owner or ticket must leave the marker in place and prevent a successor.
        const { draft } = await stage();
        const ticket = draft.publicationTicket(block);
        draft.publish(block, tip);
        const prefix = `draft:${getApiCacheKey(ticket.id)}`;
        const observed = `${prefix}:observed`;
        const leftover = `${prefix}:key:${getApiMptRootHashKey()}`;
        live.redisClientCall('set', leftover, 'private-stage');
        expect(acknowledgeBlockPublication(live, ticket, 'not-owner')).toBe('unknown');
        expect(readPendingBlockPublication(live)).toEqual(ticket);
        expect(live.redisClientCall('get', leftover)).toBe('private-stage');
        expect(acknowledgeBlockPublication(live, { ...ticket, id: '00000000-0000-4000-8000-000000000000' }, owner)).toBe('unknown');
        expect(readPendingBlockPublication(live)).toEqual(ticket);
        expect(acknowledgeBlockPublication(live, ticket, owner)).toBe('published');
        expect(readPendingBlockPublication(live)).toBeNull();
        expect(live.redisClientCall('get', leftover)).toBeNull();
        expect(live.redisClientCall('hgetall', observed)).toEqual([]);
        const next = { hash: tip.hash, slot: tip.slot, previousHash: block.hash };
        const nextDraft = new BlockProjection(live, owner, { hash: block.hash, slot: block.slot });
        nextDraft.setValueOnIndex(IndexNames.HANDLE, 'alice', 'successor');
        await nextDraft.computeRoot();
        nextDraft.publish(next, { hash: 'd4'.repeat(32), slot: 130 });
        expect(live.getValueFromIndex(IndexNames.HANDLE, 'alice')).toBe('successor');
        expect(live.getMetrics()).toMatchObject({ currentBlockHash: next.hash, currentSlot: next.slot });
        expect(readPendingBlockPublication(live)).toEqual(nextDraft.publicationTicket(next));
    });

    it.each(['missing', 'wrong-type', 'incomplete'])('retains the marker when cleanup metadata is %s', async condition => {
        // Invariant: absent, malformed or incomplete cleanup metadata cannot acknowledge a committed block or lose its staging reference.
        // Accepting an incomplete registry as complete cleanup deletes the ticket and fails this test.
        const { draft } = await stage();
        const ticket = draft.publicationTicket(block);
        draft.publish(block, tip);
        const prefix = `draft:${getApiCacheKey(ticket.id)}`;
        const observed = `${prefix}:observed`;
        const leftover = `${prefix}:key:${getApiMptRootHashKey()}`;
        live.redisClientCall('set', leftover, 'private-stage');
        if (condition === 'incomplete') live.redisClientCall('hdel', observed, [getApiMptRootHashKey()]);
        else {
            live.redisClientCall('del', [observed]);
            if (condition === 'wrong-type') live.redisClientCall('set', observed, 'invalid');
        }
        expect(acknowledgeBlockPublication(live, ticket, owner)).toBe('unknown');
        expect(readPendingBlockPublication(live)).toEqual(ticket);
        expect(live.redisClientCall('get', leftover)).toBe('private-stage');
        expect(live.getMetrics()).toMatchObject({ currentBlockHash: block.hash, currentSlot: block.slot });
    });

    it('retains the marker when the durable cleanup list repeats a key', async () => {
        // Invariant: a corrupted cleanup list cannot omit a staged key by repeating another key.
        // Without uniqueness validation, matching counts and HEXISTS checks would acknowledge and orphan the omitted key.
        const { draft } = await stage();
        const ticket = draft.publicationTicket(block);
        draft.publish(block, tip);
        const journal = getApiCacheKey(`scanner:undo:${block.hash}`);
        const header = JSON.parse(String(live.redisClientCall('hget', journal, 'header')));
        expect(header.reads.length).toBeGreaterThan(1);
        const omitted = header.reads[1];
        const leftover = `draft:${getApiCacheKey(ticket.id)}:key:${omitted}`;
        live.redisClientCall('set', leftover, 'private-stage');
        header.reads[1] = header.reads[0];
        live.redisClientCall('hset', journal, { header: JSON.stringify(header) });
        expect(acknowledgeBlockPublication(live, ticket, owner)).toBe('unknown');
        expect(readPendingBlockPublication(live)).toEqual(ticket);
        expect(live.redisClientCall('get', leftover)).toBe('private-stage');
    });

    it('reconciles a lost reply from a new caller only when the exact publication is visible', async () => {
        // Invariant: a caller can recognize its committed block without replay after a reply is lost.
        // Negative controls: an absent journal, a different publication ID, or a changed epoch must not prove commit.
        const { draft } = await stage();
        const ticket = draft.publicationTicket(block);
        expect(reconcileBlockPublication(live, ticket)).toBe('unknown');
        const call = live.redisClientCall.bind(live);
        const transport = jest.spyOn(live, 'redisClientCall').mockImplementation((command: string, ...args: any[]) => {
            const result = call(command, ...args);
            if (command === 'customCommand' && args[0][1].includes('Scanner lease lost') && !args[0][1].includes('Publication already pending')) throw new Error('lost reply');
            return result;
        });
        try {
            expect(() => draft.publish(block, tip)).toThrow(/outcome is unknown/);
        } finally {
            transport.mockRestore();
        }
        expect(JSON.parse(String(live.redisClientCall('get', getApiScannerPublicationKey())))).toEqual(ticket);
        expect(reconcileBlockPublication(live, JSON.parse(JSON.stringify(ticket)))).toBe('published');
        expect(reconcileBlockPublication(live, { ...ticket, id: '00000000-0000-4000-8000-000000000000' })).toBe('unknown');
        live.redisClientCall('set', getApiSnapshotGenerationKey(), 'other-epoch');
        expect(reconcileBlockPublication(live, ticket)).toBe('unknown');
        live.redisClientCall('del', [getApiSnapshotGenerationKey()]);
        const prefix = `draft:${getApiCacheKey(ticket.id)}`;
        const leftover = `${prefix}:key:${getApiMptRootHashKey()}`;
        live.redisClientCall('set', leftover, 'private-stage');
        const acknowledgement = jest.spyOn(live, 'redisClientCall').mockImplementation((command: string, ...args: any[]) => {
            const result = call(command, ...args);
            if (command === 'customCommand' && args[0][1].includes('h.publicationId ~= p.id')) throw new Error('lost acknowledgement reply');
            return result;
        });
        try {
            expect(() => acknowledgeBlockPublication(live, ticket, owner)).toThrow('lost acknowledgement reply');
        } finally {
            acknowledgement.mockRestore();
        }
        expect(readPendingBlockPublication(live)).toBeNull();
        expect(live.redisClientCall('get', leftover)).toBeNull();
        expect(live.getMetrics()).toMatchObject({ currentBlockHash: block.hash, currentSlot: block.slot });
    });

    it('rejects an actual same-cursor snapshot import even when observed inputs are restored', async () => {
        // Invariant: a completed snapshot conflicts with an older stage even if cursor and root match again.
        // Negative control: removing the snapshot-generation check would publish the old draft.
        const { draft } = await stage();
        const snapshot = { slot: start.slot, hash: start.hash, utxoSchemaVersion: 1, utxos: [], mintingData: {},
            verification: { verifiedAgainstChain: true, snapshotMptRootHash: oldRoot, chainMptRootHash: oldRoot, network: 'preview' } };
        const fetch = jest.spyOn(global, 'fetch').mockResolvedValue({ status: 200, arrayBuffer: async () => deflateSync(JSON.stringify(snapshot)) } as any);
        registerSnapshotScannerOwner(owner);
        try {
            const handlers = { [UTxOFunctionName.ADD_UTXO]: () => {}, [UTxOFunctionName.UPDATE_HANDLE_INDEXES]: () => {} } as any;
            await expect(live.tryPopulateFromS3UTxOs(handlers)).resolves.toEqual({ id: start.hash, slot: start.slot });
            // Recreate identical observed input values so only the snapshot generation distinguishes the image.
            live.setMptRootHash(oldRoot);
            live.setValueOnIndex(IndexNames.HANDLE, 'alice', 'old');
            const before = visible();
            expect(() => draft.publish(block, tip)).toThrow(/outcome is unknown/i);
            expect(visible()).toEqual(before);
        } finally {
            unregisterSnapshotScannerOwner(owner);
            fetch.mockRestore();
            expect(() => draft.discard()).toThrow(/unresolved block publication/i);
        }
    });

    it.each(['lease', 'cursor', 'snapshot-active', 'snapshot-generation', 'projection-input'])('preserves the complete visible tuple on %s conflict', async conflict => {
        // Invariant: conflicting ownership, cursor, snapshot or projection input refuses publication.
        // Negative control: removing the corresponding server-side check changes root/index/cursor here.
        const { draft } = await stage();
        if (conflict === 'lease') live.redisClientCall('set', getApiScannerLeaseKey(), 'successor', { expiry: { type: 'PX', count: 60000 } });
        if (conflict === 'cursor') live.setMetrics({ currentSlot: 101 });
        if (conflict === 'snapshot-active') live.redisClientCall('set', getApiCacheKey('snapshot_loader:owner'), 'snapshot');
        if (conflict === 'snapshot-generation') live.redisClientCall('set', getApiSnapshotGenerationKey(), 'new-generation');
        if (conflict === 'projection-input') live.setValueOnIndex(IndexNames.HANDLE, 'alice', 'concurrent');
        const before = visible();
        const log = jest.spyOn(Logger, 'log').mockImplementation(() => undefined);
        try {
            expect(() => draft.publish(block, tip)).toThrow(/outcome is unknown/i);
            expect(visible()).toEqual(before);
            expect(log).toHaveBeenCalledWith(expect.objectContaining({ category: LogCategory.WARN, event: 'scannerProjection.publicationConflict' }));
            expect(log).not.toHaveBeenCalledWith(expect.objectContaining({ category: LogCategory.ERROR }));
            expect(JSON.stringify(log.mock.calls)).not.toContain('EVAL');
            expect(() => draft.discard()).toThrow(/unresolved block publication/i);
        } finally {
            log.mockRestore();
        }
    });

    it('reports unexpected Valkey Lua failures without logging the command payload', () => {
        // Invariant: an unexpected server error is an ERROR but cannot expose script arguments.
        // Returning the raw worker payload leaks the marker into both the log and the thrown message.
        const log = jest.spyOn(Logger, 'log').mockImplementation(() => undefined);
        const marker = 'private-lua-payload-marker';
        try {
            expect(() => live.redisClientCall('customCommand', ['EVAL', `return redis.error_reply('${marker}')`, '0']))
                .toThrow('Valkey customCommand failed');
            expect(log).toHaveBeenCalledWith(expect.objectContaining({ category: LogCategory.ERROR, event: 'redisClientCall.errorFromPostMessage' }));
            expect(JSON.stringify(log.mock.calls)).not.toContain(marker);
        } finally {
            log.mockRestore();
        }
    });
});

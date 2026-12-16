import { AssetNameLabel, HANDLE_POLICIES, IndexNames, Logger, LogCategory, NETWORK, UTxOWithTxInfo } from '@koralabs/kora-labs-common';
import { runInNewContext } from 'node:vm';
import { KoiosTxInfo } from '../../interfaces/provider.interface';
import { Internal as scannerInternal } from '../../lambdas/scanner.app';
import { admitObservedProviderRange, CompleteProviderBlock, ProviderRangeHeader } from '../../lambdas/scannerBlockState';
import { HandlesRepository } from '../../repositories/handlesRepository';
import { buildHandleSetMptRootHash, GHOST_HANDLES } from '../../utils/snapshotVerification';
import { acknowledgeBlockPublication, BlockProjection, readPendingBlockPublication, reconcileBlockPublication } from './blockProjection';
import { RedisHandlesStore } from './index';
import { getApiIndexKey, getApiIndexRootKey, getApiMetricsKey, getApiScannerPublicationKey, getApiSnapshotGenerationKey } from './keys';

class UnavailableTransport extends RedisHandlesStore {
    public commands: string[] = [];
    public redisClientCall(command: string): any {
        if (command === 'get') return null;
        this.commands.push(command);
        throw new Error('Transport must not be reached');
    }
}

// Fake only the Valkey transport boundary; projection methods and MPT construction are real.
class MemoryTransport extends RedisHandlesStore {
    public publication: any;
    public journalHeader: any;
    public preparedTicket: any;
    public failPreparation = false;
    public failPublication = false;
    public publicationCount = 0;
    private data = new Map<string, any>();
    public seed(key: string, value: string) { this.data.set(key, value); }
    public keys() { return [...this.data.keys()]; }
    private touched = new Set<string>();
    public redisClientCall(command: string, ...args: any[]): any {
        if (command === 'customCommand') {
            const request = args[0] as string[];
            if (request[1].includes('Publication already pending')) {
                this.preparedTicket = JSON.parse(request[request.length - 1]);
                this.data.set(getApiScannerPublicationKey(), request[request.length - 1]);
                if (this.failPreparation) throw new Error('lost ticket response');
                return 1;
            }
            if (request[1].includes('Scanner lease lost')) {
                this.publicationCount++;
                if (this.failPublication) throw new Error('connection lost');
                const argument = 3 + Number(request[2]);
                this.publication = JSON.parse(request[argument]);
                this.journalHeader = JSON.parse(request[argument + 1]);
                return 1;
            }
            if (request[1].includes('h.publicationId ~= p.id')) return 0;
            const [, , , live, draft] = request;
            if (!this.touched.has(live)) {
                this.touched.add(live);
                const value = this.data.get(live);
                if (value instanceof Set) this.data.set(draft, new Set(value));
                else if (value instanceof Map) this.data.set(draft, new Map(value));
                else if (value && typeof value === 'object') this.data.set(draft, { ...value });
                else if (value !== undefined) this.data.set(draft, value);
            }
            return 1;
        }
        const [key, value] = args;
        if (command === 'get') return this.data.get(key) ?? null;
        if (command === 'set') { this.data.set(key, value); return 'OK'; }
        if (command === 'sadd') {
            const set = this.data.get(key) ?? new Set<string>();
            for (const item of value) set.add(item);
            this.data.set(key, set);
            return value.length;
        }
        if (command === 'smembers') return this.data.get(key) ?? new Set();
        if (command === 'scard') return this.data.get(key)?.size ?? 0;
        if (command === 'srem') {
            let count = 0;
            for (const item of value) if (this.data.get(key)?.delete(item)) count++;
            return count;
        }
        if (command === 'hget') return this.data.get(key)?.[value] ?? null;
        if (command === 'hdel') {
            let count = 0;
            const hash = this.data.get(key);
            for (const field of Array.isArray(value) ? value : [value]) if (hash && field in hash) { delete hash[field]; count++; }
            return count;
        }
        if (command === 'zadd') {
            const values = this.data.get(key) ?? new Map();
            for (const entry of value) values.set(entry.element, entry.score);
            this.data.set(key, values);
            return value.length;
        }
        if (command === 'zrem') return this.data.get(key)?.delete(value) ? 1 : 0;
        if (command === 'zrange' && value.type === 'byScore') {
            return [...(this.data.get(key) ?? new Map()).entries()]
                .filter(([, score]) => Number(score) >= value.start.value && Number(score) <= value.end.value)
                .map(([element]) => element);
        }
        if (command === 'del') {
            let count = 0;
            for (const item of key) if (this.data.delete(item)) count++;
            return count;
        }
        if (command === 'hset') { this.data.set(key, { ...this.data.get(key), ...value }); return Object.keys(value).length; }
        if (command === 'hgetall') return Object.entries(this.data.get(key) ?? {}).map(([field, v]) => ({ field, value: v }));
        throw new Error(`Unexpected transport command ${command}`);
    }
}

const start = { hash: 'a1'.repeat(32), slot: 100 };

describe('block projection boundaries', () => {
    it('refuses an unconfirmed snapshot-generation read instead of treating it as an absent generation', () => {
        // Invariant: staging starts only from a confirmed snapshot generation, including confirmed absence.
        // Coalescing undefined to an empty generation would construct a projection after a lost reply.
        const unavailable = new MemoryTransport();
        jest.spyOn(unavailable, 'redisClientCall').mockImplementation(() => undefined);
        expect(() => new BlockProjection(unavailable, 'owner', start)).toThrow('Snapshot generation read was not confirmed');
        expect(() => new BlockProjection(new MemoryTransport(), 'owner', start)).not.toThrow();
    });

    it('distinguishes a confirmed missing value from an unconfirmed draft read', () => {
        // Invariant: null is a valid absent value, while a missing worker reply cannot authorize root computation.
        // Coalescing undefined to null permits the poisoned projection to continue.
        const live = new MemoryTransport();
        const projection = new BlockProjection(live, 'owner', start);
        expect(projection.getMptRootHash()).toBeUndefined();
        const call = live.redisClientCall.bind(live);
        jest.spyOn(live, 'redisClientCall').mockImplementation((command: string, ...args: any[]) => command === 'get' ? undefined : call(command, ...args));
        expect(() => projection.getMptRootHash()).toThrow('Projection get reply was not confirmed');
        expect(() => projection.getMptRootHash()).toThrow('Projection was discarded');
        expect(() => projection.discard()).not.toThrow();
    });

    it('accepts set and byte-array replies from another JavaScript realm but rejects a forged collection', () => {
        // Invariant: real worker replies remain valid after crossing into a different JS realm.
        // Using instanceof rejects the cross-realm Set and byte array returned by this negative control.
        const live = new MemoryTransport();
        const projection = new BlockProjection(live, 'owner', start);
        const call = live.redisClientCall.bind(live);
        const foreignSet = runInNewContext('new Set(["alice"])');
        const foreignBytes = runInNewContext('new Uint8Array([97])');
        jest.spyOn(live, 'redisClientCall').mockImplementation((command: string, ...args: any[]) => {
            if (command === 'smembers') return foreignSet;
            if (command === 'get') return foreignBytes;
            return call(command, ...args);
        });
        expect(Array.from(projection.redisClientCall('smembers', getApiIndexRootKey(IndexNames.HANDLE)))).toEqual(['alice']);
        expect(Array.from(projection.redisClientCall('get', getApiIndexKey(IndexNames.HANDLE, 'alice')))).toEqual([97]);
        const bad = new MemoryTransport();
        const rejected = new BlockProjection(bad, 'owner', start);
        const badCall = bad.redisClientCall.bind(bad);
        jest.spyOn(bad, 'redisClientCall').mockImplementation((command: string, ...args: any[]) => command === 'smembers' ? { [Symbol.toStringTag]: 'Set' } : badCall(command, ...args));
        expect(() => rejected.redisClientCall('smembers', getApiIndexRootKey(IndexNames.HANDLE))).toThrow('reply was not confirmed');
    });

    it('rejects unsupported commands and mixed authorized/unauthorized keys before touching storage', () => {
        // Invariant: a speculative block cannot stage metrics or execute unrecognized commands.
        // Negative control: skipping key or command validation reaches the transport and fails these assertions.
        const live = new UnavailableTransport();
        const projection = new BlockProjection(live, 'owner', start);
        expect(() => projection.redisClientCall('set', getApiMetricsKey(), 'bad')).toThrow('Unsupported projection key');
        expect(() => projection.redisClientCall('del', [getApiIndexKey(IndexNames.HANDLE, 'alice'), getApiMetricsKey()])).toThrow('Unsupported projection key');
        expect(() => projection.redisClientCall('flushdb')).toThrow('Unsupported projection command');
        expect(live.commands).toEqual([]);
    });

    it('lets the real repository read a staged chained UTxO before replacing it without changing live state', () => {
        // Invariant: transaction B reads A's staged output, spends it, and leaves only B's output in the draft.
        // Negative control: applying B before A makes the first repository read return no A output.
        const live = new MemoryTransport();
        const projection = new BlockProjection(live, 'owner', start);
        const repository = new HandlesRepository(projection);
        const first = { id: 'first#0', tx_id: 'first', index: 0, slot: 110, address: 'owner-A', handles: [], mint: [], metadata: {} } as unknown as UTxOWithTxInfo;
        const second = { ...first, id: 'second#0', tx_id: 'second', address: 'owner-B' };
        projection.pipeline(() => repository.addUTxO(first));
        expect(repository.getUTxO('first#0')).toMatchObject({ address: 'owner-A', id: 'first#0' });
        expect(live.redisClientCall('hgetall', getApiIndexKey(IndexNames.UTXO, 'first#0'))).toEqual([]);
        projection.pipeline(() => { repository.removeUTxO('first#0'); repository.addUTxO(second); });
        expect(repository.getUTxO('first#0')).toBeUndefined();
        expect(repository.getUTxO('second#0')).toMatchObject({ address: 'owner-B', id: 'second#0' });
        expect(live.redisClientCall('hgetall', getApiIndexKey(IndexNames.UTXO, 'second#0'))).toEqual([]);
    });

    it.each(['valid', 'failed-collateral', 'missing-validity', 'target-changed', 'start-changed', 'wrong-output-identity', 'duplicate-output-index'])
    ('admits before private scanner staging for %s', async scenario => {
        // Invariant: only an entirely admitted provider range reaches private scanner staging;
        // failed/missing validity or a changed endpoint cannot expose effects or move the live cursor.
        // Removing either endpoint or validity check lets its negative case stage an output.
        const live = new MemoryTransport();
        live.redisClientCall('hset', getApiMetricsKey(), { currentBlockHash: start.hash, currentSlot: `${start.slot}` });
        const existingKey = getApiIndexKey(IndexNames.HANDLE, 'bob');
        live.redisClientCall('hset', existingKey, { name: 'bob', utxo: `${'44'.repeat(32)}#0`, holder: 'existing-owner' });
        const existingHandle = live.redisClientCall('hgetall', existingKey);
        const block = { hash: 'b2'.repeat(32), previousHash: start.hash, slot: 110, height: 2, transactionCount: 2 };
        const address = 'addr_test1qzdzhdzf9ud8k2suzryvcdl78l3tfesnwp962vcuh99k8z834r3hjynmsy2cxpc04a6dkqxcsr29qfl7v9cmrd5mm89qfmc97q';
        const policy = Object.keys(HANDLE_POLICIES[NETWORK.toLowerCase() as keyof typeof HANDLE_POLICIES] as object)[0];
        const firstId = '11'.repeat(32); const secondId = '22'.repeat(32);
        const makeTx = (hash: string, index: number, predecessor?: string): KoiosTxInfo => ({
            tx_hash: hash, block_hash: block.hash, block_height: block.height, absolute_slot: block.slot,
            tx_block_index: index, valid_contract: true,
            inputs: predecessor ? [{ tx_hash: predecessor, tx_index: 0 }] : [], reference_inputs: [],
            outputs: [{ tx_hash: hash, tx_index: 0, payment_addr: { bech32: address, cred: '' }, value: '1000000', datum_hash: null,
                stake_addr: null, inline_datum: null, reference_script: null,
                asset_list: [{ policy_id: policy, asset_name: '616c696365', quantity: '1', decimals: 0, fingerprint: '' }] }],
            assets_minted: predecessor ? [] : [{ policy_id: policy, asset_name: '616c696365', quantity: '1', decimals: 0, fingerprint: '' }], metadata: {}
        });
        const first = makeTx(firstId, 0); const second = makeTx(secondId, 1, firstId);
        if (scenario === 'failed-collateral') {
            second.valid_contract = false;
            // Koios can expose collateral consumption and return for a failed transaction.
            // The prototype must hold rather than interpreting these as normal effects.
            second.inputs = [{ tx_hash: '33'.repeat(32), tx_index: 1 }];
        }
        if (scenario === 'missing-validity') delete second.valid_contract;
        if (scenario === 'wrong-output-identity') second.outputs[0].tx_hash = firstId;
        if (scenario === 'duplicate-output-index') second.outputs.push({ ...second.outputs[0] });
        const headers: ProviderRangeHeader[] = [block];
        const listing: CompleteProviderBlock[] = [{ ...block, hashes: [firstId, secondId], transactions: [second, first] }];
        let observations = 0, startObservations = 0;
        let projection: BlockProjection | undefined;
        const apply = async () => {
            const admitted = await admitObservedProviderRange(start, headers, async height => height === 1 ? {
                ...start, height: 1, hash: scenario === 'start-changed' && ++startObservations === 2 ? 'd4'.repeat(32) : start.hash
            } : ({
                hash: scenario === 'target-changed' && ++observations === 2 ? 'c3'.repeat(32) : block.hash,
                slot: block.slot, height: block.height
            }), async () => listing);
            projection = new BlockProjection(live, 'owner', start);
            scannerInternal.stageOrderedScannerBlockEffects({ id: admitted[0].hash, slot: admitted[0].slot }, admitted[0].transactions, projection);
        };
        if (scenario === 'valid') {
            await apply();
            expect(projection!.getHashFromIndex(IndexNames.HANDLE, 'alice')).toMatchObject({ name: 'alice', utxo: `${secondId}#0` });
        } else {
            const error = scenario === 'target-changed' ? 'Provider range target is not proven'
                : scenario === 'start-changed' ? 'Provider range start is not proven'
                : ['wrong-output-identity', 'duplicate-output-index'].includes(scenario) ? 'Contradictory provider transaction output identity'
                : 'Unproved provider transaction validity or collateral effects';
            await expect(apply()).rejects.toThrow(error);
            expect(projection).toBeUndefined();
            expect(live.keys().filter(key => key.startsWith('draft:'))).toEqual([]);
        }
        expect(live.redisClientCall('hget', getApiMetricsKey(), 'currentBlockHash')).toBe(start.hash);
        expect(live.redisClientCall('hget', getApiMetricsKey(), 'currentSlot')).toBe(`${start.slot}`);
        expect(live.redisClientCall('hgetall', getApiIndexKey(IndexNames.HANDLE, 'alice'))).toEqual([]);
        expect(live.redisClientCall('hgetall', existingKey)).toEqual(existingHandle);
    });

    it('stages a real scanner transaction chain through the real repository without changing live UTxOs', () => {
        // Invariant: the scanner stages the second transaction after its same-block predecessor and retains its output.
        // Reversing the chain must be refused before staging; routing writes live breaks the isolation assertions.
        const live = new MemoryTransport();
        const projection = new BlockProjection(live, 'owner', start);
        const repo = new HandlesRepository(projection);
        const address = 'addr_test1qzdzhdzf9ud8k2suzryvcdl78l3tfesnwp962vcuh99k8z834r3hjynmsy2cxpc04a6dkqxcsr29qfl7v9cmrd5mm89qfmc97q';
        const policy = Object.keys(HANDLE_POLICIES[NETWORK.toLowerCase() as keyof typeof HANDLE_POLICIES] as object)[0];
        const block = { id: 'b2'.repeat(32), slot: 110 };
        const makeTx = (hash: string, predecessor?: string): KoiosTxInfo => ({
            tx_hash: hash, block_hash: block.id, block_height: 1, absolute_slot: block.slot,
            inputs: predecessor ? [{ tx_hash: predecessor, tx_index: 0 }] : [], reference_inputs: [],
            outputs: [{ tx_hash: hash, tx_index: 0, payment_addr: { bech32: address, cred: '' }, value: '1000000', datum_hash: null, stake_addr: null, inline_datum: null, reference_script: null,
                asset_list: [{ policy_id: policy, asset_name: '616c696365', quantity: '1', decimals: 0, fingerprint: '' }] }],
            assets_minted: predecessor ? [] : [{ policy_id: policy, asset_name: '616c696365', quantity: '1', decimals: 0, fingerprint: '' }], metadata: {}
        });
        const first = makeTx('first');
        const second = makeTx('second', 'first');
        const externalHash = 'ab'.repeat(32);
        const externalInput = { tx_hash: externalHash, tx_index: 0 };
        const successfulFirst = { ...first, valid_contract: true, inputs: [externalInput] };
        const successfulSecond = { ...second, valid_contract: true, inputs: [{ tx_hash: externalHash, tx_index: 1 }] };
        const distinct = new BlockProjection(new MemoryTransport(), 'owner', start);
        scannerInternal.stageOrderedScannerBlockEffects(block, [successfulFirst, successfulSecond], distinct);
        expect(new HandlesRepository(distinct).getUTxO('second#0')).toMatchObject({ id: 'second#0' });
        for (const transactions of [
            [{ ...successfulFirst, inputs: [externalInput, externalInput] }],
            [successfulFirst, { ...successfulSecond, inputs: [externalInput] }]
        ]) {
            const duplicateLive = new MemoryTransport();
            const duplicateProjection = new BlockProjection(duplicateLive, 'owner', start);
            const duplicateCalls = jest.spyOn(duplicateLive, 'redisClientCall');
            expect(() => scannerInternal.stageOrderedScannerBlockEffects(block, transactions, duplicateProjection)).toThrow('duplicate successful input');
            expect(duplicateCalls.mock.calls.filter(([command]) => command === 'customCommand')).toEqual([]);
            expect(duplicateLive.keys().filter(key => key.startsWith('draft:'))).toEqual([]);
            expect(() => duplicateProjection.getHashFromIndex(IndexNames.HANDLE, 'alice')).toThrow('Projection was discarded');
            expect(duplicateLive.redisClientCall('hgetall', getApiIndexKey(IndexNames.HANDLE, 'alice'))).toEqual([]);
        }
        const badLive = new MemoryTransport();
        const badProjection = new BlockProjection(badLive, 'owner', start);
        const badCalls = jest.spyOn(badLive, 'redisClientCall');
        expect(() => scannerInternal.stageOrderedScannerBlockEffects(block,
            [first, { ...second, inputs: [{ tx_hash: 'first', tx_index: 1 }] }], badProjection)).toThrow('referenced output');
        expect(badCalls.mock.calls.filter(([command]) => command === 'customCommand')).toEqual([]);
        expect(() => badProjection.getHashFromIndex(IndexNames.HANDLE, 'alice')).toThrow('Projection was discarded');
        expect(badLive.keys().filter(key => key.startsWith('draft:'))).toEqual([]);
        const malformed = new BlockProjection(new MemoryTransport(), 'owner', start);
        expect(() => scannerInternal.stageOrderedScannerBlockEffects(block,
            [{ ...first, outputs: undefined as any }, second], malformed)).toThrow('producer outputs');
        const wrongIdentity = new BlockProjection(new MemoryTransport(), 'owner', start);
        expect(() => scannerInternal.stageOrderedScannerBlockEffects(block,
            [{ ...first, outputs: [{ ...first.outputs[0], tx_hash: 'foreign' }] }, second], wrongIdentity)).toThrow('producer outputs');
        const externalProjection = new BlockProjection(new MemoryTransport(), 'owner', start);
        scannerInternal.stageOrderedScannerBlockEffects(block,
            [first, { ...second, inputs: [{ tx_hash: 'external', tx_index: 9 }] }], externalProjection);
        expect(new HandlesRepository(externalProjection).getUTxO('second#0')).toMatchObject({ id: 'second#0' });
        const reversed = new BlockProjection(new MemoryTransport(), 'owner', start);
        expect(() => scannerInternal.stageOrderedScannerBlockEffects(block, [second, first], reversed)).toThrow('out of order');
        expect(() => reversed.getHashFromIndex(IndexNames.HANDLE, 'alice')).toThrow('Projection was discarded');
        const cleanupLive = new MemoryTransport();
        const cleanupProjection = new BlockProjection(cleanupLive, 'owner', start);
        const cleanupCall = cleanupLive.redisClientCall.bind(cleanupLive);
        let lostCleanupReply = true;
        jest.spyOn(cleanupLive, 'redisClientCall').mockImplementation((command: string, ...args: any[]) => {
            if (command === 'del' && lostCleanupReply) { lostCleanupReply = false; cleanupCall(command, ...args); return undefined; }
            return cleanupCall(command, ...args);
        });
        expect(() => scannerInternal.stageOrderedScannerBlockEffects(block, [second, first], cleanupProjection))
            .toThrow('draft cleanup was not confirmed');
        expect(() => cleanupProjection.getHashFromIndex(IndexNames.HANDLE, 'alice')).toThrow('Projection was discarded');
        expect(() => cleanupProjection.discard()).not.toThrow();
        expect(cleanupLive.keys().filter(key => key.startsWith('draft:'))).toEqual([]);
        scannerInternal.stageOrderedScannerBlockEffects(block, [first, second], projection);
        expect(repo.getUTxO('first#0')).toBeUndefined();
        expect(repo.getUTxO('second#0')).toMatchObject({ id: 'second#0', address });
        expect(projection.getHashFromIndex(IndexNames.HANDLE, 'alice')).toMatchObject({ name: 'alice', utxo: 'second#0' });
        expect(live.redisClientCall('hgetall', getApiIndexKey(IndexNames.HANDLE, 'alice'))).toEqual([]);
        expect(live.redisClientCall('hgetall', getApiIndexKey(IndexNames.UTXO, 'first#0'))).toEqual([]);
        expect(live.redisClientCall('hgetall', getApiIndexKey(IndexNames.UTXO, 'second#0'))).toEqual([]);

        // A mint, move, then burn in one block must not leave the intermediate Handle or UTxOs.
        // Removing the burn transaction is the negative control: the moved Handle survives above.
        const burnLive = new MemoryTransport();
        const burnProjection = new BlockProjection(burnLive, 'owner', start);
        const burnRepo = new HandlesRepository(burnProjection);
        const burn = { ...second, tx_hash: 'third', inputs: [{ tx_hash: 'second', tx_index: 0 }], outputs: [],
            assets_minted: [{ ...first.assets_minted[0], quantity: '-1' }] };
        const outOfOrder = new BlockProjection(new MemoryTransport(), 'owner', start);
        expect(() => scannerInternal.stageOrderedScannerBlockEffects(block, [first, burn, second], outOfOrder)).toThrow('out of order');
        expect(() => outOfOrder.getHashFromIndex(IndexNames.HANDLE, 'alice')).toThrow('Projection was discarded');
        scannerInternal.stageOrderedScannerBlockEffects(block, [first, second, burn], burnProjection);
        expect(burnRepo.getUTxO('first#0')).toBeUndefined();
        expect(burnRepo.getUTxO('second#0')).toBeUndefined();
        expect(burnProjection.getHashFromIndex(IndexNames.HANDLE, 'alice')).toBeUndefined();
        expect(projection.getValuesFromIndexedSet(IndexNames.ADDRESS, address)).toEqual(new Set(['alice']));
        expect(burnProjection.getValuesFromIndexedSet(IndexNames.ADDRESS, address)).toEqual(new Set());
        expect(burnRepo.getHandleMintingData('alice')).toEqual(repo.getHandleMintingData('alice'));
        expect([...burnRepo.getHandleMintingData('alice')].map(value => JSON.parse(value))).toEqual([
            { created_slot: 110, metadata: {}, txHash: 'first' }
        ]);
        if (NETWORK.toLowerCase() === 'preview') {
            expect(burnProjection.listHandleBurns(110, 110)).toEqual([
                expect.objectContaining({ slot: 110, hash: block.id, name: 'alice' })
            ]);
            expect(burnLive.listHandleBurns(110, 110)).toEqual([]);
        }
        expect(burnLive.redisClientCall('hgetall', getApiIndexKey(IndexNames.HANDLE, 'alice'))).toEqual([]);
        expect(burnLive.redisClientCall('hgetall', getApiIndexKey(IndexNames.UTXO, 'first#0'))).toEqual([]);
        expect(burnLive.redisClientCall('hgetall', getApiIndexKey(IndexNames.UTXO, 'second#0'))).toEqual([]);

        // A registry-only label burn must clear the label without removing its owner token.
        const labelLive = new MemoryTransport();
        const labelProjection = new BlockProjection(labelLive, 'owner', start);
        const label = `${AssetNameLabel.LBL_002}616c696365`;
        const labelAsset = { ...first.outputs[0].asset_list[0], asset_name: label };
        const labelMint = { ...first, tx_hash: 'label-mint', inputs: [],
            outputs: [{ ...first.outputs[0], tx_hash: 'label-mint', asset_list: [labelAsset] }],
            assets_minted: [{ ...first.assets_minted[0], asset_name: label }] };
        const labelBurn = { ...labelMint, tx_hash: 'label-burn', inputs: [{ tx_hash: 'label-mint', tx_index: 0 }], outputs: [],
            assets_minted: [{ ...labelMint.assets_minted[0], quantity: '-1' }] };
        scannerInternal.stageOrderedScannerBlockEffects(block, [first, labelMint], labelProjection);
        expect(labelProjection.getHashFromIndex(IndexNames.HANDLE, 'alice')).toMatchObject({ name: 'alice', utxo: 'first#0', registry_labels: AssetNameLabel.LBL_002 });
        expect(labelProjection.getAllHandleRegistryLabels().alice).toBe(AssetNameLabel.LBL_002);
        scannerInternal.stageOrderedScannerBlockEffects(block, [labelBurn], labelProjection);
        expect(labelProjection.getHashFromIndex(IndexNames.HANDLE, 'alice')).toMatchObject({ name: 'alice', utxo: 'first#0', registry_labels: '' });
        expect(labelProjection.getAllHandleRegistryLabels().alice).toBeUndefined();
        expect(labelLive.getAllHandleRegistryLabels().alice).toBeUndefined();
        const wholeLabelProjection = new BlockProjection(new MemoryTransport(), 'owner', start);
        scannerInternal.stageOrderedScannerBlockEffects(block, [first, labelMint, labelBurn], wholeLabelProjection);
        expect(wholeLabelProjection.getHashFromIndex(IndexNames.HANDLE, 'alice')).toMatchObject({ name: 'alice', utxo: 'first#0', registry_labels: '' });
        expect(wholeLabelProjection.getAllHandleRegistryLabels().alice).toBeUndefined();

        const failingLive = new MemoryTransport();
        const failingProjection = new BlockProjection(failingLive, 'owner', start);
        const call = failingLive.redisClientCall.bind(failingLive);
        let lostDraftKey = '';
        let deletedKeys: string[] = [];
        jest.spyOn(failingLive, 'redisClientCall').mockImplementation((command: string, ...args: any[]) => {
            const result = call(command, ...args);
            if (command === 'del') deletedKeys = args[0];
            if (command === 'customCommand' && args[0][3] === getApiIndexKey(IndexNames.UTXO, 'second#0')) {
                lostDraftKey = args[0][4];
                throw new Error('successor staging reply lost');
            }
            return result;
        });
        expect(() => scannerInternal.stageOrderedScannerBlockEffects(block, [first, second], failingProjection)).toThrow('draft cleanup was not confirmed');
        expect(deletedKeys).toContain(lostDraftKey);
        expect(() => failingProjection.discard()).toThrow('cleanup was not confirmed');
        expect(() => failingProjection.getHashFromIndex(IndexNames.HANDLE, 'alice')).toThrow('Projection was discarded');
        expect(() => failingProjection.publicationTicket({ hash: block.id, slot: block.slot, previousHash: start.hash })).toThrow('Projection was discarded');
        expect(failingLive.keys().filter(key => key.startsWith('draft:'))).toEqual([]);
        expect(failingLive.redisClientCall('hgetall', getApiIndexKey(IndexNames.HANDLE, 'alice'))).toEqual([]);
        expect(failingLive.redisClientCall('hgetall', getApiIndexKey(IndexNames.UTXO, 'first#0'))).toEqual([]);
        expect(failingLive.redisClientCall('hgetall', getApiIndexKey(IndexNames.UTXO, 'second#0'))).toEqual([]);

        const invalidLive = new MemoryTransport();
        const invalidProjection = new BlockProjection(invalidLive, 'owner', start);
        const invalidSecond = { ...second, assets_minted: [{ ...first.assets_minted[0], quantity: 'invalid' }] };
        expect(() => scannerInternal.stageOrderedScannerBlockEffects(block, [first, invalidSecond], invalidProjection)).toThrow();
        expect(invalidLive.keys().filter(key => key.startsWith('draft:'))).toEqual([]);
        expect(() => invalidProjection.getHashFromIndex(IndexNames.HANDLE, 'alice')).toThrow('Projection was discarded');

        // A lost draft-write reply can leave a command in flight even after cleanup's DEL.
        const delayedLive = new MemoryTransport();
        const delayedProjection = new BlockProjection(delayedLive, 'owner', start);
        const delayedCall = delayedLive.redisClientCall.bind(delayedLive);
        let delayedWrite: any[] | undefined;
        jest.spyOn(delayedLive, 'redisClientCall').mockImplementation((command: string, ...args: any[]) => {
            if (command === 'hset' && !delayedWrite) { delayedWrite = args; return undefined; }
            return delayedCall(command, ...args);
        });
        expect(() => scannerInternal.stageOrderedScannerBlockEffects(block, [first, second], delayedProjection)).toThrow('draft cleanup was not confirmed');
        expect(delayedWrite?.[0]).toMatch(/^draft:/);
        delayedCall('hset', ...delayedWrite!); // Simulate the delayed server-side write arriving after DEL.
        expect(delayedLive.keys()).toContain(delayedWrite![0]);
        expect(() => delayedProjection.discard()).toThrow('cleanup was not confirmed');
        expect(() => delayedProjection.publicationTicket({ hash: block.id, slot: block.slot, previousHash: start.hash })).toThrow('Projection was discarded');
        expect(delayedLive.redisClientCall('hgetall', getApiIndexKey(IndexNames.HANDLE, 'alice'))).toEqual([]);
    });

    (NETWORK.toLowerCase() === 'preview' ? it : it.skip).each(['matching-lookup', 'matching-inline', 'unresolved', 'different-key-case', 'mismatched-lookup', 'mismatched-inline', 'empty-inline'])
    ('holds Preview datum problems before staging any effects: %s', scenario => {
        // A block may stage only when its supplied Preview Handle hash/preimage pairs pass the active guards.
        // Removing either guard allows the corresponding bad transaction to reach repository writes.
        const live = new MemoryTransport();
        const projection = new BlockProjection(live, 'owner', start);
        const repository = new HandlesRepository(projection);
        const hash = '923918e403bf43c34b4ef6b48eb2ee04babed17320d8d1b9ff9ad086e86f44ec';
        const policy = Object.keys(HANDLE_POLICIES.preview)[0];
        const address = 'addr_test1qzdzhdzf9ud8k2suzryvcdl78l3tfesnwp962vcuh99k8z834r3hjynmsy2cxpc04a6dkqxcsr29qfl7v9cmrd5mm89qfmc97q';
        const block = { id: 'b2'.repeat(32), slot: 110 };
        const asset = { policy_id: policy, asset_name: '616c696365', quantity: '1', decimals: 0, fingerprint: '' };
        const tx: KoiosTxInfo = { tx_hash: 'first', block_hash: block.id, block_height: 1, absolute_slot: 110,
            inputs: [], reference_inputs: [], assets_minted: [asset], metadata: {},
            outputs: [{ tx_hash: 'first', tx_index: 0, payment_addr: { bech32: address, cred: '' }, value: '1000000',
                datum_hash: hash, stake_addr: null, reference_script: null, asset_list: [asset],
                inline_datum: scenario.endsWith('inline') ? { bytes: scenario === 'matching-inline' ? 'd87980' : scenario === 'empty-inline' ? '' : 'd87a80', value: {} } : null }] };
        const earlierAsset = { ...asset, asset_name: '626f62' };
        const earlier: KoiosTxInfo = { ...tx, tx_hash: 'earlier', assets_minted: [earlierAsset], outputs: [{ ...tx.outputs[0],
            tx_hash: 'earlier', datum_hash: null, inline_datum: null, asset_list: [earlierAsset] }] };
        const calls = jest.spyOn(live, 'redisClientCall');
        const datums = new Map<string, string>();
        if (scenario === 'matching-lookup' || scenario === 'empty-inline') datums.set(hash, 'd87980');
        if (scenario === 'mismatched-lookup') datums.set(hash, 'd87a80');
        if (scenario === 'different-key-case') datums.set(hash.toUpperCase(), 'd87980');
        if (scenario.startsWith('matching-')) {
            scannerInternal.stageOrderedScannerBlockEffects(block, [earlier, tx], projection, datums);
            expect(repository.getUTxO('earlier#0')).toMatchObject({ id: 'earlier#0' });
            expect(repository.getUTxO('first#0')).toMatchObject({ id: 'first#0', datum: 'd87980' });
            expect(projection.getHashFromIndex(IndexNames.HANDLE, 'alice')).toMatchObject({ utxo: 'first#0' });
        } else {
            expect(() => scannerInternal.stageOrderedScannerBlockEffects(block, [earlier, tx], projection, datums))
                .toThrow(scenario === 'unresolved' || scenario === 'different-key-case' ? 'unresolved' : 'mismatch');
            expect(calls.mock.calls.filter(([command]) => command === 'customCommand')).toEqual([]);
            expect(() => repository.getUTxO('first#0')).toThrow('Projection was discarded');
            expect(live.keys().filter(key => key.startsWith('draft:'))).toEqual([]);
        }
        expect(live.redisClientCall('hgetall', getApiIndexKey(IndexNames.UTXO, 'earlier#0'))).toEqual([]);
        expect(live.redisClientCall('hgetall', getApiIndexKey(IndexNames.UTXO, 'first#0'))).toEqual([]);
        expect(live.redisClientCall('hgetall', getApiIndexKey(IndexNames.HANDLE, 'alice'))).toEqual([]);

        // Rejection in a later staging call must discard prior private work, not live state.
        // Negative control: matching bytes keep both staged outputs in the same projection.
        const priorLive = new MemoryTransport();
        const retainedKey = getApiIndexKey(IndexNames.UTXO, 'retained#0');
        priorLive.redisClientCall('hset', retainedKey, { id: 'retained#0', address: 'owner' });
        const prior = new BlockProjection(priorLive, 'owner', start);
        const priorRepo = new HandlesRepository(prior);
        scannerInternal.stageOrderedScannerBlockEffects(block, [earlier], prior);
        expect(priorRepo.getUTxO('earlier#0')).toMatchObject({ id: 'earlier#0' });
        expect(priorLive.keys().some(key => key.startsWith('draft:'))).toBe(true);
        if (scenario.startsWith('matching-')) {
            scannerInternal.stageOrderedScannerBlockEffects(block, [tx], prior, datums);
            expect(priorRepo.getUTxO('earlier#0')).toMatchObject({ id: 'earlier#0' });
            expect(priorRepo.getUTxO('first#0')).toMatchObject({ id: 'first#0', datum: 'd87980' });
        } else {
            expect(() => scannerInternal.stageOrderedScannerBlockEffects(block, [tx], prior, datums)).toThrow();
            expect(() => priorRepo.getUTxO('earlier#0')).toThrow('Projection was discarded');
            expect(priorLive.keys().filter(key => key.startsWith('draft:'))).toEqual([]);
        }
        expect(priorLive.redisClientCall('hgetall', retainedKey)).toEqual(expect.arrayContaining([{ field: 'address', value: 'owner' }]));
        expect(priorLive.redisClientCall('hgetall', getApiIndexKey(IndexNames.UTXO, 'earlier#0'))).toEqual([]);
    });

    it('keeps live repository UTxOs intact when staging the successor fails', () => {
        // Invariant: a failure after a staged spend cannot erase the live predecessor or create its successor.
        // Routing the staged DEL to the live key makes the predecessor assertion fail.
        const live = new MemoryTransport();
        const firstKey = getApiIndexKey(IndexNames.UTXO, 'first#0');
        const secondKey = getApiIndexKey(IndexNames.UTXO, 'second#0');
        live.redisClientCall('hset', firstKey, { id: 'first#0', address: 'owner-A' });
        const projection = new BlockProjection(live, 'owner', start);
        const repository = new HandlesRepository(projection);
        const call = live.redisClientCall.bind(live);
        jest.spyOn(live, 'redisClientCall').mockImplementation((command: string, ...args: any[]) => {
            if (command === 'customCommand' && args[0][3] === secondKey) throw new Error('staging unavailable');
            return call(command, ...args);
        });
        const second = { id: 'second#0', tx_id: 'second', index: 0, slot: 110, address: 'owner-B', handles: [], mint: [], metadata: {} } as unknown as UTxOWithTxInfo;
        expect(() => projection.pipeline(() => { repository.removeUTxO('first#0'); repository.addUTxO(second); })).toThrow('staging unavailable');
        expect(() => projection.getHashFromIndex(IndexNames.UTXO, 'first#0')).toThrow('Projection was discarded');
        expect(() => projection.discard()).toThrow('cleanup was not confirmed');
        expect(live.redisClientCall('hgetall', firstKey)).toEqual(expect.arrayContaining([{ field: 'address', value: 'owner-A' }]));
        expect(live.redisClientCall('hgetall', secondKey)).toEqual([]);
    });

    it('computes the root from projected membership and registry labels and invalidates it after mutation', async () => {
        // Invariant: a published root must be calculated from this staged handle and label state.
        // Negative control: omitting staged labels yields a different independently calculated root.
        const projection = new BlockProjection(new MemoryTransport(), 'owner', start);
        projection.redisClientCall('sadd', getApiIndexRootKey(IndexNames.HANDLE), ['alice']);
        projection.setHandleRegistryLabels('alice', '00001070');
        const ghosts = GHOST_HANDLES[NETWORK.toLowerCase()] ?? [];
        const building = projection.computeRoot();
        expect(() => projection.redisClientCall('sadd', getApiIndexRootKey(IndexNames.HANDLE), ['during-build'])).toThrow('Cannot mutate projection while computing its root');
        await expect(projection.computeRoot()).rejects.toThrow('root computation is unavailable');
        const root = await building;
        expect(root).toBe(await buildHandleSetMptRootHash(['alice'], ghosts, { alice: '00001070' }));
        expect(root).not.toBe(await buildHandleSetMptRootHash(['alice'], ghosts, {}));
        expect(projection.getMptRootHash()).toBe(root);
        projection.redisClientCall('sadd', getApiIndexRootKey(IndexNames.HANDLE), ['bob']);
        expect(() => projection.publish({ hash: 'b2'.repeat(32), slot: 110, previousHash: start.hash }, { hash: 'c3'.repeat(32), slot: 120 })).toThrow('root was not computed');
    });

    it('retains the pending marker when staged publication acknowledgement is not proven', async () => {
        // Invariant: unconfirmed acknowledgement holds the publication marker instead of proceeding to another block.
        // Treating an unknown acknowledgement as success would return normally and violate this assertion.
        const live = new MemoryTransport();
        const draft = new BlockProjection(live, 'owner', start);
        draft.redisClientCall('sadd', getApiIndexRootKey(IndexNames.HANDLE), ['alice']);
        const block = { hash: 'b2'.repeat(32), slot: 110, previousHash: start.hash };
        const ticket = draft.publicationTicket(block);
        await expect(scannerInternal.publishStagedScannerBlock(draft, live, 'owner', block, { hash: 'c3'.repeat(32), slot: 120 }))
            .rejects.toThrow('acknowledgement is unresolved');
        expect(readPendingBlockPublication(live)).toEqual(ticket);
        expect(live.keys().some(key => key.startsWith('draft:'))).toBe(true);
        expect(live.publicationCount).toBe(1);
    });

    it('retains the publication ticket when the cleanup acknowledgement fails', async () => {
        // Invariant: an acknowledgement failure does not let the caller assume the marker was removed.
        // Swallowing the boundary error or discarding the draft would violate these assertions.
        const live = new MemoryTransport();
        const draft = new BlockProjection(live, 'owner', start);
        draft.redisClientCall('sadd', getApiIndexRootKey(IndexNames.HANDLE), ['alice']);
        const block = { hash: 'b2'.repeat(32), slot: 110, previousHash: start.hash };
        const ticket = draft.publicationTicket(block);
        const call = live.redisClientCall.bind(live);
        jest.spyOn(live, 'redisClientCall').mockImplementation((command: string, ...args: any[]) => {
            if (command === 'customCommand' && args[0][1].includes('h.publicationId ~= p.id')) throw new Error('cleanup failed');
            return call(command, ...args);
        });
        await expect(scannerInternal.publishStagedScannerBlock(draft, live, 'owner', block, { hash: 'c3'.repeat(32), slot: 120 }))
            .rejects.toThrow('cleanup failed');
        expect(readPendingBlockPublication(live)).toEqual(ticket);
        expect(live.keys().some(key => key.startsWith('draft:'))).toBe(true);
        expect(live.publicationCount).toBe(1);
    });

    it('cannot revalidate a projection discarded while its root computation is in flight', async () => {
        // Invariant: discarding an in-flight draft prevents its root from authorizing publication.
        // Removing the discarded guard lets the awaited root write succeed or publish the retired draft.
        const live = new MemoryTransport();
        const projection = new BlockProjection(live, 'owner', start);
        projection.redisClientCall('sadd', getApiIndexRootKey(IndexNames.HANDLE), ['alice']);
        const pending = projection.computeRoot();
        projection.discard();
        await expect(pending).rejects.toThrow(/discarded/);
        expect(() => projection.publish({ hash: 'b2'.repeat(32), slot: 110, previousHash: start.hash }, { hash: 'c3'.repeat(32), slot: 120 })).toThrow();
        expect(live.keys().filter(key => key.startsWith('draft:'))).toEqual([]);
    });

    it.each([['prepare', -1, 'lease lost'], ['publish', -6, 'projection input changed']])('reports a %s conflict without leaking EVAL payloads or emitting an error alert', async (phase, code, reason) => {
        // Invariant: expected fencing conflicts are visible as bounded warnings without script arguments.
        // Returning a Redis error instead of the conflict code enters the transport ERROR path.
        const live = new MemoryTransport();
        const draft = new BlockProjection(live, 'owner', start);
        draft.redisClientCall('sadd', getApiIndexRootKey(IndexNames.HANDLE), ['private-handle']);
        await draft.computeRoot();
        const call = live.redisClientCall.bind(live);
        jest.spyOn(live, 'redisClientCall').mockImplementation((command: string, ...args: any[]) => {
            if (command === 'customCommand') {
                const script = args[0][1] as string;
                if (phase === 'prepare' && script.includes('Publication already pending')) return code;
                if (phase === 'publish' && script.includes('Scanner lease lost') && !script.includes('Publication already pending')) return code;
            }
            return call(command, ...args);
        });
        const log = jest.spyOn(Logger, 'log').mockImplementation(() => undefined);
        expect(() => draft.publish({ hash: 'b2'.repeat(32), slot: 110, previousHash: start.hash }, { hash: 'c3'.repeat(32), slot: 120 })).toThrow('outcome is unknown');
        expect(log).toHaveBeenCalledWith(expect.objectContaining({ category: LogCategory.WARN, event: 'scannerProjection.publicationConflict', message: expect.stringContaining(reason) }));
        expect(log).not.toHaveBeenCalledWith(expect.objectContaining({ category: LogCategory.ERROR }));
        expect(JSON.stringify(log.mock.calls)).not.toContain('private-handle');
        expect(JSON.stringify(log.mock.calls)).not.toContain('EVAL');
        expect(() => draft.discard()).toThrow('unresolved block publication');
        log.mockRestore();
    });

    it('binds the invocation owner and starting cursor before any staged work', async () => {
        // Invariant: later caller mutation cannot retarget a staged block to another cursor or lease owner.
        // Negative control: retaining the caller's mutable cursor object changes the transmitted start slot.
        const transport = new MemoryTransport();
        transport.seed(getApiSnapshotGenerationKey(), 'snapshot-A');
        const mutableStart = { ...start };
        const projection = new BlockProjection(transport, 'original-owner', mutableStart);
        await projection.computeRoot();
        mutableStart.hash = 'f9'.repeat(32);
        mutableStart.slot = 999;
        projection.publish({ hash: 'b2'.repeat(32), slot: 110, previousHash: start.hash }, { hash: 'c3'.repeat(32), slot: 120 });
        expect(transport.publication).toMatchObject({ owner: 'original-owner', start, snapshotGeneration: 'snapshot-A' });
        expect(JSON.parse(transport.publication.ticket)).toEqual(transport.preparedTicket);
        expect(transport.journalHeader).toMatchObject({ version: 1, publicationId: transport.preparedTicket.id, parent: start, snapshotGeneration: 'snapshot-A' });
    });

    it('does not publish or discard if the ticket reservation reply is lost', async () => {
        // Invariant: a ticket might have been persisted even when its reply is lost.
        // Without the attempt guard, retry or cleanup could race a later publisher.
        const live = new MemoryTransport();
        const projection = new BlockProjection(live, 'owner', start);
        await projection.computeRoot();
        live.failPreparation = true;
        const block = { hash: 'b2'.repeat(32), slot: 110, previousHash: start.hash };
        const tip = { hash: 'c3'.repeat(32), slot: 120 };
        expect(() => projection.publish(block, tip)).toThrow('outcome is unknown');
        expect(live.publicationCount).toBe(0);
        const ticket = projection.publicationTicket(block);
        expect(readPendingBlockPublication(live)).toEqual(ticket);
        expect(acknowledgeBlockPublication(live, ticket, 'owner')).toBe('unknown');
        expect(readPendingBlockPublication(live)).toEqual(ticket);
        expect(() => acknowledgeBlockPublication(live, ticket, '')).toThrow('Invalid scanner owner');
        expect(() => projection.discard()).toThrow('unresolved block publication');
        expect(() => projection.publish(block, tip)).toThrow('Invalid or discontinuous');
    });

    it('does not replay, mutate or discard a publication with an unknown outcome', async () => {
        // Invariant: a lost reply may follow a committed script and must not trigger replay or cleanup.
        // Removing the attempted-publication guard causes a second transport call or cleanup attempt.
        const live = new MemoryTransport();
        const projection = new BlockProjection(live, 'owner', start);
        await projection.computeRoot();
        live.failPublication = true;
        const block = { hash: 'b2'.repeat(32), slot: 110, previousHash: start.hash };
        const tip = { hash: 'c3'.repeat(32), slot: 120 };
        expect(() => projection.publish(block, tip)).toThrow('outcome is unknown');
        expect(() => projection.publish(block, tip)).toThrow('Invalid or discontinuous');
        expect(() => projection.redisClientCall('sadd', getApiIndexRootKey(IndexNames.HANDLE), ['alice'])).toThrow('already attempted');
        expect(() => projection.discard()).toThrow('unresolved block publication');
        expect(live.publicationCount).toBe(1);
    });

    it('copies a portable, unique ticket and never treats missing evidence as failure', () => {
        // Invariant: a later invocation can retain the exact attempted publication identity.
        // Reusing identities or retaining the caller's mutable block changes these assertions.
        const live = new MemoryTransport();
        const first = new BlockProjection(live, 'owner', start);
        const second = new BlockProjection(live, 'owner', start);
        const block = { hash: 'b2'.repeat(32), slot: 110, previousHash: start.hash };
        const ticket = first.publicationTicket(block);
        expect(second.publicationTicket(block).id).not.toBe(ticket.id);
        block.slot = 111;
        expect(ticket.block.slot).toBe(110);
        expect(reconcileBlockPublication(live, JSON.parse(JSON.stringify(ticket)))).toBe('unknown');
        expect(() => reconcileBlockPublication(live, { ...ticket, id: 'invalid' })).toThrow('Invalid publication ticket');
    });

    it('rejects a block that does not directly extend its publication cursor', () => {
        // Invariant: a skipped or forked predecessor cannot be published as the next block.
        // Negative control: removing the predecessor comparison reaches the root check instead of rejecting continuity.
        const live = new UnavailableTransport();
        const projection = new BlockProjection(live, 'owner', start);
        const block = { hash: 'b2'.repeat(32), slot: 110, previousHash: 'c3'.repeat(32) };
        const tip = { hash: 'd4'.repeat(32), slot: 120 };
        expect(() => projection.publish(block, tip)).toThrow('Invalid or discontinuous block publication');
        expect(() => projection.publish({ ...block, previousHash: start.hash }, tip)).toThrow('Projected root was not computed');
        expect(live.commands).toEqual([]);
    });
});

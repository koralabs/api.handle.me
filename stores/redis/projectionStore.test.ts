import { IndexNames } from '@koralabs/kora-labs-common';
import { readBurnHandles } from '../../lambdas/scannerBlockState';
import { HandlesRepository } from '../../repositories/handlesRepository';
import { RedisHandlesStore } from './index';
import { ProjectionStore } from './projectionStore';

// The transport is the system boundary; the real store and projection pipeline execute unchanged.
class MemoryProjection extends ProjectionStore {
    private strings = new Map<string, string>();
    private hashes = new Map<string, Record<string, string>>();
    private sets = new Map<string, Set<string>>();

    protected dispatch(command: string, ...args: any[]): any {
        const [key, value] = args;
        switch (command) {
            case 'get': return this.strings.get(key);
            case 'set': this.strings.set(key, value); return 'OK';
            case 'hset': this.hashes.set(key, { ...this.hashes.get(key), ...value }); return Object.keys(value).length;
            case 'hgetall': return Object.entries(this.hashes.get(key) ?? {}).map(([field, entry]) => ({ field, value: entry }));
            case 'sadd': {
                const set = this.sets.get(key) ?? new Set<string>();
                const before = set.size;
                value.forEach((item: string) => set.add(item));
                this.sets.set(key, set);
                return set.size - before;
            }
            case 'srem': {
                const set = this.sets.get(key) ?? new Set<string>();
                return value.filter((item: string) => set.delete(item)).length;
            }
            case 'smembers': return [...this.sets.get(key) ?? []];
            case 'scard': return this.sets.get(key)?.size ?? 0;
            default: throw new Error(`Unexpected command ${command}`);
        }
    }
}

describe('private projection pipeline', () => {
    it('observes preceding writes in nested pipelines and returns each frame’s own raw results', () => {
        // Invariant: dependent operations within a block see earlier writes in transaction order.
        // Negative control: deferring writes until pipeline exit makes the nested read return undefined.
        const store = new MemoryProjection();
        let inner: any[] = [];
        const outer = store.pipeline(() => {
            store.setValueOnIndex(IndexNames.HANDLE, 'alice', 'first');
            inner = store.pipeline(() => {
                expect(store.getValueFromIndex(IndexNames.HANDLE, 'alice')).toBe('first');
                store.setValueOnIndex(IndexNames.HANDLE, 'alice', 'second');
            });
            expect(store.getValueFromIndex(IndexNames.HANDLE, 'alice')).toBe('second');
        });
        expect(inner).toEqual(['first', 'OK']);
        expect(outer).toEqual(['OK', 'second']);
        expect(store.getValueFromIndex(IndexNames.HANDLE, 'alice')).toBe('second');
    });

    it('rehydrates hash results and excludes synchronous cardinality reads from pipeline results', () => {
        // Invariant: staged pipeline output matches the store contract while cardinality reflects staged removals.
        // Negative control: counting pre-batch members or returning raw hash fields breaks these assertions.
        const store = new MemoryProjection();
        store.setHashOnIndex(IndexNames.UTXO, 'a#0', { datum: '1234', slot: 7 } as any);
        store.addValueToIndexedSet(IndexNames.HOLDER, 'holder', 'alice');
        store.addValueToIndexedSet(IndexNames.HOLDER, 'holder', 'bob');
        const results = store.pipeline(() => {
            store.removeValueFromIndexedSet(IndexNames.HOLDER, 'holder', 'alice');
            expect(store.getIndexedSetSize(IndexNames.HOLDER, 'holder')).toBe(1);
            store.getHashFromIndex(IndexNames.UTXO, 'a#0');
        });
        expect(results.at(-1)).toEqual({ datum: '1234', slot: 7 });
        expect(results).toEqual([1, { datum: '1234', slot: 7 }]);
        expect([...store.getValuesFromIndexedSet(IndexNames.HOLDER, 'holder')!]).toEqual(['bob']);
    });

    it('reads only stored burn targets even when holders have multiple handles', () => {
        // Invariant: a burn targets exactly the named stored Handles, never holder sets or missing names.
        // Negative control: using repository.getHandle inside the pipeline adds nested set reads to the results.
        const store = new MemoryProjection();
        store.setHashOnIndex(IndexNames.HANDLE, 'alice', { name: 'alice', hex: 'aa', holder: 'holder', amount: 1 } as any);
        store.setHashOnIndex(IndexNames.HANDLE, 'bob', { name: 'bob', hex: 'bb', holder: 'holder', amount: 2 } as any);
        store.addValueToIndexedSet(IndexNames.HOLDER, 'holder', 'alice');
        store.addValueToIndexedSet(IndexNames.HOLDER, 'holder', 'bob');
        expect(readBurnHandles(store, ['alice', 'missing', 'bob'])).toEqual([
            expect.objectContaining({ name: 'alice', amount: 1 }),
            expect.objectContaining({ name: 'bob', amount: 2 })
        ]);
        const unsafeResults = store.pipeline(() => new HandlesRepository(store).getHandle('alice'));
        expect(unsafeResults).toHaveLength(3);
        expect(unsafeResults[1]).toEqual(['alice', 'bob']);
    });

    it('rejects live and projection pipeline overlap and restores frame state on errors', () => {
        // Invariant: a failed or conflicting projection cannot contaminate later pipeline results.
        // Negative control: retaining an active frame after an exception leaks the later write into it.
        const store = new MemoryProjection();
        expect(() => store.pipeline(() => { throw new Error('stop'); })).toThrow('stop');
        expect(() => store.pipeline(async () => {})).toThrow('must be synchronous');
        class UnconfiguredProjection extends ProjectionStore {}
        expect(() => new UnconfiguredProjection().getValueFromIndex(IndexNames.HANDLE, 'alice')).toThrow('Projection transport not implemented');
        expect(store.pipeline(() => store.setValueOnIndex(IndexNames.HANDLE, 'alice', 'ok'))).toEqual(['OK']);
        expect(() => store.pipeline(() => new RedisHandlesStore().pipeline(() => {}))).toThrow('during a projection pipeline');
        expect(() => new RedisHandlesStore().pipeline(() => store.pipeline(() => {}))).toThrow('during a live pipeline');
        expect(store.getValueFromIndex(IndexNames.HANDLE, 'alice')).toBe('ok');
    });
});

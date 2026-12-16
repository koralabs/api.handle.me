import { assertUndoHistoryCoverage, type HistoryPoint, type UndoHistoryHeader } from './scannerHistoryCoverage';

const point = (digit: string, slot: number): HistoryPoint => ({ hash: digit.repeat(64), slot });
const floor = { generation: 'snapshot-1', point: point('a', 10) };
const middle = point('b', 20);
const head = point('c', 30);
const header = (block: HistoryPoint, parent: HistoryPoint, generation = floor.generation): UndoHistoryHeader => ({
    version: 1, snapshotGeneration: generation, block: { ...block, previousHash: parent.hash }, parent
});
const history = [header(head, middle), header(middle, floor.point)];

describe('generation-bound undo history evidence', () => {
    it('accepts a contiguous path to the floor or an intermediate point', () => {
        // Invariant: only consecutive same-generation undo headers can prove an inclusive rewind boundary.
        // Removing continuity validation lets the contradictory-parent negative case below pass.
        expect(() => assertUndoHistoryCoverage('snapshot-1', floor, head, floor.point, history)).not.toThrow();
        expect(() => assertUndoHistoryCoverage('snapshot-1', floor, head, middle, history)).not.toThrow();
        expect(() => assertUndoHistoryCoverage('snapshot-1', floor, head, head, history)).not.toThrow();
    });

    it('accepts the floor itself without requiring fabricated pre-floor undo', () => {
        // Invariant: no rewind means no undo records are needed even at the historical floor.
        // Requiring a header unconditionally would reject this valid boundary.
        expect(() => assertUndoHistoryCoverage('snapshot-1', floor, floor.point, floor.point, [])).not.toThrow();
    });

    it.each([
        ['missing generation', '', floor, head, floor.point, history],
        ['changed snapshot', 'snapshot-2', floor, head, floor.point, history],
        ['below floor', 'snapshot-1', floor, head, point('d', 9), history],
        ['different hash at floor', 'snapshot-1', floor, head, point('d', 10), history],
        ['same hash at another slot', 'snapshot-1', floor, head, point('a', 20), history],
        ['wrong generation in undo', 'snapshot-1', floor, head, floor.point, [header(head, middle, 'snapshot-2'), history[1]]],
        ['missing undo', 'snapshot-1', floor, head, floor.point, history.slice(0, 1)],
        ['target not linked to floor', 'snapshot-1', floor, head, middle, history.slice(0, 1)],
        ['no-op head not linked to floor', 'snapshot-1', floor, head, head, []],
        ['contradictory parent', 'snapshot-1', floor, head, floor.point, [{ ...history[0], block: { ...history[0].block, previousHash: 'f'.repeat(64) } }, history[1]]],
        ['non-consecutive undo', 'snapshot-1', floor, head, floor.point, [history[1], history[0]]],
        ['repeated or extra undo', 'snapshot-1', floor, head, middle, [...history, history[1]]],
        ['wrong target hash', 'snapshot-1', floor, head, point('d', 20), history],
        ['slot regression', 'snapshot-1', floor, head, floor.point, [header(head, point('b', 30)), history[1]]]
    ])('refuses %s', (_name, generation, boundary, current, target, records) => {
        // Invariant: a mismatch or missing link never proves an undo path.
        // Removing the corresponding boundary/link/target check admits that case.
        expect(() => assertUndoHistoryCoverage(generation as string, boundary as typeof floor,
            current as HistoryPoint, target as HistoryPoint, records as UndoHistoryHeader[])).toThrow(/Unproved scanner/);
    });
});

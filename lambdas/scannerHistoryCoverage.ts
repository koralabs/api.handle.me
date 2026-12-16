export interface HistoryPoint {
    hash: string;
    slot: number;
}

export interface HistoryFloor {
    generation: string;
    point: HistoryPoint;
}

export interface UndoHistoryHeader {
    version: 1;
    snapshotGeneration: string;
    block: HistoryPoint & { previousHash: string };
    parent: HistoryPoint;
}

const validPoint = (point: HistoryPoint): boolean => !!point && typeof point.hash === 'string' && /^[a-f0-9]{64}$/.test(point.hash) &&
    Number.isSafeInteger(point.slot) && point.slot >= 0;
const samePoint = (left: HistoryPoint, right: HistoryPoint): boolean => left.hash === right.hash && left.slot === right.slot;

// This validates supplied evidence only. Callers must read it and perform a rewind
// under the same lease, generation and cursor fence; a read-only check is not a fence.
export function assertUndoHistoryCoverage(
    generation: string,
    floor: HistoryFloor,
    head: HistoryPoint,
    target: HistoryPoint,
    headers: UndoHistoryHeader[]
): void {
    if (typeof generation !== 'string' || !generation || !floor || floor.generation !== generation ||
        !validPoint(floor.point) || !validPoint(head) || !validPoint(target) || !Array.isArray(headers) ||
        target.slot < floor.point.slot || target.slot > head.slot || head.slot < floor.point.slot ||
        (target.slot === floor.point.slot && !samePoint(target, floor.point)) ||
        (head.hash === floor.point.hash && !samePoint(head, floor.point)) ||
        (target.hash === floor.point.hash && !samePoint(target, floor.point)) ||
        (target.hash === head.hash && !samePoint(target, head))) {
        throw new Error('Unproved scanner history boundary');
    }
    let cursor = head;
    let targetSeen = samePoint(head, target);
    const seen = new Set([head.hash]);
    for (const header of headers) {
        if (samePoint(cursor, floor.point) || !header || header.version !== 1 || header.snapshotGeneration !== generation ||
            !validPoint(header.block) || !validPoint(header.parent) || !samePoint(header.block, cursor) ||
            header.block.previousHash !== header.parent.hash || header.parent.slot >= header.block.slot ||
            header.parent.slot < floor.point.slot || (header.parent.slot === floor.point.slot && !samePoint(header.parent, floor.point)) ||
            seen.has(header.parent.hash)) {
            throw new Error('Unproved scanner undo continuity');
        }
        cursor = header.parent;
        if (samePoint(cursor, target)) targetSeen = true;
        seen.add(cursor.hash);
    }
    if (!targetSeen || !samePoint(cursor, floor.point)) throw new Error('Unproved scanner undo target or floor');
}

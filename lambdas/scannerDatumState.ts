import { blake2b } from '@koralabs/kora-labs-common';

// This is an offline migration primitive, not a persisted schema or an atomic fence.
export type DatumState =
    | { kind: 'legacy'; bytes?: string }
    | { kind: 'absent' }
    | { kind: 'inline'; bytes: string }
    | { kind: 'hash'; hash: string; bytes?: string };

const hex = (value: unknown, bytes?: number): value is string =>
    typeof value === 'string' && value.length > 0 && value.length % 2 === 0 &&
    /^[0-9a-f]+$/.test(value) && (bytes === undefined || value.length === bytes * 2);

export function datumHashMatches(hash: string, bytes: string): boolean {
    const valid = (value: unknown, length?: number): value is string => typeof value === 'string' && value.length > 0 &&
        value.length % 2 === 0 && /^[0-9a-f]+$/i.test(value) && (length === undefined || value.length === length * 2);
    return valid(hash, 32) && valid(bytes) && blake2b(Buffer.from(bytes, 'hex'), 32) === hash.toLowerCase();
}

// Old snapshots never recorded enough information to distinguish absence from an unresolved hash.
export function readSnapshotDatum(record: { datum?: unknown; datum_state?: unknown }): DatumState {
    if (record.datum_state === undefined) {
        if (record.datum === undefined || record.datum === null) return { kind: 'legacy' };
        if (!hex(record.datum)) throw new Error('invalid legacy datum');
        return { kind: 'legacy', bytes: record.datum };
    }
    const state = record.datum_state;
    if (!state || typeof state !== 'object' || Array.isArray(state)) throw new Error('invalid datum state');
    const value = state as Record<string, unknown>;
    if (record.datum != null && record.datum !== value.bytes) throw new Error('conflicting datum bytes');
    if (value.kind === 'absent' && Object.keys(value).length === 1) return { kind: 'absent' };
    if (value.kind === 'inline' && Object.keys(value).length === 2 && hex(value.bytes)) return { kind: 'inline', bytes: value.bytes };
    if (value.kind === 'hash' && hex(value.hash, 32)) {
        if (Object.keys(value).length === 2) return { kind: 'hash', hash: value.hash };
        if (Object.keys(value).length === 3 && hex(value.bytes) && datumHashMatches(value.hash, value.bytes)) {
            return { kind: 'hash', hash: value.hash, bytes: value.bytes };
        }
    }
    throw new Error('invalid datum state');
}

export function resolveDatum(state: DatumState, bytes: string): DatumState {
    if (state.kind !== 'hash' || state.bytes || !datumHashMatches(state.hash, bytes)) throw new Error('datum cannot be resolved');
    return { ...state, bytes: bytes.toLowerCase() };
}

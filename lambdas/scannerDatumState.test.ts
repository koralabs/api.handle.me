import { datumHashMatches, readSnapshotDatum, resolveDatum } from './scannerDatumState';

// Independently generated with Python hashlib.blake2b(..., digest_size=32).
const hash = '923918e403bf43c34b4ef6b48eb2ee04babed17320d8d1b9ff9ad086e86f44ec';
const bytes = 'd87980';

describe('offline snapshot datum envelope', () => {
    it('distinguishes proven absence, unresolved hash, inline, and verified hash bytes', () => {
        expect(readSnapshotDatum({ datum_state: { kind: 'absent' } })).toEqual({ kind: 'absent' });
        const pending = readSnapshotDatum({ datum_state: { kind: 'hash', hash } });
        expect(pending).toEqual({ kind: 'hash', hash });
        expect(resolveDatum(pending, bytes)).toEqual({ kind: 'hash', hash, bytes });
        expect(readSnapshotDatum({ datum: bytes, datum_state: { kind: 'hash', hash, bytes } })).toEqual({ kind: 'hash', hash, bytes });
        expect(readSnapshotDatum({ datum_state: { kind: 'inline', bytes } })).toEqual({ kind: 'inline', bytes });
    });

    it('keeps old snapshots unknown rather than inferring no datum', () => {
        expect(readSnapshotDatum({})).toEqual({ kind: 'legacy' });
        expect(readSnapshotDatum({ datum: bytes })).toEqual({ kind: 'legacy', bytes });
    });

    it('rejects wrong preimages, malformed data, contradictory legacy fields, and non-pending resolution', () => {
        expect(datumHashMatches(hash, 'd87a80')).toBe(false);
        expect(() => resolveDatum({ kind: 'hash', hash }, 'd87a80')).toThrow();
        expect(() => resolveDatum({ kind: 'absent' }, bytes)).toThrow();
        expect(() => readSnapshotDatum({ datum_state: { kind: 'hash', hash, bytes: 'd87a80' } })).toThrow();
        expect(() => readSnapshotDatum({ datum: bytes, datum_state: { kind: 'absent' } })).toThrow();
        expect(() => readSnapshotDatum({ datum_state: { kind: 'hash', hash: 'aa' } })).toThrow();
        expect(() => readSnapshotDatum({ datum: 'not-hex' })).toThrow();
    });
});

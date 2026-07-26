import { mapRowsToResult, totalCountExpr, buildLimitClause, assertCursorSupported, UnsupportedCursorError } from '../../src/core/result-mapper';

describe('mapRowsToResult — limit+1 probe (#C5)', () => {
    it('derives hasNext=true and trims the probe row when limit+1 rows come back', () => {
        const rows = [{ id: 1 }, { id: 2 }, { id: 3 }]; // limit=2, so row 3 is the probe
        const result = mapRowsToResult(rows, 1, 2);

        expect(result.data).toEqual([{ id: 1 }, { id: 2 }]);
        expect(result.pagination.hasNext).toBe(true);
        expect(result.pagination.total).toBeUndefined();
        expect(result.pagination.totalPages).toBeUndefined();
    });

    it('derives hasNext=false when fewer than limit+1 rows come back', () => {
        const rows = [{ id: 1 }, { id: 2 }];
        const result = mapRowsToResult(rows, 1, 2);

        expect(result.data).toEqual(rows);
        expect(result.pagination.hasNext).toBe(false);
    });

    it('surfaces total/totalPages only when a total_count column is present', () => {
        const rows = [{ id: 1, total_count: 45 }, { id: 2, total_count: 45 }];
        const result = mapRowsToResult(rows, 1, 2);

        expect(result.pagination.total).toBe(45);
        expect(result.pagination.totalPages).toBe(23);
    });

    it('sets hasPrev based on page, independent of total', () => {
        expect(mapRowsToResult([{ id: 1 }], 1, 20).pagination.hasPrev).toBe(false);
        expect(mapRowsToResult([{ id: 1 }], 2, 20).pagination.hasPrev).toBe(true);
    });
});

describe('totalCountExpr (#C5)', () => {
    it('returns null by default (skipTotalCount undefined)', () => {
        expect(totalCountExpr(undefined)).toBeNull();
    });

    it('returns null when skipTotalCount is true', () => {
        expect(totalCountExpr(true)).toBeNull();
    });

    it('returns a COUNT(*) OVER() expression only when skipTotalCount is explicitly false', () => {
        expect(totalCountExpr(false)).toBe('COUNT(*) OVER() as total_count');
    });
});

describe('buildLimitClause (#C5/#C6)', () => {
    it('binds limit+1 and skip as parameters instead of interpolating them', () => {
        const { clause, params, nextIdx } = buildLimitClause(20, 40, 3);
        expect(clause).toBe('LIMIT $3 OFFSET $4');
        expect(params).toEqual([21, 40]);
        expect(nextIdx).toBe(5);
    });
});

describe('assertCursorSupported (#B10)', () => {
    it('throws for a defined cursor', () => {
        expect(() => assertCursorSupported(100, 'SomeStrategy')).toThrow(UnsupportedCursorError);
    });

    it('does not throw when cursor is undefined or null', () => {
        expect(() => assertCursorSupported(undefined, 'SomeStrategy')).not.toThrow();
        expect(() => assertCursorSupported(null, 'SomeStrategy')).not.toThrow();
    });
});

import { mapRowsToResult, totalCountExpr, buildLimitClause, assertCursorSupported, UnsupportedCursorError, buildFilterClauses } from '../../src/core/result-mapper';
import { SqlInjectionError } from '../../src/core/sql-sanitizer';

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

describe('buildFilterClauses (#E2)', () => {
    describe('backward-compat scalar equality', () => {
        it('builds "= $n" clauses for plain scalars', () => {
            const { clauses, params, nextIdx } = buildFilterClauses(
                { status: 'active', age: 30, verified: true },
                1,
            );
            expect(clauses).toEqual(['"status" = $1', '"age" = $2', '"verified" = $3']);
            expect(params).toEqual(['active', 30, true]);
            expect(nextIdx).toBe(4);
        });

        it('skips undefined and null values', () => {
            const { clauses, params, nextIdx } = buildFilterClauses(
                { a: 'x', b: undefined, c: null },
                1,
            );
            expect(clauses).toEqual(['"a" = $1']);
            expect(params).toEqual(['x']);
            expect(nextIdx).toBe(2);
        });

        it('continues param indexing from the given startIdx', () => {
            const { clauses, nextIdx } = buildFilterClauses({ status: 'active' }, 5);
            expect(clauses).toEqual(['"status" = $5']);
            expect(nextIdx).toBe(6);
        });
    });

    describe('Date values', () => {
        it('binds a plain Date scalar as a real Date object, not a stringified form', () => {
            const date = new Date('2024-01-01T00:00:00.000Z');
            const { clauses, params } = buildFilterClauses({ createdAt: date }, 1);
            expect(clauses).toEqual(['"createdAt" = $1']);
            expect(params[0]).toBe(date);
            expect(params[0]).toBeInstanceOf(Date);
        });

        it('binds a Date used inside an operator condition as a real Date object', () => {
            const date = new Date('2024-06-15T12:00:00.000Z');
            const { clauses, params } = buildFilterClauses({ createdAt: { gte: date } }, 1);
            expect(clauses).toEqual(['"createdAt" >= $1']);
            expect(params[0]).toBe(date);
            expect(params[0]).toBeInstanceOf(Date);
        });
    });

    describe('operator conditions', () => {
        it('supports eq', () => {
            const { clauses, params } = buildFilterClauses({ status: { eq: 'active' } }, 1);
            expect(clauses).toEqual(['"status" = $1']);
            expect(params).toEqual(['active']);
        });

        it('supports ne', () => {
            const { clauses, params } = buildFilterClauses({ status: { ne: 'archived' } }, 1);
            expect(clauses).toEqual(['"status" <> $1']);
            expect(params).toEqual(['archived']);
        });

        it('supports gt/gte/lt/lte', () => {
            const { clauses, params, nextIdx } = buildFilterClauses(
                { age: { gt: 18 }, score: { gte: 50 }, rank: { lt: 10 }, weight: { lte: 99 } },
                1,
            );
            expect(clauses).toEqual([
                '"age" > $1',
                '"score" >= $2',
                '"rank" < $3',
                '"weight" <= $4',
            ]);
            expect(params).toEqual([18, 50, 10, 99]);
            expect(nextIdx).toBe(5);
        });

        it('combines multiple operators on one field into ANDable clauses', () => {
            const { clauses, params, nextIdx } = buildFilterClauses(
                { age: { gte: 18, lte: 65 } },
                1,
            );
            expect(clauses).toEqual(['"age" >= $1', '"age" <= $2']);
            expect(params).toEqual([18, 65]);
            expect(nextIdx).toBe(3);
        });

        it('supports between', () => {
            const { clauses, params, nextIdx } = buildFilterClauses(
                { age: { between: [18, 65] } },
                1,
            );
            expect(clauses).toEqual(['"age" BETWEEN $1 AND $2']);
            expect(params).toEqual([18, 65]);
            expect(nextIdx).toBe(3);
        });

        it('supports in with an array of values, binding the array as a single param', () => {
            const { clauses, params, nextIdx } = buildFilterClauses(
                { status: { in: ['active', 'pending'] } },
                1,
            );
            expect(clauses).toEqual(['"status" = ANY($1)']);
            expect(params).toEqual([['active', 'pending']]);
            expect(nextIdx).toBe(2);
            // never inline array values into the SQL string
            expect(clauses[0]).not.toContain('active');
        });

        it('mixes plain scalar filters and operator filters in the same call', () => {
            const { clauses, params, nextIdx } = buildFilterClauses(
                { status: 'active', age: { gte: 18 }, tags: { in: ['a', 'b'] } },
                1,
            );
            expect(clauses).toEqual(['"status" = $1', '"age" >= $2', '"tags" = ANY($3)']);
            expect(params).toEqual(['active', 18, ['a', 'b']]);
            expect(nextIdx).toBe(4);
        });
    });

    describe('filter key validation', () => {
        it('throws SqlInjectionError for an invalid filter key', () => {
            expect(() =>
                buildFilterClauses({ "'; DROP TABLE articles--": 'value' }, 1),
            ).toThrow(SqlInjectionError);
        });

        it('throws SqlInjectionError for an invalid filter key used with an operator condition', () => {
            expect(() =>
                buildFilterClauses({ "bad col": { gte: 1 } }, 1),
            ).toThrow(SqlInjectionError);
        });
    });
});

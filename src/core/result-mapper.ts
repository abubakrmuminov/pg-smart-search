import { SearchResult } from '../adapters/base-adapter';
import { SqlSanitizer } from './sql-sanitizer';

/**
 * Shared utilities to eliminate code duplication across strategies.
 */

/**
 * Thrown when `cursor` (keyset pagination) is combined with a strategy that sorts by
 * something other than the id column (relevance/similarity/distance ranking, or a tier
 * that doesn't support cursors at all). Keyset pagination requires `WHERE id > cursor`
 * to line up with `ORDER BY id`; if the ORDER BY is instead by relevance/distance, pages
 * silently overlap and drop rows instead of erroring (#B10).
 */
export class UnsupportedCursorError extends Error {
    constructor(strategyName: string) {
        super(
            `${strategyName}: 'cursor' (keyset pagination) is not supported because this ` +
            `strategy orders by relevance/similarity, not by id. Use page-based pagination ` +
            `(page/limit) instead, or query the STANDARD/LITE tier's id-ordered path.`
        );
        this.name = 'UnsupportedCursorError';
    }
}

/** Throws UnsupportedCursorError if a cursor was supplied for a non-id-ordered strategy. */
export function assertCursorSupported(cursor: unknown, strategyName: string): void {
    if (cursor !== undefined && cursor !== null) {
        throw new UnsupportedCursorError(strategyName);
    }
}

/**
 * Maps up to (limit+1) raw DB rows into a SearchResult page. The extra probe row (if
 * present) is used only to derive `hasNext` and then dropped -- no COUNT(*) is needed
 * for that (#C5). If a row carries a `total_count` column (only present when the caller
 * passed `skipTotalCount: false`, opting into an exact COUNT(*) OVER()), it's surfaced
 * as pagination.total/totalPages; otherwise both stay undefined.
 */
export function mapRowsToResult<T>(
    rows: Record<string, unknown>[],
    page: number,
    limit: number,
): SearchResult<T> {
    const hasNext = rows.length > limit;
    const pageRows = hasNext ? rows.slice(0, limit) : rows;

    const total = pageRows.length > 0 && pageRows[0].total_count !== undefined
        ? Number(pageRows[0].total_count)
        : undefined;
    const totalPages = total !== undefined ? Math.ceil(total / limit) : undefined;

    return {
        data: pageRows as unknown as T[],
        pagination: {
            page,
            limit,
            total,
            totalPages,
            hasNext,
            hasPrev: page > 1,
        },
    };
}

/**
 * Builds a parameterized `LIMIT $n OFFSET $m` clause. Requests `limit + 1` rows so the
 * caller can derive `hasNext` from a cheap row-count probe instead of a COUNT(*) (#C5).
 * Bound as params rather than interpolated so repeated pages reuse the same query plan (#C6).
 */
export function buildLimitClause(
    limit: number,
    skip: number,
    startIdx: number,
): { clause: string; params: unknown[]; nextIdx: number } {
    return {
        clause: `LIMIT $${startIdx} OFFSET $${startIdx + 1}`,
        params: [limit + 1, skip],
        nextIdx: startIdx + 2,
    };
}

/** Plain values a filter can compare against. Dates are bound as real `Date` objects, never stringified. */
export type FilterScalar = string | number | boolean | Date;

/**
 * Operator-object form of a filter value, for anything beyond plain equality.
 * Multiple operators may be combined on one condition (e.g. `{ gte: 18, lte: 65 }`
 * produces two ANDed clauses) instead of forcing a separate range shape (#E2).
 */
export interface FilterCondition {
    eq?: FilterScalar;
    ne?: FilterScalar;
    in?: FilterScalar[];
    gt?: FilterScalar;
    gte?: FilterScalar;
    lt?: FilterScalar;
    lte?: FilterScalar;
    between?: [FilterScalar, FilterScalar];
}

/** A filter value: either a plain scalar (implicit equality) or an operator object. */
export type FilterValue = FilterScalar | FilterCondition;

/** A filters object as accepted by `buildFilterClauses`. `null`/`undefined` entries are skipped. */
export type FilterMap = Record<string, FilterValue | null | undefined>;

const FILTER_OPERATORS = ['eq', 'ne', 'in', 'gt', 'gte', 'lt', 'lte', 'between'] as const;

function isFilterCondition(val: unknown): val is FilterCondition {
    return (
        typeof val === 'object' &&
        val !== null &&
        !(val instanceof Date) &&
        !Array.isArray(val) &&
        FILTER_OPERATORS.some((op) => op in (val as Record<string, unknown>))
    );
}

/** Coerces a scalar filter value into a bindable param. Dates pass through as-is so the driver can serialize them. */
function toBindValue(val: FilterScalar): unknown {
    if (val instanceof Date) return val;
    if (typeof val === 'boolean' || typeof val === 'number') return val;
    return String(val);
}

/**
 * Builds parameterized WHERE clauses from a filters object. Supports plain scalar
 * equality (backward compatible) and, since #E2, typed operator objects for
 * inequality/range/membership comparisons -- previously every value was forced through
 * `String()` into an `=` clause, so a `Date` became its `.toString()` form and there was
 * no way to express `IN`/`>`/`BETWEEN` at all.
 */
export function buildFilterClauses(
    filters: FilterMap,
    startIdx: number,
): { clauses: string[]; params: unknown[]; nextIdx: number } {
    const clauses: string[] = [];
    const params: unknown[] = [];
    let idx = startIdx;

    for (const [key, val] of Object.entries(filters)) {
        if (val === undefined || val === null) continue;
        SqlSanitizer.validateIdentifier(key, `filter key "${key}"`);
        const column = SqlSanitizer.quoteIdentifier(key);

        if (!isFilterCondition(val)) {
            clauses.push(`${column} = $${idx}`);
            params.push(toBindValue(val));
            idx++;
            continue;
        }

        for (const op of FILTER_OPERATORS) {
            if (!(op in val) || val[op] === undefined) continue;
            switch (op) {
                case 'eq':
                    clauses.push(`${column} = $${idx}`);
                    params.push(toBindValue(val.eq as FilterScalar));
                    idx++;
                    break;
                case 'ne':
                    clauses.push(`${column} <> $${idx}`);
                    params.push(toBindValue(val.ne as FilterScalar));
                    idx++;
                    break;
                case 'gt':
                    clauses.push(`${column} > $${idx}`);
                    params.push(toBindValue(val.gt as FilterScalar));
                    idx++;
                    break;
                case 'gte':
                    clauses.push(`${column} >= $${idx}`);
                    params.push(toBindValue(val.gte as FilterScalar));
                    idx++;
                    break;
                case 'lt':
                    clauses.push(`${column} < $${idx}`);
                    params.push(toBindValue(val.lt as FilterScalar));
                    idx++;
                    break;
                case 'lte':
                    clauses.push(`${column} <= $${idx}`);
                    params.push(toBindValue(val.lte as FilterScalar));
                    idx++;
                    break;
                case 'in':
                    clauses.push(`${column} = ANY($${idx})`);
                    params.push((val.in as FilterScalar[]).map(toBindValue));
                    idx++;
                    break;
                case 'between': {
                    const [lo, hi] = val.between as [FilterScalar, FilterScalar];
                    clauses.push(`${column} BETWEEN $${idx} AND $${idx + 1}`);
                    params.push(toBindValue(lo), toBindValue(hi));
                    idx += 2;
                    break;
                }
            }
        }
    }

    return { clauses, params, nextIdx: idx };
}

/**
 * Returns the exact-count SQL expression, or null when no count should be computed.
 * By default (skipTotalCount undefined or true), NO count is computed at all: hasNext is
 * derived from the limit+1 row probe instead (see buildLimitClause/mapRowsToResult), so
 * paginating never has to materialize every matching row via a window function. Only an
 * explicit `skipTotalCount: false` still pays for a COUNT(*) OVER() (#C5).
 */
export function totalCountExpr(skipTotalCount: boolean | undefined): string | null {
    return skipTotalCount === false ? 'COUNT(*) OVER() as total_count' : null;
}

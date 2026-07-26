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

/** Builds parameterized WHERE clauses from a filters object. */
export function buildFilterClauses(
    filters: Record<string, unknown>,
    startIdx: number,
): { clauses: string[]; params: unknown[]; nextIdx: number } {
    const clauses: string[] = [];
    const params: unknown[] = [];
    let idx = startIdx;

    for (const [key, val] of Object.entries(filters)) {
        if (val === undefined || val === null) continue;
        SqlSanitizer.validateIdentifier(key, `filter key "${key}"`);
        clauses.push(`${SqlSanitizer.quoteIdentifier(key)} = $${idx}`);
        if (typeof val === 'boolean' || typeof val === 'number') {
            params.push(val);
        } else {
            params.push(String(val));
        }
        idx++;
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

import { SearchResult } from '../adapters/base-adapter';
import { SqlSanitizer } from './sql-sanitizer';

/**
 * Shared utilities to eliminate code duplication across strategies.
 */

/** Maps raw DB rows (with total_count) into a SearchResult. */
export function mapRowsToResult<T>(
    rows: Record<string, unknown>[],
    page: number,
    limit: number,
): SearchResult<T> {
    const total = rows.length > 0 ? Number(rows[0].total_count) : 0;
    const totalPages = Math.ceil(total / limit);
    return {
        data: rows as unknown as T[],
        pagination: {
            page,
            limit,
            total,
            totalPages,
            hasNext: page < totalPages,
            hasPrev: page > 1,
        },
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
 * Returns the total count SQL expression. 
 * If skipTotalCount is true — returns literal '0 as total_count' to skip the expensive window function. 
 */
/** 
 * Returns the total count SQL expression. 
 * If skipTotalCount is true — returns literal '0 as total_count' to skip the expensive window function. 
 */
export function totalCountExpr(skipTotalCount: boolean | undefined, page: number): string {
    // v1.4.1: If skipTotalCount is explicitly false, we MUST count.
    // If it's true or undefined (defaulting to true for performance), we skip if not on the first page.
    const shouldCount = skipTotalCount === false || (skipTotalCount === undefined && page === 1);
    return shouldCount ? 'COUNT(*) OVER() as total_count' : '0 as total_count';
}

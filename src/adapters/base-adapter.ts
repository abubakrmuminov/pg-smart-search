/** Metadata attached to a search result (e.g. layout correction info) */
export type SearchMetadata = Record<string, unknown>;

/**
 * Recognizes both client-side aborts (AbortController/AbortSignal) and PostgreSQL's own
 * "query_canceled" error (57014, raised via pg_cancel_backend). Strategies must check both:
 * a real cancellation from the DB does not carry name/message === 'AbortError' on its own (#B12).
 */
export function isAbortError(err: unknown): boolean {
    const e = err as { code?: string; name?: string; message?: string } | undefined | null;
    return e?.code === '57014' || e?.name === 'AbortError' || e?.message === 'AbortError';
}

/**
 * Paginated search result returned by all search strategies.
 * @template T - The shape of each result row
 */
export interface SearchResult<T = Record<string, unknown>> {
    data: T[];
    pagination: {
        page: number;
        limit: number;
        /**
         * Exact total match count. Only computed (via a COUNT(*) OVER() window function)
         * when the caller explicitly passes `skipTotalCount: false` -- by default this is
         * `undefined` and `hasNext` is instead derived from a cheap limit+1 row probe,
         * avoiding materializing every matching row just to paginate (#C5).
         */
        total?: number;
        totalPages?: number;
        hasNext: boolean;
        hasPrev: boolean;
    };
    metadata?: SearchMetadata;
}

export interface QueryOptions {
    signal?: AbortSignal;
    /**
     * Session GUCs the query needs (e.g. pg_trgm thresholds). Adapters MAY ignore this:
     * strategies must stay correct without it (via re-check), just slower.
     */
    settings?: Record<string, string>;
}

/**
 * DatabaseAdapter — abstraction layer over any PostgreSQL client.
 * Implement this interface for your ORM/client of choice (pg, Prisma, Drizzle, Knex, etc.)
 */
export interface DatabaseAdapter {
    /**
     * Executes a parameterized SQL query and returns result rows.
     * @param sql - The SQL query string (may contain $1, $2, ... placeholders)
     * @param params - Ordered parameter values for the placeholders
     * @param options - Optional query options (AbortSignal, session settings)
     */
    query<T = Record<string, unknown>>(
        sql: string,
        params?: unknown[],
        options?: QueryOptions,
    ): Promise<T[]>;

    /**
     * Executes a parameterized SQL statement without returning rows.
     * @param sql - The SQL statement
     * @param params - Ordered parameter values
     * @param options - Optional query options (AbortSignal, session settings)
     */
    execute(
        sql: string,
        params?: unknown[],
        options?: QueryOptions,
    ): Promise<void>;

    /**
     * Wraps multiple operations in a single database transaction.
     * @param callback - Function that receives a transaction-scoped adapter
     * @param options - Optional AbortSignal for transaction cancellation
     */
    transaction<T>(
        callback: (adapter: DatabaseAdapter) => Promise<T>,
        options?: { signal?: AbortSignal },
    ): Promise<T>;

    /** Optional: pre-open pooled connections to avoid cold-start latency */
    warmup?(connections?: number, warmupSql?: string): Promise<void>;

    /** Optional: inspect connection pool metrics to detect saturation */
    getPoolStats?(): { total: number; idle: number; waiting: number; max: number };
}

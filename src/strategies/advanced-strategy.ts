import { DatabaseAdapter, SearchResult, isAbortError } from '../adapters/base-adapter';
import { SearchOptions, TrigramEngineConfig } from '../engines/trigram-engine';
import { ThresholdCalculator } from '../core/threshold-calculator';
import { SqlSanitizer } from '../core/sql-sanitizer';
import { mapRowsToResult, buildFilterClauses, totalCountExpr, assertCursorSupported, buildLimitClause } from '../core/result-mapper';
import { MetricsCollector } from '../core/metrics-collector';

/**
 * AdvancedStrategy — High-performance similarity search using pg_trgm word_similarity.
 * Optimized for high-volume workloads; benefits from RUM indexes for ordering.
 */
export class AdvancedStrategy {
    constructor(
        private adapter: DatabaseAdapter,
        private config: TrigramEngineConfig,
        private metrics?: MetricsCollector,
    ) {}

    /**
     * Searches using word_similarity scoring with a dynamic threshold set per transaction.
     *
     * @param normalized - Pre-normalized search query
     * @param options - Search options (pagination, filters, language, abortSignal)
     */
    async search<T>(normalized: string, options: SearchOptions): Promise<SearchResult<T>> {
        // This tier always sorts by relevance, so a cursor (which requires WHERE id >
        // cursor to line up with ORDER BY id) would silently overlap/drop rows (#B10).
        assertCursorSupported(options.cursor, 'AdvancedStrategy');

        const { page = 1, limit = 20, filters = {} } = options;
        const threshold = ThresholdCalculator.calculate(normalized);
        const skip = (page - 1) * limit;

        try {
            return await this.adapter.transaction(async (tx) => {
                // Dynamic threshold is a computed number — safe to embed
                await tx.execute(
                    `SET LOCAL pg_trgm.word_similarity_threshold = ${threshold};`,
                    [],
                    { signal: options.abortSignal },
                );

                const params: unknown[] = [normalized];
                let paramIdx = 2;

                const { clauses: filterClauses, params: filterParams, nextIdx: newIdx } =
                    buildFilterClauses(filters, paramIdx);
                params.push(...filterParams);
                paramIdx = newIdx;

                if (this.config.languageColumn && options.language) {
                    filterClauses.push(`${SqlSanitizer.quoteIdentifier(this.config.languageColumn)} = $${paramIdx}`);
                    params.push(options.language);
                    paramIdx++;
                }

                const where = filterClauses.length > 0 ? `AND ${filterClauses.join(' AND ')}` : '';

                // $1 = query — parameterized (#4)
                const simScores = this.config.searchColumns
                    .map(col => `word_similarity($1, ${SqlSanitizer.quoteIdentifier(col)})`)
                    .join(' + ');

                const relevanceScore = `(${simScores}) / ${this.config.searchColumns.length}`;

                const filterClause = this.config.searchColumns
                    .map(col => {
                        const quoted = SqlSanitizer.quoteIdentifier(col);
                        return `(${quoted} ILIKE '%' || $1 || '%' OR $1 <% ${quoted})`;
                    })
                    .join(' OR ');

                const table = SqlSanitizer.quoteIdentifier(this.config.tableName, 'tableName');

                // (#C5) No COUNT(*) by default -- hasNext comes from the limit+1 probe below.
                const countExpr = totalCountExpr(options.skipTotalCount);
                const selectExtra = countExpr ? `, ${countExpr}` : '';

                const limitClause = buildLimitClause(limit, skip, paramIdx);
                params.push(...limitClause.params);
                paramIdx = limitClause.nextIdx;

                const sql = `
                    WITH search_results AS (
                        SELECT *,
                               ${relevanceScore} as relevance
                        FROM ${table}
                        WHERE (${filterClause}) ${where}
                    )
                    SELECT * ${selectExtra}
                    FROM search_results
                    ORDER BY relevance DESC
                    ${limitClause.clause}
                `;

                // Pass signal to tx.query (#16)
                const startDb = Date.now();
                const rows = await tx.query<Record<string, unknown>>(sql, params as unknown[], { signal: options.abortSignal });
                this.metrics?.recordDbLatency(Date.now() - startDb);
                return mapRowsToResult<T>(rows, page, limit);
            }, { signal: options.abortSignal });
        } catch (err: unknown) {
            const error = err as Error;
            if (isAbortError(err)) throw err;
            throw new Error(`AdvancedStrategy search failed: ${error.message}`);
        }
    }

}

import { DatabaseAdapter, SearchResult } from '../adapters/base-adapter';
import { SearchOptions, TrigramEngineConfig } from '../engines/trigram-engine';
import { ThresholdCalculator } from '../core/threshold-calculator';
import { SqlSanitizer } from '../core/sql-sanitizer';
import { mapRowsToResult, buildFilterClauses, totalCountExpr } from '../core/result-mapper';

/**
 * AdvancedStrategy — High-performance similarity search using pg_trgm word_similarity.
 * Optimized for high-volume workloads; benefits from RUM indexes for ordering.
 */
export class AdvancedStrategy {
    constructor(
        private adapter: DatabaseAdapter,
        private config: TrigramEngineConfig
    ) {}

    /**
     * Searches using word_similarity scoring with a dynamic threshold set per transaction.
     *
     * @param normalized - Pre-normalized search query
     * @param options - Search options (pagination, filters, language, abortSignal)
     */
    async search<T>(normalized: string, options: SearchOptions): Promise<SearchResult<T>> {
        const { page = 1, limit = 20, filters = {} } = options;
        const threshold = ThresholdCalculator.calculate(normalized);
        const skip = options.cursor ? 0 : (page - 1) * limit;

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

                const idCol = SqlSanitizer.quoteIdentifier(this.config.idColumn || 'id', 'idColumn');
                if (options.cursor) {
                    filterClauses.push(`${idCol} > $${paramIdx}`);
                    params.push(options.cursor);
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

                const countExpr = totalCountExpr(options.skipTotalCount, page);

                const sql = `
                    WITH search_results AS (
                        SELECT *, 
                               ${relevanceScore} as relevance
                        FROM ${table}
                        WHERE (${filterClause}) ${where}
                    )
                    SELECT *, ${countExpr}
                    FROM search_results
                    ORDER BY relevance DESC
                    LIMIT ${limit} OFFSET ${skip}
                `;

                // Pass signal to tx.query (#16)
                const rows = await tx.query<Record<string, unknown>>(sql, params as unknown[], { signal: options.abortSignal });
                return mapRowsToResult<T>(rows, page, limit);
            }, { signal: options.abortSignal });
        } catch (err: unknown) {
            const error = err as Error;
            if (error.name === 'AbortError' || error.message === 'AbortError') throw err;
            throw new Error(`AdvancedStrategy search failed: ${error.message}`);
        }
    }

}

import { DatabaseAdapter, SearchResult, isAbortError } from '../adapters/base-adapter';
import { SearchOptions, TrigramEngineConfig } from '../engines/trigram-engine';
import { SqlSanitizer } from '../core/sql-sanitizer';
import { mapRowsToResult, buildFilterClauses, totalCountExpr, assertCursorSupported, buildLimitClause } from '../core/result-mapper';
import { MetricsCollector } from '../core/metrics-collector';

/**
 * VectorStrategy — Semantic similarity search using pgvector.
 * Generates embeddings from the query via a VectorProvider and searches
 * using the cosine distance operator (<=>).
 */
export class VectorStrategy {
    constructor(
        private adapter: DatabaseAdapter,
        private config: TrigramEngineConfig,
        private metrics?: MetricsCollector,
    ) {}

    /**
     * Searches using vector cosine similarity via pgvector's <=> operator.
     *
     * @param normalized - Pre-normalized search query
     * @param options - Search options (pagination, filters, language, abortSignal)
     */
    async search<T>(normalized: string, options: SearchOptions): Promise<SearchResult<T>> {
        if (!this.config.vectorProvider) {
            throw new Error('VectorProvider is required for VECTOR tier');
        }
        // This tier orders by cosine distance, not id; a cursor was previously silently
        // ignored (falling back to OFFSET) instead of erroring (#B10).
        assertCursorSupported(options.cursor, 'VectorStrategy');

        const { page = 1, limit = 20, filters = {} } = options;
        const skip = (page - 1) * limit;

        try {
            // Generate embedding from query
            const embedding = await this.config.vectorProvider.generateEmbedding(normalized);

            const params: unknown[] = [JSON.stringify(embedding)]; // $1 = vector as string (#5)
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

            const where = filterClauses.length > 0 ? `WHERE ${filterClauses.join(' AND ')}` : '';
            const table = SqlSanitizer.quoteIdentifier(this.config.tableName, 'tableName');

            // (#C5) No COUNT(*) by default -- hasNext comes from the limit+1 probe below.
            const countExpr = totalCountExpr(options.skipTotalCount);
            const selectExtra = countExpr ? `, ${countExpr}` : '';

            const limitClause = buildLimitClause(limit, skip, paramIdx);
            params.push(...limitClause.params);
            paramIdx = limitClause.nextIdx;

            // $1 contains the pgvector-compatible embedding string "#5
            const sql = `
                SELECT *,
                       (1 - (embedding <=> $1::vector)) as relevance
                       ${selectExtra}
                FROM ${table}
                ${where}
                ORDER BY embedding <=> $1::vector
                ${limitClause.clause}
            `;

            const startDb = Date.now();
            const rows = await this.adapter.query<Record<string, unknown>>(sql, params as unknown[], { signal: options.abortSignal });
            this.metrics?.recordDbLatency(Date.now() - startDb);
            return mapRowsToResult<T>(rows, page, limit);
        } catch (err: unknown) {
            const error = err as Error;
            if (isAbortError(err)) throw err;
            throw new Error(`VectorStrategy search failed: ${error.message}`);
        }
    }

}

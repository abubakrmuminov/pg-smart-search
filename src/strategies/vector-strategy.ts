import { DatabaseAdapter, SearchResult } from '../adapters/base-adapter';
import { SearchOptions, TrigramEngineConfig } from '../engines/trigram-engine';
import { SqlSanitizer } from '../core/sql-sanitizer';
import { mapRowsToResult, buildFilterClauses, totalCountExpr } from '../core/result-mapper';

/**
 * VectorStrategy — Semantic similarity search using pgvector.
 * Generates embeddings from the query via a VectorProvider and searches
 * using the cosine distance operator (<=>).
 */
export class VectorStrategy {
    constructor(
        private adapter: DatabaseAdapter,
        private config: TrigramEngineConfig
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

            // $1 contains the pgvector-compatible embedding string "#5
            const sql = `
                SELECT *, 
                       (1 - (embedding <=> $1::vector)) as relevance,
                       ${totalCountExpr(options.skipTotalCount, page)}
                FROM ${table}
                ${where}
                ORDER BY embedding <=> $1::vector
                LIMIT ${limit} OFFSET ${skip}
            `;

            const rows = await this.adapter.query<Record<string, unknown>>(sql, params as unknown[], { signal: options.abortSignal });
            return mapRowsToResult<T>(rows, page, limit);
        } catch (err: unknown) {
            const error = err as Error;
            if (error.name === 'AbortError' || error.message === 'AbortError') throw err;
            throw new Error(`VectorStrategy search failed: ${error.message}`);
        }
    }

}

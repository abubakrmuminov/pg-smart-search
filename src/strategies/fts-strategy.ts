import { DatabaseAdapter, SearchResult } from '../adapters/base-adapter';
import { SearchOptions, TrigramEngineConfig } from '../engines/trigram-engine';
import { SqlSanitizer } from '../core/sql-sanitizer';
import { mapRowsToResult, buildFilterClauses, totalCountExpr } from '../core/result-mapper';


/**
 * FTSStrategy — Full-text search using PostgreSQL's tsvector/tsquery.
 * Uses websearch_to_tsquery for user-friendly query syntax.
 * Supports both a pre-computed tsvector column (Turbo Mode) and on-the-fly generation.
 */
export class FTSStrategy {
    constructor(
        private adapter: DatabaseAdapter,
        private config: TrigramEngineConfig
    ) {}

    /**
     * Searches using PostgreSQL FTS (websearch_to_tsquery).
     *
     * @param normalized - Pre-normalized search query
     * @param options - Search options (pagination, filters, language, abortSignal)
     */
    async search<T>(normalized: string, options: SearchOptions): Promise<SearchResult<T>> {
        const { page = 1, limit = 20, filters = {} } = options;
        const skip = options.cursor ? 0 : (page - 1) * limit;

        // Validate language via sanitizer (#3, #10)
        const language = SqlSanitizer.validateLanguage(options.language);

        try {
            const params: unknown[] = [normalized];
            let paramIdx = 2;

            const { clauses: filterClauses, params: filterParams, nextIdx: newIdx } =
                buildFilterClauses(filters, paramIdx);
            const whereClauses: string[] = [...filterClauses];
            params.push(...filterParams);
            paramIdx = newIdx;

            if (this.config.languageColumn && options.language) {
                whereClauses.push(`${SqlSanitizer.quoteIdentifier(this.config.languageColumn)} = $${paramIdx}`);
                params.push(options.language);
                paramIdx++;
            }

            const idCol = SqlSanitizer.quoteIdentifier(this.config.idColumn || 'id', 'idColumn');
            if (options.cursor) {
                whereClauses.push(`${idCol} > $${paramIdx}`);
                params.push(options.cursor);
                paramIdx++;
            }

            const where = whereClauses.length > 0 ? `AND ${whereClauses.join(' AND ')}` : '';

        // language is validated above — safe to embed as identifier
        // $1 is the parameterized query value
        const tsquery = `websearch_to_tsquery('${language}', $1)`;

        // searchTarget: use pre-computed column or build on the fly
        // Language name validated above — safe to embed
        const searchTarget = this.config.ftsColumn
            ? SqlSanitizer.quoteIdentifier(this.config.ftsColumn)
            : this.config.searchColumns
                .map(col => `to_tsvector('${language}', ${SqlSanitizer.quoteIdentifier(col)})`)
                .join(' || ');

        const table = SqlSanitizer.quoteIdentifier(this.config.tableName, 'tableName');
        
        // Optimize: Only count total rows on the first page or if explicitly requested (#1M)
        const countExpr = totalCountExpr(options.skipTotalCount, page);

        const sql = `
            SELECT *, 
                   ts_rank(${searchTarget}, ${tsquery}, 32) as relevance,
                   ${countExpr}
            FROM ${table}
            WHERE (${searchTarget}) @@ ${tsquery} ${where}
            ORDER BY relevance DESC
            LIMIT ${limit} OFFSET ${skip}
        `;

            const rows = await this.adapter.query<Record<string, unknown>>(sql, params as unknown[], { signal: options.abortSignal });
            return mapRowsToResult<T>(rows, page, limit);
        } catch (err: unknown) {
            const error = err as Error;
            if (error.name === 'AbortError' || error.message === 'AbortError') throw err;
            throw new Error(`FTSStrategy search failed: ${error.message}`);
        }
    }

}

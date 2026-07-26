import { DatabaseAdapter, SearchResult, isAbortError } from '../adapters/base-adapter';
import { SearchOptions, TrigramEngineConfig } from '../engines/trigram-engine';
import { SqlSanitizer } from '../core/sql-sanitizer';
import { mapRowsToResult, buildFilterClauses, totalCountExpr, buildLimitClause } from '../core/result-mapper';
import { MetricsCollector } from '../core/metrics-collector';

/**
 * LiteStrategy — Simple ILIKE search with no special PostgreSQL extensions required.
 * Best for development environments or small datasets where performance is not critical.
 */
export class LiteStrategy {
    constructor(
        private adapter: DatabaseAdapter,
        private config: TrigramEngineConfig,
        private metrics?: MetricsCollector,
    ) {}

    /**
     * Searches using ILIKE pattern matching across all configured search columns.
     *
     * @param normalized - Pre-normalized search query
     * @param options - Search options (pagination, filters, language, abortSignal)
     */
    async search<T>(normalized: string, options: SearchOptions): Promise<SearchResult<T>> {
        const { page = 1, limit = 20, filters = {} } = options;
        const skip = options.cursor ? 0 : (page - 1) * limit;

        try {
            const params: unknown[] = [normalized]; // $1 = search query (#6)
            let paramIdx = 2;

            // ILIKE search — $1 is the parameterized query
            const searchOR = this.config.searchColumns
                .map(col => `${SqlSanitizer.quoteIdentifier(col)} ILIKE '%' || $1 || '%'`)
                .join(' OR ');

            const { clauses: filterClauses, params: filterParams, nextIdx } =
                buildFilterClauses(filters, paramIdx);
            const whereClauses = [...filterClauses, `(${searchOR})`];
            params.push(...filterParams);
            paramIdx = nextIdx;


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

            const where = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
            const table = SqlSanitizer.quoteIdentifier(this.config.tableName, 'tableName');

            // (#C5) No COUNT(*) by default -- hasNext comes from the limit+1 probe below.
            const countExpr = totalCountExpr(options.skipTotalCount);
            const selectExtra = countExpr ? `, ${countExpr}` : '';

            const limitClause = buildLimitClause(limit, skip, paramIdx);
            params.push(...limitClause.params);
            paramIdx = limitClause.nextIdx;

            const sql = `
                SELECT * ${selectExtra}
                FROM ${table}
                ${where}
                ORDER BY ${idCol} ASC
                ${limitClause.clause}
            `;

            const startDb = Date.now();
            const rows = await this.adapter.query<Record<string, unknown>>(sql, params as unknown[], { signal: options.abortSignal });
            this.metrics?.recordDbLatency(Date.now() - startDb);
            return mapRowsToResult<T>(rows, page, limit);
        } catch (err: unknown) {
            const error = err as Error;
            if (isAbortError(err)) throw err;
            throw new Error(`LiteStrategy search failed: ${error.message}`);
        }
    }

}

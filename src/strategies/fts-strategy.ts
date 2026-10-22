import { DatabaseAdapter, SearchResult, isAbortError } from '../adapters/base-adapter';
import { SearchOptions, TrigramEngineConfig } from '../engines/trigram-engine';
import { SqlSanitizer } from '../core/sql-sanitizer';
import { mapRowsToResult, buildFilterClauses, totalCountExpr, assertCursorSupported, buildLimitClause } from '../core/result-mapper';
import { MetricsCollector } from '../core/metrics-collector';

/**
 * FTSStrategy — Full-text search using PostgreSQL's tsvector/tsquery.
 * Uses websearch_to_tsquery for user-friendly query syntax.
 * Supports both a pre-computed tsvector column (Turbo Mode) and on-the-fly generation.
 */
export class FTSStrategy {
    private readonly quotedTable: string;
    private readonly quotedIdCol: string;
    private readonly quotedFtsCol?: string;
    private readonly quotedLangCol?: string;

    constructor(
        private adapter: DatabaseAdapter,
        private config: TrigramEngineConfig,
        private metrics?: MetricsCollector,
    ) {
        this.quotedTable = SqlSanitizer.quoteIdentifier(this.config.tableName, 'tableName');
        this.quotedIdCol = SqlSanitizer.quoteIdentifier(this.config.idColumn || 'id', 'idColumn');
        this.quotedFtsCol = this.config.ftsColumn ? SqlSanitizer.quoteIdentifier(this.config.ftsColumn, 'ftsColumn') : undefined;
        this.quotedLangCol = this.config.languageColumn ? SqlSanitizer.quoteIdentifier(this.config.languageColumn, 'languageColumn') : undefined;
    }

    /**
     * Searches using PostgreSQL FTS (websearch_to_tsquery).
     *
     * @param normalized - Pre-normalized search query
     * @param options - Search options (pagination, filters, language, abortSignal)
     */
    async search<T>(normalized: string, options: SearchOptions): Promise<SearchResult<T>> {
        // Keyset pagination requires WHERE id > cursor to line up with ORDER BY id; this
        // strategy orders by relevance, so a cursor here would silently overlap/drop rows
        // instead of paginating correctly (#B10).
        assertCursorSupported(options.cursor, 'FTSStrategy');

        const { page = 1, limit = 20, filters = {} } = options;
        const skip = (page - 1) * limit;

        // Validate language via sanitizer (#3, #10). Accepts an ISO code ('ru') or a raw
        // PG ts_config name ('russian'); warns instead of silently stemming as English
        // when neither is recognized (#E1).
        const language = SqlSanitizer.validateLanguage(options.language, (input) => {
            this.config.logger?.warn(
                `Unrecognized language "${input}" for full-text search; falling back to English stemming.`,
                { input, tableName: this.config.tableName },
            );
        });

        try {
            const params: unknown[] = [normalized];
            let paramIdx = 2;

            const { clauses: filterClauses, params: filterParams, nextIdx: newIdx } =
                buildFilterClauses(filters, paramIdx);
            const whereClauses: string[] = [...filterClauses];
            params.push(...filterParams);
            paramIdx = newIdx;

            if (this.quotedLangCol && options.language) {
                whereClauses.push(`${this.quotedLangCol} = $${paramIdx}`);
                params.push(options.language);
                paramIdx++;
            }

            const where = whereClauses.length > 0 ? `AND ${whereClauses.join(' AND ')}` : '';

            // language is validated above — safe to embed as identifier
            // $1 is the parameterized query value
            const tsquery = `websearch_to_tsquery('${language}', $1)`;

            // searchTarget: use pre-computed column or build on the fly
            // Language name validated above — safe to embed
            // coalesce(...,'') so a NULL in any single search column doesn't null out the
            // whole concatenated tsvector and make the row unmatchable (#B7).
            const searchTarget = this.quotedFtsCol
                ? this.quotedFtsCol
                : this.config.searchColumns
                    .map(col => `to_tsvector('${language}', coalesce(${SqlSanitizer.quoteIdentifier(col)}, ''))`)
                    .join(' || ');

            const table = this.quotedTable;

            // (#C5) No COUNT(*) by default -- hasNext comes from the limit+1 probe below.
            const countExpr = totalCountExpr(options.skipTotalCount);
            const selectExtra = countExpr ? `, ${countExpr}` : '';

            const limitClause = buildLimitClause(limit, skip, paramIdx);
            params.push(...limitClause.params);
            paramIdx = limitClause.nextIdx;

            const idCol = this.quotedIdCol;
            const isRecencyPk = (options.orderBy as string) === 'recency_pk';
            const isRecency = options.orderBy === 'recency' || isRecencyPk;
            const relevanceExpr = isRecency ? '1.0 as relevance' : `ts_rank(${searchTarget}, ${tsquery}, 32) as relevance`;

            if (isRecencyPk) {
                // Bounded backward scan to prevent runaway scans when ndoc_recent is stale
                const scanDepth = this.config.recencyScanDepth ?? 100000;
                const boundedWhere = `${where} AND ${idCol} > (SELECT coalesce(max(${idCol}), 0) - ${scanDepth} FROM ${table})`;
                const boundedSql = `
                    SELECT *,
                           ${relevanceExpr}
                           ${selectExtra}
                    FROM ${table}
                    WHERE (${searchTarget}) @@ ${tsquery} ${boundedWhere}
                    ORDER BY ${idCol} DESC
                    ${limitClause.clause}
                `;

                const startDb = Date.now();
                const rows = await this.adapter.query<Record<string, unknown>>(boundedSql, params as unknown[], { signal: options.abortSignal });
                this.metrics?.recordDbLatency(Date.now() - startDb);

                // If bounded query found all requested rows (at least limit), we are done
                if (rows.length >= limit) {
                    const result = mapRowsToResult<T>(rows, page, limit);
                    result.metadata = { ...result.metadata, path: 'fts_recency_pk' };
                    return result;
                }

                // If fewer rows than limit were found in the recent window (e.g. stale ndoc_recent),
                // safely fallback to safe GIN bitmap scan via (id + 0) DESC across the full table:
                this.config.logger?.info('recency_pk bounded scan yielded fewer rows than limit; falling back to GIN bitmap (id + 0) DESC', {
                    found: rows.length,
                    limit,
                });
                const fallbackResult = await this.search<T>(normalized, {
                    ...options,
                    orderBy: 'recency',
                });
                fallbackResult.metadata = { ...fallbackResult.metadata, path: 'fts_recency', fallbackFromPk: true };
                return fallbackResult;
            }

            const orderClause = isRecency ? `(${idCol} + 0) DESC` : 'relevance DESC';

            const sql = `
                SELECT *,
                       ${relevanceExpr}
                       ${selectExtra}
                FROM ${table}
                WHERE (${searchTarget}) @@ ${tsquery} ${where}
                ORDER BY ${orderClause}
                ${limitClause.clause}
            `;

            const startDb = Date.now();
            const rows = await this.adapter.query<Record<string, unknown>>(sql, params as unknown[], { signal: options.abortSignal });
            this.metrics?.recordDbLatency(Date.now() - startDb);
            return mapRowsToResult<T>(rows, page, limit);
        } catch (err: unknown) {
            const error = err as Error;
            if (isAbortError(err)) throw err;
            throw new Error(`FTSStrategy search failed: ${error.message}`);
        }
    }

}

import { DatabaseAdapter, SearchResult, isAbortError } from '../adapters/base-adapter';
import { SearchOptions, TrigramEngineConfig } from '../engines/trigram-engine';
import { ThresholdCalculator } from '../core/threshold-calculator';
import { SqlSanitizer } from '../core/sql-sanitizer';
import { mapRowsToResult, buildFilterClauses, totalCountExpr, assertCursorSupported, buildLimitClause } from '../core/result-mapper';
import { MetricsCollector } from '../core/metrics-collector';

/**
 * AdvancedStrategy — High-performance similarity search using pg_trgm word_similarity.
 *
 * NOTE (#D4): despite the tier's name/docs suggesting RUM-index-accelerated ordering,
 * this still ranks via a computed `word_similarity()` expression, which Postgres cannot
 * serve from a GIN/GiST/RUM index -- every candidate that survives the WHERE filter gets
 * its relevance computed and sorted in memory. A genuine RUM-backed `ORDER BY col <=> $1`
 * rewrite was deliberately NOT attempted here: the RUM extension isn't installable in the
 * environment this was verified against (`CREATE EXTENSION rum` fails: extension not
 * available), so that rewrite could not be tested against a real query plan and would be
 * a blind guess at RUM's exact operator behavior. Treat "RUM indices" in this tier's
 * documentation as aspirational until someone can verify it against a real RUM install.
 */
export class AdvancedStrategy {
    constructor(
        private adapter: DatabaseAdapter,
        private config: TrigramEngineConfig,
        private metrics?: MetricsCollector,
    ) {}

    /**
     * Searches using word_similarity scoring against a dynamic per-query threshold.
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
            // Use COALESCE to ensure NULL columns don't poison sum to NULL (#Turn8)
            const simScores = this.config.searchColumns
                .map(col => `COALESCE(word_similarity($1, ${SqlSanitizer.quoteIdentifier(col)}), 0)`)
                .join(' + ');

            const relevanceScore = `(${simScores}) / ${this.config.searchColumns.length}`;

            // Index-accelerated candidate pre-filter using <% operator without redundant ILIKE branch.
            const prefilter = this.config.searchColumns
                .map(col => `$1 <% ${SqlSanitizer.quoteIdentifier(col)}`)
                .join(' OR ');

            const table = SqlSanitizer.quoteIdentifier(this.config.tableName, 'tableName');

            // (#C5) No COUNT(*) by default -- hasNext comes from the limit+1 probe below.
            const countExpr = totalCountExpr(options.skipTotalCount);
            const selectExtra = countExpr ? `, ${countExpr}` : '';

            const limitClause = buildLimitClause(limit, skip, paramIdx);
            params.push(...limitClause.params);
            paramIdx = limitClause.nextIdx;

            const thresholdIdx = paramIdx;
            params.push(threshold);
            paramIdx++;

            // Materialized CTE guarantees relevance is computed only once per candidate row
            // and not re-evaluated during ORDER BY or filtering.
            const sql = `
                WITH candidates AS MATERIALIZED (
                    SELECT t.*, ${relevanceScore} AS relevance
                    FROM ${table} t
                    WHERE (${prefilter}) ${where}
                )
                SELECT * ${selectExtra}
                FROM candidates
                WHERE relevance >= $${thresholdIdx}
                ORDER BY relevance DESC
                ${limitClause.clause}
            `;

            const startDb = Date.now();
            const rows = await this.adapter.query<Record<string, unknown>>(sql, params as unknown[], {
                signal: options.abortSignal,
                settings: { 'pg_trgm.word_similarity_threshold': String(threshold) },
            });
            this.metrics?.recordDbLatency(Date.now() - startDb);
            return mapRowsToResult<T>(rows, page, limit);
        } catch (err: unknown) {
            const error = err as Error;
            if (isAbortError(err)) throw err;
            throw new Error(`AdvancedStrategy search failed: ${error.message}`);
        }
    }

}

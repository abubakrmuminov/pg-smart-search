import { createHash } from 'crypto';
import { DatabaseAdapter, SearchResult, isAbortError } from '../adapters/base-adapter';
import { QueryProcessor, DEFAULT_MAX_QUERY_LENGTH } from '../core/query-processor';
import { ThresholdCalculator } from '../core/threshold-calculator';
import { SqlSanitizer, SqlInjectionError } from '../core/sql-sanitizer';
import { LiteStrategy } from '../strategies/lite-strategy';
import { AdvancedStrategy } from '../strategies/advanced-strategy';
import { VectorStrategy } from '../strategies/vector-strategy';
import { FTSStrategy } from '../strategies/fts-strategy';
import { VectorProvider } from '../providers/vector-provider';
import { CacheProvider } from '../providers/cache-provider';
import { MetricsCollector } from '../core/metrics-collector';
import { mapRowsToResult, buildFilterClauses, totalCountExpr, buildLimitClause } from '../core/result-mapper';

export { SqlInjectionError };

export enum SearchTier {
    LITE = 'LITE',         // Simple ILIKE, no indices required
    STANDARD = 'STANDARD', // Trigrams + GIN (Current implementation)
    ADVANCED = 'ADVANCED', // Pre-normalized columns + RUM indices
    VECTOR = 'VECTOR'      // Semantic search via pgvector
}

/** Optional structured logger that can be injected into the engine */
export interface SearchLogger {
    /** Called with timing and strategy information after each search */
    info(message: string, context?: Record<string, unknown>): void;
    /** Called when a recoverable issue is detected */
    warn(message: string, context?: Record<string, unknown>): void;
    /** Called on errors */
    error(message: string, context?: Record<string, unknown>): void;
}

export interface TrigramEngineConfig {
    /** Table name to search (must be a valid SQL identifier) */
    tableName: string;
    /** Columns to include in full-text / trigram search */
    searchColumns: string[];
    /** Optional column that stores the language code per row */
    languageColumn?: string;
    /** Primary key column name (default: 'id') */
    idColumn?: string;
    /** Pre-computed tsvector column for Turbo Mode FTS */
    ftsColumn?: string;
    /** Default page size (default: 20, must be > 0) */
    defaultLimit?: number;
    /** Maximum accepted query length in characters (default: 256, #C9) */
    maxQueryLength?: number;
    /** Maximum allowed page size (default: 1000) */
    maxLimit?: number;
    /** Strategy tier to use */
    tier?: SearchTier;
    /** Vector embedding provider for VECTOR tier */
    vectorProvider?: VectorProvider;
    /** Cache provider for result caching */
    cacheProvider?: CacheProvider;
    /** Cache TTL in seconds */
    defaultTTL?: number;
    /** Optional structured logger */
    logger?: SearchLogger;
}

export interface SearchOptions {
    query: string;
    language?: string;
    page?: number;
    limit?: number;
    filters?: Record<string, unknown>;
    /** Optional cursor (last seen ID) for keyset pagination (bypasses OFFSET) */
    cursor?: unknown;
    /** External signal to cancel the search */
    abortSignal?: AbortSignal;
    /** If true, skips the expensive COUNT(*) OVER() calculation (v1.3.1+) */
    skipTotalCount?: boolean;
}

/** Health status returned by TrigramSearchEngine.health() */
export interface HealthStatus {
    healthy: boolean;
    database: 'ok' | 'error';
    cache: 'ok' | 'error' | 'disabled';
    details?: Record<string, unknown>;
}

/** Maximum number of rows returned in a single query to protect against OOM */
const MAX_ROWS = 10_000;

/**
 * Tracks a single in-flight search shared by every caller that dedupes onto the same
 * cache key. `attachSubscriber` implements reference counting so that one caller's
 * cancellation only aborts the underlying query once *every* subscriber has cancelled (#B4).
 */
interface InFlightEntry {
    promise: Promise<SearchResult<any>>;
    attachSubscriber: (callerSignal?: AbortSignal) => void;
}

export class TrigramSearchEngine {
    private inFlightRequests = new Map<string, InFlightEntry>();
    public readonly metrics = new MetricsCollector();
    private readonly liteStrategy: LiteStrategy;
    private readonly advancedStrategy: AdvancedStrategy;
    private readonly vectorStrategy: VectorStrategy;
    private readonly ftsStrategy: FTSStrategy;

    constructor(
        private adapter: DatabaseAdapter,
        private config: TrigramEngineConfig
    ) {
        // --- Config Validation (#15) ---
        if (!config.tableName || typeof config.tableName !== 'string') {
            throw new Error('TrigramEngineConfig: tableName must be a non-empty string');
        }
        SqlSanitizer.validateIdentifier(config.tableName, 'tableName');

        if (!Array.isArray(config.searchColumns) || config.searchColumns.length === 0) {
            throw new Error('TrigramEngineConfig: searchColumns must be a non-empty array');
        }
        SqlSanitizer.validateIdentifiers(config.searchColumns, 'searchColumn');

        if (config.languageColumn) {
            SqlSanitizer.validateIdentifier(config.languageColumn, 'languageColumn');
        }
        if (config.ftsColumn) {
            SqlSanitizer.validateIdentifier(config.ftsColumn, 'ftsColumn');
        }
        if (config.idColumn) {
            SqlSanitizer.validateIdentifier(config.idColumn, 'idColumn');
        }

        this.config.idColumn = config.idColumn || 'id';
        this.config.defaultLimit = config.defaultLimit && config.defaultLimit > 0
            ? config.defaultLimit
            : 20;
        this.config.maxLimit = config.maxLimit && config.maxLimit > 0
            ? config.maxLimit
            : 1000;
        this.config.maxQueryLength = config.maxQueryLength && config.maxQueryLength > 0
            ? config.maxQueryLength
            : DEFAULT_MAX_QUERY_LENGTH;
        this.config.tier = config.tier || SearchTier.STANDARD;
        this.config.defaultTTL = config.defaultTTL || 3600; // Increased from 60 to 3600 for performance (#1M)

        // (#B9) Pass metrics down so recordDbLatency covers every strategy's query path,
        // not just standardSearch.
        this.liteStrategy = new LiteStrategy(this.adapter, this.config, this.metrics);
        this.advancedStrategy = new AdvancedStrategy(this.adapter, this.config, this.metrics);
        this.vectorStrategy = new VectorStrategy(this.adapter, this.config, this.metrics);
        this.ftsStrategy = new FTSStrategy(this.adapter, this.config, this.metrics);
    }

    /**
     * Main search entry point. Routes to the appropriate strategy tier.
     *
     * @param options - Search options including query, pagination, filters, and language
     * @returns Paginated search results with metadata
     */
    async search<T = Record<string, unknown>>(options: SearchOptions): Promise<SearchResult<T>> {
        const startTime = Date.now();
        const maxLimit = this.config.maxLimit!;

        // --- Pagination Validation (#18) ---
        const page = Math.max(1, Math.floor(options.page ?? 1));
        const rawLimit = options.limit ?? this.config.defaultLimit!;
        const limit = Math.min(Math.max(1, Math.floor(rawLimit)), maxLimit);

        const { query, language = 'en' } = options;
        const trimmed = (query || '').trim();

        // Validation
        const validation = QueryProcessor.validate(trimmed, this.config.maxQueryLength);
        if (!validation.valid) {
            return this.emptyResult(page, limit);
        }

        const normalized = QueryProcessor.normalize(trimmed);

        // --- Cache Check (#17: in-flight deduplication via early return) ---
        const cacheKey = this.generateCacheKey(normalized, { ...options, page, limit });

        if (this.config.cacheProvider) {
            try {
                const cached = await this.config.cacheProvider.get<SearchResult<T>>(cacheKey);
                if (cached) {
                    this.metrics.recordCacheHit();
                    this.config.logger?.info('cache hit', { cacheKey, tier: this.config.tier });
                    return cached;
                }
                this.metrics.recordCacheMiss();
            } catch (err) {
                this.config.logger?.warn('cache get failed', { error: String(err) });
            }
        }

        // --- In-Flight Deduplication & Execution Block (#17) ---
        let entry = this.inFlightRequests.get(cacheKey);

        if (!entry) {
            // Shared controller for the actual DB work behind this cache key. Every caller
            // that dedupes onto this entry "votes" to cancel via attachSubscriber below; the
            // underlying queries only abort once ALL current subscribers have cancelled,
            // so one caller's abortSignal can no longer empty results for every other caller
            // sharing the same in-flight request (#B4).
            const sharedController = new AbortController();
            let refCount = 0;

            const attachSubscriber = (callerSignal?: AbortSignal) => {
                refCount++;
                if (!callerSignal) return;
                const onAbort = () => {
                    refCount--;
                    if (refCount <= 0) sharedController.abort();
                };
                if (callerSignal.aborted) onAbort();
                else callerSignal.addEventListener('abort', onAbort, { once: true });
            };

            attachSubscriber(options.abortSignal);
            const sharedSignal = sharedController.signal;

            const promise = (async (): Promise<SearchResult<T>> => {
                let results: SearchResult<T>;
                let strategyUsed: string;

                try {
                    // Tier-based routing
                    if (this.config.tier === SearchTier.LITE) {
                        strategyUsed = 'LITE';
                        results = await this.liteStrategy.search<T>(normalized, { ...options, page, limit, abortSignal: sharedSignal });
                    } else if (this.config.tier === SearchTier.ADVANCED) {
                        strategyUsed = 'ADVANCED';
                        results = await this.advancedStrategy.search<T>(normalized, { ...options, page, limit, abortSignal: sharedSignal });
                    } else if (this.config.tier === SearchTier.VECTOR) {
                        strategyUsed = 'VECTOR';
                        results = await this.vectorStrategy.search<T>(normalized, { ...options, page, limit, abortSignal: sharedSignal });
                    } else {
                        // --- Hybrid Parallel Fast-Track Logic (Zombie Prevention) ---
                        strategyUsed = 'STANDARD+FTS';
                        results = await this.hybridSearch<T>(normalized, { ...options, page, limit, abortSignal: sharedSignal }, language);
                    }
                    this.metrics.recordSearch(strategyUsed);
                } catch (err: unknown) {
                    if (isAbortError(err)) {
                        // (#B11) Tag as aborted so callers can tell "cancelled" apart from a
                        // genuine zero-match result.
                        const aborted = this.emptyResult(page, limit) as unknown as SearchResult<T>;
                        aborted.metadata = { ...aborted.metadata, aborted: true };
                        return aborted;
                    }
                    this.config.logger?.error('search failed', { error: String(err), tier: this.config.tier });
                    // (#B9) recordProviderError is specifically for the VECTOR tier's external
                    // embedding provider (OpenAI/Gemini); every other failure (DB error,
                    // validation, etc.) was previously miscounted as a provider error too.
                    this.metrics.recordSearchError();
                    if (this.config.tier === SearchTier.VECTOR) {
                        this.metrics.recordProviderError();
                    }
                    throw err;
                }

                // --- Max rows guard (#22) ---
                // total is now only known when the caller opted into an exact count
                // (skipTotalCount: false, #C5); nothing to warn about otherwise.
                if (results.pagination.total !== undefined && results.pagination.total > MAX_ROWS) {
                    this.config.logger?.warn('result set exceeds MAX_ROWS', {
                        total: results.pagination.total,
                        MAX_ROWS,
                    });
                }

                const elapsed = Date.now() - startTime;
                this.config.logger?.info('search completed', {
                    strategyUsed,
                    elapsed,
                    total: results.pagination.total,
                    cacheHit: false,
                });

                // --- Cache Write ---
                if (this.config.cacheProvider && ((results.pagination.total ?? 0) > 0 || results.data.length > 0)) {
                    try {
                        await this.config.cacheProvider.set(cacheKey, results, this.config.defaultTTL);
                    } catch (err) {
                        this.config.logger?.warn('cache set failed', { error: String(err) });
                    }
                }

                return results;
            })();

            entry = { promise, attachSubscriber };

            // Store the inflight entry and remove it when it finishes
            this.inFlightRequests.set(cacheKey, entry);

            // v1.3.0: Ensure removal happens immediately after resolution to unblock sequential identical queries
            promise.finally(() => {
                if (this.inFlightRequests.get(cacheKey) === entry) {
                    this.inFlightRequests.delete(cacheKey);
                }
            }).catch(() => {});
        } else {
            entry.attachSubscriber(options.abortSignal);
        }

        return entry.promise as Promise<SearchResult<T>>;
    }

    /**
     * Runs FTS and Standard search in parallel. Returns FTS results if found,
     * otherwise waits for Standard, then falls back to fuzzy + layout correction.
     * Uses Zombie Prevention to abort the losing branch.
     */
    private async hybridSearch<T>(
        normalized: string,
        options: SearchOptions,
        language: string,
    ): Promise<SearchResult<T>> {
        // Keyset pagination is only well-defined against the id-ordered standard path:
        // FTS/fuzzy ranking sorts by relevance, so racing them under a cursor would
        // silently overlap/drop rows across pages (#B10). Go straight to the strategy
        // that actually supports it instead of racing against ones that don't.
        if (options.cursor !== undefined && options.cursor !== null) {
            return this.standardSearch<T>(normalized, options);
        }

        const { page = 1, limit = this.config.defaultLimit! } = options;
        const internalController = new AbortController();

        // Link the caller's signal into our own controller so that internalController.abort()
        // (fired below when one branch wins) actually reaches BOTH in-flight queries, and the
        // caller can still cancel everything by aborting their own signal (#B3). Previously,
        // whenever options.abortSignal was set, queries used it directly instead of
        // internalController.signal, making internalController.abort() a no-op and defeating
        // Zombie Query Prevention for any caller that supplied its own signal.
        if (options.abortSignal) {
            if (options.abortSignal.aborted) internalController.abort();
            else options.abortSignal.addEventListener('abort', () => internalController.abort(), { once: true });
        }
        const signal = internalController.signal;

        const emptyFor = (): SearchResult<T> => ({
            data: [],
            pagination: { page, limit, total: 0, totalPages: 0, hasNext: false, hasPrev: false },
        });

        // Converts a "the other branch won and I got cancelled" rejection into an empty
        // result so it can never win Promise.race by accident and discard a good result
        // from the branch that's still running; a genuine query error still rejects (#B5).
        const guard = (p: Promise<SearchResult<T>>): Promise<SearchResult<T>> =>
            p.catch(err => {
                if (isAbortError(err)) return emptyFor();
                throw err;
            });

        // Start both in parallel
        const ftsGuarded = guard(this.ftsStrategy.search<T>(normalized, { ...options, abortSignal: signal }))
            .then(res => {
                if (res.data.length > 0) internalController.abort();
                return res;
            });
        const standardGuarded = guard(this.standardSearch<T>(normalized, { ...options, abortSignal: signal }))
            .then(res => {
                if (res.data.length > 0) internalController.abort();
                return res;
            });

        // Optimization: True race between FTS and Standard search (#1M). Both branches are
        // guarded above, so this only rejects on a genuine (non-abort) query failure.
        let results = await Promise.race([ftsGuarded, standardGuarded]);

        // If the winner found nothing, we MUST wait for the other one
        if (results.data.length === 0) {
            const settled = await Promise.allSettled([ftsGuarded, standardGuarded]);
            const ftsRes = settled[0].status === 'fulfilled' ? settled[0].value : null;
            const standardRes = settled[1].status === 'fulfilled' ? settled[1].value : null;

            results = (ftsRes && ftsRes.data.length > 0) ? ftsRes : (standardRes || results);
        }

        // Fuzzy Fallback - only if we STILL have no results in data
        if (results.data.length === 0) {
            const fuzzyResults = await this.fuzzySearch<T>(normalized, options);
            if (fuzzyResults.data.length > 0) {
                results = fuzzyResults;
            }
        }

        // Smart Layout Fallback (RU context). Checked via data.length, not
        // pagination.total: total is 0 whenever skipTotalCount causes the count to be
        // skipped even though data exists, which previously triggered two pointless
        // extra fuzzy-search round trips on every non-first-page 'ru' request (#B6).
        if (results.data.length === 0 && language === 'ru' && /^[a-z0-9\s.,!?;:]+$/i.test(normalized)) {
            const corrected = QueryProcessor.convertLayout(normalized);
            if (corrected !== normalized) {
                const correctedResults = await this.fuzzySearch<T>(corrected, options);
                if (correctedResults.data.length > 0) {
                    results = correctedResults;
                    results.metadata = { ...results.metadata, correctedFrom: normalized };
                }
            }
        }

        // ISO 9 Transliteration Fallback (RU context)
        if (results.data.length === 0 && language === 'ru') {
            const transliterated = QueryProcessor.transliterate(normalized);
            if (transliterated !== normalized) {
                const transResults = await this.fuzzySearch<T>(transliterated, options);
                if (transResults.data.length > 0) {
                    results = transResults;
                    results.metadata = { ...results.metadata, transliteratedFrom: normalized };
                }
            }
        }

        return results;
    }

    /**
     * Performs a parameterized ILIKE search across all search columns.
     */
    private async standardSearch<T>(query: string, options: SearchOptions): Promise<SearchResult<T>> {
        const { page = 1, limit = 20, filters = {} } = options;
        const skip = options.cursor ? 0 : (page - 1) * limit;

        const params: unknown[] = [query];
        let paramIdx = 2;

        // Build filter params
        const { clauses: filterClauses, params: filterParams, nextIdx } =
            buildFilterClauses(filters, paramIdx);
        params.push(...filterParams);
        paramIdx = nextIdx;

        // Search condition: col ILIKE $1
        const searchOR = this.config.searchColumns
            .map(col => `${SqlSanitizer.quoteIdentifier(col)} ILIKE '%' || $1 || '%'`)
            .join(' OR ');

        const whereClauses = [...filterClauses, `(${searchOR})`];

        if (this.config.languageColumn && options.language) {
            whereClauses.push(`${SqlSanitizer.quoteIdentifier(this.config.languageColumn)} = $${paramIdx}`);
            params.push(options.language);
            paramIdx++;
        }

        const table = SqlSanitizer.quoteIdentifier(this.config.tableName, 'tableName');
        const idCol = SqlSanitizer.quoteIdentifier(this.config.idColumn || 'id', 'idColumn');

        if (options.cursor) {
            whereClauses.push(`${idCol} > $${paramIdx}`);
            params.push(options.cursor);
            paramIdx++;
        }

        const where = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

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
        this.metrics.recordDbLatency(Date.now() - startDb);
        return mapRowsToResult<T>(rows, page, limit);
    }

    /**
     * Performs a fuzzy word-similarity search using pg_trgm.
     */
    private async fuzzySearch<T>(query: string, options: SearchOptions): Promise<SearchResult<T>> {
        const { page = 1, limit = 20, filters = {} } = options;
        const threshold = ThresholdCalculator.calculate(query);
        const skip = options.cursor ? 0 : (page - 1) * limit;

        return this.adapter.transaction(async (tx) => {
            await tx.execute(`SET LOCAL pg_trgm.word_similarity_threshold = ${threshold};`, [], { signal: options.abortSignal });

            const params: unknown[] = [query];
            let paramIdx = 2;

            const { clauses: filterClauses, params: filterParams, nextIdx } =
                buildFilterClauses(filters, paramIdx);
            params.push(...filterParams);
            paramIdx = nextIdx;

            const whereClauses = [...filterClauses];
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

            const simScores = this.config.searchColumns
                .map(col => `word_similarity($1, ${SqlSanitizer.quoteIdentifier(col)})`)
                .join(', ');

            const maxSimScore = `GREATEST(${simScores})`;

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

            // Using distance operator <-> for GiST KNN ordering.
            // Since LEAST is not index-backed for multiple conditions natively,
            // we order by the first column <-> $1 (assuming a primary text column),
            // or use a generic distance fallback. In our benchmark, only 'text' is indexed anyway.
            const distanceOrder = this.config.searchColumns.length === 1
                ? `${SqlSanitizer.quoteIdentifier(this.config.searchColumns[0])} <-> $1 ASC`
                : `${SqlSanitizer.quoteIdentifier(this.config.searchColumns[0])} <-> $1 ASC`; // Defaults to the first search column for GIST KNN

            const limitClause = buildLimitClause(limit, skip, paramIdx);
            params.push(...limitClause.params);
            paramIdx = limitClause.nextIdx;

            const sql = `
                SELECT *,
                       ${maxSimScore} as relevance
                       ${selectExtra}
                FROM ${table}
                WHERE (${filterClause}) ${where}
                ORDER BY ${distanceOrder}
                ${limitClause.clause}
            `;

            const startDb = Date.now();
            const rows = await tx.query<Record<string, unknown>>(sql, params as unknown[], { signal: options.abortSignal });
            this.metrics.recordDbLatency(Date.now() - startDb);
            return mapRowsToResult<T>(rows, page, limit);
        }, { signal: options.abortSignal });
    }


    private generateCacheKey(query: string, options: SearchOptions): string {
        const { language = 'en', page = 1, limit = this.config.defaultLimit!, filters = {}, cursor, skipTotalCount } = options;
        const filterStr = JSON.stringify(
            Object.keys(filters).sort().reduce((acc, k) => {
                acc[k] = (filters as Record<string, unknown>)[k];
                return acc;
            }, {} as Record<string, unknown>)
        );
        const columnsStr = this.config.searchColumns.join(',');
        const cursorStr = cursor === undefined || cursor === null ? '' : String(cursor);
        const skipTotalStr = skipTotalCount === undefined ? 'u' : String(skipTotalCount);

        // v2: includes cursor/tier/skipTotalCount/searchColumns to avoid cross-contamination
        // between requests that previously collapsed onto the same key (#B1).
        const raw = `ss:v2:${this.config.tableName}:${this.config.tier}:${columnsStr}:${query}:${language}:${page}:${limit}:${cursorStr}:${skipTotalStr}:${filterStr}`;

        if (raw.length <= 200) return raw;
        return `ss:v2:h:${this.config.tableName}:${createHash('sha1').update(raw).digest('hex')}`;
    }


    private emptyResult(page: number, limit: number): SearchResult<never> {
        return {
            data: [],
            pagination: { page, limit, total: 0, totalPages: 0, hasNext: false, hasPrev: false }
        };
    }

    /**
     * Checks the health of this engine instance.
     * Verifies database connectivity and cache availability.
     *
     * @returns HealthStatus object with per-component status
     */
    async health(): Promise<HealthStatus> {
        const status: HealthStatus = {
            healthy: true,
            database: 'ok',
            cache: this.config.cacheProvider ? 'ok' : 'disabled',
            details: {
                metrics: this.metrics.getSummary()
            },
        };

        // Check DB
        try {
            await this.adapter.query('SELECT 1', []);
        } catch (err) {
            status.database = 'error';
            status.healthy = false;
            status.details!.databaseError = String(err);
        }

        // Check Cache
        if (this.config.cacheProvider) {
            try {
                const testKey = `__health_check_${Date.now()}`;
                await this.config.cacheProvider.set(testKey, 1, 5);
                await this.config.cacheProvider.delete(testKey);
                status.cache = 'ok';
            } catch (err) {
                status.cache = 'error';
                status.healthy = false;
                status.details!.cacheError = String(err);
            }
        }

        return status;
    }
}

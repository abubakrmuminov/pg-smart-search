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
import { mapRowsToResult, buildFilterClauses, totalCountExpr, buildLimitClause, FilterMap } from '../core/result-mapper';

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
    /**
     * Optional column that stores the language code per row, used as an equality filter
     * against `SearchOptions.language` verbatim (not resolved/mapped). Its stored values
     * must therefore match whatever you pass as `language` -- if you pass ISO codes
     * ('ru', 'en', the documented convention, #E1), this column must store ISO codes too.
     */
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
    /**
     * Cache TTL in seconds for authentic empty results (path = 'miss').
     * Defaults to 60 seconds. Set to 0 to disable negative caching (#Turn16).
     */
    missTTL?: number;
    /** Optional structured logger */
    logger?: SearchLogger;
    /**
     * Maximum concurrent fuzzy queries allowed across the engine instance.
     * When slots are exhausted, fuzzy queries are immediately skipped without queuing (path = 'fuzzy_skipped').
     * Defaults to 5 (e.g. pool max 20 / 4).
     */
    maxFuzzyConcurrency?: number;
    /**
     * Timeout for fuzzy queries in milliseconds (default: 2000).
     * Handled via AbortSignal.timeout and pg_cancel_backend.
     */
    fuzzyTimeoutMs?: number;
    /**
     * Expected concurrency of search operations (default: 10).
     * Used by engine.warmup() to open 2x connections (hybrid searches run 2 queries concurrently).
     */
    expectedConcurrency?: number;
    /**
     * Optional dictionary-based fuzzy spelling correction configuration (#Turn11).
     * When configured, misspelled tokens are corrected via a single lateral batch
     * query against a pre-aggregated word dictionary instead of scanning all table texts.
     */
    dictionary?: DictionaryConfig;
    /**
     * Bounded scan depth for recency_pk queries (default: 100000).
     * Restricts backward index scan to `id > max(id) - recencyScanDepth` to prevent catastrophic B-Tree scans.
     */
    recencyScanDepth?: number;
    /**
     * Whether to fall back to classic trigram fuzzy search across the documents table
     * when both FTS and dictionary correction return 0 results.
     * Default: false (opt-in in v3.0.0 to prevent heavy trigram table scans).
     */
    enableFuzzyFallback?: boolean;
}

export interface DictionaryConfig {
    /** Name of the pre-aggregated dictionary table (e.g. 'documents_words') */
    table: string;
    /** Optional SymSpell symmetric delete variants table (default: `${table}_deletes`, #Turn17) */
    deletesTable?: string;
    /** Optional stemmed lexemes frequency table for stem routing (default: `${table}_lexemes`, #Turn17) */
    lexemeTable?: string;
    /** Trigram similarity threshold for candidate selection (default: 0.3) */
    threshold?: number;
    /** Minimum document frequency (ndoc) for candidate words (default: 2) */
    minNdoc?: number;
    /** Optional levenshtein tie-breaker if fuzzystrmatch extension is available (default: false) */
    useLevenshtein?: boolean;
    /** Document frequency threshold above which FTS uses ORDER BY id DESC without ts_rank (default: 2000, #Turn12) */
    frequentNdocThreshold?: number;
}

export interface SearchOptions {
    query: string;
    /**
     * ISO 639-1 language code (e.g. 'ru', 'en') -- drives FTS text search configuration
     * selection (mapped internally, #E1), the RU-specific layout/transliteration
     * fallbacks in hybridSearch, and (verbatim, unmapped) the `languageColumn` equality
     * filter if configured. A raw PostgreSQL ts_config name ('russian') also still works
     * for FTS, for backward compatibility, but won't trigger the RU-specific fallbacks.
     */
    language?: string;
    page?: number;
    limit?: number;
    filters?: FilterMap;
    /** Optional cursor (last seen ID) for keyset pagination (bypasses OFFSET) */
    cursor?: unknown;
    /** External signal to cancel the search */
    abortSignal?: AbortSignal;
    /** If true, skips the expensive COUNT(*) OVER() calculation (v1.3.1+) */
    skipTotalCount?: boolean;
    /** Optional ordering preference for FTS ('relevance' via ts_rank, 'recency' via (id + 0) DESC, 'recency_pk' via id DESC, or 'auto', #Turn12, #Turn13, #Turn18) */
    orderBy?: 'relevance' | 'recency' | 'recency_pk' | 'auto';
}

/** Health status returned by TrigramSearchEngine.health() */
export interface HealthStatus {
    healthy: boolean;
    database: 'ok' | 'error';
    cache: 'ok' | 'error' | 'disabled';
    details?: Record<string, unknown>;
}

/** Result of TrigramSearchEngine.verifyIndexes() (#D8) */
export interface IndexVerificationResult {
    /** True when no sequential scans were detected on any checked path. */
    ok: boolean;
    /** Human-readable descriptions of any Seq Scan (or check failure) found. */
    warnings: string[];
}

/** Maximum number of rows returned in a single query to protect against OOM */
const MAX_ROWS = 10_000;

/** How long hybridSearch waits for FTS before hedging with the standard path (#D2) */
const HYBRID_HEDGE_DELAY_MS = 25;

/** Pre-allocated static abort reason to avoid allocating DOMException and stack traces in V8 */
export const STATIC_ABORT_REASON = Object.freeze(new Error('SEARCH_ABORTED'));

/**
 * Tracks a single in-flight search shared by every caller that dedupes onto the same
 * cache key. `attachSubscriber` implements reference counting so that one caller's
 * cancellation only aborts the underlying query once *every* subscriber has cancelled (#B4).
 */
interface InFlightEntry {
    promise: Promise<SearchResult<any>>;
    attachSubscriber: (callerSignal?: AbortSignal) => void;
}

/**
 * In-memory LRU cache for dictionary metadata (word existence and lexeme document frequencies).
 * Eliminates redundant database round-trips for exact token verification and stem routing (#Turn18).
 */
export class DictionaryMetadataCache {
    private wordCache = new Map<string, { exists: boolean; ndoc: number }>();
    private lexemeCache = new Map<string, { lexeme: string; ndoc: number; ndoc_recent: number }>();
    private readonly maxEntries: number;
    public version: number = 1;

    constructor(maxEntries = 50_000) {
        this.maxEntries = maxEntries;
    }

    getWord(word: string): { exists: boolean; ndoc: number } | undefined {
        const key = word.toLowerCase();
        const entry = this.wordCache.get(key);
        if (entry) {
            this.wordCache.delete(key);
            this.wordCache.set(key, entry);
        }
        return entry;
    }

    setWord(word: string, exists: boolean, ndoc: number): void {
        const key = word.toLowerCase();
        if (this.wordCache.size >= this.maxEntries && !this.wordCache.has(key)) {
            const first = this.wordCache.keys().next().value;
            if (first !== undefined) this.wordCache.delete(first);
        }
        this.wordCache.set(key, { exists, ndoc });
    }

    getLexeme(lang: string, token: string): { lexeme: string; ndoc: number; ndoc_recent: number } | undefined {
        const key = `${lang}:${token.toLowerCase()}`;
        const entry = this.lexemeCache.get(key);
        if (entry) {
            this.lexemeCache.delete(key);
            this.lexemeCache.set(key, entry);
        }
        return entry;
    }

    setLexeme(lang: string, token: string, lexeme: string, ndoc: number, ndoc_recent: number): void {
        const key = `${lang}:${token.toLowerCase()}`;
        if (this.lexemeCache.size >= this.maxEntries && !this.lexemeCache.has(key)) {
            const first = this.lexemeCache.keys().next().value;
            if (first !== undefined) this.lexemeCache.delete(first);
        }
        this.lexemeCache.set(key, { lexeme, ndoc, ndoc_recent });
    }

    clear(): void {
        this.wordCache.clear();
        this.lexemeCache.clear();
        this.version++;
    }
}

export class TrigramSearchEngine {
    private inFlightRequests = new Map<string, InFlightEntry>();
    public readonly metrics = new MetricsCollector();
    public readonly dictCache = new DictionaryMetadataCache();
    private readonly liteStrategy: LiteStrategy;
    private readonly advancedStrategy: AdvancedStrategy;
    private readonly vectorStrategy: VectorStrategy;
    private readonly ftsStrategy: FTSStrategy;
    private activeFuzzyQueries = 0;

    public readonly quotedTableName: string;
    public readonly quotedIdCol: string;
    private readonly searchColumnsStr: string;
    private readonly cacheKeyPrefix: string;
    public readonly quotedDictTable?: string;
    public readonly quotedDeletesTable?: string;
    public readonly quotedLexTable?: string;

    /**
     * Resets the in-memory dictionary metadata cache (e.g. after dictionary rebuild).
     */
    public resetDictionaryCache(): void {
        this.dictCache.clear();
    }

    /**
     * Alias for resetDictionaryCache.
     */
    public clearDictionaryCache(): void {
        this.dictCache.clear();
    }

    /**
     * Non-blocking protection for fuzzy queries against connection pool exhaustion.
     * Reacts to real connection pool starvation (waiting connections or exhausted capacity).
     * If explicit maxFuzzyConcurrency is configured, enforces that threshold.
     * If getPoolStats is absent:
     *   - for classic text fuzzy (no dictionary): enforces default limit 5
     *   - when dictionary is configured: no artificial limit
     */
    private tryAcquireFuzzySlot(): boolean {
        if (this.config.maxFuzzyConcurrency !== undefined) {
            if (this.activeFuzzyQueries >= this.config.maxFuzzyConcurrency) {
                return false;
            }
        } else if (this.adapter.getPoolStats) {
            const stats = this.adapter.getPoolStats();
            // Reject fuzzy fallback if queries are already queued waiting for connections
            // or if the pool is fully leased with zero idle slots.
            if (stats.waiting > 0 || (stats.idle === 0 && stats.total >= stats.max)) {
                return false;
            }
        } else if (!this.config.dictionary) {
            // Default protection limit for heavy classic text fuzzy table scans
            const defaultLimit = 5;
            if (this.activeFuzzyQueries >= defaultLimit) {
                return false;
            }
        }
        this.activeFuzzyQueries++;
        return true;
    }

    private releaseFuzzySlot(): void {
        if (this.activeFuzzyQueries > 0) {
            this.activeFuzzyQueries--;
        }
    }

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

        // (#D3) Without ftsColumn, FTSStrategy builds to_tsvector(col1) || to_tsvector(col2)
        // on the fly. The CLI (`pg-smart-init`) only ever generates one GIN index PER
        // COLUMN, never a matching combined-expression index -- so that OR'd expression
        // can never use any of them and silently seq-scans on every hybrid/FTS search.
        // A single pre-computed `ftsColumn` (Turbo Mode) sidesteps this entirely (one
        // column, one matching index). Warn rather than throw: existing multi-column
        // configs still work today, just slower than they could.
        if (
            (this.config.tier === SearchTier.STANDARD) &&
            this.config.searchColumns.length > 1 &&
            !this.config.ftsColumn
        ) {
            this.config.logger?.warn(
                'Multi-column full-text search without ftsColumn will not use any index (seq scan). ' +
                'Set ftsColumn to a pre-computed tsvector column (Turbo Mode) covering all searchColumns.',
                { searchColumns: this.config.searchColumns, tier: this.config.tier },
            );
        }

        this.quotedTableName = SqlSanitizer.quoteIdentifier(this.config.tableName, 'tableName');
        this.quotedIdCol = SqlSanitizer.quoteIdentifier(this.config.idColumn || 'id', 'idColumn');
        this.searchColumnsStr = this.config.searchColumns.join(',');
        this.cacheKeyPrefix = `ss:v2:${this.config.tableName}:${this.config.tier || SearchTier.STANDARD}:${this.searchColumnsStr}:`;

        if (this.config.dictionary) {
            this.quotedDictTable = SqlSanitizer.quoteIdentifier(this.config.dictionary.table, 'dictionary.table');
            const delTable = this.config.dictionary.deletesTable ?? `${this.config.dictionary.table}_deletes`;
            this.quotedDeletesTable = SqlSanitizer.quoteIdentifier(delTable, 'dictionary.deletesTable');
            const baseTable = this.config.dictionary.table.replace(/_words$/, '');
            const lexTable = this.config.dictionary.lexemeTable ?? `${baseTable}_lexemes`;
            this.quotedLexTable = SqlSanitizer.quoteIdentifier(lexTable, 'dictionary.lexemeTable');
        }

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
        if (options.abortSignal?.aborted) {
            const aborted = this.emptyResult(page, limit, 'aborted') as unknown as SearchResult<T>;
            aborted.metadata = { ...aborted.metadata, aborted: true, path: 'aborted' };
            return aborted;
        }
        const trimmed = (query || '').trim();

        // Validation
        const validation = QueryProcessor.validate(trimmed, this.config.maxQueryLength);
        if (!validation.valid) {
            return this.emptyResult(page, limit, 'invalid_query');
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
            // Lazily allocated only if at least one caller provides an AbortSignal (#Turn17).
            let sharedController: AbortController | undefined;
            let refCount = 0;

            const attachSubscriber = (callerSignal?: AbortSignal) => {
                refCount++;
                if (!callerSignal) return;
                if (!sharedController) {
                    sharedController = new AbortController();
                }
                const onAbort = () => {
                    refCount--;
                    if (refCount <= 0 && sharedController) sharedController.abort();
                };
                if (callerSignal.aborted) onAbort();
                else callerSignal.addEventListener('abort', onAbort, { once: true });
            };

            attachSubscriber(options.abortSignal);
            const sharedSignal = sharedController ? sharedController.signal : undefined;

            const promise = (async (): Promise<SearchResult<T>> => {
                let results: SearchResult<T>;
                let strategyUsed: string;

                try {
                    // Tier-based routing
                    if (this.config.tier === SearchTier.LITE) {
                        strategyUsed = 'LITE';
                        results = await this.liteStrategy.search<T>(normalized, { ...options, page, limit, abortSignal: sharedSignal });
                        results.metadata = { ...results.metadata, path: 'lite' };
                    } else if (this.config.tier === SearchTier.ADVANCED) {
                        strategyUsed = 'ADVANCED';
                        results = await this.advancedStrategy.search<T>(normalized, { ...options, page, limit, abortSignal: sharedSignal });
                        results.metadata = { ...results.metadata, path: 'advanced' };
                    } else if (this.config.tier === SearchTier.VECTOR) {
                        strategyUsed = 'VECTOR';
                        results = await this.vectorStrategy.search<T>(normalized, { ...options, page, limit, abortSignal: sharedSignal });
                        results.metadata = { ...results.metadata, path: 'vector' };
                    } else {
                        // --- Hybrid Parallel Fast-Track Logic (Zombie Prevention) ---
                        strategyUsed = 'STANDARD+FTS';
                        results = await this.hybridSearch<T>(normalized, { ...options, page, limit, abortSignal: sharedSignal }, language);
                    }
                    this.metrics.recordSearch(strategyUsed);
                } catch (err: unknown) {
                    if (isAbortError(err)) {
                        // Tag as aborted ONLY if the caller explicitly provided an AbortSignal that was aborted
                        if (options.abortSignal?.aborted) {
                            const aborted = this.emptyResult(page, limit, 'aborted') as unknown as SearchResult<T>;
                            aborted.metadata = { ...aborted.metadata, aborted: true, path: 'aborted' };
                            return aborted;
                        }
                        // Internal cancellation (zombie branch or statement timeout) without caller cancellation:
                        return this.emptyResult(page, limit, 'miss') as unknown as SearchResult<T>;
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

                // --- Cache Write (#Turn10, #Turn16) ---
                // Never cache transient failures or cancelled queries:
                // fuzzy_skipped, fuzzy_timeout, or aborted queries.
                const skipCachePaths = ['fuzzy_skipped', 'fuzzy_timeout'];
                const isTransient =
                    skipCachePaths.includes(results.metadata?.path as string) ||
                    Boolean(results.metadata?.aborted);

                if (this.config.cacheProvider && !isTransient) {
                    const hasData = (results.pagination.total ?? 0) > 0 || results.data.length > 0;
                    const isAuthenticMiss = results.metadata?.path === 'miss' || (!hasData && !results.metadata?.path);

                    if (hasData) {
                        try {
                            await this.config.cacheProvider.set(cacheKey, results, this.config.defaultTTL);
                        } catch (err) {
                            this.config.logger?.warn('cache set failed', { error: String(err) });
                        }
                    } else if (isAuthenticMiss) {
                        // Negative caching: cache authentic misses with shorter TTL (default: 60s, #Turn16)
                        const missTTL = this.config.missTTL !== undefined ? this.config.missTTL : 60;
                        if (missTTL > 0) {
                            try {
                                await this.config.cacheProvider.set(cacheKey, results, missTTL);
                            } catch (err) {
                                this.config.logger?.warn('cache set miss failed', { error: String(err) });
                            }
                        }
                    }
                }

                // Invariant: Never return path: 'aborted' if caller did not supply an aborted signal
                if (results.metadata?.path === 'aborted' && !options.abortSignal?.aborted) {
                    results.metadata.path = 'miss';
                    delete results.metadata.aborted;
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
            this.metrics.recordDedupHit();
            entry.attachSubscriber(options.abortSignal);
        }

        return entry.promise as Promise<SearchResult<T>>;
    }
    /**
     * Resolves effective FTS ordering ('relevance' | 'recency' | 'recency_pk') based on
     * lexeme frequencies from the companion lexemes table.
     * Evaluates ALL tokens and strictly respects ndoc and ndoc_recent thresholds (#Turn19).
     */
    public async resolveEffectiveOrderBy(
        query: string,
        options: SearchOptions
    ): Promise<'relevance' | 'recency' | 'recency_pk'> {
        if (options.orderBy === 'relevance' || options.orderBy === 'recency' || options.orderBy === 'recency_pk') {
            return options.orderBy;
        }
        if (!this.config.dictionary) {
            return 'relevance';
        }

        const tokens = query.match(/[\p{L}\p{N}]+/gu) || [];
        const hasFilters = Boolean(options.filters && Object.keys(options.filters).length > 0) ||
            Boolean(this.config.languageColumn && options.language);

        // Any filters or languageColumn filter strictly forbid recency/recency_pk (#Turn19)
        if (tokens.length === 0 || hasFilters) {
            return 'relevance';
        }

        const thresholdN = this.config.dictionary.frequentNdocThreshold ?? 3000;
        const ftsLang = SqlSanitizer.validateLanguage(options.language);
        const lexTableQuoted = this.quotedLexTable;

        const missingTokens: string[] = [];
        const cachedNdocs: number[] = [];
        const cachedNdocsRecent: number[] = [];

        for (const tok of tokens) {
            const cached = this.dictCache.getLexeme(ftsLang, tok);
            if (cached !== undefined) {
                cachedNdocs.push(cached.ndoc);
                cachedNdocsRecent.push(cached.ndoc_recent);
            } else {
                missingTokens.push(tok);
            }
        }

        if (missingTokens.length > 0 && lexTableQuoted) {
            try {
                const freqRows = await this.adapter.query<{ tok: string; lex: string; ndoc: number; ndoc_recent: number }>(
                    `SELECT q.tok, q.lex, COALESCE(l.ndoc, 0)::int as ndoc, COALESCE(l.ndoc_recent, 0)::int as ndoc_recent
                     FROM (SELECT tok, (tsvector_to_array(to_tsvector($2::regconfig, tok)))[1] as lex FROM unnest($1::text[]) as tok) q
                     LEFT JOIN ${lexTableQuoted} l ON l.lexeme = q.lex`,
                    [missingTokens, ftsLang],
                    { signal: options.abortSignal },
                );
                for (const r of freqRows as any[]) {
                    const ndoc = Number(r.ndoc ?? r.min_ndoc ?? 0);
                    const ndocRecent = Number(r.ndoc_recent ?? 0);
                    const tok = r.tok ?? missingTokens[0];
                    const lex = r.lex ?? tok;
                    this.dictCache.setLexeme(ftsLang, tok, lex, ndoc, ndocRecent);
                    cachedNdocs.push(ndoc);
                    cachedNdocsRecent.push(ndocRecent);
                }
            } catch {
                // Fallback to word dictionary if lexTable is not available
                if (this.quotedDictTable) {
                    try {
                        const freqRows = await this.adapter.query<{ word: string; ndoc: number }>(
                            `SELECT word, ndoc FROM ${this.quotedDictTable} WHERE word = ANY($1)`,
                            [missingTokens],
                            { signal: options.abortSignal },
                        );
                        const foundMap = new Map(freqRows.map(r => [r.word.toLowerCase(), Number(r.ndoc)]));
                        for (const tok of missingTokens) {
                            const ndoc = foundMap.get(tok.toLowerCase()) ?? 0;
                            this.dictCache.setLexeme(ftsLang, tok, tok, ndoc, 0);
                            cachedNdocs.push(ndoc);
                            cachedNdocsRecent.push(0);
                        }
                    } catch {}
                }
            }
        }

        if (cachedNdocs.length === tokens.length) {
            const minNdoc = Math.min(...cachedNdocs);
            const minNdocRecent = Math.min(...cachedNdocsRecent);
            if (minNdoc > thresholdN) {
                // Ultra-frequent single token with confirmed recent density routes to recency_pk (id DESC)
                if (tokens.length === 1 && minNdoc >= 10000 && minNdocRecent >= 20) {
                    return 'recency_pk';
                }
                // Otherwise safe GIN bitmap scan via (id + 0) DESC
                return 'recency';
            }
        }

        return 'relevance';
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
        let path: string = 'miss';

        // Keyset pagination is only well-defined against the id-ordered standard path:
        // FTS/fuzzy ranking sorts by relevance, so racing them under a cursor would
        // silently overlap/drop rows across pages (#B10). Go straight to the strategy
        // that actually supports it instead of racing against ones that don't.
        if (options.cursor !== undefined && options.cursor !== null) {
            const cursorResult = await this.standardSearch<T>(normalized, options);
            cursorResult.metadata = { ...cursorResult.metadata, path: 'standard' };
            return cursorResult;
        }

        const { page = 1, limit = this.config.defaultLimit! } = options;

        const emptyFor = (): SearchResult<T> => ({
            data: [],
            pagination: { page, limit, total: 0, totalPages: 0, hasNext: false, hasPrev: false },
        });

        // =========================================================================
        // Path A: Deterministic Dictionary-Guided Routing (#Turn12, #Turn19)
        // Activated whenever `dictionary` is configured.
        // - Frequent queries (ndoc > frequentNdocThreshold) route to FTS with ORDER BY id DESC (recency)
        // - Non-frequent queries route to FTS with ts_rank (relevance)
        // - If FTS returns results, returns deterministically (no race with ILIKE)
        // - If FTS returns 0 rows, ILIKE and Dictionary Fuzzy run concurrently in parallel
        // =========================================================================
        if (this.config.dictionary) {
            const effectiveOrderBy = await this.resolveEffectiveOrderBy(normalized, options);

            const t0 = performance.now();
            let roundTrips = 1;

            // Run FTS first with deterministic ordering
            const tFtsStart = performance.now();
            let results = await this.ftsStrategy.search<T>(normalized, {
                ...options,
                orderBy: effectiveOrderBy,
            });
            const ftsFirstMs = performance.now() - tFtsStart;
            path = (results.metadata?.path as string) || (effectiveOrderBy === 'recency_pk' ? 'fts_recency_pk' : (effectiveOrderBy === 'recency' ? 'fts_recency' : 'fts_relevance'));

            let ilikeMs: number | undefined;
            let dictLookupMs: number | undefined;
            let ftsCorrectedMs: number | undefined;

            // If FTS returned 0 rows:
            // 4.a: Launch ILIKE (standard) immediately, in parallel with dictionary lookup (#Turn16)
            // Critical path: fts_first + max(ilike, dict + fts_corrected)
            if (results.data.length === 0) {
                const isRu = language === 'ru';
                const layoutQuery = isRu && /^[a-z0-9\s.,!?;:]+$/i.test(normalized) ? QueryProcessor.convertLayout(normalized) : null;

                const correctedController = new AbortController();
                if (options.abortSignal) {
                    options.abortSignal.addEventListener('abort', () => correctedController.abort(STATIC_ABORT_REASON), { once: true });
                }

                // 1. Launch standard (ILIKE) immediately
                const tIlikeStart = performance.now();
                const standardPromise = this.standardSearch<T>(normalized, options).then(res => {
                    ilikeMs = performance.now() - tIlikeStart;
                    if (res && res.data.length > 0) {
                        // Substring matched! Abort parallel dictionary correction search immediately
                        correctedController.abort(STATIC_ABORT_REASON);
                    }
                    return res;
                }).catch(err => {
                    if (isAbortError(err)) return null;
                    throw err;
                });

                // 2. Launch Dictionary lookup in parallel
                let dictOutcome: { correctedQuery: string; dictLookupMs: number; minNdoc: number } | null = null;
                let correctedFrom = normalized;

                const dictPromise = (async () => {
                    try {
                        dictOutcome = await this.lookupDictionaryCorrection(normalized, options);
                        if (!dictOutcome && layoutQuery) {
                            dictOutcome = await this.lookupDictionaryCorrection(layoutQuery, options);
                            if (dictOutcome) correctedFrom = layoutQuery;
                        }
                        if (dictOutcome) {
                            dictLookupMs = dictOutcome.dictLookupMs;
                        }
                        return dictOutcome;
                    } catch (err) {
                        if (isAbortError(err)) return null;
                        throw err;
                    }
                })();

                // 3. Chain fts_corrected immediately after dictionary lookup resolves
                const ftsCorrectedPromise = dictPromise.then(async (outcome) => {
                    if (!outcome || correctedController.signal.aborted) return null;

                    // Route fts_corrected strictly by lexeme frequency of corrected query! (#Turn19 Bug #1 fix)
                    const correctedOrderBy = await this.resolveEffectiveOrderBy(outcome.correctedQuery, options);

                    const tFtsCorrStart = performance.now();
                    try {
                        const res = await this.ftsStrategy.search<T>(outcome.correctedQuery, {
                            ...options,
                            orderBy: correctedOrderBy,
                            abortSignal: correctedController.signal,
                        });
                        ftsCorrectedMs = performance.now() - tFtsCorrStart;
                        return {
                            res,
                            correctedOrderBy,
                            minNdoc: outcome.minNdoc,
                            correctedQuery: outcome.correctedQuery,
                        };
                    } catch (err) {
                        if (isAbortError(err)) return null;
                        throw err;
                    }
                });

                // Await both standard and (dict + fts_corrected)
                const [standardRes, ftsCorrData] = await Promise.all([standardPromise, ftsCorrectedPromise]);

                // Priority Rule (#Turn14, #Turn15): exact substring (standard) beats typo correction
                if (standardRes && standardRes.data.length > 0) {
                    results = standardRes;
                    path = 'standard';
                    roundTrips = 2; // fts_first + standard
                } else if (ftsCorrData && ftsCorrData.res && ftsCorrData.res.data.length > 0) {
                    results = ftsCorrData.res;
                    results.metadata = {
                        ...results.metadata,
                        correctedFrom,
                        correctedQuery: ftsCorrData.correctedQuery,
                        minNdoc: ftsCorrData.minNdoc,
                        path: 'dictionary_fuzzy',
                        correctedOrderBy: ftsCorrData.correctedOrderBy,
                    };
                    path = 'dictionary_fuzzy';
                    roundTrips = 3; // fts_first + dict_lookup + fts_corrected
                } else {
                    roundTrips = 2;
                    if (this.config.enableFuzzyFallback) {
                        // Both returned 0, fallback to text fuzzy / RU fallbacks only if opt-in (#Turn19)
                        const corrected = isRu && /^[a-z0-9\s.,!?;:]+$/i.test(normalized)
                            ? QueryProcessor.convertLayout(normalized) : normalized;
                        const transliterated = isRu ? QueryProcessor.transliterate(normalized) : normalized;

                        const [fuzzyRes, layoutRes, translitRes] = await Promise.all([
                            this.fuzzySearch<T>(normalized, options),
                            corrected !== normalized ? this.fuzzySearch<T>(corrected, options) : null,
                            transliterated !== normalized ? this.fuzzySearch<T>(transliterated, options) : null,
                        ]);

                        if (fuzzyRes.data.length > 0) {
                            results = fuzzyRes;
                            path = 'fuzzy';
                        } else if (layoutRes && layoutRes.data.length > 0) {
                            results = layoutRes;
                            results.metadata = { ...results.metadata, correctedFrom: normalized };
                            path = 'layout';
                        } else if (translitRes && translitRes.data.length > 0) {
                            results = translitRes;
                            results.metadata = { ...results.metadata, transliteratedFrom: normalized };
                            path = 'translit';
                        } else {
                            if (
                                fuzzyRes.metadata?.path === 'fuzzy_timeout' ||
                                layoutRes?.metadata?.path === 'fuzzy_timeout' ||
                                translitRes?.metadata?.path === 'fuzzy_timeout'
                            ) {
                                path = 'fuzzy_timeout';
                            } else if (
                                fuzzyRes.metadata?.path === 'fuzzy_skipped' ||
                                layoutRes?.metadata?.path === 'fuzzy_skipped' ||
                                translitRes?.metadata?.path === 'fuzzy_skipped'
                            ) {
                                path = 'fuzzy_skipped';
                            } else {
                                path = 'miss';
                            }
                        }
                    } else {
                        path = 'miss';
                    }
                }
            }

            const totalMs = performance.now() - t0;
            const finalTimings: Record<string, number> = {
                total_ms: parseFloat(totalMs.toFixed(2)),
                fts_first_ms: parseFloat(ftsFirstMs.toFixed(2)),
            };
            if (ilikeMs !== undefined) finalTimings.ilike_ms = parseFloat(ilikeMs.toFixed(2));
            if (dictLookupMs !== undefined) finalTimings.dict_lookup_ms = parseFloat(dictLookupMs.toFixed(2));
            if (ftsCorrectedMs !== undefined) finalTimings.fts_corrected_ms = parseFloat(ftsCorrectedMs.toFixed(2));

            if (options.abortSignal?.aborted) {
                results.metadata = { ...results.metadata, aborted: true, path: 'aborted' };
            } else {
                results.metadata = {
                    ...results.metadata,
                    path,
                    roundTrips,
                    timings: finalTimings,
                };
            }
            return results;
        }

        // =========================================================================
        // Path B: Classic Hedged Hybrid Execution (No Dictionary Configured)
        // =========================================================================
        const internalController = new AbortController();
        if (options.abortSignal) {
            if (options.abortSignal.aborted) internalController.abort();
            else options.abortSignal.addEventListener('abort', () => internalController.abort(), { once: true });
        }
        const signal = internalController.signal;

        const guard = (p: Promise<SearchResult<T>>): Promise<SearchResult<T>> =>
            p.catch(err => {
                if (isAbortError(err)) return emptyFor();
                throw err;
            });

        const ftsGuarded = guard(this.ftsStrategy.search<T>(normalized, { ...options, abortSignal: signal }))
            .then(res => {
                if (res.data.length > 0) internalController.abort();
                return { res, from: 'fts' as const };
            });

        const runStandard = () => guard(this.standardSearch<T>(normalized, { ...options, abortSignal: signal }))
            .then(res => {
                if (res.data.length > 0) internalController.abort();
                return { res, from: 'standard' as const };
            });

        let standardGuarded: Promise<{ res: SearchResult<T>; from: 'standard' }>;
        if (this.config.ftsColumn) {
            standardGuarded = new Promise<{ res: SearchResult<T>; from: 'standard' }>((resolve) => {
                let started = false;
                const start = () => {
                    if (started) return;
                    started = true;
                    resolve(runStandard());
                };
                const timer = setTimeout(start, HYBRID_HEDGE_DELAY_MS);
                timer.unref?.();
                ftsGuarded.then(({ res }) => {
                    clearTimeout(timer);
                    if (res.data.length === 0) start();
                });
            });
        } else {
            standardGuarded = runStandard();
        }

        const winner = await Promise.race([ftsGuarded, standardGuarded]);
        let results = winner.res;

        if (results.data.length > 0) {
            path = winner.from;
        } else {
            const settled = await Promise.allSettled([ftsGuarded, standardGuarded]);
            const ftsOutcome = settled[0].status === 'fulfilled' ? settled[0].value : null;
            const standardOutcome = settled[1].status === 'fulfilled' ? settled[1].value : null;

            if (ftsOutcome && ftsOutcome.res.data.length > 0) {
                results = ftsOutcome.res;
                path = 'fts';
            } else if (standardOutcome && standardOutcome.res.data.length > 0) {
                results = standardOutcome.res;
                path = 'standard';
            } else {
                results = (standardOutcome?.res || ftsOutcome?.res || emptyFor());
            }
        }

        if (results.data.length === 0) {
            const isRu = language === 'ru';
            const corrected = isRu && /^[a-z0-9\s.,!?;:]+$/i.test(normalized)
                ? QueryProcessor.convertLayout(normalized) : normalized;
            const transliterated = isRu ? QueryProcessor.transliterate(normalized) : normalized;

            const [fuzzyRes, layoutRes, translitRes] = await Promise.all([
                this.fuzzySearch<T>(normalized, options),
                corrected !== normalized ? this.fuzzySearch<T>(corrected, options) : null,
                transliterated !== normalized ? this.fuzzySearch<T>(transliterated, options) : null,
            ]);

            if (fuzzyRes.data.length > 0) {
                results = fuzzyRes;
                path = 'fuzzy';
            } else if (layoutRes && layoutRes.data.length > 0) {
                results = layoutRes;
                results.metadata = { ...results.metadata, correctedFrom: normalized };
                path = 'layout';
            } else if (translitRes && translitRes.data.length > 0) {
                results = translitRes;
                results.metadata = { ...results.metadata, transliteratedFrom: normalized };
                path = 'translit';
            } else {
                if (
                    fuzzyRes.metadata?.path === 'fuzzy_timeout' ||
                    layoutRes?.metadata?.path === 'fuzzy_timeout' ||
                    translitRes?.metadata?.path === 'fuzzy_timeout'
                ) {
                    path = 'fuzzy_timeout';
                } else if (
                    fuzzyRes.metadata?.path === 'fuzzy_skipped' ||
                    layoutRes?.metadata?.path === 'fuzzy_skipped' ||
                    translitRes?.metadata?.path === 'fuzzy_skipped'
                ) {
                    path = 'fuzzy_skipped';
                } else {
                    path = 'miss';
                }
            }
        }

        if (options.abortSignal?.aborted) {
            results.metadata = { ...results.metadata, aborted: true, path: 'aborted' };
        } else {
            results.metadata = { ...results.metadata, path };
        }
        return results;
    }

    /**
     * Performs a parameterized ILIKE search across all search columns.
     *
     * (#D7) This is intentionally the same query LiteStrategy runs -- the "STANDARD" tier
     * isn't a different query, it's the same ILIKE running against a table that's
     * expected to have a `gin_trgm_ops` GIN index (created by the `pg-smart-init` CLI for
     * this tier). That index transparently accelerates `LIKE`/`ILIKE` pattern matching in
     * Postgres, not just the `%`/`<%` similarity operators, so the SQL doesn't need to
     * change to benefit from it -- LITE makes no such assumption and is meant for tables
     * without that index. If this ever needs to diverge further (e.g. ranking, not just
     * filtering), that's a real feature gap, not just a documentation one.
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
     * Looks up dictionary corrections for query tokens.
     * Fast path: B-Tree edit-1 variants (~0.2ms via idx_words_word).
     * Fallback path: GIN top-30 only if edit-1 returns 0 candidates (#Turn15).
     */
    public async lookupDictionaryCorrection(
        query: string,
        options: SearchOptions,
    ): Promise<{ correctedQuery: string; dictLookupMs: number; minNdoc: number } | null> {
        if (!this.config.dictionary) return null;

        const dict = this.config.dictionary;
        const dictTable = SqlSanitizer.quoteIdentifier(dict.table, 'dictionary.table');
        const minNdoc = dict.minNdoc ?? 2;

        const tokens = query.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
        if (tokens.length === 0) return null;

        const tLookup0 = performance.now();
        const startDb = Date.now();

        try {
            if (dict.deletesTable) {
                // 1. Fast in-memory / B-Tree exact-match check for query tokens (#Turn17, #Turn18)
                const missingTokens: string[] = [];
                const dictMap = new Map<string, number>();

                for (const tok of tokens) {
                    const cached = this.dictCache.getWord(tok);
                    if (cached !== undefined) {
                        if (cached.exists) dictMap.set(tok, cached.ndoc);
                    } else {
                        missingTokens.push(tok);
                    }
                }

                if (missingTokens.length > 0) {
                    const exactRows = await this.adapter.query<{ word: string; ndoc: number }>(
                        `SELECT word, ndoc FROM ${dictTable} WHERE word = ANY($1::text[]) AND ndoc >= $2`,
                        [missingTokens, minNdoc],
                        { signal: options.abortSignal },
                    );
                    this.metrics.recordDbLatency(Date.now() - startDb);

                    const foundSet = new Set<string>();
                    for (const r of exactRows) {
                        const w = r.word.toLowerCase();
                        dictMap.set(w, Number(r.ndoc));
                        foundSet.add(w);
                        this.dictCache.setWord(w, true, Number(r.ndoc));
                    }
                    for (const tok of missingTokens) {
                        if (!foundSet.has(tok.toLowerCase())) {
                            this.dictCache.setWord(tok.toLowerCase(), false, 0);
                        }
                    }
                }

                // If all tokens match dictionary exactly, no correction needed (#Turn17, #Turn18)
                if (tokens.every(t => dictMap.has(t))) {
                    return null;
                }

                const deletesTableQuoted = SqlSanitizer.quoteIdentifier(dict.deletesTable, 'dictionary.deletesTable');
                let hasCorrection = false;
                const finalTokens: string[] = [];

                for (const tok of tokens) {
                    // If token is exact match in dictionary, keep verbatim
                    if (dictMap.has(tok)) {
                        finalTokens.push(tok);
                        continue;
                    }

                    let candidateFound = false;

                    // 2. SymSpell lookup via deletes table (~10-15 variants instead of 500+ edit-1 variants, #Turn17)
                    try {
                        const symVariants = QueryProcessor.generateSymSpellVariants(tok);
                        const symRows = await this.adapter.query<{ word: string; ndoc: number }>(
                            `SELECT DISTINCT word, ndoc 
                             FROM ${deletesTableQuoted} 
                             WHERE delete_variant = ANY($1::text[]) AND ndoc >= $2`,
                            [symVariants, minNdoc],
                            { signal: options.abortSignal },
                        );

                        if (symRows.length > 0) {
                            const maxOsa = tok.length <= 4 ? 1 : 2;
                            const symCandidates = symRows
                                .map(c => ({
                                    word: c.word,
                                    ndoc: Number(c.ndoc),
                                    osa: QueryProcessor.osaDistance(tok, c.word),
                                }))
                                .filter(c => c.osa <= maxOsa);

                            if (symCandidates.length > 0) {
                                symCandidates.sort((a, b) => {
                                    if (a.osa !== b.osa) return a.osa - b.osa;
                                    return b.ndoc - a.ndoc;
                                });
                                const best = symCandidates[0].word;
                                dictMap.set(best.toLowerCase(), Number(symCandidates[0].ndoc));
                                if (best !== tok) hasCorrection = true;
                                finalTokens.push(best);
                                candidateFound = true;
                                continue;
                            }
                        }
                    } catch (symErr) {
                        if (isAbortError(symErr)) throw symErr;
                    }

                    // 3. Fallback to GIN top-30 ONLY if SymSpell returned 0 candidates (distance-2 typos)
                    if (!candidateFound && tok.length >= 3) {
                        const threshold = tok.length <= 6 ? 0.2 : (dict.threshold ?? 0.3);
                        const ginRows = await this.adapter.query<{ word: string; ndoc: number; sim: number }>(
                            `SELECT word, ndoc, similarity(word, $1) as sim
                             FROM ${dictTable}
                             WHERE word % $1 AND similarity(word, $1) >= $3 AND abs(length(word) - length($1)) <= 2 AND ndoc >= $2
                             ORDER BY similarity(word, $1) DESC
                             LIMIT 30`,
                            [tok, minNdoc, threshold],
                            {
                                signal: options.abortSignal,
                            },
                        );

                        const maxOsa = tok.length <= 4 ? 1 : 2;
                        const ginCandidates = ginRows
                            .map(c => ({
                                word: c.word,
                                ndoc: Number(c.ndoc),
                                sim: Number(c.sim),
                                osa: QueryProcessor.osaDistance(tok, c.word),
                            }))
                            .filter(c => c.osa <= maxOsa);

                        if (ginCandidates.length > 0) {
                            ginCandidates.sort((a, b) => {
                                if (a.osa !== b.osa) return a.osa - b.osa;
                                if (b.ndoc !== a.ndoc) return b.ndoc - a.ndoc;
                                return b.sim - a.sim;
                            });
                            const best = ginCandidates[0].word;
                            dictMap.set(best.toLowerCase(), Number(ginCandidates[0].ndoc));
                            if (best !== tok) hasCorrection = true;
                            finalTokens.push(best);
                            candidateFound = true;
                            continue;
                        }
                    }

                    // If no candidates found, keep original token
                    finalTokens.push(tok);
                }

                const dictLookupMs = performance.now() - tLookup0;
                if (!hasCorrection) return null;

                const correctedQuery = finalTokens.join(' ');
                if (correctedQuery === query) return null;

                const minNdocFound = Math.min(...finalTokens.map(t => dictMap.get(t.toLowerCase()) ?? 0));
                return { correctedQuery, dictLookupMs, minNdoc: minNdocFound };
            }

            // --- Classic Edit-1 B-Tree Path (when deletesTable is not configured) ---
            const editsPerToken = new Map<string, string[]>();
            const allWordsToCheck = new Set<string>();

            for (const tok of tokens) {
                allWordsToCheck.add(tok);
                const edits = QueryProcessor.generateEdit1Variants(tok);
                editsPerToken.set(tok, edits);
                for (const e of edits) allWordsToCheck.add(e);
            }

            // 1. Fast B-Tree lookup for tokens and all edit-1 variants (~0.2ms)
            const btreeRows = await this.adapter.query<{ word: string; ndoc: number }>(
                `SELECT word, ndoc FROM ${dictTable} WHERE word = ANY($1::text[]) AND ndoc >= $2`,
                [Array.from(allWordsToCheck), minNdoc],
                { signal: options.abortSignal },
            );
            this.metrics.recordDbLatency(Date.now() - startDb);

            const dictMap = new Map<string, number>();
            for (const r of btreeRows) {
                dictMap.set(r.word.toLowerCase(), Number(r.ndoc));
            }

            let hasCorrection = false;
            const finalTokens: string[] = [];

            for (const tok of tokens) {
                // If token is exact match in dictionary, keep verbatim
                if (dictMap.has(tok)) {
                    finalTokens.push(tok);
                    continue;
                }

                // Check edit-1 candidates in dictionary
                const edits = editsPerToken.get(tok) || [];
                const edit1Candidates = edits
                    .filter(e => dictMap.has(e))
                    .map(e => ({
                        word: e,
                        ndoc: dictMap.get(e) || 0,
                        osa: QueryProcessor.osaDistance(tok, e),
                    }))
                    .filter(c => c.osa <= (tok.length <= 4 ? 1 : 2));

                if (edit1Candidates.length > 0) {
                    edit1Candidates.sort((a, b) => {
                        if (a.osa !== b.osa) return a.osa - b.osa;
                        return b.ndoc - a.ndoc;
                    });
                    const best = edit1Candidates[0].word;
                    if (best !== tok) hasCorrection = true;
                    finalTokens.push(best);
                    continue;
                }

                // 2. Fallback to GIN top-30 ONLY if edit-1 returned 0 candidates (distance-2 typos)
                if (tok.length >= 3) {
                    const threshold = tok.length <= 6 ? 0.2 : (dict.threshold ?? 0.3);
                    const ginRows = await this.adapter.query<{ word: string; ndoc: number; sim: number }>(
                        `SELECT word, ndoc, similarity(word, $1) as sim
                         FROM ${dictTable}
                         WHERE word % $1 AND similarity(word, $1) >= $3 AND abs(length(word) - length($1)) <= 2 AND ndoc >= $2
                         ORDER BY similarity(word, $1) DESC
                         LIMIT 30`,
                        [tok, minNdoc, threshold],
                        {
                            signal: options.abortSignal,
                        },
                    );

                    const maxOsa = tok.length <= 4 ? 1 : 2;
                    const ginCandidates = ginRows
                        .map(c => ({
                            word: c.word,
                            ndoc: Number(c.ndoc),
                            sim: Number(c.sim),
                            osa: QueryProcessor.osaDistance(tok, c.word),
                        }))
                        .filter(c => c.osa <= maxOsa);

                    if (ginCandidates.length > 0) {
                        ginCandidates.sort((a, b) => {
                            if (a.osa !== b.osa) return a.osa - b.osa;
                            if (b.ndoc !== a.ndoc) return b.ndoc - a.ndoc;
                            return b.sim - a.sim;
                        });
                        const best = ginCandidates[0].word;
                        dictMap.set(best.toLowerCase(), Number(ginCandidates[0].ndoc));
                        if (best !== tok) hasCorrection = true;
                        finalTokens.push(best);
                        continue;
                    }
                }

                // If no candidates found, keep original token
                finalTokens.push(tok);
            }

            const dictLookupMs = performance.now() - tLookup0;
            if (!hasCorrection) return null;

            const correctedQuery = finalTokens.join(' ');
            if (correctedQuery === query) return null;

            const minNdocFound = Math.min(...finalTokens.map(t => dictMap.get(t.toLowerCase()) ?? 0));
            return { correctedQuery, dictLookupMs, minNdoc: minNdocFound };
        } catch (err) {
            if (isAbortError(err)) throw err;
            this.config.logger?.warn('dictionary lookup failed', { error: String(err) });
            return null;
        }
    }

    /**
     * Convenience wrapper around lookupDictionaryCorrection + ftsStrategy.search
     */
    private async dictionaryFuzzySearch<T>(
        query: string,
        options: SearchOptions,
    ): Promise<SearchResult<T> | null> {
        const outcome = await this.lookupDictionaryCorrection(query, options);
        if (!outcome) return null;
        const correctedOrderBy = await this.resolveEffectiveOrderBy(outcome.correctedQuery, options);
        const tCorrected0 = performance.now();
        const ftsRes = await this.ftsStrategy.search<T>(outcome.correctedQuery, {
            ...options,
            orderBy: correctedOrderBy,
        });
        const ftsCorrectedMs = performance.now() - tCorrected0;
        if (ftsRes.data.length > 0) {
            ftsRes.metadata = {
                ...ftsRes.metadata,
                correctedFrom: query,
                path: 'dictionary_fuzzy',
                dict_lookup_ms: parseFloat(outcome.dictLookupMs.toFixed(2)),
                fts_corrected_ms: parseFloat(ftsCorrectedMs.toFixed(2)),
            };
            return ftsRes;
        }
        return null;
    }

    /**
     * Performs a fuzzy word-similarity search using pg_trgm.
     */
    private async fuzzySearch<T>(query: string, options: SearchOptions): Promise<SearchResult<T>> {
        const { page = 1, limit = 20, filters = {} } = options;

        if (!this.tryAcquireFuzzySlot()) {
            this.config.logger?.warn?.('fuzzySearch skipped due to concurrency limit', {
                active: this.activeFuzzyQueries,
                max: this.config.maxFuzzyConcurrency ?? 5,
            });
            const skippedRes = this.emptyResult(page, limit) as unknown as SearchResult<T>;
            skippedRes.metadata = { ...skippedRes.metadata, path: 'fuzzy_skipped' };
            return skippedRes;
        }

        try {
            const threshold = ThresholdCalculator.calculate(query);
            const skip = options.cursor ? 0 : (page - 1) * limit;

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

            // Candidate pre-filter using <% operator without redundant ILIKE branch (#Turn6 Fix 1a, #Turn8)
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
            // and not re-evaluated during ORDER BY or filtering (#Turn6 Fix 1a, #Turn8).
            const sql = `
                WITH candidates AS MATERIALIZED (
                    SELECT t.*, ${maxSimScore} AS relevance
                    FROM ${table} t
                    WHERE (${prefilter}) ${where}
                )
                SELECT * ${selectExtra}
                FROM candidates
                WHERE relevance >= $${thresholdIdx}
                ORDER BY relevance DESC
                ${limitClause.clause}
            `;

            const timeoutMs = this.config.fuzzyTimeoutMs ?? 2000;
            const timeoutController = new AbortController();
            let timeoutTimer: NodeJS.Timeout | undefined;
            const combinedSignal = options.abortSignal
                ? AbortSignal.any([options.abortSignal, timeoutController.signal])
                : timeoutController.signal;

            const startDb = Date.now();
            try {
                timeoutTimer = setTimeout(() => {
                    timeoutController.abort(STATIC_ABORT_REASON);
                }, timeoutMs);

                const rows = await this.adapter.query<Record<string, unknown>>(sql, params as unknown[], {
                    signal: combinedSignal,
                    settings: { 'pg_trgm.word_similarity_threshold': String(threshold) },
                });
                this.metrics.recordDbLatency(Date.now() - startDb);
                return mapRowsToResult<T>(rows, page, limit);
            } catch (err) {
                if (isAbortError(err)) {
                    if (timeoutController.signal.aborted && !options.abortSignal?.aborted) {
                        this.config.logger?.warn?.('fuzzySearch timed out', { query, timeoutMs });
                        const timeoutRes = this.emptyResult(page, limit) as unknown as SearchResult<T>;
                        timeoutRes.metadata = { ...timeoutRes.metadata, path: 'fuzzy_timeout' };
                        return timeoutRes;
                    }
                    if (options.abortSignal?.aborted) {
                        const abortedRes = this.emptyResult(page, limit, 'aborted') as unknown as SearchResult<T>;
                        abortedRes.metadata = { ...abortedRes.metadata, aborted: true, path: 'aborted' };
                        return abortedRes;
                    }
                    return this.emptyResult(page, limit, 'miss') as unknown as SearchResult<T>;
                }
                throw err;
            } finally {
                if (timeoutTimer) clearTimeout(timeoutTimer);
            }
        } finally {
            this.releaseFuzzySlot();
        }
    }


    private generateCacheKey(query: string, options: SearchOptions): string {
        const { language = 'en', page = 1, limit = this.config.defaultLimit!, filters = {}, cursor, skipTotalCount } = options;
        const filterStr = (!filters || Object.keys(filters).length === 0)
            ? '{}'
            : JSON.stringify(
                Object.keys(filters).sort().reduce((acc, k) => {
                    acc[k] = (filters as Record<string, unknown>)[k];
                    return acc;
                }, {} as Record<string, unknown>)
            );
        const cursorStr = cursor === undefined || cursor === null ? '' : String(cursor);
        const skipTotalStr = skipTotalCount === undefined ? 'u' : String(skipTotalCount);

        // v2: includes cursor/tier/skipTotalCount/searchColumns to avoid cross-contamination
        // between requests that previously collapsed onto the same key (#B1).
        const raw = `${this.cacheKeyPrefix}${query}:${language}:${page}:${limit}:${cursorStr}:${skipTotalStr}:${filterStr}`;

        if (raw.length <= 200) return raw;
        return `ss:v2:h:${this.config.tableName}:${createHash('sha1').update(raw).digest('hex')}`;
    }


    private emptyResult(page: number, limit: number, path: string = 'miss'): SearchResult<never> {
        return {
            data: [],
            pagination: { page, limit, total: 0, totalPages: 0, hasNext: false, hasPrev: false },
            metadata: { path }
        };
    }

    /**
     * Pre-warms database connections and relcache/catcache on the configured table
     * to eliminate cold-start spikes (#Turn6, #Turn9, #Turn10).
     */
    async warmup(expectedConcurrency?: number): Promise<void> {
        const concurrency = expectedConcurrency ?? this.config.expectedConcurrency ?? 10;
        const connections = 2 * concurrency;
        const table = SqlSanitizer.quoteIdentifier(this.config.tableName, 'tableName');
        await this.adapter.warmup?.(connections, `SELECT 1 FROM ${table} LIMIT 1`);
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

    /**
     * Diagnostic check (#D8): runs EXPLAIN against a representative query for each SQL
     * path the configured tier actually uses, and flags any that resolve to a sequential
     * scan -- e.g. a missing index, or the multi-column FTS/index mismatch warned about
     * at construction time (#D3). Intended for manual use in development/CI, not the hot
     * path: it issues real EXPLAIN queries against the database.
     *
     * @param sampleQuery - Placeholder search term used to build representative queries
     * (default: 'sample'). The exact value doesn't matter -- EXPLAIN (without ANALYZE)
     * reports the planner's chosen scan type without executing the query.
     */
    async verifyIndexes(sampleQuery = 'sample'): Promise<IndexVerificationResult> {
        const warnings: string[] = [];
        const table = SqlSanitizer.quoteIdentifier(this.config.tableName, 'tableName');

        const checkPlan = async (label: string, sql: string, params: unknown[]): Promise<void> => {
            try {
                const rows = await this.adapter.query<Record<string, unknown>>(`EXPLAIN ${sql}`, params);
                const planText = rows.map(r => Object.values(r)[0]).join('\n');
                if (/Seq Scan/i.test(planText)) {
                    warnings.push(
                        `${label}: sequential scan on "${this.config.tableName}" -- check that the ` +
                        `expected index exists and its expression matches the generated SQL exactly.`
                    );
                }
            } catch (err) {
                warnings.push(`${label}: could not verify (${(err as Error).message})`);
            }
        };

        if (this.config.tier === SearchTier.LITE || this.config.tier === SearchTier.STANDARD) {
            const searchOR = this.config.searchColumns
                .map(col => `${SqlSanitizer.quoteIdentifier(col)} ILIKE '%' || $1 || '%'`)
                .join(' OR ');
            await checkPlan('ILIKE path', `SELECT * FROM ${table} WHERE (${searchOR}) LIMIT 20`, [sampleQuery]);
        }

        if (this.config.tier === SearchTier.STANDARD) {
            const language = SqlSanitizer.validateLanguage(undefined);
            const searchTarget = this.config.ftsColumn
                ? SqlSanitizer.quoteIdentifier(this.config.ftsColumn)
                : this.config.searchColumns
                    .map(col => `to_tsvector('${language}', coalesce(${SqlSanitizer.quoteIdentifier(col)}, ''))`)
                    .join(' || ');
            await checkPlan(
                'FTS path',
                `SELECT * FROM ${table} WHERE (${searchTarget}) @@ websearch_to_tsquery('${language}', $1) LIMIT 20`,
                [sampleQuery],
            );
        }

        if (this.config.tier === SearchTier.ADVANCED) {
            const col0 = SqlSanitizer.quoteIdentifier(this.config.searchColumns[0]);
            await checkPlan('ADVANCED word_similarity path', `SELECT * FROM ${table} WHERE $1 <% ${col0} LIMIT 20`, [sampleQuery]);
        }

        if (this.config.tier === SearchTier.VECTOR) {
            warnings.push('VECTOR tier: verifyIndexes() does not check pgvector index usage yet -- verify HNSW/IVFFlat indexes manually.');
        }

        const ok = warnings.length === 0;
        if (!ok) {
            this.config.logger?.warn('verifyIndexes found potential index issues', { warnings });
        }
        return { ok, warnings };
    }
}

import { TrigramSearchEngine, SearchTier, TrigramEngineConfig } from '../../src/engines/trigram-engine';
import { DatabaseAdapter, SearchResult } from '../../src/adapters/base-adapter';
import { MemoryCacheProvider } from '../../src/providers/cache-provider';
import { SqlInjectionError } from '../../src/core/sql-sanitizer';
import { UnsupportedCursorError } from '../../src/core/result-mapper';

/** Creates a minimal mock DatabaseAdapter */
function createMockAdapter(rows: Record<string, unknown>[] = []): jest.Mocked<DatabaseAdapter> {
    return {
        query: jest.fn().mockResolvedValue(rows),
        execute: jest.fn().mockResolvedValue(undefined),
        transaction: jest.fn().mockImplementation(async (cb: (a: DatabaseAdapter) => Promise<unknown>) => cb(createMockAdapter(rows))),
    };
}

const BASE_CONFIG: TrigramEngineConfig = {
    tableName: 'articles',
    searchColumns: ['title', 'body'],
    tier: SearchTier.LITE,
};

describe('TrigramSearchEngine — constructor validation (#15)', () => {
    it('throws for empty tableName', () => {
        expect(() => new TrigramSearchEngine(createMockAdapter(), { ...BASE_CONFIG, tableName: '' }))
            .toThrow();
    });

    it('throws for invalid tableName with SQL injection', () => {
        expect(() => new TrigramSearchEngine(createMockAdapter(), {
            ...BASE_CONFIG,
            tableName: 'users; DROP TABLE users--',
        })).toThrow(SqlInjectionError);
    });

    it('throws for empty searchColumns array', () => {
        expect(() => new TrigramSearchEngine(createMockAdapter(), {
            ...BASE_CONFIG,
            searchColumns: [],
        })).toThrow();
    });

    it('throws for invalid column name in searchColumns', () => {
        expect(() => new TrigramSearchEngine(createMockAdapter(), {
            ...BASE_CONFIG,
            searchColumns: ['title', 'bad col'],
        })).toThrow(SqlInjectionError);
    });

    it('constructs successfully with valid config', () => {
        expect(() => new TrigramSearchEngine(createMockAdapter(), BASE_CONFIG)).not.toThrow();
    });
});

describe('TrigramSearchEngine — multi-column FTS without ftsColumn warns (#D3)', () => {
    it('warns on STANDARD tier with multiple searchColumns and no ftsColumn', () => {
        const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
        new TrigramSearchEngine(createMockAdapter(), { ...BASE_CONFIG, tier: SearchTier.STANDARD, logger });

        expect(logger.warn).toHaveBeenCalledWith(
            expect.stringContaining('will not use any index'),
            expect.objectContaining({ searchColumns: ['title', 'body'] }),
        );
    });

    it('does not warn when ftsColumn is configured', () => {
        const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
        new TrigramSearchEngine(createMockAdapter(), {
            ...BASE_CONFIG, tier: SearchTier.STANDARD, ftsColumn: 'search_vector', logger,
        });

        expect(logger.warn).not.toHaveBeenCalled();
    });

    it('does not warn for a single search column', () => {
        const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
        new TrigramSearchEngine(createMockAdapter(), {
            ...BASE_CONFIG, tier: SearchTier.STANDARD, searchColumns: ['title'], logger,
        });

        expect(logger.warn).not.toHaveBeenCalled();
    });
});

describe('TrigramSearchEngine — pagination clamping (#18)', () => {
    it('clamps page to minimum 1', async () => {
        const adapter = createMockAdapter([{ total_count: 0 }]);
        const engine = new TrigramSearchEngine(adapter, BASE_CONFIG);
        // page: -5 should be clamped to 1
        const result = await engine.search({ query: 'hello', page: -5, limit: 10 });
        expect(result.pagination.page).toBe(1);
    });

    it('clamps limit to maxLimit (default 1000)', async () => {
        const adapter = createMockAdapter([{ total_count: 0 }]);
        const engine = new TrigramSearchEngine(adapter, BASE_CONFIG);
        const result = await engine.search({ query: 'hello', page: 1, limit: 99999 });
        expect(result.pagination.limit).toBeLessThanOrEqual(1000);
    });

    it('clamps limit to minimum 1', async () => {
        const adapter = createMockAdapter([{ total_count: 0 }]);
        const engine = new TrigramSearchEngine(adapter, BASE_CONFIG);
        const result = await engine.search({ query: 'hello', page: 1, limit: 0 });
        expect(result.pagination.limit).toBeGreaterThanOrEqual(1);
    });
});

describe('TrigramSearchEngine — limit+1 probe & parameterized LIMIT/OFFSET (#C5/#C6)', () => {
    it('reports hasNext via the probe row end-to-end and never leaks it into data', async () => {
        const limit = 2;
        // 3 rows = limit + 1 probe row that must be trimmed off.
        const rows = [{ id: 1 }, { id: 2 }, { id: 3 }];
        const adapter = createMockAdapter(rows);
        const engine = new TrigramSearchEngine(adapter, { ...BASE_CONFIG, tier: SearchTier.LITE });

        const result = await engine.search({ query: 'hello', limit });

        expect(result.data).toHaveLength(limit);
        expect(result.pagination.hasNext).toBe(true);
        expect(result.pagination.total).toBeUndefined();
    });

    it('binds LIMIT/OFFSET as query parameters rather than interpolating literals', async () => {
        const adapter = createMockAdapter([{ id: 1 }]);
        const engine = new TrigramSearchEngine(adapter, { ...BASE_CONFIG, tier: SearchTier.LITE });

        await engine.search({ query: 'hello', page: 3, limit: 10 });

        const [sql, params] = (adapter.query as jest.Mock).mock.calls[0];
        expect(sql).not.toMatch(/LIMIT\s+\d/);
        expect(sql).not.toMatch(/OFFSET\s+\d/);
        expect(sql).toMatch(/LIMIT \$\d+ OFFSET \$\d+/);
        // limit+1 probe (11) and OFFSET = (page-1)*limit = 20
        expect(params).toEqual(expect.arrayContaining([11, 20]));
    });
});

describe('TrigramSearchEngine — metrics coverage across strategies (#B9)', () => {
    it('records DB latency for LITE tier (not just STANDARD)', async () => {
        const adapter = createMockAdapter([{ total_count: 0 }]);
        const engine = new TrigramSearchEngine(adapter, { ...BASE_CONFIG, tier: SearchTier.LITE });
        await engine.search({ query: 'hello' });
        expect(engine.metrics.getSummary().dbLatencies.length).toBeGreaterThan(0);
    });

    it('records DB latency for ADVANCED tier', async () => {
        const adapter = createMockAdapter([{ total_count: 0 }]);
        const engine = new TrigramSearchEngine(adapter, { ...BASE_CONFIG, tier: SearchTier.ADVANCED });
        await engine.search({ query: 'hello' });
        expect(engine.metrics.getSummary().dbLatencies.length).toBeGreaterThan(0);
    });

    it('does not count a plain DB failure as a providerError', async () => {
        const adapter = createMockAdapter();
        adapter.query.mockRejectedValue(new Error('connection refused'));
        const engine = new TrigramSearchEngine(adapter, { ...BASE_CONFIG, tier: SearchTier.LITE });

        await expect(engine.search({ query: 'hello' })).rejects.toThrow('connection refused');

        const summary = engine.metrics.getSummary();
        expect(summary.searchErrors).toBe(1);
        expect(summary.providerErrors).toBe(0);
    });
});

describe('TrigramSearchEngine — cache behavior', () => {
    it('returns cached result without calling adapter', async () => {
        const adapter = createMockAdapter();
        const cache = new MemoryCacheProvider();
        const engine = new TrigramSearchEngine(adapter, { ...BASE_CONFIG, cacheProvider: cache });

        // Pre-populate cache
        const fakeResult: SearchResult = {
            data: [{ id: 1, title: 'cached' }],
            pagination: { page: 1, limit: 20, total: 1, totalPages: 1, hasNext: false, hasPrev: false },
        };
        await cache.set('ss:v2:articles:LITE:title,body:hello:en:1:20::u:{}', fakeResult, 60);

        const result = await engine.search({ query: 'hello' });
        expect(result.data).toEqual(fakeResult.data);
        expect(adapter.query).not.toHaveBeenCalled();
    });

    it('does not collide across different cursors (#B1)', async () => {
        const adapter = createMockAdapter([{ id: 2, total_count: 0 }]);
        const cache = new MemoryCacheProvider();
        const engine = new TrigramSearchEngine(adapter, { ...BASE_CONFIG, cacheProvider: cache });

        await engine.search({ query: 'hello', cursor: 100 });
        // A different cursor must be a cache miss, not a hit on page 1's key.
        adapter.query.mockResolvedValueOnce([{ id: 3, total_count: 0 }]);
        await engine.search({ query: 'hello', cursor: 200 });

        expect(adapter.query).toHaveBeenCalledTimes(2);
    });

    it('does not collide across different tiers (#B1)', async () => {
        const adapter = createMockAdapter([{ total_count: 0 }]);
        const cache = new MemoryCacheProvider();
        const liteEngine = new TrigramSearchEngine(adapter, { ...BASE_CONFIG, tier: SearchTier.LITE, cacheProvider: cache });
        const advancedEngine = new TrigramSearchEngine(adapter, { ...BASE_CONFIG, tier: SearchTier.ADVANCED, cacheProvider: cache });

        await liteEngine.search({ query: 'hello' });
        await advancedEngine.search({ query: 'hello' });

        // Both tiers query directly (AdvancedStrategy dropped its transaction wrapper as
        // part of #D1); the point of this test is that LITE and ADVANCED don't share a
        // cache entry -- if they collided, the second call would be a cache hit and
        // adapter.query would only have been called once.
        expect(adapter.query).toHaveBeenCalledTimes(2);
    });
});

describe('TrigramSearchEngine — verifyIndexes (#D8)', () => {
    function createExplainAdapter(planLines: string[]): jest.Mocked<DatabaseAdapter> {
        return {
            query: jest.fn().mockResolvedValue(planLines.map(line => ({ 'QUERY PLAN': line }))),
            execute: jest.fn().mockResolvedValue(undefined),
            transaction: jest.fn(),
        };
    }

    it('reports ok:true when no Seq Scan appears in any checked plan', async () => {
        const adapter = createExplainAdapter(['Bitmap Heap Scan on articles', '  ->  Bitmap Index Scan on idx_articles_fts']);
        const engine = new TrigramSearchEngine(adapter, { ...BASE_CONFIG, tier: SearchTier.STANDARD, ftsColumn: 'search_vector' });

        const result = await engine.verifyIndexes();

        expect(result.ok).toBe(true);
        expect(result.warnings).toEqual([]);
    });

    it('reports ok:false and a warning when EXPLAIN shows a Seq Scan', async () => {
        const adapter = createExplainAdapter(['Seq Scan on articles', '  Filter: ...']);
        const engine = new TrigramSearchEngine(adapter, { ...BASE_CONFIG, tier: SearchTier.LITE });

        const result = await engine.verifyIndexes();

        expect(result.ok).toBe(false);
        expect(result.warnings.some(w => w.includes('sequential scan'))).toBe(true);
    });

    it('warns unconditionally for VECTOR tier (index type not checked)', async () => {
        const adapter = createExplainAdapter(['Index Scan']);
        const engine = new TrigramSearchEngine(adapter, {
            ...BASE_CONFIG,
            tier: SearchTier.VECTOR,
            vectorProvider: { generateEmbedding: jest.fn(), getDimensions: () => 3 },
        });

        const result = await engine.verifyIndexes();

        expect(result.ok).toBe(false);
        expect(result.warnings.some(w => w.includes('VECTOR tier'))).toBe(true);
    });
});

describe('TrigramSearchEngine — invalid filter keys (#19)', () => {
    it('throws SqlInjectionError for filter key with SQL injection', async () => {
        const adapter = createMockAdapter();
        const engine = new TrigramSearchEngine(adapter, BASE_CONFIG);
        await expect(
            engine.search({ query: 'hello', filters: { "'; DROP TABLE articles--": 'value' } })
        ).rejects.toThrow(/Invalid filter key/);
    });
});

describe('TrigramSearchEngine — health check (#31)', () => {
    it('returns healthy:true when DB responds', async () => {
        const adapter = createMockAdapter([{ '?column?': 1 }]);
        const engine = new TrigramSearchEngine(adapter, BASE_CONFIG);
        const status = await engine.health();
        expect(status.healthy).toBe(true);
        expect(status.database).toBe('ok');
        expect(status.cache).toBe('disabled');
    });

    it('returns healthy:false when DB throws', async () => {
        const adapter = createMockAdapter();
        adapter.query.mockRejectedValue(new Error('connection refused'));
        const engine = new TrigramSearchEngine(adapter, BASE_CONFIG);
        const status = await engine.health();
        expect(status.healthy).toBe(false);
        expect(status.database).toBe('error');
    });

    it('reports cache status when cache is configured', async () => {
        const adapter = createMockAdapter([{ '?column?': 1 }]);
        const engine = new TrigramSearchEngine(adapter, {
            ...BASE_CONFIG,
            cacheProvider: new MemoryCacheProvider(),
        });
        const status = await engine.health();
        expect(status.cache).toBe('ok');
    });
});

describe('TrigramSearchEngine — abort signal handling', () => {
    it('links an external abortSignal into the internal controller instead of using it directly (#B3)', async () => {
        let capturedSignal: AbortSignal | undefined;
        const adapter: jest.Mocked<DatabaseAdapter> = {
            query: jest.fn().mockImplementation(
                (_sql: string, _params: unknown[], opts?: { signal?: AbortSignal }) => {
                    if (!capturedSignal) capturedSignal = opts?.signal;
                    return Promise.resolve([{ id: 1, total_count: 1 }]);
                },
            ),
            execute: jest.fn().mockResolvedValue(undefined),
            transaction: jest.fn(),
        };
        const engine = new TrigramSearchEngine(adapter, { ...BASE_CONFIG, tier: SearchTier.LITE });

        const controller = new AbortController();
        await engine.search({ query: 'hello', abortSignal: controller.signal });

        expect(capturedSignal).toBeDefined();
        // Must be a distinct (linked) signal, not the caller's raw signal, otherwise
        // Zombie Query Prevention's internalController.abort() is a no-op (#B3).
        expect(capturedSignal).not.toBe(controller.signal);
        expect(capturedSignal!.aborted).toBe(false);

        controller.abort();
        expect(capturedSignal!.aborted).toBe(true);
    });

    it('does not cancel other subscribers sharing an in-flight request when only one caller aborts (#B4)', async () => {
        let resolveQuery!: (rows: Record<string, unknown>[]) => void;
        const adapter: jest.Mocked<DatabaseAdapter> = {
            query: jest.fn().mockImplementation(
                (_sql: string, _params: unknown[], opts?: { signal?: AbortSignal }) => {
                    return new Promise((resolve, reject) => {
                        opts?.signal?.addEventListener('abort', () => {
                            reject(Object.assign(new Error('AbortError'), { name: 'AbortError' }));
                        }, { once: true });
                        resolveQuery = resolve;
                    });
                },
            ),
            execute: jest.fn().mockResolvedValue(undefined),
            transaction: jest.fn(),
        };
        const engine = new TrigramSearchEngine(adapter, { ...BASE_CONFIG, tier: SearchTier.LITE });

        const controllerA = new AbortController();
        const resultAPromise = engine.search({ query: 'shared', abortSignal: controllerA.signal });
        const resultBPromise = engine.search({ query: 'shared' }); // no signal of its own

        // Both calls must dedupe onto a single physical query.
        expect(adapter.query).toHaveBeenCalledTimes(1);

        // Caller A cancels; caller B is still an active subscriber and never asked to cancel,
        // so the shared query must NOT actually be aborted.
        controllerA.abort();
        resolveQuery([{ id: 1, total_count: 1 }]);

        const [resultA, resultB] = await Promise.all([resultAPromise, resultBPromise]);

        expect(resultB.data).toEqual([{ id: 1, total_count: 1 }]);
        expect(resultB.metadata?.aborted).toBeUndefined();
        expect(resultA.data).toEqual([{ id: 1, total_count: 1 }]);
    });

    it('tags a genuinely aborted search with metadata.aborted (#B11)', async () => {
        const adapter: jest.Mocked<DatabaseAdapter> = {
            query: jest.fn().mockRejectedValue(Object.assign(new Error('AbortError'), { name: 'AbortError' })),
            execute: jest.fn().mockResolvedValue(undefined),
            transaction: jest.fn(),
        };
        const engine = new TrigramSearchEngine(adapter, { ...BASE_CONFIG, tier: SearchTier.LITE });

        const controller = new AbortController();
        controller.abort();
        const result = await engine.search({ query: 'hello', abortSignal: controller.signal });

        expect(result.data).toEqual([]);
        expect(result.metadata?.aborted).toBe(true);
    });
});

describe('TrigramSearchEngine — hybrid search race (STANDARD tier)', () => {
    /** Distinguishes the FTS query (contains ts_rank) from the standard ILIKE query. */
    function createHybridAdapter(ftsRows: Record<string, unknown>[]): jest.Mocked<DatabaseAdapter> {
        const query = jest.fn().mockImplementation((sql: string) => {
            if (sql.includes('ts_rank')) {
                // Resolves slightly later than the standard branch's rejection below, so the
                // race deterministically exercises the "loser rejects first" ordering (#B5).
                return new Promise((resolve) => setTimeout(() => resolve(ftsRows), 5));
            }
            // Simulate the standard branch being cancelled by Zombie Query Prevention
            // after FTS already won the race and found data.
            return Promise.reject(Object.assign(new Error('canceling statement due to user request'), { code: '57014' }));
        });
        return {
            query,
            execute: jest.fn().mockResolvedValue(undefined),
            transaction: jest.fn(),
        };
    }

    it('does not discard FTS results when the standard branch rejects with a cancellation error (#B5)', async () => {
        const ftsRows = [{ id: 1, title: 'match', total_count: 1 }];
        const adapter = createHybridAdapter(ftsRows);
        const engine = new TrigramSearchEngine(adapter, { ...BASE_CONFIG, tier: SearchTier.STANDARD });

        const result = await engine.search({ query: 'hello world' });
        expect(result.data).toEqual(ftsRows);
    });

    it('does not run the RU layout/transliteration fallback when data exists but total is 0 (#B6)', async () => {
        const rows = [{ id: 1, title: 'привет', total_count: 0 }];
        const adapter = createMockAdapter(rows);
        const engine = new TrigramSearchEngine(adapter, { ...BASE_CONFIG, tier: SearchTier.STANDARD });

        const result = await engine.search({ query: 'privet', language: 'ru', skipTotalCount: true });

        expect(result.data.length).toBeGreaterThan(0);
        // Only the FTS + standard race should have queried (2 calls). fuzzySearch (the RU
        // fallback path, #D1: no longer transaction-wrapped either) must not have run --
        // a 3rd call would mean the buggy total-based fallback check regressed.
        expect(adapter.query).toHaveBeenCalledTimes(2);
    });

    it('routes cursor-based pagination straight to the id-ordered standard path, skipping FTS (#B10)', async () => {
        const rows = [{ id: 101, total_count: 0 }];
        const adapter = createMockAdapter(rows);
        const engine = new TrigramSearchEngine(adapter, { ...BASE_CONFIG, tier: SearchTier.STANDARD });

        const result = await engine.search({ query: 'hello', cursor: 100 });

        expect(result.data).toEqual(rows);
        // Exactly one query (standard, id-ordered) should run -- FTS must not be raced
        // against it, since ORDER BY relevance is incompatible with keyset pagination.
        expect(adapter.query).toHaveBeenCalledTimes(1);
        const calledSql = (adapter.query as jest.Mock).mock.calls[0][0] as string;
        expect(calledSql).not.toContain('ts_rank');
        expect(calledSql).toContain('id" > $');
    });

    it('AdvancedStrategy rejects cursor pagination outright (#B10)', async () => {
        const adapter = createMockAdapter([{ total_count: 0 }]);
        const engine = new TrigramSearchEngine(adapter, { ...BASE_CONFIG, tier: SearchTier.ADVANCED });

        await expect(engine.search({ query: 'hello', cursor: 100 }))
            .rejects.toThrow(UnsupportedCursorError);
    });
});

describe('TrigramSearchEngine — similarity search no longer uses a transaction (#D1)', () => {
    it('ADVANCED tier queries directly instead of wrapping in adapter.transaction', async () => {
        const adapter = createMockAdapter([{ id: 1, total_count: 0 }]);
        const engine = new TrigramSearchEngine(adapter, { ...BASE_CONFIG, tier: SearchTier.ADVANCED });

        await engine.search({ query: 'hello world' });

        expect(adapter.transaction).not.toHaveBeenCalled();
        expect(adapter.execute).not.toHaveBeenCalled(); // no more SET LOCAL
        expect(adapter.query).toHaveBeenCalledTimes(1);
    });

    it('ADVANCED tier binds the dynamic threshold as a parameter, not interpolated SQL', async () => {
        const adapter = createMockAdapter([{ id: 1, total_count: 0 }]);
        const engine = new TrigramSearchEngine(adapter, { ...BASE_CONFIG, tier: SearchTier.ADVANCED });

        await engine.search({ query: 'hi' }); // short query -> high threshold (0.8)

        const [sql, params] = (adapter.query as jest.Mock).mock.calls[0];
        expect(sql).not.toMatch(/word_similarity_threshold/); // no more SET LOCAL text at all
        expect(sql).toMatch(/>=\s*\$\d+/); // bind-param re-check filter present
        expect(params).toContain(0.8);
    });

    it('fuzzySearch (RU fallback) queries directly instead of wrapping in adapter.transaction', async () => {
        // No FTS/standard matches -> falls through to fuzzySearch -> RU fallbacks.
        const noMatchAdapter = createMockAdapter([]);
        const engine = new TrigramSearchEngine(noMatchAdapter, { ...BASE_CONFIG, tier: SearchTier.STANDARD });

        await engine.search({ query: 'privet', language: 'ru' });

        expect(noMatchAdapter.transaction).not.toHaveBeenCalled();
        expect(noMatchAdapter.execute).not.toHaveBeenCalled();
    });
});

describe('TrigramSearchEngine — fuzzySearch orders by the reported relevance (#D5)', () => {
    it('sorts by the same expression aliased as relevance, not an unrelated distance operator', async () => {
        const noMatchAdapter = createMockAdapter([]);
        const engine = new TrigramSearchEngine(noMatchAdapter, { ...BASE_CONFIG, tier: SearchTier.STANDARD });

        await engine.search({ query: 'privet', language: 'ru' });

        const fuzzyCall = (noMatchAdapter.query as jest.Mock).mock.calls.find(
            ([sql]) => typeof sql === 'string' && sql.includes('GREATEST'),
        );
        expect(fuzzyCall).toBeDefined();
        const [sql] = fuzzyCall!;
        expect(sql).toMatch(/ORDER BY relevance DESC/);
        expect(sql).not.toMatch(/<->/);
    });
});

describe('TrigramSearchEngine — hedged hybrid execution (#D2)', () => {
    it('never queries standard when FTS resolves with data quickly', async () => {
        const ftsRows = [{ id: 1, total_count: 0 }];
        const query = jest.fn().mockImplementation((sql: string) => {
            if (sql.includes('ts_rank')) return Promise.resolve(ftsRows);
            throw new Error('standard should not have been queried');
        });
        const adapter: DatabaseAdapter = { query, execute: jest.fn(), transaction: jest.fn() };
        const engine = new TrigramSearchEngine(adapter, { ...BASE_CONFIG, tier: SearchTier.STANDARD, ftsColumn: 'search_vector' });

        const result = await engine.search({ query: 'hello world' });

        expect(result.data).toEqual(ftsRows);
        expect(query).toHaveBeenCalledTimes(1);
    });

    it('hedges to standard immediately (without waiting out the full delay) when FTS resolves empty', async () => {
        const standardRows = [{ id: 3, total_count: 0 }];
        const query = jest.fn().mockImplementation((sql: string) => {
            if (sql.includes('ts_rank')) return Promise.resolve([]);
            return Promise.resolve(standardRows);
        });
        const adapter: DatabaseAdapter = { query, execute: jest.fn(), transaction: jest.fn() };
        const engine = new TrigramSearchEngine(adapter, { ...BASE_CONFIG, tier: SearchTier.STANDARD, ftsColumn: 'search_vector' });

        const start = Date.now();
        const result = await engine.search({ query: 'hello world' });
        const elapsed = Date.now() - start;

        expect(result.data).toEqual(standardRows);
        expect(elapsed).toBeLessThan(25); // well under the 25ms hedge delay
    });

    it('hedges to standard after the delay when FTS is slower than the hedge window', async () => {
        const standardRows = [{ id: 2, total_count: 0 }];
        const query = jest.fn().mockImplementation((sql: string) => {
            if (sql.includes('ts_rank')) {
                return new Promise((resolve) => {
                    const t = setTimeout(() => resolve([]), 200); // much slower than the hedge
                    t.unref?.();
                });
            }
            return Promise.resolve(standardRows);
        });
        const adapter: DatabaseAdapter = { query, execute: jest.fn(), transaction: jest.fn() };
        const engine = new TrigramSearchEngine(adapter, { ...BASE_CONFIG, tier: SearchTier.STANDARD, ftsColumn: 'search_vector' });

        const result = await engine.search({ query: 'hello world' });

        expect(result.data).toEqual(standardRows);
    });

    it('races both immediately (no hedge delay) when ftsColumn is not configured', async () => {
        const standardRows = [{ id: 4, total_count: 0 }];
        const query = jest.fn().mockImplementation((sql: string) => {
            if (sql.includes('ts_rank')) {
                return new Promise((resolve) => {
                    const t = setTimeout(() => resolve([]), 200);
                    t.unref?.();
                });
            }
            return Promise.resolve(standardRows);
        });
        const adapter: DatabaseAdapter = { query, execute: jest.fn(), transaction: jest.fn() };
        // No ftsColumn configured -- hedging must be disabled, both start immediately.
        const engine = new TrigramSearchEngine(adapter, { ...BASE_CONFIG, tier: SearchTier.STANDARD });

        const start = Date.now();
        const result = await engine.search({ query: 'hello world' });
        const elapsed = Date.now() - start;

        expect(result.data).toEqual(standardRows);
        expect(elapsed).toBeLessThan(20); // standard already in flight, no hedge wait
    });
});

describe('TrigramSearchEngine — path metadata & warmup (#Turn6 & #Turn10)', () => {
    it('calls adapter.warmup with table query when engine.warmup is invoked', async () => {
        const warmup = jest.fn().mockResolvedValue(undefined);
        const adapter: DatabaseAdapter = {
            query: jest.fn().mockResolvedValue([]),
            execute: jest.fn().mockResolvedValue(undefined),
            transaction: jest.fn(),
            warmup,
        };
        const engine = new TrigramSearchEngine(adapter, BASE_CONFIG);

        await engine.warmup(6);

        // 2x concurrency for hybrid search (#Turn9)
        expect(warmup).toHaveBeenCalledWith(12, 'SELECT 1 FROM "articles" LIMIT 1');
    });

    it('tags metadata.path as fts when FTS strategy wins', async () => {
        const ftsRows = [{ id: 1, title: 'hello', total_count: 1 }];
        const query = jest.fn().mockImplementation((sql: string) => {
            if (sql.includes('ts_rank')) return Promise.resolve(ftsRows);
            return Promise.resolve([]);
        });
        const adapter: DatabaseAdapter = { query, execute: jest.fn(), transaction: jest.fn() };
        const engine = new TrigramSearchEngine(adapter, { ...BASE_CONFIG, tier: SearchTier.STANDARD, ftsColumn: 'search_vector' });

        const result = await engine.search({ query: 'hello' });

        expect(result.metadata?.path).toBe('fts');
    });

    it('tags metadata.path as standard when standard strategy wins', async () => {
        const stdRows = [{ id: 2, title: 'hello', total_count: 1 }];
        const query = jest.fn().mockImplementation((sql: string) => {
            if (sql.includes('ts_rank')) return Promise.resolve([]);
            return Promise.resolve(stdRows);
        });
        const adapter: DatabaseAdapter = { query, execute: jest.fn(), transaction: jest.fn() };
        const engine = new TrigramSearchEngine(adapter, { ...BASE_CONFIG, tier: SearchTier.STANDARD });

        const result = await engine.search({ query: 'hello' });

        expect(result.metadata?.path).toBe('standard');
    });

    it('passes dynamic word_similarity_threshold in query settings for fuzzy search', async () => {
        const fuzzyRows = [{ id: 3, title: 'привет', total_count: 1 }];
        const query = jest.fn().mockImplementation((sql: string, params: unknown[], options?: any) => {
            if (sql.includes('WITH candidates AS MATERIALIZED')) {
                expect(options?.settings).toBeDefined();
                expect(options.settings['pg_trgm.word_similarity_threshold']).toBeDefined();
                return Promise.resolve(fuzzyRows);
            }
            return Promise.resolve([]);
        });
        const adapter: DatabaseAdapter = { query, execute: jest.fn(), transaction: jest.fn() };
        const engine = new TrigramSearchEngine(adapter, { ...BASE_CONFIG, tier: SearchTier.STANDARD });

        const result = await engine.search({ query: 'privet', language: 'ru' });

        expect(result.metadata?.path).toBe('fuzzy');
        expect(result.data).toEqual(fuzzyRows);
    });

    it('runs layout fallback and tags metadata.path as layout', async () => {
        const layoutRows = [{ id: 4, title: 'привет', total_count: 1 }];
        const query = jest.fn().mockImplementation((sql: string, params: unknown[]) => {
            if (sql.includes('WITH candidates AS MATERIALIZED')) {
                // If query is layout-corrected 'привет', return match
                if (params?.[0] === 'привет') {
                    return Promise.resolve(layoutRows);
                }
            }
            return Promise.resolve([]);
        });
        const adapter: DatabaseAdapter = { query, execute: jest.fn(), transaction: jest.fn() };
        const engine = new TrigramSearchEngine(adapter, { ...BASE_CONFIG, tier: SearchTier.STANDARD });

        // 'ghbdtn' in Russian layout is 'привет'
        const result = await engine.search({ query: 'ghbdtn', language: 'ru' });

        expect(result.metadata?.path).toBe('layout');
        expect(result.metadata?.correctedFrom).toBe('ghbdtn');
        expect(result.data).toEqual(layoutRows);
    });

    it('passes dynamic word_similarity_threshold in query settings for AdvancedStrategy', async () => {
        const advRows = [{ id: 5, title: 'test', total_count: 1 }];
        const query = jest.fn().mockImplementation((sql: string, params: unknown[], options?: any) => {
            expect(sql).toContain('WITH candidates AS MATERIALIZED');
            expect(options?.settings?.['pg_trgm.word_similarity_threshold']).toBe('0.8');
            return Promise.resolve(advRows);
        });
        const adapter: DatabaseAdapter = { query, execute: jest.fn(), transaction: jest.fn() };
        const engine = new TrigramSearchEngine(adapter, { ...BASE_CONFIG, tier: SearchTier.ADVANCED });

        const result = await engine.search({ query: 'hi' }); // 2 chars -> threshold 0.8
        expect(result.data).toEqual(advRows);
    });

    it('tags metadata.path as fuzzy_skipped when fuzzy concurrency slots are exhausted (#Turn9)', async () => {
        const query = jest.fn().mockResolvedValue([]);
        const adapter: DatabaseAdapter = { query, execute: jest.fn(), transaction: jest.fn() };
        const engine = new TrigramSearchEngine(adapter, {
            ...BASE_CONFIG,
            tier: SearchTier.STANDARD,
            maxFuzzyConcurrency: 0,
        });

        const result = await engine.search({ query: 'unmatchedquery' });
        expect(result.metadata?.path).toBe('fuzzy_skipped');
        expect(result.data).toEqual([]);
    });

    it('tags metadata.path as fuzzy_timeout when fuzzy search query times out (#Turn9)', async () => {
        const query = jest.fn().mockImplementation((sql: string) => {
            if (sql.includes('WITH candidates AS MATERIALIZED')) {
                const err: any = new Error('AbortError');
                err.name = 'AbortError';
                return new Promise((_, reject) => {
                    setTimeout(() => reject(err), 50);
                });
            }
            return Promise.resolve([]);
        });
        const adapter: DatabaseAdapter = { query, execute: jest.fn(), transaction: jest.fn() };
        const engine = new TrigramSearchEngine(adapter, {
            ...BASE_CONFIG,
            tier: SearchTier.STANDARD,
            fuzzyTimeoutMs: 10,
        });

        const result = await engine.search({ query: 'unmatchedquery' });
        expect(result.metadata?.path).toBe('fuzzy_timeout');
        expect(result.data).toEqual([]);
    });

    it('calling search() WITHOUT external abortSignal triggers internal fuzzy timeout (fuzzyTimeoutMs) when query hangs (#Turn18)', async () => {
        let abortedSignalSeen = false;
        const query = jest.fn().mockImplementation((sql: string, params: unknown[], options?: any) => {
            if (sql.includes('WITH candidates AS MATERIALIZED')) {
                return new Promise((resolve, reject) => {
                    const sig = options?.signal as AbortSignal | undefined;
                    if (sig) {
                        sig.addEventListener('abort', () => {
                            abortedSignalSeen = true;
                            const err: any = new Error('Query cancelled by internal timeout signal');
                            err.name = 'AbortError';
                            reject(err);
                        });
                    }
                });
            }
            return Promise.resolve([]);
        });
        const adapter: DatabaseAdapter = { query, execute: jest.fn(), transaction: jest.fn() };
        const engine = new TrigramSearchEngine(adapter, {
            ...BASE_CONFIG,
            tier: SearchTier.STANDARD,
            fuzzyTimeoutMs: 20,
        });

        // Call search() WITHOUT external abortSignal
        const result = await engine.search({ query: 'hangingquery' });
        expect(abortedSignalSeen).toBe(true);
        expect(result.metadata?.path).toBe('fuzzy_timeout');
        expect(result.data).toEqual([]);
    });

    it('releases semaphore slot in finally: 100 timeouts in a row, then successful query gets slot (#Turn10)', async () => {
        let callCount = 0;
        const query = jest.fn().mockImplementation((sql: string) => {
            if (sql.includes('WITH candidates AS MATERIALIZED')) {
                callCount++;
                if (callCount <= 100) {
                    const err: any = new Error('AbortError');
                    err.name = 'AbortError';
                    return new Promise((_, reject) => setTimeout(() => reject(err), 5));
                }
                return Promise.resolve([{ id: 1, title: 'ok', total_count: 1 }]);
            }
            return Promise.resolve([]);
        });
        const adapter: DatabaseAdapter = { query, execute: jest.fn(), transaction: jest.fn() };
        const engine = new TrigramSearchEngine(adapter, {
            ...BASE_CONFIG,
            tier: SearchTier.STANDARD,
            maxFuzzyConcurrency: 1,
            fuzzyTimeoutMs: 2,
        });

        for (let i = 0; i < 100; i++) {
            const res = await engine.search({ query: 'timeoutquery' });
            expect(res.metadata?.path).toBe('fuzzy_timeout');
        }

        // 101st query succeeds and acquires the slot!
        const successRes = await engine.search({ query: 'okquery' });
        expect(successRes.metadata?.path).toBe('fuzzy');
        expect(successRes.data.length).toBe(1);
    });

    it('distinguishes fuzzy_timeout from caller abort (#Turn10)', async () => {
        const query = jest.fn().mockImplementation((sql: string) => {
            if (sql.includes('WITH candidates AS MATERIALIZED')) {
                const err: any = new Error('AbortError');
                err.name = 'AbortError';
                return new Promise((_, reject) => setTimeout(() => reject(err), 15));
            }
            return Promise.resolve([]);
        });
        const adapter: DatabaseAdapter = { query, execute: jest.fn(), transaction: jest.fn() };
        const engine = new TrigramSearchEngine(adapter, {
            ...BASE_CONFIG,
            tier: SearchTier.STANDARD,
            fuzzyTimeoutMs: 5,
        });

        // 1. Timeout scenario
        const timeoutRes = await engine.search({ query: 'timeouttest' });
        expect(timeoutRes.metadata?.path).toBe('fuzzy_timeout');
        expect(timeoutRes.metadata?.aborted).toBeUndefined();

        // 2. Caller abort scenario
        const controller = new AbortController();
        controller.abort();
        const abortedRes = await engine.search({ query: 'aborttest', abortSignal: controller.signal });
        expect(abortedRes.metadata?.aborted).toBe(true);
        expect(abortedRes.metadata?.path).not.toBe('fuzzy_timeout');
    });

    it('handles RU fallback when only 1 of 3 needed slots is available (#Turn10)', async () => {
        const query = jest.fn().mockImplementation((sql: string, params: unknown[]) => {
            if (sql.includes('WITH candidates AS MATERIALIZED')) {
                if (params?.[0] === 'привет') {
                    return Promise.resolve([{ id: 1, title: 'привет', total_count: 1 }]);
                }
            }
            return Promise.resolve([]);
        });
        const adapter: DatabaseAdapter = { query, execute: jest.fn(), transaction: jest.fn() };
        const engine = new TrigramSearchEngine(adapter, {
            ...BASE_CONFIG,
            tier: SearchTier.STANDARD,
            maxFuzzyConcurrency: 1,
        });

        const res = await engine.search({ query: 'ghbdtn', language: 'ru' });
        expect(['fuzzy', 'layout', 'fuzzy_skipped']).toContain(res.metadata?.path);
    });

    it('calls adapter.warmup with 2 * expectedConcurrency connections (#Turn10)', async () => {
        const warmup = jest.fn().mockResolvedValue(undefined);
        const adapter: DatabaseAdapter = {
            query: jest.fn().mockResolvedValue([]),
            execute: jest.fn().mockResolvedValue(undefined),
            transaction: jest.fn(),
            warmup,
        };
        const engine = new TrigramSearchEngine(adapter, BASE_CONFIG);

        await engine.warmup(10); // 2 * 10 = 20
        expect(warmup).toHaveBeenCalledWith(20, 'SELECT 1 FROM "articles" LIMIT 1');
    });

    it('never caches results with path fuzzy_skipped, fuzzy_timeout, or aborted (#Turn10)', async () => {
        const cache = {
            get: jest.fn().mockResolvedValue(null),
            set: jest.fn().mockResolvedValue(undefined),
            delete: jest.fn(),
            clear: jest.fn(),
        };
        const query = jest.fn().mockResolvedValue([]);
        const adapter: DatabaseAdapter = { query, execute: jest.fn(), transaction: jest.fn() };
        const engine = new TrigramSearchEngine(adapter, {
            ...BASE_CONFIG,
            tier: SearchTier.STANDARD,
            cacheProvider: cache as any,
            maxFuzzyConcurrency: 0, // forces fuzzy_skipped
        });

        await engine.search({ query: 'nonexistentquery' });
        expect(cache.set).not.toHaveBeenCalled();
    });

    it('caches authentic misses (path=miss) with missTTL (default 60s) (#Turn16)', async () => {
        const cache = {
            get: jest.fn().mockResolvedValue(null),
            set: jest.fn().mockResolvedValue(undefined),
            delete: jest.fn(),
            clear: jest.fn(),
        };
        // All queries return empty (authentic miss across whole chain)
        const query = jest.fn().mockResolvedValue([]);
        const adapter: DatabaseAdapter = { query, execute: jest.fn(), transaction: jest.fn() };
        const engine = new TrigramSearchEngine(adapter, {
            ...BASE_CONFIG,
            tier: SearchTier.STANDARD,
            cacheProvider: cache as any,
        });

        const res = await engine.search({ query: 'completelyunknownquery' });
        expect(res.data.length).toBe(0);
        expect(res.metadata?.path).toBe('miss');
        // Must cache miss with default 60s TTL
        expect(cache.set).toHaveBeenCalledTimes(1);
        expect(cache.set).toHaveBeenCalledWith(
            expect.any(String),
            expect.objectContaining({ data: [] }),
            60,
        );
    });

    it('respects custom missTTL and allows disabling negative caching with missTTL=0 (#Turn16)', async () => {
        const cache = {
            get: jest.fn().mockResolvedValue(null),
            set: jest.fn().mockResolvedValue(undefined),
            delete: jest.fn(),
            clear: jest.fn(),
        };
        const query = jest.fn().mockResolvedValue([]);
        const adapter: DatabaseAdapter = { query, execute: jest.fn(), transaction: jest.fn() };

        // 1. Custom missTTL: 120s
        const engineCustom = new TrigramSearchEngine(adapter, {
            ...BASE_CONFIG,
            tier: SearchTier.STANDARD,
            cacheProvider: cache as any,
            missTTL: 120,
        });
        await engineCustom.search({ query: 'custommiss' });
        expect(cache.set).toHaveBeenCalledWith(expect.any(String), expect.anything(), 120);

        cache.set.mockClear();

        // 2. Disabled negative caching (missTTL: 0)
        const engineDisabled = new TrigramSearchEngine(adapter, {
            ...BASE_CONFIG,
            tier: SearchTier.STANDARD,
            cacheProvider: cache as any,
            missTTL: 0,
        });
        await engineDisabled.search({ query: 'nomisscache' });
        expect(cache.set).not.toHaveBeenCalled();
    });

    describe('Dictionary-based Fuzzy Search (#Turn11)', () => {
        it('corrects misspelled tokens via single batch query and executes FTS with path dictionary_fuzzy', async () => {
            const query = jest.fn().mockImplementation((sql: string, params: unknown[]) => {
                // Initial FTS and standard search return nothing
                if (sql.includes('to_tsvector') || sql.includes('ILIKE')) {
                    // Check if this is the corrected FTS query
                    if (params && params[0] === 'postgresql search') {
                        return Promise.resolve([
                            { id: 1, title: 'PostgreSQL search guide', content: 'full text search' },
                        ]);
                    }
                    return Promise.resolve([]);
                }
                // Fast B-Tree dictionary correction lookup
                if (sql.includes('WHERE word = ANY($1::text[])')) {
                    return Promise.resolve([
                        { word: 'postgresql', ndoc: 10 },
                        { word: 'search', ndoc: 10 },
                    ]);
                }
                return Promise.resolve([]);
            });

            const adapter: DatabaseAdapter = { query, execute: jest.fn(), transaction: jest.fn() };
            const engine = new TrigramSearchEngine(adapter, {
                ...BASE_CONFIG,
                tier: SearchTier.STANDARD,
                dictionary: {
                    table: 'words_dictionary',
                    threshold: 0.3,
                    minNdoc: 2,
                },
            });

            const res = await engine.search({ query: 'psotgresql saerch' });

            expect(res.data.length).toBe(1);
            expect(res.metadata?.path).toBe('dictionary_fuzzy');
            expect(res.metadata?.correctedFrom).toBe('psotgresql saerch');
            // Check that dictionary query was called with tokens and edit-1 variants array
            expect(query).toHaveBeenCalledWith(
                expect.stringContaining('WHERE word = ANY($1::text[]) AND ndoc >= $2'),
                [expect.arrayContaining(['psotgresql', 'saerch', 'postgresql', 'search']), 2],
                expect.any(Object),
            );
        });

        it('does not alter tokens that exist as exact match in dictionary', async () => {
            const query = jest.fn().mockImplementation((sql: string, params: unknown[]) => {
                if (sql.includes('WHERE word = ANY($1::text[])')) {
                    return Promise.resolve([
                        { word: 'valid', ndoc: 50 },
                        { word: 'typo', ndoc: 10 },
                    ]);
                }
                if (sql.includes('to_tsvector') && params && params[0] === 'valid typo') {
                    return Promise.resolve([{ id: 2, title: 'Valid typo result' }]);
                }
                return Promise.resolve([]);
            });

            const adapter: DatabaseAdapter = { query, execute: jest.fn(), transaction: jest.fn() };
            const engine = new TrigramSearchEngine(adapter, {
                ...BASE_CONFIG,
                tier: SearchTier.STANDARD,
                dictionary: { table: 'words_dictionary' },
            });

            const res = await engine.search({ query: 'valid typoo' });
            expect(res.data.length).toBe(1);
            expect(res.metadata?.path).toBe('dictionary_fuzzy');
            expect(res.metadata?.correctedFrom).toBe('valid typoo');
        });

        it('runs fts_corrected in parallel with ILIKE and aborts fts_corrected if ILIKE finds substring match (#Turn15)', async () => {
            let ftsCorrectedReceivedSignal: AbortSignal | undefined;

            const query = jest.fn().mockImplementation((sql: string, params: unknown[], opts?: { signal?: AbortSignal }) => {
                // Initial FTS: empty
                if (sql.includes('to_tsvector') && params && params[0] === 'useds') {
                    return Promise.resolve([]);
                }
                // Dictionary: suggests 'used' for 'useds' (edit-1 deletion of 's')
                if (sql.includes('WHERE word = ANY($1::text[])')) {
                    return Promise.resolve([{ word: 'used', ndoc: 100 }]);
                }
                // ILIKE (standard): finds substring match after slight delay so fts_corrected is in flight
                if (sql.includes('ILIKE')) {
                    return new Promise(resolve => setTimeout(() => resolve([{ id: 42, title: 'Item with useds substring' }]), 20));
                }
                // Parallel fts_corrected on 'used': track if abort signal was received
                if (sql.includes('to_tsvector') && params && params[0] === 'used') {
                    ftsCorrectedReceivedSignal = opts?.signal;
                    return new Promise((resolve, reject) => {
                        const timer = setTimeout(() => resolve([{ id: 99, title: 'FTS corrected item' }]), 50);
                        opts?.signal?.addEventListener('abort', () => {
                            clearTimeout(timer);
                            const err = new Error('AbortError');
                            err.name = 'AbortError';
                            reject(err);
                        });
                    });
                }
                return Promise.resolve([]);
            });

            const adapter: DatabaseAdapter = { query, execute: jest.fn(), transaction: jest.fn() };
            const engine = new TrigramSearchEngine(adapter, {
                ...BASE_CONFIG,
                tier: SearchTier.STANDARD,
                dictionary: { table: 'words_dictionary' },
            });

            const res = await engine.search({ query: 'useds' });

            // Must return standard substring match, NOT dictionary correction
            expect(res.data.length).toBe(1);
            expect(res.data[0]).toEqual({ id: 42, title: 'Item with useds substring' });
            expect(res.metadata?.path).toBe('standard');
            expect(res.metadata?.correctedFrom).toBeUndefined();

            // fts_corrected must have received an abort signal that was aborted when ILIKE resolved
            expect(ftsCorrectedReceivedSignal).toBeDefined();
            expect(ftsCorrectedReceivedSignal?.aborted).toBe(true);
        });

        it('uses SymSpell via deletesTable to correct typos with minimal variant queries (#Turn17)', async () => {
            const query = jest.fn().mockImplementation((sql: string, params: unknown[]) => {
                // Initial FTS: empty
                if (sql.includes('to_tsvector') && params && params[0] === 'securty') {
                    return Promise.resolve([]);
                }
                // Exact tokens check on dictionary: no match for securty
                if (sql.includes('WHERE word = ANY($1::text[])')) {
                    return Promise.resolve([]);
                }
                // SymSpell deletes table query: returns security
                if (sql.includes('delete_variant = ANY($1::text[])')) {
                    return Promise.resolve([{ word: 'security', ndoc: 1500 }]);
                }
                // Corrected FTS on 'security'
                if (sql.includes('to_tsvector') && params && params[0] === 'security') {
                    return Promise.resolve([{ id: 10, title: 'Security policy' }]);
                }
                return Promise.resolve([]);
            });

            const adapter: DatabaseAdapter = { query, execute: jest.fn(), transaction: jest.fn() };
            const engine = new TrigramSearchEngine(adapter, {
                ...BASE_CONFIG,
                tier: SearchTier.STANDARD,
                dictionary: {
                    table: 'words_dictionary',
                    deletesTable: 'words_dictionary_deletes',
                },
            });

            const res = await engine.search({ query: 'securty' });
            expect(res.data.length).toBe(1);
            expect(res.data[0]).toEqual({ id: 10, title: 'Security policy' });
            expect(res.metadata?.correctedFrom).toBe('securty');
            expect(res.metadata?.correctedQuery).toBe('security');
        });

        it('routes frequent stemmed words to recency using lexemeTable (#Turn17)', async () => {
            const query = jest.fn().mockImplementation((sql: string, params: unknown[]) => {
                // Stem frequency probe via lexemeTable
                if (sql.includes('words_lexemes')) {
                    return Promise.resolve([{ token_count: 1, min_ndoc: 5000 }]);
                }
                // Initial FTS
                if (sql.includes('to_tsvector') && params && params[0] === 'strikes') {
                    return Promise.resolve([{ id: 1, title: 'Air strikes report' }]);
                }
                return Promise.resolve([]);
            });

            const adapter: DatabaseAdapter = { query, execute: jest.fn(), transaction: jest.fn() };
            const engine = new TrigramSearchEngine(adapter, {
                ...BASE_CONFIG,
                tier: SearchTier.STANDARD,
                dictionary: {
                    table: 'words_dictionary',
                    lexemeTable: 'words_lexemes',
                    frequentNdocThreshold: 2000,
                },
            });

            const res = await engine.search({ query: 'strikes' });
            expect(res.data.length).toBe(1);
            expect(res.metadata?.path).toBe('fts_recency');
        });

        it('uses in-memory dictCache to eliminate repeat routing queries (#Turn18)', async () => {
            let lexemeQueries = 0;
            const query = jest.fn().mockImplementation((sql: string, params: unknown[]) => {
                if (sql.includes('words_lexemes')) {
                    lexemeQueries++;
                    return Promise.resolve([{ tok: 'strikes', lex: 'strike', ndoc: 5000 }]);
                }
                if (sql.includes('to_tsvector') && params && params[0] === 'strikes') {
                    return Promise.resolve([{ id: 1, title: 'Air strikes report' }]);
                }
                return Promise.resolve([]);
            });

            const adapter: DatabaseAdapter = { query, execute: jest.fn(), transaction: jest.fn() };
            const engine = new TrigramSearchEngine(adapter, {
                ...BASE_CONFIG,
                tier: SearchTier.STANDARD,
                dictionary: {
                    table: 'words_dictionary',
                    lexemeTable: 'words_lexemes',
                    frequentNdocThreshold: 2000,
                },
            });

            // First search: queries DB and caches lexeme
            await engine.search({ query: 'strikes' });
            expect(lexemeQueries).toBe(1);

            // Second search: served 100% from in-memory dictCache without DB call
            await engine.search({ query: 'strikes' });
            expect(lexemeQueries).toBe(1);

            // Resetting dictionary cache clears memory
            engine.resetDictionaryCache();
            await engine.search({ query: 'strikes' });
            expect(lexemeQueries).toBe(2);
        });

        it('routes single ultra-frequent token (ndoc >= 10000) to recency_pk (id DESC) without filters (#Turn18, #Turn19)', async () => {
            const executedSqls: string[] = [];
            const query = jest.fn().mockImplementation((sql: string, params: unknown[]) => {
                executedSqls.push(sql);
                if (sql.includes('words_lexemes')) {
                    return Promise.resolve([{ tok: 'police', lex: 'polic', ndoc: 33000, ndoc_recent: 100 }]);
                }
                if (sql.includes('to_tsvector') && params && params[0] === 'police') {
                    return Promise.resolve([{ id: 99, title: 'Police report' }]);
                }
                return Promise.resolve([]);
            });

            const adapter: DatabaseAdapter = { query, execute: jest.fn(), transaction: jest.fn() };
            const engine = new TrigramSearchEngine(adapter, {
                ...BASE_CONFIG,
                tier: SearchTier.STANDARD,
                dictionary: {
                    table: 'words_dictionary',
                    lexemeTable: 'words_lexemes',
                    frequentNdocThreshold: 2000,
                },
            });

            const res = await engine.search({ query: 'police' });
            expect(res.data.length).toBe(1);

            // Verify the generated FTS SQL uses "id" DESC (recency_pk), NOT ("id" + 0) DESC
            const ftsSql = executedSqls.find(s => s.includes('FROM "articles"'));
            expect(ftsSql).toBeDefined();
            expect(ftsSql).toContain('ORDER BY "id" DESC');
            expect(ftsSql).not.toContain('ORDER BY ("id" + 0) DESC');
        });

        it('routes single ultra-frequent token with low recent density (ndoc >= 10000, ndoc_recent < 20) to safe recency ((id + 0) DESC) (#Turn19)', async () => {
            const executedSqls: string[] = [];
            const query = jest.fn().mockImplementation((sql: string, params: unknown[]) => {
                executedSqls.push(sql);
                if (sql.includes('words_lexemes')) {
                    // Ultra-frequent historically (33000) but low recent density (5 < 20)
                    return Promise.resolve([{ tok: 'historic', lex: 'histor', ndoc: 33000, ndoc_recent: 5 }]);
                }
                if (sql.includes('to_tsvector') && params && params[0] === 'historic') {
                    return Promise.resolve([{ id: 99, title: 'Historic report' }]);
                }
                return Promise.resolve([]);
            });

            const adapter: DatabaseAdapter = { query, execute: jest.fn(), transaction: jest.fn() };
            const engine = new TrigramSearchEngine(adapter, {
                ...BASE_CONFIG,
                tier: SearchTier.STANDARD,
                dictionary: {
                    table: 'words_dictionary',
                    lexemeTable: 'words_lexemes',
                    frequentNdocThreshold: 2000,
                },
            });

            const res = await engine.search({ query: 'historic' });
            expect(res.data.length).toBe(1);

            // Verify fallback to safe GIN bitmap scan ("id" + 0) DESC
            const ftsSql = executedSqls.find(s => s.includes('FROM "articles"'));
            expect(ftsSql).toBeDefined();
            expect(ftsSql).toContain('ORDER BY ("id" + 0) DESC');
            expect(ftsSql).not.toContain('ORDER BY "id" DESC');
        });

        it('strictly forbids recency_pk when languageColumn is configured (#Turn19)', async () => {
            const executedSqls: string[] = [];
            const query = jest.fn().mockImplementation((sql: string, params: unknown[]) => {
                executedSqls.push(sql);
                if (sql.includes('words_lexemes')) {
                    return Promise.resolve([{ tok: 'police', lex: 'polic', ndoc: 33000, ndoc_recent: 100 }]);
                }
                if (sql.includes('to_tsvector') && params && params[0] === 'police') {
                    return Promise.resolve([{ id: 99, title: 'Police report' }]);
                }
                return Promise.resolve([]);
            });

            const adapter: DatabaseAdapter = { query, execute: jest.fn(), transaction: jest.fn() };
            const engine = new TrigramSearchEngine(adapter, {
                ...BASE_CONFIG,
                tier: SearchTier.STANDARD,
                languageColumn: 'lang',
                dictionary: {
                    table: 'words_dictionary',
                    lexemeTable: 'words_lexemes',
                    frequentNdocThreshold: 2000,
                },
            });

            const res = await engine.search({ query: 'police', language: 'en' });
            expect(res.data.length).toBe(1);

            // languageColumn acts as selective filter, forbidding recency_pk
            const ftsSql = executedSqls.find(s => s.includes('FROM "articles"'));
            expect(ftsSql).toBeDefined();
            expect(ftsSql).not.toContain('ORDER BY "id" DESC');
        });

        it('fts_corrected routes changnig -> changing to recency via stem chang (#Turn19 Bug #1)', async () => {
            const executedCalls: { sql: string; params?: unknown[] }[] = [];
            const query = jest.fn().mockImplementation((sql: string, params: unknown[]) => {
                executedCalls.push({ sql, params });
                // 1. Initial FTS on 'changnig' returns 0 rows
                if (sql.includes('websearch_to_tsquery') && params && params[0] === 'changnig') {
                    return Promise.resolve([]);
                }
                // 2. ILIKE on 'changnig' returns 0 rows
                if (sql.includes('ILIKE') && params && params[0] === 'changnig') {
                    return Promise.resolve([]);
                }
                // 3. Exact word check in dictionary
                if (sql.includes('WHERE word = ANY')) {
                    return Promise.resolve([]);
                }
                // 4. SymSpell deletes query returns 'changing' (word ndoc = 360)
                if (sql.includes('words_dictionary_deletes')) {
                    return Promise.resolve([{ word: 'changing', ndoc: 360 }]);
                }
                // 5. Stem resolution for corrected query 'changing' -> stem 'chang' has ndoc=9787 (>= 2000 threshold)
                if (sql.includes('words_lexemes')) {
                    return Promise.resolve([{ tok: 'changing', lex: 'chang', ndoc: 9787, ndoc_recent: 5 }]);
                }
                // 6. fts_corrected executes with ORDER BY (id + 0) DESC (recency)
                if (sql.includes('websearch_to_tsquery') && params && params[0] === 'changing') {
                    return Promise.resolve([{ id: 42, title: 'Times are changing' }]);
                }
                return Promise.resolve([]);
            });

            const adapter: DatabaseAdapter = { query, execute: jest.fn(), transaction: jest.fn() };
            const engine = new TrigramSearchEngine(adapter, {
                ...BASE_CONFIG,
                tier: SearchTier.STANDARD,
                dictionary: {
                    table: 'words_dictionary',
                    deletesTable: 'words_dictionary_deletes',
                    lexemeTable: 'words_lexemes',
                    frequentNdocThreshold: 2000,
                },
            });

            const res = await engine.search({ query: 'changnig' });
            expect(res.data.length).toBe(1);
            expect(res.metadata?.path).toBe('dictionary_fuzzy');
            expect(res.metadata?.correctedFrom).toBe('changnig');

            // Verify fts_corrected used ORDER BY ("id" + 0) DESC because stem ndoc=9787 >= 2000
            const correctedCall = executedCalls.find(c => c.sql.includes('websearch_to_tsquery') && c.params?.[0] === 'changing');
            expect(correctedCall).toBeDefined();
            expect(correctedCall!.sql).toContain('ORDER BY ("id" + 0) DESC');
        });

        it('fts_corrected routes asutralia -> australia to recency_pk (#Turn19 Bug #1)', async () => {
            const executedCalls: { sql: string; params?: unknown[] }[] = [];
            const query = jest.fn().mockImplementation((sql: string, params: unknown[]) => {
                executedCalls.push({ sql, params });
                if (sql.includes('websearch_to_tsquery') && params && params[0] === 'asutralia') {
                    return Promise.resolve([]);
                }
                if (sql.includes('ILIKE') && params && params[0] === 'asutralia') {
                    return Promise.resolve([]);
                }
                if (sql.includes('WHERE word = ANY')) {
                    return Promise.resolve([]);
                }
                if (sql.includes('words_dictionary_deletes')) {
                    return Promise.resolve([{ word: 'australia', ndoc: 9978 }]);
                }
                if (sql.includes('words_lexemes')) {
                    return Promise.resolve([{ tok: 'australia', lex: 'australia', ndoc: 11428, ndoc_recent: 150 }]);
                }
                if (sql.includes('websearch_to_tsquery') && params && params[0] === 'australia') {
                    return Promise.resolve([{ id: 101, title: 'Visit Australia' }]);
                }
                return Promise.resolve([]);
            });

            const adapter: DatabaseAdapter = { query, execute: jest.fn(), transaction: jest.fn() };
            const engine = new TrigramSearchEngine(adapter, {
                ...BASE_CONFIG,
                tier: SearchTier.STANDARD,
                dictionary: {
                    table: 'words_dictionary',
                    deletesTable: 'words_dictionary_deletes',
                    lexemeTable: 'words_lexemes',
                    frequentNdocThreshold: 2000,
                },
            });

            const res = await engine.search({ query: 'asutralia' });
            expect(res.data.length).toBe(1);
            expect(res.metadata?.path).toBe('dictionary_fuzzy');
            expect(res.metadata?.correctedFrom).toBe('asutralia');

            // Verify fts_corrected used ORDER BY "id" DESC (recency_pk) because stem ndoc=11428 >= 10000 and ndoc_recent=150 >= 20
            const correctedCall = executedCalls.find(c => c.sql.includes('websearch_to_tsquery') && c.params?.[0] === 'australia');
            expect(correctedCall).toBeDefined();
            expect(correctedCall!.sql).toContain('ORDER BY "id" DESC');
        });

        it('clearDictionaryCache() and resetDictionaryCache() invalidate cache and bump version (#Turn19)', () => {
            const adapter: DatabaseAdapter = { query: jest.fn(), execute: jest.fn(), transaction: jest.fn() };
            const engine = new TrigramSearchEngine(adapter, {
                ...BASE_CONFIG,
                tier: SearchTier.STANDARD,
                dictionary: {
                    table: 'words_dictionary',
                },
            });

            const initialVersion = engine.dictCache.version;
            expect(initialVersion).toBe(1);

            engine.dictCache.setWord('hello', true, 100);
            engine.dictCache.setLexeme('english', 'hello', 'hello', 100, 25);
            expect(engine.dictCache.getWord('hello')).toBeDefined();
            expect(engine.dictCache.getLexeme('english', 'hello')).toBeDefined();

            engine.resetDictionaryCache();
            expect(engine.dictCache.version).toBe(2);
            expect(engine.dictCache.getWord('hello')).toBeUndefined();
            expect(engine.dictCache.getLexeme('english', 'hello')).toBeUndefined();

            engine.clearDictionaryCache();
            expect(engine.dictCache.version).toBe(3);
        });

        it('guarantees metadata.path is always defined across all query outcomes (#v3.0.0 Blocker 3)', async () => {
            const adapter: DatabaseAdapter = {
                query: jest.fn().mockResolvedValue([]),
                execute: jest.fn(),
                transaction: jest.fn(),
            };
            const engine = new TrigramSearchEngine(adapter, BASE_CONFIG);

            // 1. Invalid query (validation failure)
            const invalidRes = await engine.search({ query: '' });
            expect(invalidRes.metadata?.path).toBe('invalid_query');

            // 2. Early aborted query
            const acEarly = new AbortController();
            acEarly.abort();
            const earlyAbortedRes = await engine.search({ query: 'valid', abortSignal: acEarly.signal });
            expect(earlyAbortedRes.metadata?.path).toBe('aborted');
            expect(earlyAbortedRes.metadata?.aborted).toBe(true);

            // 3. Normal miss (zero rows from db in STANDARD tier)
            const standardEngine = new TrigramSearchEngine(adapter, {
                ...BASE_CONFIG,
                tier: SearchTier.STANDARD,
            });
            const missRes = await standardEngine.search({ query: 'nomatch' });
            expect(missRes.metadata?.path).toBe('miss');
            expect(missRes.metadata?.path).not.toBe('?');
        });

        it('bounded recency_pk scan protects against stale ndoc_recent and falls back to (id + 0) DESC (#v3.0.0 Blocker 2)', async () => {
            const executedQueries: string[] = [];
            const adapter: DatabaseAdapter = {
                query: jest.fn().mockImplementation((sql: string) => {
                    executedQueries.push(sql);
                    // Bounded query finds 0 rows in recent window
                    if (sql.includes('coalesce(max')) {
                        return Promise.resolve([]);
                    }
                    // Fallback query finds rows in older history
                    if (sql.includes('(id + 0) DESC') || sql.includes('("id" + 0) DESC')) {
                        return Promise.resolve([{ id: 42, title: 'Old Match' }]);
                    }
                    return Promise.resolve([]);
                }),
                execute: jest.fn(),
                transaction: jest.fn(),
            };

            const engine = new TrigramSearchEngine(adapter, {
                ...BASE_CONFIG,
                ftsColumn: 'search_vector',
            });

            const res = await (engine as any).ftsStrategy.search('ancientword', {
                orderBy: 'recency_pk',
                limit: 20,
            });

            // 1. Verify first query was bounded
            expect(executedQueries.length).toBe(2);
            expect(executedQueries[0]).toContain('coalesce(max');
            expect(executedQueries[0]).toContain('ORDER BY "id" DESC');

            // 2. Verify fallback query ran safe GIN bitmap scan
            expect(executedQueries[1]).toContain('ORDER BY ("id" + 0) DESC');
            expect(res.data.length).toBe(1);
            expect((res.data[0] as any).id).toBe(42);
        });

        it('1,000 concurrent search() calls without abortSignal NEVER return path: aborted (#v3.0.0 Invariant)', async () => {
            const mockAdapter: DatabaseAdapter = {
                query: jest.fn().mockImplementation(async (sql: string) => {
                    await new Promise(r => setTimeout(r, Math.random() * 5));
                    if (sql.includes('documents_lexemes') || sql.includes('documents_words')) {
                        return [{ word: 'test', ndoc: 50, ndoc_recent: 10, sim: 0.9 }];
                    }
                    return [{ id: 1, title: 'Result 1' }];
                }),
                execute: jest.fn().mockResolvedValue(undefined),
                transaction: jest.fn(),
            };

            const testEngine = new TrigramSearchEngine(mockAdapter, {
                ...BASE_CONFIG,
                ftsColumn: 'fts_col',
                tier: SearchTier.STANDARD,
            });

            const queries = Array.from({ length: 1000 }, (_, i) => `query_${i % 25}`);
            const results = await Promise.all(
                queries.map(q => testEngine.search({ query: q }))
            );

            expect(results.length).toBe(1000);
            const abortedResults = results.filter(r => r.metadata?.path === 'aborted' || r.metadata?.aborted);
            expect(abortedResults.length).toBe(0);
        });
    });
});



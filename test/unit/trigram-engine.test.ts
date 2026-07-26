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
        expect(elapsed).toBeLessThan(20); // well under the 25ms hedge delay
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

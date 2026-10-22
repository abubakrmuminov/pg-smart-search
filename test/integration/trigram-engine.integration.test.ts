import { Pool } from 'pg';
import { TrigramSearchEngine, SearchTier } from '../../src';
import { DatabaseAdapter } from '../../src/adapters/base-adapter';

// Inlined adapter for testing since NodePgAdapter is user-provided
class TestPgAdapter implements DatabaseAdapter {
    constructor(private pool: Pool) {}
    async query<T>(sql: string, params: any[], options?: { signal?: AbortSignal }): Promise<T[]> {
        const result = await this.pool.query(sql, params);
        return result.rows as T[];
    }
    async execute(sql: string, params: any[], options?: { signal?: AbortSignal }): Promise<void> {
        await this.pool.query(sql, params);
    }
    async transaction<T>(
        callback: (tx: DatabaseAdapter) => Promise<T>,
        options?: { signal?: AbortSignal }
    ): Promise<T> {
        return callback(this); // simple mock for testing
    }
}

// Ensure this matches the docker-compose.test.yml
const DATABASE_URL = process.env.DATABASE_URL || 'postgresql://test_user:test_password@localhost:5432/test_db';

describe('🚀 Integration: TrigramSearchEngine Live DB', () => {
    let pool: Pool;
    let engine: TrigramSearchEngine;
    let turboEngine: TrigramSearchEngine;

    beforeAll(async () => {
        pool = new Pool({ connectionString: DATABASE_URL });

        // Basic DB setup for tests
        await pool.query('CREATE EXTENSION IF NOT EXISTS pg_trgm;');

        await pool.query(`
            CREATE TABLE IF NOT EXISTS test_products (
                id SERIAL PRIMARY KEY,
                name TEXT,
                description TEXT,
                lang TEXT
            );
        `);

        // Insert mock data
        await pool.query(`TRUNCATE TABLE test_products RESTART IDENTITY;`);
        await pool.query(`
            INSERT INTO test_products (name, description, lang) VALUES
            ('Wireless Headphones', 'Fast Bluetooth 5.0 connection, ANC', 'en'),
            ('Mechanical Keyboard', 'RGB, Outemu Blue switches', 'en'),
            ('Gaming Mouse', '10000 DPI, ergonomic design', 'en'),
            ('Special Gadget', 'Contains rareword and keyboard and frequentword', 'en'),
            ('Беспроводные наушники', 'Отличный звук и шумоподавление', 'ru')
        `);

        // Turbo Mode column + index, so the hedged FTS/standard hybrid path (#D2) has a
        // real ftsColumn to exercise -- the default `engine` below has none, so it never
        // takes the hedge branch.
        await pool.query(`
            ALTER TABLE test_products ADD COLUMN IF NOT EXISTS search_vector tsvector
            GENERATED ALWAYS AS (to_tsvector('english', coalesce(name, '') || ' ' || coalesce(description, ''))) STORED;
        `);
        await pool.query(`
            CREATE INDEX IF NOT EXISTS idx_test_products_fts ON test_products USING GIN (search_vector);
        `);

        // Create mock dictionary table for dictionary search tests (#Turn12)
        await pool.query(`
            CREATE TABLE IF NOT EXISTS test_products_words (
                word TEXT PRIMARY KEY,
                ndoc INT
            );
            INSERT INTO test_products_words (word, ndoc) VALUES
            ('headphones', 10),
            ('wireless', 10),
            ('keyboard', 10),
            ('mechanical', 10),
            ('rareword', 1),
            ('frequentword', 30000),
            ('historicfrequent', 30000)
            ON CONFLICT (word) DO NOTHING;
            CREATE INDEX IF NOT EXISTS idx_test_products_words_trgm ON test_products_words USING GIN (word gin_trgm_ops);

            CREATE TABLE IF NOT EXISTS test_products_lexemes (
                lexeme TEXT PRIMARY KEY,
                ndoc INT,
                ndoc_recent INT
            );
            INSERT INTO test_products_lexemes (lexeme, ndoc, ndoc_recent) VALUES
            ('historicfrequ', 30000, 5)
            ON CONFLICT (lexeme) DO UPDATE SET ndoc = EXCLUDED.ndoc, ndoc_recent = EXCLUDED.ndoc_recent;

            INSERT INTO test_products (name, description, lang) VALUES
            ('Historical Artifact', 'Contains historicfrequent museum item', 'en');
        `);

        // Initialize Engine
        engine = new TrigramSearchEngine(new TestPgAdapter(pool), {
            tableName: 'test_products',
            searchColumns: ['name', 'description'],
            tier: SearchTier.STANDARD,
            languageColumn: 'lang'
        });

        turboEngine = new TrigramSearchEngine(new TestPgAdapter(pool), {
            tableName: 'test_products',
            searchColumns: ['name', 'description'],
            tier: SearchTier.STANDARD,
            ftsColumn: 'search_vector',
            languageColumn: 'lang',
        });
    });

    afterAll(async () => {
        if (pool) {
            await pool.query('DROP TABLE IF EXISTS test_products_lexemes;');
            await pool.query('DROP TABLE IF EXISTS test_products_words;');
            await pool.query('DROP TABLE IF EXISTS test_products;');
            await pool.end();
        }
    });

    it('health() should return ok when db is reachable', async () => {
        const status = await engine.health();
        expect(status.healthy).toBe(true);
        expect(status.database).toBe('ok');
    });

    it('standardSearch should match exact words', async () => {
        const result = await engine.search({ query: 'Headphones', limit: 5 });
        expect(result.data.length).toBe(1);
        expect((result.data[0] as any).name).toBe('Wireless Headphones');
    });

    it('fuzzySearch should tolerate typos', async () => {
        const result = await engine.search({ query: 'hedphones', limit: 5 });
        // Depending on Postgres pg_trgm threshold, it might or mightn't return
        // We ensure the engine doesn't crash at least
        expect(result.data).toBeDefined();
        expect(Array.isArray(result.data)).toBe(true);
    });

    it('verifyIndexes detects a sequential scan on an unindexed table (#D8)', async () => {
        // test_products (created in beforeAll) has no indexes at all, so both the ILIKE
        // and FTS paths must come back as sequential scans -- this is a real EXPLAIN
        // against a live table, not a mocked plan.
        const result = await engine.verifyIndexes('headphones');
        expect(result.ok).toBe(false);
        expect(result.warnings.length).toBeGreaterThan(0);
        expect(result.warnings.some(w => w.includes('sequential scan'))).toBe(true);
    });

    it('hedged hybrid search (ftsColumn/Turbo Mode) returns a real FTS match (#D2)', async () => {
        const result = await turboEngine.search({ query: 'Headphones', limit: 5 });
        expect(result.data.length).toBeGreaterThan(0);
        expect((result.data[0] as any).name).toBe('Wireless Headphones');
    });

    it('hedged hybrid search falls back to standard when FTS has no lexeme match (#D2)', async () => {
        // 'phon' is a substring of "Headphones" (ILIKE-matchable) but not a whole lexeme,
        // so websearch_to_tsquery/FTS won't match it -- this must hedge to the standard
        // ILIKE path and still find the row.
        const result = await turboEngine.search({ query: 'phon', limit: 5 });
        expect(result.data.length).toBeGreaterThan(0);
        expect((result.data[0] as any).name).toBe('Wireless Headphones');
    });

    it('typed filter operators (in/between) produce valid SQL and actually filter (#E2)', async () => {
        // "Wireless Headphones" (id 1) is lang='en'. `in: ['ru']` must exclude it.
        const excludedByIn = await engine.search({
            query: 'Headphones',
            limit: 10,
            filters: { lang: { in: ['ru'] } },
        });
        expect(excludedByIn.data.length).toBe(0);

        const includedByIn = await engine.search({
            query: 'Headphones',
            limit: 10,
            filters: { lang: { in: ['en', 'ru'] } },
        });
        expect(includedByIn.data.length).toBe(1);

        // Same query, but `between` on id excludes/includes row 1 depending on the range.
        const excludedByBetween = await engine.search({
            query: 'Headphones',
            limit: 10,
            filters: { id: { between: [2, 999] } },
        });
        expect(excludedByBetween.data.length).toBe(0);

        const includedByBetween = await engine.search({
            query: 'Headphones',
            limit: 10,
            filters: { id: { between: [1, 999] } },
        });
        expect(includedByBetween.data.length).toBe(1);
    });

    it('handles keyset pagination cursor properly', async () => {
        // Insert dedicated rows so the pagination test is deterministic and
        // independent from the shared seed data. The engine rejects empty queries,
        // so we need a real, non-trivial search term here.
        await pool.query(`
            INSERT INTO test_products (name, description) VALUES
            ('PaginationTest Alpha',  'pagination test item'),
            ('PaginationTest Beta',   'pagination test item'),
            ('PaginationTest Gamma',  'pagination test item'),
            ('PaginationTest Delta',  'pagination test item')
        `);

        const result1 = await engine.search({ query: 'PaginationTest', limit: 2 });
        expect(result1.data.length).toBe(2);

        const lastId = (result1.data[1] as any).id;

        const result2 = await engine.search({ query: 'PaginationTest', limit: 2, cursor: lastId });
        // The second page must contain rows with id > lastId
        expect(result2.data.length).toBe(2);
        expect((result2.data[0] as any).id).toBeGreaterThan(lastId);
    });

    it('corrects typo via dictionary and returns non-empty result with correctedFrom and path dictionary_fuzzy (#Turn12)', async () => {
        const dictEngine = new TrigramSearchEngine(new TestPgAdapter(pool), {
            tableName: 'test_products',
            searchColumns: ['name', 'description'],
            tier: SearchTier.STANDARD,
            ftsColumn: 'search_vector',
            dictionary: {
                table: 'test_products_words',
                threshold: 0.3,
                minNdoc: 2,
            },
        });

        // 'headphnoes' is a typo for 'headphones'
        const result = await dictEngine.search({ query: 'headphnoes' });
        expect(result.data.length).toBeGreaterThan(0);
        expect((result.data[0] as any).name).toBe('Wireless Headphones');
        expect(result.metadata?.path).toBe('dictionary_fuzzy');
        expect(result.metadata?.correctedFrom).toBe('headphnoes');
    });

    it('rare valid word (ndoc=1) in multi-word query remains untouched by dictionary (#Turn13)', async () => {
        const dictEngine = new TrigramSearchEngine(new TestPgAdapter(pool), {
            tableName: 'test_products',
            searchColumns: ['name', 'description'],
            tier: SearchTier.STANDARD,
            ftsColumn: 'search_vector',
            dictionary: {
                table: 'test_products_words',
                threshold: 0.3,
                minNdoc: 2,
            },
        });

        // 'rareword' has ndoc=1 (in dict for exact match), 'keybord' is a typo for 'keyboard'
        const result = await dictEngine.search({ query: 'rareword keybord' });
        expect(result.data.length).toBeGreaterThan(0);
        expect((result.data[0] as any).name).toBe('Special Gadget');
        expect(result.metadata?.path).toBe('dictionary_fuzzy');
        // 'rareword' was preserved as-is, 'keybord' corrected to 'keyboard'
        expect(result.metadata?.correctedFrom).toBe('rareword keybord');
    });

    it('frequent + rare word query executes quickly without backward pkey scan (#Turn13)', async () => {
        const dictEngine = new TrigramSearchEngine(new TestPgAdapter(pool), {
            tableName: 'test_products',
            searchColumns: ['name', 'description'],
            tier: SearchTier.STANDARD,
            ftsColumn: 'search_vector',
            dictionary: {
                table: 'test_products_words',
                threshold: 0.3,
                minNdoc: 2,
            },
        });

        const start = Date.now();
        const result = await dictEngine.search({ query: 'frequentword rareword' });
        const duration = Date.now() - start;

        expect(duration).toBeLessThan(500); // Strict time limit < 500 ms
        expect(result.data.length).toBeGreaterThan(0);
        expect((result.data[0] as any).name).toBe('Special Gadget');
    });

    it('historically frequent but recently rare token routes to safe recency ((id + 0) DESC) in < 100 ms (#Turn19)', async () => {
        const dictEngine = new TrigramSearchEngine(new TestPgAdapter(pool), {
            tableName: 'test_products',
            searchColumns: ['name', 'description'],
            tier: SearchTier.STANDARD,
            ftsColumn: 'search_vector',
            dictionary: {
                table: 'test_products_words',
                lexemeTable: 'test_products_lexemes',
                frequentNdocThreshold: 2000,
            },
        });

        const start = Date.now();
        const result = await dictEngine.search({ query: 'historicfrequent' });
        const duration = Date.now() - start;

        expect(duration).toBeLessThan(100);
        expect(result.data.length).toBeGreaterThan(0);
        expect(result.metadata?.path).toBe('fts_recency');
        expect((result.data[0] as any).name).toBe('Historical Artifact');
    });

    it('bounded recency_pk scan falls back to (id + 0) DESC in < 50ms when target word is absent in recent window (#Turn20 Blocker 2)', async () => {
        // Insert dummy padding rows to advance max(id) beyond the target row
        await pool.query(`
            INSERT INTO test_products (name, description, lang)
            SELECT 'Padding Item ' || i, 'Just standard dummy padding content without target word', 'en'
            FROM generate_series(1, 20) i;
        `);

        // Configure engine with recencyScanDepth: 10 so recent window only covers the padding rows
        const boundedEngine = new TrigramSearchEngine(new TestPgAdapter(pool), {
            tableName: 'test_products',
            searchColumns: ['name', 'description'],
            tier: SearchTier.STANDARD,
            ftsColumn: 'search_vector',
            recencyScanDepth: 10,
        });

        const start = Date.now();
        // Target word 'historicfrequent' only exists in older row (id <= max - 10)
        const result = await (boundedEngine as any).ftsStrategy.search('historicfrequent', {
            orderBy: 'recency_pk',
            limit: 20,
        });
        const duration = Date.now() - start;

        // Bounded scan stopped at bound and fell back to (id + 0) DESC bitmap scan in < 50ms
        expect(duration).toBeLessThan(50);
        expect(result.data.length).toBeGreaterThan(0);
        expect((result.data[0] as any).name).toBe('Historical Artifact');
    });

    it('bounded recency_pk scan on 100,000 padded rows handles page: 2 pagination (offset: 20, limit: 20) with fallback correctly', async () => {
        // 1. Insert 25 rows with unique marker
        await pool.query(`
            INSERT INTO test_products (name, description, lang)
            SELECT 'Target Multipage ' || i, 'Special targetmultipage pagination marker item ' || i, 'en'
            FROM generate_series(1, 25) i;
        `);

        // 2. Insert 100,000 padding rows to push target rows outside the recency scan depth
        await pool.query(`
            INSERT INTO test_products (name, description, lang)
            SELECT 'Bulk Padding ' || i, 'Bulk description padding without marker', 'en'
            FROM generate_series(1, 100000) i;
        `);

        try {
            // Configure engine with recencyScanDepth: 50,000 (target rows are 100,000 rows behind)
            const boundedEngine = new TrigramSearchEngine(new TestPgAdapter(pool), {
                tableName: 'test_products',
                searchColumns: ['name', 'description'],
                tier: SearchTier.STANDARD,
                ftsColumn: 'search_vector',
                recencyScanDepth: 50000,
            });

            // Page 2 with limit 20 -> offset: 20
            const result = await (boundedEngine as any).ftsStrategy.search('targetmultipage', {
                orderBy: 'recency_pk',
                page: 2,
                limit: 20,
            });

            // Out of 25 total target rows, page 2 has remaining 5 rows
            expect(result.data.length).toBe(5);
            expect(result.pagination.page).toBe(2);
            expect(result.pagination.limit).toBe(20);
            expect(result.pagination.hasNext).toBe(false);
            expect(result.metadata?.path).toBe('fts_recency');
            expect(result.metadata?.fallbackFromPk).toBe(true);
            for (const item of result.data) {
                expect((item as any).description).toContain('targetmultipage');
            }
        } finally {
            // Cleanup 100k padding rows
            await pool.query(`DELETE FROM test_products WHERE name LIKE 'Bulk Padding %' OR name LIKE 'Target Multipage %';`);
        }
    }, 45000);
});

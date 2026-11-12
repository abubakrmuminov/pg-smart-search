import { Pool } from 'pg';
import { runInit } from '../../src/cli/init';
import { createDictionary } from '../../src/cli/dict';
import { runDoctor } from '../../src/cli/doctor';
import { runQuery } from '../../src/cli/query';
import { runBenchmark } from '../../src/cli/bench';
import fs from 'fs/promises';

const TEST_DB_URL = process.env.DATABASE_URL || 'postgresql://test_user:test_password@localhost:5434/test_db';

describe('🚀 Integration: CLI End-to-End Suite', () => {
    let pool: Pool;
    const testTable = 'cli_articles';

    beforeAll(async () => {
        pool = new Pool({ connectionString: TEST_DB_URL });

        // Setup base test table with sample rows
        await pool.query(`DROP TABLE IF EXISTS ${testTable} CASCADE;`);
        await pool.query(`
            CREATE TABLE ${testTable} (
                id SERIAL PRIMARY KEY,
                title TEXT NOT NULL,
                body TEXT NOT NULL
            );
        `);

        // Insert sample articles
        await pool.query(`
            INSERT INTO ${testTable} (title, body) VALUES
            ('PostgreSQL High Performance Indexing', 'Full text search with GIN indexes and trigrams enables sub-millisecond search.'),
            ('Advanced Fuzzy Search Algorithms', 'SymSpell symmetric delete algorithm delivers 10x faster typo corrections than levenshtein.'),
            ('Database Architecture and Scalability', 'Horizontal scaling and connection pooling with PgAdapter for high concurrent workloads.'),
            ('Modern Full Text Search Engines', 'Generated stored columns with tsvector and ts_rank scoring provide relevant search ranking.'),
            ('Postgres Trigram Engine Tuning', 'Tuning similarity thresholds and gin_trgm_ops indexes for fuzzy substring queries.');
        `);
    }, 20000);

    afterAll(async () => {
        // Cleanup generated test config file if present
        await fs.unlink('search-config.js').catch(() => {});
        await fs.unlink('search-config.ts').catch(() => {});
        await pool.query(`DROP TABLE IF EXISTS ${testTable} CASCADE;`).catch(() => {});
        await pool.end().catch(() => {});
    });

    it('1. init: applies migration, creates tsvector generated column & GIN indexes', async () => {
        const initRes = await runInit({
            url: TEST_DB_URL,
            table: testTable,
            columns: ['title', 'body'],
            language: 'english',
            yes: true,
            tier: 'STANDARD',
        });

        expect(initRes.applied).toBe(true);
        expect(initRes.table).toBe(testTable);

        // Verify tsvector column was created
        const colRes = await pool.query(`
            SELECT column_name, data_type 
            FROM information_schema.columns 
            WHERE table_name = '${testTable}' AND column_name = 'search_vector';
        `);
        expect(colRes.rows.length).toBe(1);

        // Verify GIN indexes exist
        const idxRes = await pool.query(`
            SELECT indexname FROM pg_indexes 
            WHERE tablename = '${testTable}';
        `);
        const indexNames = idxRes.rows.map(r => r.indexname);
        expect(indexNames.some(name => name.includes('fts'))).toBe(true);
        expect(indexNames.some(name => name.includes('trgm'))).toBe(true);
    }, 15000);

    it('2. dict:create: builds words, deletes, and lexemes tables with recency stats', async () => {
        const stats = await createDictionary({
            url: TEST_DB_URL,
            table: testTable,
            columns: ['title', 'body'],
            language: 'english',
            recentWindow: 1000,
            minLength: 3,
            minNdoc: 1,
            yes: true,
        });

        expect(stats.wordsCount).toBeGreaterThan(5);
        expect(stats.deletesCount).toBeGreaterThan(10);
        expect(stats.lexemesCount).toBeGreaterThan(5);

        // Verify table existence in DB
        const wordsRes = await pool.query(`SELECT count(*) as cnt FROM ${testTable}_words;`);
        const delRes = await pool.query(`SELECT count(*) as cnt FROM ${testTable}_words_deletes;`);
        const lexRes = await pool.query(`SELECT count(*) as cnt FROM ${testTable}_lexemes;`);

        expect(parseInt(wordsRes.rows[0].cnt, 10)).toBe(stats.wordsCount);
        expect(parseInt(delRes.rows[0].cnt, 10)).toBe(stats.deletesCount);
        expect(parseInt(lexRes.rows[0].cnt, 10)).toBe(stats.lexemesCount);
    }, 15000);

    it('3. doctor: performs diagnostic audit and confirms schema readiness', async () => {
        const report = await runDoctor({
            url: TEST_DB_URL,
            table: testTable,
        });

        expect(report.table).toBe(testTable);
        expect(report.summary.missing).toBe(0);
        expect(report.summary.ok).toBeGreaterThanOrEqual(7);

        // Specific checks
        const trgmCheck = report.checks.find(c => c.title.includes('pg_trgm'));
        const ftsCheck = report.checks.find(c => c.title.includes('Full-Text Search'));
        const dictCheck = report.checks.find(c => c.title.includes('Dictionary Table'));

        expect(trgmCheck?.status).toBe('OK');
        expect(ftsCheck?.status).toBe('OK');
        expect(dictCheck?.status).toBe('OK');
    }, 15000);

    it('4. query: executes search query and returns routing details', async () => {
        const qRes = await runQuery('PostgreSQL', {
            url: TEST_DB_URL,
            table: testTable,
            columns: ['title', 'body'],
            limit: 5,
        });

        expect(qRes.query).toBe('PostgreSQL');
        expect(qRes.rowsFound).toBeGreaterThanOrEqual(1);
        expect(qRes.items.length).toBeGreaterThanOrEqual(1);
        expect(qRes.elapsedMs).toBeGreaterThan(0);
    }, 15000);

    it('5. query --explain: returns PostgreSQL execution plan', async () => {
        const qRes = await runQuery('Algorithms', {
            url: TEST_DB_URL,
            table: testTable,
            columns: ['title', 'body'],
            limit: 5,
            explain: true,
        });

        expect(qRes.explainPlan).toBeDefined();
        expect(qRes.explainPlan).toContain('Scan');
    }, 15000);

    it('6. bench: runs multi-concurrency benchmark and outputs performance metrics', async () => {
        const benchRes = await runBenchmark({
            url: TEST_DB_URL,
            table: testTable,
            columns: ['title'],
            concurrency: [1, 2],
            duration: 1, // 1s per concurrency
        });

        expect(benchRes.table).toBe(testTable);
        expect(benchRes.runs.length).toBe(2);

        for (const run of benchRes.runs) {
            expect(run.throughput).toBeGreaterThan(0);
            expect(run.totalSearches).toBeGreaterThan(0);
            expect(run.p50).toBeGreaterThanOrEqual(0);
            expect(Object.keys(run.pathBreakdown).length).toBeGreaterThan(0);
        }
    }, 20000);
});

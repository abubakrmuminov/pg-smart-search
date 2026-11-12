import { parseArgs, recommendTier } from '../../src/cli/cli-utils';
import { buildInitSql, buildConfigCode, runInit } from '../../src/cli/init';

describe('CLI Unit Tests', () => {
    describe('parseArgs', () => {
        it('should correctly parse command and standard flags', () => {
            const raw = ['init', '--table', 'products', '--columns', 'name,description', '--language', 'english', '--yes', '--dry-run'];
            const { command, options } = parseArgs(raw);

            expect(command).toBe('init');
            expect(options.table).toBe('products');
            expect(options.columns).toEqual(['name', 'description']);
            expect(options.language).toBe('english');
            expect(options.yes).toBe(true);
            expect(options.dryRun).toBe(true);
        });

        it('should support short flags (-t, -c, -l, -u, -y)', () => {
            const raw = ['doctor', '-t', 'users', '-c', 'bio', '-l', 'russian', '-u', 'postgresql://localhost:5432/db', '-y'];
            const { command, options } = parseArgs(raw);

            expect(command).toBe('doctor');
            expect(options.table).toBe('users');
            expect(options.columns).toEqual(['bio']);
            expect(options.language).toBe('russian');
            expect(options.url).toBe('postgresql://localhost:5432/db');
            expect(options.yes).toBe(true);
        });

        it('should parse concurrency and numeric options for bench and dict', () => {
            const raw = ['bench', '--concurrency', '1,8,32', '--duration', '5', '--recent-window', '20000', '--min-length', '4', '--min-ndoc', '3'];
            const { command, options } = parseArgs(raw);

            expect(command).toBe('bench');
            expect(options.concurrency).toEqual([1, 8, 32]);
            expect(options.duration).toBe(5);
            expect(options.recentWindow).toBe(20000);
            expect(options.minLength).toBe(4);
            expect(options.minNdoc).toBe(3);
        });

        it('should parse positional arguments for query', () => {
            const raw = ['query', 'fast', 'postgresql', 'search', '--explain', '--limit', '25'];
            const { command, positional, options } = parseArgs(raw);

            expect(command).toBe('query');
            expect(positional).toEqual(['fast', 'postgresql', 'search']);
            expect(options.explain).toBe(true);
            expect(options.limit).toBe(25);
        });
    });

    describe('buildInitSql', () => {
        it('should generate valid SQL migration for single column', () => {
            const sql = buildInitSql({
                table: 'posts',
                columns: ['content'],
                language: 'english',
            });

            expect(sql).toContain('CREATE EXTENSION IF NOT EXISTS pg_trgm;');
            expect(sql).toContain('ALTER TABLE "posts"');
            expect(sql).toContain('ADD COLUMN IF NOT EXISTS search_vector tsvector');
            expect(sql).toContain("to_tsvector('english', coalesce(\"content\", ''))");
            expect(sql).toContain('CREATE INDEX IF NOT EXISTS idx_posts_fts');
            expect(sql).toContain('CREATE INDEX IF NOT EXISTS idx_posts_trgm');
        });

        it('should generate weighted tsvector expression for multiple columns', () => {
            const sql = buildInitSql({
                table: 'articles',
                columns: ['title', 'summary', 'body'],
                language: 'russian',
            });

            expect(sql).toContain("setweight(to_tsvector('russian', coalesce(\"title\", '')), 'A')");
            expect(sql).toContain("setweight(to_tsvector('russian', coalesce(\"summary\", '')), 'B')");
            expect(sql).toContain("setweight(to_tsvector('russian', coalesce(\"body\", '')), 'C')");
            expect(sql).toContain('idx_articles_fts');
            expect(sql).toContain('idx_articles_trgm');
        });

        it('should sanitize identifiers preventing SQL injection in table and column names', () => {
            const sql = buildInitSql({
                table: 'items',
                columns: ['safe_col'],
                language: 'english',
            });

            expect(sql).toContain('"items"');
            expect(sql).toContain('"safe_col"');

            // Invalid identifier should throw
            expect(() => {
                buildInitSql({
                    table: 'items; DROP TABLE users;--',
                    columns: ['safe_col'],
                });
            }).toThrow();
        });
    });

    describe('buildConfigCode', () => {
        it('should generate valid TypeScript configuration snippet', () => {
            const code = buildConfigCode({
                table: 'documents',
                columns: ['title', 'text'],
                tier: 'ADVANCED',
                language: 'english',
                isTs: true,
            });

            expect(code).toContain("import { TrigramSearchEngine, SearchTier, PgAdapter } from 'pg-smart-search';");
            expect(code).toContain("tableName: 'documents'");
            expect(code).toContain("searchColumns: ['title', 'text']");
            expect(code).toContain("table: 'documents_words'");
            expect(code).toContain("deletesTable: 'documents_words_deletes'");
            expect(code).toContain("lexemeTable: 'documents_lexemes'");
            expect(code).toContain('tier: SearchTier.ADVANCED');
        });

        it('should generate valid CommonJS configuration snippet', () => {
            const code = buildConfigCode({
                table: 'products',
                columns: ['name'],
                tier: 'STANDARD',
                language: 'english',
                isTs: false,
            });

            expect(code).toContain("const { TrigramSearchEngine, SearchTier, PgAdapter } = require('pg-smart-search');");
            expect(code).toContain("module.exports = { searchAdapter, searchEngine };");
            expect(code).toContain('tier: SearchTier.STANDARD');
        });
    });

    describe('recommendTier', () => {
        it('should recommend LITE for datasets under 100k', () => {
            expect(recommendTier(0)).toBe('LITE');
            expect(recommendTier(50000)).toBe('LITE');
            expect(recommendTier(99999)).toBe('LITE');
        });

        it('should recommend STANDARD for datasets between 100k and 1M', () => {
            expect(recommendTier(100000)).toBe('STANDARD');
            expect(recommendTier(500000)).toBe('STANDARD');
            expect(recommendTier(999999)).toBe('STANDARD');
        });

        it('should recommend ADVANCED for datasets >= 1M', () => {
            expect(recommendTier(1000000)).toBe('ADVANCED');
            expect(recommendTier(5000000)).toBe('ADVANCED');
        });
    });

    describe('runInit dry-run', () => {
        it('should execute dry-run cleanly without database connection when table & columns provided', async () => {
            const res = await runInit({
                dryRun: true,
                table: 'demo_tbl',
                columns: ['title', 'description'],
                language: 'english',
                tier: 'ADVANCED',
            });

            expect(res.applied).toBe(false);
            expect(res.table).toBe('demo_tbl');
            expect(res.columns).toEqual(['title', 'description']);
            expect(res.tier).toBe('ADVANCED');
            expect(res.sql).toContain('CREATE EXTENSION IF NOT EXISTS pg_trgm;');
            expect(res.sql).toContain('ALTER TABLE "demo_tbl"');
        });
    });
});

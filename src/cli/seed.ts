#!/usr/bin/env ts-node
/**
 * Seed script: creates a table and inserts 1,000,000 rows for benchmark testing.
 * Run via: npm run db:seed
 */
import { Pool } from 'pg';

const ROWS = Number((process.env.ROWS || '1000000').replace(/_/g, ''));
const BATCH_SIZE = 5_000;

const SAMPLE_TEXTS = [
    'PostgreSQL is an advanced, enterprise-class open-source relational database system.',
    'Full-text search provides linguistic analysis, stemming, and ranking across text documents.',
    'Trigram indexing accelerates substring matching and fuzzy typo tolerance.',
    'Modern web search engines combine inverted indexes with vector embeddings for relevance.',
    'Database connection pooling prevents thread exhaustion under high concurrent load.',
    'Consistent hashing distributes request traffic evenly across distributed cache nodes.',
    'In-memory LRU caches dramatically reduce round-trip database queries and latency.',
    'Asynchronous event loop architectures maximize single-thread throughput and scalability.',
    'Continuous integration ensures code quality and catches regressions before deployment.',
    'Automated performance benchmarks measure latency percentiles and throughput degradation.',
    'B-Tree indexes provide logarithmic time complexity for range queries and sorting.',
    'Distributed consensus algorithms maintain high availability across server clusters.',
    'Structured query language allows expressive data manipulation and relational algebra.',
    'Microservice architectures decouple application components for independent deployment.',
    'Load balancers distribute incoming traffic to ensure high service availability.',
    'Memory profiling detects object leaks and optimizes garbage collection pauses.',
    'Database query planners select optimal execution paths using table statistics.',
    'Keyset pagination avoids the quadratic performance degradation of deep offsets.',
    'Containerization ensures reproducible runtime environments across different machines.',
    'Symmetric delete algorithms generate typo candidates with minimal edit distance overhead.',
    'Linguistic full-text dictionaries strip stop words and normalize inflectional suffixes.',
    'Dynamic similarity thresholds balance recall and precision for short query tokens.',
    'Parallel query execution harnesses multiple CPU cores for large analytical scans.',
    'Atomic transactions guarantee consistency and durability during unexpected crashes.',
    'Rate limiting protects public search endpoints against denial of service attacks.',
    'Zero-downtime database migrations alter schemas without interrupting active users.',
    'High-cardinality foreign keys require secondary indexes for efficient join execution.',
    'Buffer cache hit ratios measure the proportion of page accesses served from RAM.',
    'Event-driven architectures decouple producer and consumer services asynchronously.',
    'Automated unit testing verifies edge case handling and ensures backward compatibility.',
];

async function seed() {
    const pool = new Pool({
        host: process.env.PG_HOST || 'localhost',
        port: Number(process.env.PG_PORT) || 5432,
        user: process.env.PG_USER || 'bench',
        password: process.env.PG_PASSWORD || 'bench',
        database: process.env.PG_DATABASE || 'bench',
    });

    console.log('🌱 Setting up database...');

    // Create table with generated search_vector column for performance
    await pool.query(`
        CREATE EXTENSION IF NOT EXISTS pg_trgm;

        DROP TABLE IF EXISTS documents;
        CREATE TABLE documents (
            id              SERIAL PRIMARY KEY,
            text            TEXT NOT NULL,
            source          TEXT NOT NULL,
            search_vector   TSVECTOR GENERATED ALWAYS AS (to_tsvector('english', text)) STORED
        );
    `);

    console.log(`📦 Importing ${ROWS.toLocaleString()} rows from CSV using COPY...`);

    // Use COPY command for high-speed import - the file is mounted to /var/lib/postgresql/import/headlines_en.csv
    await pool.query(`
        COPY documents(id, text, source)
        FROM '/var/lib/postgresql/import/headlines_en.csv'
        DELIMITER ','
        CSV HEADER;
    `);

    // tsvector is automatically updated via GENERATED column
    console.log('🔍 Vector column is being generated automatically...');

    // Build indexes
    console.log('⚡ Creating GIN index (FTS)...');
    await pool.query(`
        CREATE INDEX idx_documents_fts ON documents USING GIN(search_vector);
    `);

    const indexType = (process.env.TRIGRAM_INDEX_TYPE || 'GIN').toUpperCase();
    console.log(`⚡ Creating ${indexType} index (Trigram)...`);
    if (indexType === 'GIST') {
        await pool.query(`
            CREATE INDEX idx_documents_trgm_gist ON documents USING GIST(text gist_trgm_ops);
        `);
    } else {
        await pool.query(`
            CREATE INDEX idx_documents_trgm_gin ON documents USING GIN(text gin_trgm_ops);
        `);
    }

    console.log('🧹 Optimizing database (VACUUM ANALYZE)...');
    await pool.query('VACUUM ANALYZE documents;');

    const countResult = await pool.query('SELECT COUNT(*) FROM documents');
    console.log(`\n✅ Database seeded with ${Number(countResult.rows[0].count).toLocaleString()} rows.`);
    console.log('✅ GIN (FTS) index ready.');
    console.log(`✅ ${indexType} (Trigram) index ready.\n`);

    await pool.end();
}

seed().catch((err) => {
    console.error('❌ Seed failed:', err);
    process.exit(1);
});

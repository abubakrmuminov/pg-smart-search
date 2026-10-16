#!/usr/bin/env ts-node
/**
 * Seed script: creates a table and inserts 1,000,000 rows for benchmark testing.
 * Run via: npm run db:seed
 */
import { Pool } from 'pg';

const ROWS = Number(process.env.ROWS || '1_000_000');
const BATCH_SIZE = 5_000;

const SAMPLE_TEXTS = [
    'The Prophet said: The best of you are those who learn the Quran and teach it.',
    'Whoever believes in Allah and the Last Day should speak good or keep silent.',
    'Actions are judged by intentions, and every man will be rewarded accordingly.',
    'Make things easy and do not make them difficult, cheer people up and do not repel them.',
    'A Muslim is a brother to every other Muslim: he does not oppress him or let him down.',
    'None of you truly believes until he loves for his brother what he loves for himself.',
    'The strong person is not the one who can wrestle but the one who controls himself when angry.',
    'Do not be people without minds of your own, saying that if others treat you well you will treat them well.',
    'The world is green and beautiful and Allah has appointed you as stewards over it.',
    'Be in this world as if you were a stranger or a traveler along a path.',
    'Search for knowledge, even as far as China.',
    'Seeking knowledge is an obligation upon every Muslim.',
    'Cleanliness is half of faith and alhamdulillaah fills the scales.',
    'Speak the truth even if it is bitter.',
    'Feed the hungry, visit the sick, and free the captive.',
    'Whoever removes a worldly hardship from a believer, Allah will remove from him one of the hardships of the Day of Judgment.',
    'The merciful will be shown mercy by the Most Merciful. Be merciful to those on earth, and the One above the heavens will have mercy upon you.',
    'Smiling at your brother is an act of charity.',
    'Pay the worker his wages before his sweat dries.',
    'Whoever believes in Allah and the Last Day let him honor his guest.',
    'Kindness is a mark of faith, and whoever is not kind has no faith.',
    'The best of productivity is to start your day early.',
    'Patience is the illumination that guides through the darkest of times.',
    'A true friend is one who helps you in goodness and reminds you of the truth.',
    'Gratitude turns what we have into enough, and more.',
    'Knowledge without action is like a tree without fruit.',
    'The heart is a vessel; fill it with the light of wisdom.',
    'Consistency in small good deeds is beloved and leads to great results.',
    'A soft word can open the hardest of hearts.',
    'Honesty is the simplest way to a peaceful life.',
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

        DROP TABLE IF EXISTS hadiths;
        CREATE TABLE hadiths (
            id              SERIAL PRIMARY KEY,
            text            TEXT NOT NULL,
            source          TEXT NOT NULL,
            search_vector   TSVECTOR GENERATED ALWAYS AS (to_tsvector('english', text)) STORED
        );
    `);

    console.log(`📦 Importing ${ROWS.toLocaleString()} rows from CSV using COPY...`);

    // Use COPY command for high-speed import - the file is mounted to /var/lib/postgresql/import/headlines_en.csv
    await pool.query(`
        COPY hadiths(id, text, source)
        FROM '/var/lib/postgresql/import/headlines_en.csv'
        DELIMITER ','
        CSV HEADER;
    `);

    // tsvector is automatically updated via GENERATED column
    console.log('🔍 Vector column is being generated automatically...');

    // Build indexes
    console.log('⚡ Creating GIN index (FTS)...');
    await pool.query(`
        CREATE INDEX idx_hadiths_fts ON hadiths USING GIN(search_vector);
    `);

    const indexType = (process.env.TRIGRAM_INDEX_TYPE || 'GIN').toUpperCase();
    console.log(`⚡ Creating ${indexType} index (Trigram)...`);
    if (indexType === 'GIST') {
        await pool.query(`
            CREATE INDEX idx_hadiths_trgm_gist ON hadiths USING GIST(text gist_trgm_ops);
        `);
    } else {
        await pool.query(`
            CREATE INDEX idx_hadiths_trgm_gin ON hadiths USING GIN(text gin_trgm_ops);
        `);
    }

    console.log('🧹 Optimizing database (VACUUM ANALYZE)...');
    await pool.query('VACUUM ANALYZE hadiths;');

    const countResult = await pool.query('SELECT COUNT(*) FROM hadiths');
    console.log(`\n✅ Database seeded with ${Number(countResult.rows[0].count).toLocaleString()} rows.`);
    console.log('✅ GIN (FTS) index ready.');
    console.log('✅ GiST (Trigram) index ready.\n');

    await pool.end();
}

seed().catch((err) => {
    console.error('❌ Seed failed:', err);
    process.exit(1);
});

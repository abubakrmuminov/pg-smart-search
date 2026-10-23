import { Pool } from 'pg';
import * as fs from 'fs';

async function main() {
    const pool = new Pool({
        host: process.env.PG_HOST || 'localhost',
        port: Number(process.env.PG_PORT) || 5433,
        user: process.env.PG_USER || 'bench',
        password: process.env.PG_PASSWORD || 'bench',
        database: process.env.PG_DATABASE || 'bench',
    });

    console.log('Running ts_rank vs ts_rank_cd isolated comparison on strike (4,799 rows)...');

    // Warm up cache
    await pool.query("SELECT sum(ts_rank(search_vector, to_tsquery('english', 'strike'))) FROM documents WHERE search_vector @@ to_tsquery('english', 'strike');");

    const q1 = await pool.query<{ 'QUERY PLAN': string }>(
        "EXPLAIN (ANALYZE, VERBOSE, BUFFERS) SELECT sum(ts_rank(search_vector, to_tsquery('english', 'strike'))) FROM documents WHERE search_vector @@ to_tsquery('english', 'strike');"
    );

    const q2 = await pool.query<{ 'QUERY PLAN': string }>(
        "EXPLAIN (ANALYZE, VERBOSE, BUFFERS) SELECT sum(ts_rank_cd(search_vector, to_tsquery('english', 'strike'))) FROM documents WHERE search_vector @@ to_tsquery('english', 'strike');"
    );

    const out = [
        '=== EXPLAIN (ANALYZE, VERBOSE, BUFFERS) sum(ts_rank) ===',
        ...q1.rows.map(r => r['QUERY PLAN']),
        '',
        '=== EXPLAIN (ANALYZE, VERBOSE, BUFFERS) sum(ts_rank_cd) ===',
        ...q2.rows.map(r => r['QUERY PLAN']),
        ''
    ].join('\n');

    fs.writeFileSync('bench/raw/ts_rank_comparison.log', out, 'utf-8');
    console.log('Saved to bench/raw/ts_rank_comparison.log');
    await pool.end();
}

main().catch(console.error);

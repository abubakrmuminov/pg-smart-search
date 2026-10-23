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

    console.log('Finding candidate words for ndoc buckets (3k, 10k, 30k+)...');
    const b3k = await pool.query<{ lexeme: string; ndoc: number }>(
        "SELECT lexeme, ndoc FROM documents_lexemes WHERE ndoc BETWEEN 2800 AND 3500 ORDER BY abs(ndoc - 3000) LIMIT 1;"
    );
    const b10k = await pool.query<{ lexeme: string; ndoc: number }>(
        "SELECT lexeme, ndoc FROM documents_lexemes WHERE ndoc BETWEEN 9000 AND 12000 ORDER BY abs(ndoc - 10000) LIMIT 1;"
    );
    const b30k = await pool.query<{ lexeme: string; ndoc: number }>(
        "SELECT lexeme, ndoc FROM documents_lexemes WHERE ndoc >= 30000 ORDER BY ndoc ASC LIMIT 1;"
    );

    const candidates = [
        { bucket: '3k', ...b3k.rows[0] },
        { bucket: '10k', ...b10k.rows[0] },
        { bucket: '30k+', ...b30k.rows[0] },
    ];
    console.log('Selected words:', candidates);

    const logLines: string[] = [];

    for (const c of candidates) {
        logLines.push(`\n======================================================`);
        logLines.push(`Bucket: ${c.bucket} | Word: '${c.lexeme}' | ndoc: ${c.ndoc}`);
        logLines.push(`======================================================`);

        // Warm up
        await pool.query(`SELECT * FROM documents WHERE search_vector @@ to_tsquery('english', '${c.lexeme}') ORDER BY (id + 0) DESC LIMIT 20;`);

        // Plan A: (id + 0) DESC (Bitmap Heap Scan + Top-N Sort)
        const planA = await pool.query<{ 'QUERY PLAN': string }>(
            `EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM documents WHERE search_vector @@ to_tsquery('english', '${c.lexeme}') ORDER BY (id + 0) DESC LIMIT 20;`
        );
        logLines.push(`\n--- Plan A: ORDER BY (id + 0) DESC (Bitmap Scan + Sort) ---`);
        logLines.push(...planA.rows.map(r => r['QUERY PLAN']));

        // Plan B: id DESC (Backward Index Scan on Primary Key)
        const planB = await pool.query<{ 'QUERY PLAN': string }>(
            `EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM documents WHERE search_vector @@ to_tsquery('english', '${c.lexeme}') ORDER BY id DESC LIMIT 20;`
        );
        logLines.push(`\n--- Plan B: ORDER BY id DESC (Index Scan Backward on PK) ---`);
        logLines.push(...planB.rows.map(r => r['QUERY PLAN']));
    }

    fs.writeFileSync('bench/raw/compare_recency_buckets.log', logLines.join('\n') + '\n', 'utf-8');
    console.log('Saved to bench/raw/compare_recency_buckets.log');
    await pool.end();
}

main().catch(console.error);

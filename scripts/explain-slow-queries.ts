import { Pool } from 'pg';

async function main() {
    const pool = new Pool({
        host: 'localhost',
        port: 5433,
        user: 'bench',
        password: 'bench',
        database: 'bench',
    });
    const client = await pool.connect();
    try {
        const words = ['strikes', 'strikers', 'killers', 'driving', 'suffer', 'police'];
        for (const w of words) {
            console.log(`\n============================================================`);
            console.log(`EXPLAIN (ANALYZE, BUFFERS) for FTS '${w}'`);
            console.log(`============================================================`);
            const ndocRes = await client.query(`SELECT ndoc FROM documents_words WHERE word = $1`, [w]);
            console.log(`Word '${w}' ndoc in dictionary: ${ndocRes.rows[0]?.ndoc ?? 'unknown'}`);

            const explainSql = `
                EXPLAIN (ANALYZE, BUFFERS)
                SELECT id, text,
                       ts_rank(search_vector, websearch_to_tsquery('english', $1), 32) as relevance
                FROM documents
                WHERE search_vector @@ websearch_to_tsquery('english', $1)
                ORDER BY relevance DESC
                LIMIT 20;
            `;
            const expRes = await client.query(explainSql, [w]);
            console.log(expRes.rows.map(r => r['QUERY PLAN']).join('\n'));
        }
    } finally {
        client.release();
        await pool.end();
    }
}

main().catch(console.error);

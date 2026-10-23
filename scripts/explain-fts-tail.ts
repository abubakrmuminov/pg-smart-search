import { Pool } from 'pg';

async function main() {
    const p = new Pool({ host: 'localhost', port: 5433, user: 'bench', password: 'bench', database: 'bench' });
    
    // Test common words with high ndoc and conjunctions
    const testQueries = [
        'police',
        'government',
        'australia',
        'court',
        'council',
        'hospital',
        'minister',
        'health',
    ];

    console.log('='.repeat(80));
    console.log('EXPLAIN (ANALYZE, BUFFERS) FOR FTS_RELEVANCE QUERIES ON 1M ROWS');
    console.log('='.repeat(80));

    for (const q of testQueries) {
        console.log(`\n>>> QUERY: "${q}" (ORDER BY ts_rank DESC LIMIT 20)`);
        const explainSql = `
            EXPLAIN (ANALYZE, BUFFERS)
            SELECT id, text, ts_rank(search_vector, plainto_tsquery('english', $1)) as rank
            FROM documents
            WHERE search_vector @@ plainto_tsquery('english', $1)
            ORDER BY rank DESC
            LIMIT 20;
        `;
        const res = await p.query(explainSql, [q]);
        console.log(res.rows.map(r => r['QUERY PLAN']).join('\n'));
    }

    await p.end();
}

main().catch(console.error);

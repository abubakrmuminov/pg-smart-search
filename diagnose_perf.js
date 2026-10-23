const { Pool } = require('pg');

async function debug() {
    const pool = new Pool({
        host: 'localhost',
        port: 5433,
        user: 'bench',
        password: 'bench',
        database: 'bench',
    });

    console.log('--- EXPLAIN ANALYZE for FTS Query ---');
    const ftsQuery = `
        WITH search_results AS (
            SELECT *, 
                   ts_rank_cd(search_vector, websearch_to_tsquery('english', 'Great AI Impacts'), 32) as relevance
            FROM documents
            WHERE (search_vector) @@ websearch_to_tsquery('english', 'Great AI Impacts')
        )
        SELECT *, 0 as total_count
        FROM search_results
        ORDER BY relevance DESC
        LIMIT 20 OFFSET 0
    `;
    
    try {
        const res = await pool.query(`EXPLAIN ANALYZE ${ftsQuery}`);
        res.rows.forEach(r => console.log(r['QUERY PLAN']));
    } catch (e) {
        console.error(e);
    }

    console.log('\n--- EXPLAIN ANALYZE for ILIKE Query ---');
    const ilikeQuery = `
        SELECT *, COUNT(*) OVER() as total_count 
        FROM documents
        WHERE (text ILIKE '%Great AI Impacts%')
        ORDER BY id ASC
        LIMIT 20 OFFSET 0
    `;
    try {
        const res = await pool.query(`EXPLAIN ANALYZE ${ilikeQuery}`);
        res.rows.forEach(r => console.log(r['QUERY PLAN']));
    } catch (e) {
        console.error(e);
    }

    await pool.end();
}

debug();

import { Pool } from 'pg';

async function run() {
    const pool = new Pool({
        host: 'localhost',
        port: 5433,
        user: 'bench',
        password: 'bench',
        database: 'bench',
    });

    const queries = [
        { name: "frequent ('police')", tsquery: "plainto_tsquery('english', 'police')", filter: "" },
        { name: "rare ('snl')", tsquery: "plainto_tsquery('english', 'snl')", filter: "" },
        { name: "frequent + rare ('police snl')", tsquery: "to_tsquery('english', 'police & snl')", filter: "" },
        { name: "frequent + filter ('police' + id <= 50000)", tsquery: "plainto_tsquery('english', 'police')", filter: "AND id <= 50000" },
    ];

    console.log('='.repeat(90));
    console.log('EXPLAIN ANALYZE COMPARISON ACROSS ORDER BY STRATEGIES');
    console.log('='.repeat(90));

    for (const q of queries) {
        console.log(`\n\n### Query: ${q.name}`);

        // Strategy A: ORDER BY id DESC LIMIT 20
        const sqlA = `
            EXPLAIN (ANALYZE, BUFFERS)
            SELECT id FROM documents
            WHERE search_vector @@ ${q.tsquery} ${q.filter}
            ORDER BY id DESC LIMIT 20;
        `;

        // Strategy B: MATERIALIZED CTE
        const sqlB = `
            EXPLAIN (ANALYZE, BUFFERS)
            WITH matches AS MATERIALIZED (
                SELECT id FROM documents
                WHERE search_vector @@ ${q.tsquery} ${q.filter}
            )
            SELECT id FROM matches
            ORDER BY id DESC LIMIT 20;
        `;

        // Strategy C: ORDER BY (id + 0) DESC LIMIT 20
        const sqlC = `
            EXPLAIN (ANALYZE, BUFFERS)
            SELECT id FROM documents
            WHERE search_vector @@ ${q.tsquery} ${q.filter}
            ORDER BY (id + 0) DESC LIMIT 20;
        `;

        // Strategy D: ORDER BY ts_rank(...) DESC LIMIT 20
        const sqlD = `
            EXPLAIN (ANALYZE, BUFFERS)
            SELECT id, ts_rank(search_vector, ${q.tsquery}, 32) as relevance FROM documents
            WHERE search_vector @@ ${q.tsquery} ${q.filter}
            ORDER BY relevance DESC LIMIT 20;
        `;

        for (const [stratName, sql] of [
            ['A: Raw ORDER BY id DESC (vulnerable to backward scan)', sqlA],
            ['B: MATERIALIZED CTE + ORDER BY id DESC', sqlB],
            ['C: ORDER BY (id + 0) DESC (forces GIN Bitmap Index Scan)', sqlC],
            ['D: Relevance (ORDER BY ts_rank DESC)', sqlD],
        ] as const) {
            try {
                const res = await pool.query(sql);
                const lines = res.rows.map(r => r['QUERY PLAN']);
                const timeLine = lines.find(l => l.includes('Execution Time'));
                const planRoot = lines[0];
                console.log(`\n  [Strategy ${stratName}]`);
                console.log(`    Plan: ${planRoot}`);
                console.log(`    Time: ${timeLine}`);
                // Print detailed node if it was slow
                const scanLine = lines.find(l => l.includes('Scan'));
                if (scanLine) console.log(`    Scan: ${scanLine.trim()}`);
            } catch (err: any) {
                console.log(`    Error: ${err.message}`);
            }
        }
    }

    await pool.end();
}

run().catch(console.error);

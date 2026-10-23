import { Pool } from 'pg';
import { QueryProcessor } from '../src/core/query-processor';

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
        await client.query('SET pg_trgm.similarity_threshold = 0.2;');
        const res = await client.query(`
            SELECT word, ndoc, similarity(word, 'wrold') as sim
            FROM documents_words
            WHERE word % 'wrold' AND abs(length(word) - length('wrold')) <= 2
            ORDER BY similarity(word, 'wrold') DESC
            LIMIT 30;
        `);

        console.log('Candidates for "wrold" returned by GIN:');
        const scored = res.rows.map(r => ({
            word: r.word,
            ndoc: Number(r.ndoc),
            sim: Number(Number(r.sim).toFixed(3)),
            osa: QueryProcessor.osaDistance('wrold', r.word)
        }));
        console.table(scored);

        scored.sort((a, b) => {
            if (a.osa !== b.osa) return a.osa - b.osa;
            if (b.ndoc !== a.ndoc) return b.ndoc - a.ndoc;
            return b.sim - a.sim;
        });

        console.log('\nTop choice selected by OSA rerank:');
        console.log(scored[0]);

        const trgmRes = await client.query(`
            SELECT 
                similarity('world', 'wrold') as sim_world_wrold,
                show_trgm('world') as trgm_world,
                show_trgm('wrold') as trgm_wrold
        `);
        console.log('\nTrigrams and similarity for world vs wrold:');
        console.log(trgmRes.rows[0]);
    } finally {
        client.release();
        await pool.end();
    }
}

main().catch(console.error);

import { Pool } from 'pg';
import { performance } from 'perf_hooks';

const pool = new Pool({
    connectionString: 'postgresql://bench:bench@localhost:5433/bench',
    max: 5,
});

const TYPOS = [
    { typo: 'saerch', expected: 'search' },
    { typo: 'psotgres', expected: 'postgres' },
    { typo: 'knoledge', expected: 'knowledge' },
    { typo: 'fllback', expected: 'fallback' },
    { typo: 'langauge', expected: 'language' },
    { typo: 'postgrseql', expected: 'postgresql' },
    { typo: 'helo', expected: 'hello' },
    { typo: 'serach', expected: 'search' },
    { typo: 'knowlege', expected: 'knowledge' },
];

async function run() {
    console.log('='.repeat(80));
    console.log('📖 DICTIONARY FUZZY SEARCH PROTOTYPE ON 1,000,000 HEADLINES');
    console.log('='.repeat(80));

    const client = await pool.connect();
    try {
        // 1. Table & Index Sizes
        const sizeRes = await client.query(`
            SELECT 
                pg_size_pretty(pg_relation_size('documents_words')) as table_size,
                pg_size_pretty(pg_relation_size('idx_documents_words_gin')) as gin_size,
                pg_size_pretty(pg_relation_size(COALESCE(to_regclass('idx_documents_words_gist'), 'documents_words'::regclass))) as gist_size,
                (SELECT count(*) FROM documents_words) as total_words;
        `);
        console.log('\n📊 1. DICTIONARY SIZE & INDEXES:');
        console.table(sizeRes.rows);

        // 2. EXPLAIN ANALYZE comparison: GIN
        console.log('\n🔍 2. EXPLAIN ANALYZE GIN:');
        const ginExplain = await client.query(`
            EXPLAIN (ANALYZE, BUFFERS)
            SELECT word, ndoc, similarity(word, 'psotgres')
            FROM documents_words
            WHERE word % 'psotgres'
            ORDER BY similarity(word, 'psotgres') DESC, ndoc DESC
            LIMIT 5;
        `);
        console.log('\n--- GIN Plan (Bitmap Index Scan) ---');
        console.log(ginExplain.rows.map(r => r['QUERY PLAN']).join('\n'));

        // 3. Typo Evaluation at threshold 0.3 vs 0.25
        console.log('\n🎯 3. EVALUATION OF 9 TYPOS:');

        const results03: any[] = [];
        await client.query("SET pg_trgm.similarity_threshold = 0.3;");
        for (const { typo, expected } of TYPOS) {
            const start = performance.now();
            const res = await client.query(`
                SELECT word, similarity(word, $1) as sim, ndoc
                FROM documents_words
                WHERE word % $1
                ORDER BY similarity(word, $1) DESC, ndoc DESC
                LIMIT 1;
            `, [typo]);
            const elapsed = performance.now() - start;
            results03.push({
                typo,
                expected,
                found: res.rows[0]?.word || 'NONE',
                similarity: res.rows[0]?.sim ? Number(res.rows[0].sim).toFixed(4) : '-',
                match: res.rows[0]?.word === expected ? '✅ YES' : '❌ NO',
                lookupMs: elapsed.toFixed(2),
            });
        }
        console.log('\n▶ With pg_trgm.similarity_threshold = 0.3 (default):');
        console.table(results03);

        const results025: any[] = [];
        await client.query("SET pg_trgm.similarity_threshold = 0.25;");
        for (const { typo, expected } of TYPOS) {
            const start = performance.now();
            const res = await client.query(`
                SELECT word, similarity(word, $1) as sim, ndoc
                FROM documents_words
                WHERE word % $1
                ORDER BY similarity(word, $1) DESC, ndoc DESC
                LIMIT 1;
            `, [typo]);
            const elapsed = performance.now() - start;
            results025.push({
                typo,
                expected,
                found: res.rows[0]?.word || 'NONE',
                similarity: res.rows[0]?.sim ? Number(res.rows[0].sim).toFixed(4) : '-',
                match: res.rows[0]?.word === expected ? '✅ YES' : '❌ NO',
                lookupMs: elapsed.toFixed(2),
            });
        }
        console.log('\n▶ With pg_trgm.similarity_threshold = 0.25:');
        console.table(results025);

        // 4. End-to-end Pipeline: Typo -> Dictionary -> FTS on 1M rows
        console.log('\n⚡ 4. END-TO-END PIPELINE: Typo -> Dictionary -> FTS (1,000,000 rows):');
        await client.query("SET pg_trgm.similarity_threshold = 0.25;");

        const pipelineResults: any[] = [];
        for (const { typo, expected } of TYPOS) {
            // Warmup run
            // Run 5 iterations to measure timing
            const timesDict: number[] = [];
            const timesFts: number[] = [];
            const timesTotal: number[] = [];
            let ftsMatches = 0;
            let correctedWord = '';

            for (let i = 0; i < 5; i++) {
                const t0 = performance.now();
                // Step 1: Dictionary lookup
                const dictRes = await client.query(`
                    SELECT word
                    FROM documents_words
                    WHERE word % $1
                    ORDER BY similarity(word, $1) DESC, ndoc DESC
                    LIMIT 1;
                `, [typo]);
                const t1 = performance.now();

                correctedWord = dictRes.rows[0]?.word;
                let t2 = t1;
                if (correctedWord) {
                    // Step 2: FTS query on 1M rows
                    const ftsRes = await client.query(`
                        SELECT id, text, ts_rank(search_vector, query) as rank
                        FROM documents, plainto_tsquery('english', $1) query
                        WHERE search_vector @@ query
                        ORDER BY rank DESC
                        LIMIT 10;
                    `, [correctedWord]);
                    t2 = performance.now();
                    ftsMatches = ftsRes.rows.length;
                }

                timesDict.push(t1 - t0);
                timesFts.push(t2 - t1);
                timesTotal.push(t2 - t0);
            }

            const median = (arr: number[]) => arr.slice().sort((a, b) => a - b)[Math.floor(arr.length / 2)];

            pipelineResults.push({
                typo,
                corrected: correctedWord || 'NONE',
                dictMs: median(timesDict).toFixed(2),
                ftsMs: median(timesFts).toFixed(2),
                totalMs: median(timesTotal).toFixed(2),
                docsFound: ftsMatches,
            });
        }
        console.table(pipelineResults);

        // Also test typos of top headline words
        console.log('\n🔥 5. REAL HEADLINE TYPOS (Words naturally in headlines.csv):');
        const headlineTypos = [
            { typo: 'sciene', expected: 'science' },
            { typo: 'succes', expected: 'success' },
            { typo: 'impcats', expected: 'impacts' },
            { typo: 'healt', expected: 'health' },
            { typo: 'chalenge', expected: 'challenges' },
            { typo: 'crisi', expected: 'crisis' },
            { typo: 'trnasforms', expected: 'transforms' },
            { typo: 'breakng', expected: 'breaking' },
            { typo: 'discovry', expected: 'discovery' },
        ];

        const headlinePipelineResults: any[] = [];
        for (const { typo, expected } of headlineTypos) {
            const timesDict: number[] = [];
            const timesFts: number[] = [];
            const timesTotal: number[] = [];
            let docsCount = 0;
            let corrected = '';

            for (let i = 0; i < 5; i++) {
                const t0 = performance.now();
                const dictRes = await client.query(`
                    SELECT word
                    FROM documents_words
                    WHERE word % $1
                    ORDER BY similarity(word, $1) DESC, ndoc DESC
                    LIMIT 1;
                `, [typo]);
                const t1 = performance.now();
                corrected = dictRes.rows[0]?.word;
                let t2 = t1;
                if (corrected) {
                    const ftsRes = await client.query(`
                        SELECT id, text, ts_rank(search_vector, query) as rank
                        FROM documents, plainto_tsquery('english', $1) query
                        WHERE search_vector @@ query
                        ORDER BY rank DESC
                        LIMIT 10;
                    `, [corrected]);
                    t2 = performance.now();
                    docsCount = ftsRes.rows.length;
                }
                timesDict.push(t1 - t0);
                timesFts.push(t2 - t1);
                timesTotal.push(t2 - t0);
            }
            const median = (arr: number[]) => arr.slice().sort((a, b) => a - b)[Math.floor(arr.length / 2)];
            headlinePipelineResults.push({
                typo,
                corrected: corrected || 'NONE',
                dictMs: median(timesDict).toFixed(2),
                ftsMs: median(timesFts).toFixed(2),
                totalMs: median(timesTotal).toFixed(2),
                docsFound: docsCount,
            });
        }
        console.table(headlinePipelineResults);

    } finally {
        client.release();
        await pool.end();
    }
}

run().catch(console.error);

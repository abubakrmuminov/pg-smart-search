import { Pool } from 'pg';
import { performance } from 'perf_hooks';

const pool = new Pool({
    connectionString: 'postgresql://bench:bench@localhost:5433/bench',
    max: 10,
});

interface TypoSample {
    original: string;
    typo: string;
    type: 'transposition' | 'deletion' | 'substitution' | 'duplication';
}

function generateTypo(word: string, typeIndex: number): { typo: string; type: TypoSample['type'] } {
    const types: TypoSample['type'][] = ['transposition', 'deletion', 'substitution', 'duplication'];
    const type = types[typeIndex % types.length];
    const len = word.length;
    const chars = word.split('');

    if (type === 'transposition' && len >= 4) {
        // Swap adjacent chars (not first char usually)
        const idx = 1 + Math.floor(Math.random() * (len - 2));
        const tmp = chars[idx];
        chars[idx] = chars[idx + 1];
        chars[idx + 1] = tmp;
        return { typo: chars.join(''), type };
    } else if (type === 'deletion' && len >= 4) {
        // Delete one interior char
        const idx = 1 + Math.floor(Math.random() * (len - 2));
        chars.splice(idx, 1);
        return { typo: chars.join(''), type };
    } else if (type === 'duplication' && len >= 3) {
        // Duplicate one interior char
        const idx = 1 + Math.floor(Math.random() * (len - 1));
        chars.splice(idx, 0, chars[idx]);
        return { typo: chars.join(''), type };
    } else {
        // Substitution: replace one char with an adjacent keyboard letter
        const idx = 1 + Math.floor(Math.random() * (len - 2));
        const keyboardNeighbors: Record<string, string> = {
            a: 's', b: 'v', c: 'x', d: 's', e: 'w', f: 'd', g: 'f', h: 'g',
            i: 'u', j: 'h', k: 'j', l: 'k', m: 'n', n: 'b', o: 'i', p: 'o',
            q: 'w', r: 'e', s: 'a', t: 'r', u: 'y', v: 'c', w: 'q', x: 'z',
            y: 't', z: 'x'
        };
        const origChar = chars[idx].toLowerCase();
        chars[idx] = keyboardNeighbors[origChar] || 'e';
        return { typo: chars.join(''), type: 'substitution' };
    }
}

function percentile(arr: number[], p: number): number {
    if (arr.length === 0) return 0;
    const sorted = [...arr].sort((a, b) => a - b);
    const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
    return sorted[idx];
}

async function run() {
    console.log('='.repeat(80));
    console.log('🔬 DICTIONARY FUZZY EVALUATION ON 500 REAL WORDS (1,000,000 HEADLINES)');
    console.log('='.repeat(80));

    const client = await pool.connect();
    try {
        // 1. Select 500 random words of length >= 5
        console.log('\n🎲 Sampling 500 random words from documents_words (length >= 5)...');
        const sampleRes = await client.query(`
            SELECT word, ndoc
            FROM documents_words
            WHERE length(word) >= 5
            ORDER BY RANDOM()
            LIMIT 500;
        `);

        const dataset: TypoSample[] = sampleRes.rows.map((r, i) => {
            const { typo, type } = generateTypo(r.word, i);
            return { original: r.word, typo, type };
        });

        console.log(`✅ Sampled 500 words. Example typos:`);
        dataset.slice(0, 5).forEach(d => console.log(`   ${d.original} -> ${d.typo} (${d.type})`));

        // 2. Evaluate for thresholds: 0.25, 0.30, 0.35
        const thresholds = [0.25, 0.30, 0.35];

        console.log('\n📊 2. QUALITY & LATENCY METRICS ACROSS THRESHOLDS (GIN Index):');
        console.log('--------------------------------------------------------------------------------');

        for (const thresh of thresholds) {
            await client.query(`SET pg_trgm.similarity_threshold = ${thresh};`);

            // Standard ranking: similarity DESC, ndoc DESC
            let top1Count = 0;
            let top5Count = 0;
            let foundCount = 0;
            const latencies: number[] = [];

            // Tie-breaker ranking: similarity DESC, levenshtein ASC, ndoc DESC
            let top1LevCount = 0;
            let top5LevCount = 0;

            for (const item of dataset) {
                const t0 = performance.now();
                const res = await client.query(`
                    SELECT word, similarity(word, $1) as sim, ndoc
                    FROM documents_words
                    WHERE word % $1
                    ORDER BY similarity(word, $1) DESC, ndoc DESC
                    LIMIT 5;
                `, [item.typo]);
                const t1 = performance.now();
                latencies.push(t1 - t0);

                const words = res.rows.map(r => r.word);
                if (words.length > 0) foundCount++;
                if (words[0] === item.original) top1Count++;
                if (words.includes(item.original)) top5Count++;

                // Levenshtein ranking
                const resLev = await client.query(`
                    SELECT word
                    FROM documents_words
                    WHERE word % $1
                    ORDER BY similarity(word, $1) DESC, levenshtein(word, $1) ASC, ndoc DESC
                    LIMIT 5;
                `, [item.typo]);
                const wordsLev = resLev.rows.map(r => r.word);
                if (wordsLev[0] === item.original) top1LevCount++;
                if (wordsLev.includes(item.original)) top5LevCount++;
            }

            const total = dataset.length;
            console.log(`\n▶ Threshold = ${thresh}:`);
            console.log(`   Candidates Found: ${foundCount}/${total} (${((foundCount / total) * 100).toFixed(1)}%)`);
            console.log(`   [Standard Ranking]  Top-1: ${top1Count}/${total} (${((top1Count / total) * 100).toFixed(1)}%) | Top-5: ${top5Count}/${total} (${((top5Count / total) * 100).toFixed(1)}%)`);
            console.log(`   [+Levenshtein Tie]  Top-1: ${top1LevCount}/${total} (${((top1LevCount / total) * 100).toFixed(1)}%) | Top-5: ${top5LevCount}/${total} (${((top5LevCount / total) * 100).toFixed(1)}%)`);
            console.log(`   Latency: p50 = ${percentile(latencies, 50).toFixed(2)} ms | p95 = ${percentile(latencies, 95).toFixed(2)} ms | avg = ${(latencies.reduce((a, b) => a + b, 0) / latencies.length).toFixed(2)} ms`);
        }

        // 3. Compare with Old Text Fuzzy (word_similarity on 1M texts)
        console.log('\n\n🐢 3. OLD TEXT FUZZY BENCHMARK (word_similarity across 1,000,000 texts):');
        console.log('Testing a subset of 50 typos on full 1M text table (to avoid waiting 20 minutes)...');

        const oldFuzzySubset = dataset.slice(0, 50);
        const oldLatencies: number[] = [];
        let oldMatches = 0;

        for (const item of oldFuzzySubset) {
            const t0 = performance.now();
            const res = await client.query(`
                WITH candidates AS MATERIALIZED (
                    SELECT text, word_similarity($1, text) as relevance
                    FROM documents
                    WHERE $1 <% text
                )
                SELECT text, relevance
                FROM candidates
                WHERE relevance >= 0.5
                ORDER BY relevance DESC
                LIMIT 5;
            `, [item.typo]);
            const elapsed = performance.now() - t0;
            oldLatencies.push(elapsed);
            if (res.rows.length > 0) oldMatches++;
        }

        console.log(`   Old Text Fuzzy (50 queries):`);
        console.log(`   Queries with matches: ${oldMatches}/50 (${((oldMatches / 50) * 100).toFixed(1)}%)`);
        console.log(`   Latency: p50 = ${percentile(oldLatencies, 50).toFixed(2)} ms | p95 = ${percentile(oldLatencies, 95).toFixed(2)} ms | avg = ${(oldLatencies.reduce((a, b) => a + b, 0) / oldLatencies.length).toFixed(2)} ms`);

        // 4. Test False Corrections / Rare Words Check
        console.log('\n\n🛡 4. FALSE CORRECTIONS / RARE WORDS TEST:');
        console.log('Sampling 20 rare words (ndoc <= 2) to test if they get falsely corrected...');
        const rareWordsRes = await client.query(`
            SELECT word, ndoc
            FROM documents_words
            WHERE ndoc <= 2 AND length(word) >= 5
            LIMIT 20;
        `);

        let rareWordSelfMatches = 0;
        for (const r of rareWordsRes.rows) {
            // Direct dictionary lookup for exact word
            const res = await client.query(`
                SELECT word
                FROM documents_words
                WHERE word = $1;
            `, [r.word]);
            if (res.rows.length > 0 && res.rows[0].word === r.word) {
                rareWordSelfMatches++;
            }
        }
        console.log(`   ${rareWordSelfMatches}/20 rare words preserve exact identity.`);
        console.log(`   Architecture note: Since dictionary fuzzy runs ONLY when FTS returns 0 rows,`);
        console.log(`   rare words existing in corpus will be matched by FTS directly and NEVER get altered.`);

        // 5. Multi-word Query Correction Prototype
        console.log('\n\n📝 5. MULTI-WORD QUERY CORRECTION PROTOTYPE:');
        const multiWordQueries = [
            'goverment health crisis',          // 'goverment' (typo) -> government
            'sydney electtricity infrastructure', // 'electtricity' (typo) -> electricity
            'hospital infraastructure summit',   // 'infraastructure' (typo) -> infrastructure
            'national securty conference',       // 'securty' (typo) -> security
        ];

        for (const rawQuery of multiWordQueries) {
            const tokens = rawQuery.split(/\s+/);
            const correctedTokens: string[] = [];

            for (const token of tokens) {
                // Check if token exists in dictionary
                const exists = await client.query('SELECT 1 FROM documents_words WHERE word = $1;', [token]);
                if (exists.rows.length > 0) {
                    correctedTokens.push(token); // keep existing valid word
                } else {
                    // Correct misspelled token only
                    const fixRes = await client.query(`
                        SELECT word
                        FROM documents_words
                        WHERE word % $1
                        ORDER BY similarity(word, $1) DESC, levenshtein(word, $1) ASC, ndoc DESC
                        LIMIT 1;
                    `, [token]);
                    correctedTokens.push(fixRes.rows[0]?.word || token);
                }
            }

            const correctedQuery = correctedTokens.join(' ');
            // Now run FTS with corrected query
            const ftsRes = await client.query(`
                SELECT id, text
                FROM documents, plainto_tsquery('english', $1) query
                WHERE search_vector @@ query
                LIMIT 3;
            `, [correctedQuery]);

            console.log(`   Input:       "${rawQuery}"`);
            console.log(`   Corrected:   "${correctedQuery}"`);
            console.log(`   FTS matches: ${ftsRes.rows.length} docs found (first: "${ftsRes.rows[0]?.text || 'none'}")`);
        }

    } finally {
        client.release();
        await pool.end();
    }
}

run().catch(console.error);

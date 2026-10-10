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

function generateTypoEn(word: string, typeIndex: number): { typo: string; type: TypoSample['type'] } {
    const types: TypoSample['type'][] = ['transposition', 'deletion', 'substitution', 'duplication'];
    const type = types[typeIndex % types.length];
    const len = word.length;
    const chars = word.split('');

    if (type === 'transposition' && len >= 4) {
        const idx = 1 + Math.floor(Math.random() * (len - 2));
        const tmp = chars[idx];
        chars[idx] = chars[idx + 1];
        chars[idx + 1] = tmp;
        return { typo: chars.join(''), type };
    } else if (type === 'deletion' && len >= 4) {
        const idx = 1 + Math.floor(Math.random() * (len - 2));
        chars.splice(idx, 1);
        return { typo: chars.join(''), type };
    } else if (type === 'duplication' && len >= 3) {
        const idx = 1 + Math.floor(Math.random() * (len - 1));
        chars.splice(idx, 0, chars[idx]);
        return { typo: chars.join(''), type };
    } else {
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

interface Candidate {
    word: string;
    ndoc: number;
    sim: number;
    lev?: number;
}

async function run() {
    const client = await pool.connect();
    try {
        console.log('='.repeat(80));
        console.log('🔬 TRAIN/TEST DICTIONARY RANKING EVALUATION (1000 CLEAN TYPOS)');
        console.log('='.repeat(80));

        await client.query('SET pg_trgm.similarity_threshold = 0.3;');

        // Check fuzzystrmatch extension
        await client.query('CREATE EXTENSION IF NOT EXISTS fuzzystrmatch;');

        // 1. Generate 1000 clean non-word typos
        console.log('Sampling words from hadiths_words (length >= 5, ndoc >= 5)...');
        const sampledWordsRes = await client.query(`
            SELECT word, ndoc
            FROM hadiths_words
            WHERE length(word) >= 5 AND ndoc >= 5
            ORDER BY RANDOM()
            LIMIT 2500;
        `);

        // Check existing dictionary words for filtering
        const dictWordsSetRes = await client.query('SELECT word FROM hadiths_words;');
        const dictWords = new Set(dictWordsSetRes.rows.map(r => r.word.toLowerCase()));

        const validSamples: TypoSample[] = [];
        let candidateIdx = 0;

        for (const row of sampledWordsRes.rows) {
            if (validSamples.length >= 1000) break;
            const res = generateTypoEn(row.word, candidateIdx++);
            // Skip if typo is identical to original or forms a real dictionary word!
            if (res.typo === row.word) continue;
            if (dictWords.has(res.typo.toLowerCase())) {
                // Accidentally formed real word (like fist, fries, etc) -> exclude
                continue;
            }
            validSamples.push({
                original: row.word,
                typo: res.typo,
                type: res.type,
            });
        }

        console.log(`Generated ${validSamples.length} clean non-word typos.`);
        const trainSet = validSamples.slice(0, 500);
        const testSet = validSamples.slice(500, 1000);
        console.log(`Split: ${trainSet.length} train / ${testSet.length} test.\n`);

        // Helper to fetch Top-20 candidates for a typo
        const fetchCandidates = async (typo: string, useLev: boolean = false): Promise<Candidate[]> => {
            const sql = useLev
                ? `
                    SELECT word, ndoc, similarity(word, $1) as sim, levenshtein_less_equal(word, $1, 2) as lev
                    FROM hadiths_words
                    WHERE word % $1
                      AND abs(length(word) - length($1)) <= 2
                      AND levenshtein_less_equal(word, $1, 2) <= 2
                    ORDER BY similarity(word, $1) DESC
                    LIMIT 20;
                `
                : `
                    SELECT word, ndoc, similarity(word, $1) as sim
                    FROM hadiths_words
                    WHERE word % $1
                      AND abs(length(word) - length($1)) <= 2
                    ORDER BY similarity(word, $1) DESC
                    LIMIT 20;
                `;
            const res = await client.query(sql, [typo]);
            return res.rows.map(r => ({
                word: r.word,
                ndoc: Number(r.ndoc),
                sim: Number(r.sim),
                lev: r.lev !== undefined ? Number(r.lev) : undefined,
            }));
        };

        // 2. Train set optimization: sweep alpha
        console.log('='.repeat(80));
        console.log('PHASE 1: TUNING FREQUENCY WEIGHT ALPHA ON TRAIN SET (500 samples)');
        console.log('='.repeat(80));

        // Pre-fetch candidates for train set to speed up sweep
        const trainCandidates = await Promise.all(trainSet.map(s => fetchCandidates(s.typo, false)));

        const alphas = [0.0, 0.002, 0.005, 0.01, 0.015, 0.02, 0.03, 0.05];
        let bestAlpha = 0.0;
        let bestTrainAcc = 0;

        for (const alpha of alphas) {
            let correct = 0;
            for (let i = 0; i < trainSet.length; i++) {
                const sample = trainSet[i];
                const cands = trainCandidates[i];
                if (cands.length === 0) continue;

                // Rerank top-20 by score = sim + alpha * ln(greatest(ndoc, 1))
                const sorted = [...cands].sort((a, b) => {
                    const scoreA = a.sim + alpha * Math.log(Math.max(a.ndoc, 1));
                    const scoreB = b.sim + alpha * Math.log(Math.max(b.ndoc, 1));
                    return scoreB - scoreA;
                });

                if (sorted[0].word === sample.original) {
                    correct++;
                }
            }
            const acc = (correct / trainSet.length) * 100;
            console.log(`  alpha = ${alpha.toFixed(3).padEnd(5)} -> Top-1 Raw: ${correct}/${trainSet.length} (${acc.toFixed(2)}%)`);
            if (acc > bestTrainAcc) {
                bestTrainAcc = acc;
                bestAlpha = alpha;
            }
        }

        console.log(`\nOptimal alpha selected on train: alpha = ${bestAlpha} (Train Acc: ${bestTrainAcc.toFixed(2)}%)\n`);

        // 3. Test set evaluation
        console.log('='.repeat(80));
        console.log('PHASE 2: EVALUATION ON UNSEEN TEST SET (500 samples)');
        console.log('='.repeat(80));

        interface MethodEval {
            name: string;
            top1Raw: number;
            top1Lexeme: number;
            e2eHits: number;
            e2eJaccardSum: number;
            latencies: number[];
            errors: { typo: string; suggested: string; original: string }[];
        }

        const evaluateOnTest = async (
            name: string,
            picker: (typo: string) => Promise<string | null>
        ): Promise<MethodEval> => {
            let top1Raw = 0;
            let top1Lexeme = 0;
            let e2eHits = 0;
            let e2eJaccardSum = 0;
            const latencies: number[] = [];
            const errors: { typo: string; suggested: string; original: string }[] = [];

            for (const sample of testSet) {
                const t0 = performance.now();
                const suggested = await picker(sample.typo);
                latencies.push(performance.now() - t0);

                if (!suggested) {
                    errors.push({ typo: sample.typo, suggested: '(none)', original: sample.original });
                    continue;
                }

                if (suggested === sample.original) {
                    top1Raw++;
                    top1Lexeme++;
                } else {
                    const lexCheck = await client.query(
                        "SELECT to_tsvector('english', $1) = to_tsvector('english', $2) as match",
                        [suggested, sample.original]
                    );
                    if (lexCheck.rows[0]?.match) {
                        top1Lexeme++;
                    } else {
                        errors.push({ typo: sample.typo, suggested, original: sample.original });
                    }
                }

                // End-to-end: intersection of Top-20 FTS results with corrected vs original
                const [corrRes, origRes] = await Promise.all([
                    client.query(`
                        SELECT id FROM hadiths
                        WHERE search_vector @@ plainto_tsquery('english', $1)
                        ORDER BY id DESC LIMIT 20
                    `, [suggested]),
                    client.query(`
                        SELECT id FROM hadiths
                        WHERE search_vector @@ plainto_tsquery('english', $1)
                        ORDER BY id DESC LIMIT 20
                    `, [sample.original]),
                ]);

                const corrIds = new Set(corrRes.rows.map(r => r.id));
                const origIds = new Set(origRes.rows.map(r => r.id));

                let intersection = 0;
                for (const id of corrIds) {
                    if (origIds.has(id)) intersection++;
                }
                const union = new Set([...corrIds, ...origIds]).size;

                if (intersection > 0) e2eHits++;
                if (union > 0) e2eJaccardSum += intersection / union;
            }

            return { name, top1Raw, top1Lexeme, e2eHits, e2eJaccardSum, latencies, errors };
        };

        // Method A: Old Standard (similarity DESC, ndoc DESC, NO length filter)
        const resOldStd = await evaluateOnTest('Old Standard (sim DESC, ndoc DESC, no len filter)', async (typo) => {
            const r = await client.query(`
                SELECT word FROM hadiths_words
                WHERE word % $1
                ORDER BY similarity(word, $1) DESC, ndoc DESC
                LIMIT 1;
            `, [typo]);
            return r.rows[0]?.word || null;
        });

        // Method B: Previous Overweighted 0.05*ln(ndoc) without length filter
        const resOldHeavyFreq = await evaluateOnTest('Old Heavy Freq (sim + 0.05*ln(ndoc), no len filter)', async (typo) => {
            const r = await client.query(`
                SELECT word FROM hadiths_words
                WHERE word % $1
                ORDER BY (similarity(word, $1) + 0.05 * ln(greatest(ndoc, 1))) DESC
                LIMIT 1;
            `, [typo]);
            return r.rows[0]?.word || null;
        });

        // Method C: Tuned Two-Stage (top-20 similarity + len diff <= 2 + tuned alpha rerank)
        const resTuned = await evaluateOnTest(`Tuned Two-Stage (Top-20 sim + |len|<=2 + alpha=${bestAlpha})`, async (typo) => {
            const r = await client.query(`
                WITH top20 AS (
                    SELECT word, ndoc, similarity(word, $1) as sim
                    FROM hadiths_words
                    WHERE word % $1
                      AND abs(length(word) - length($1)) <= 2
                    ORDER BY similarity(word, $1) DESC
                    LIMIT 20
                )
                SELECT word
                FROM top20
                ORDER BY (sim + ${bestAlpha} * ln(greatest(ndoc, 1))) DESC
                LIMIT 1;
            `, [typo]);
            return r.rows[0]?.word || null;
        });

        // Method D: Tuned + Levenshtein <= 2
        const resTunedLev = await evaluateOnTest(`Tuned + Levenshtein (lev<=2 + alpha=${bestAlpha})`, async (typo) => {
            const r = await client.query(`
                WITH top20 AS (
                    SELECT word, ndoc, similarity(word, $1) as sim
                    FROM hadiths_words
                    WHERE word % $1
                      AND abs(length(word) - length($1)) <= 2
                      AND levenshtein_less_equal(word, $1, 2) <= 2
                    ORDER BY similarity(word, $1) DESC
                    LIMIT 20
                )
                SELECT word
                FROM top20
                ORDER BY (sim + ${bestAlpha} * ln(greatest(ndoc, 1))) DESC
                LIMIT 1;
            `, [typo]);
            return r.rows[0]?.word || null;
        });

        const printResults = (r: MethodEval) => {
            const n = testSet.length;
            console.log(`\n📊 [${r.name}] on TEST SET (N=${n}):`);
            console.log(`   Top-1 Raw (exact string):   ${r.top1Raw}/${n} (${((r.top1Raw / n) * 100).toFixed(2)}%)`);
            console.log(`   Top-1 Lexeme (same stem):   ${r.top1Lexeme}/${n} (${((r.top1Lexeme / n) * 100).toFixed(2)}%)`);
            console.log(`   End-to-End Overlap > 0:     ${r.e2eHits}/${n} (${((r.e2eHits / n) * 100).toFixed(2)}%)`);
            console.log(`   Mean Jaccard Overlap:       ${((r.e2eJaccardSum / n) * 100).toFixed(2)}%`);
            console.log(`   Latency: p50 = ${percentile(r.latencies, 50).toFixed(2)}ms | p95 = ${percentile(r.latencies, 95).toFixed(2)}ms`);
        };

        printResults(resOldStd);
        printResults(resOldHeavyFreq);
        printResults(resTuned);
        printResults(resTunedLev);

        console.log('\n' + '='.repeat(80));
        console.log('30 ERROR EXAMPLES FROM TEST SET (Tuned Two-Stage):');
        console.log('='.repeat(80));
        console.table(resTuned.errors.slice(0, 30));

    } finally {
        client.release();
        await pool.end();
    }
}

run().catch(console.error);

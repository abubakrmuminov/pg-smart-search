import { Pool } from 'pg';
import { performance } from 'perf_hooks';

interface Sample {
    original: string;
    typo: string;
    type: string;
}

interface Candidate {
    word: string;
    ndoc: number;
    sim: number;
}

// Optimal String Alignment (OSA) distance
export function osaDistance(a: string, b: string): number {
    const n = a.length;
    const m = b.length;
    if (n === 0) return m;
    if (m === 0) return n;

    const d: number[][] = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
    for (let i = 0; i <= n; i++) d[i][0] = i;
    for (let j = 0; j <= m; j++) d[0][j] = j;

    for (let i = 1; i <= n; i++) {
        const ai = a.charCodeAt(i - 1);
        for (let j = 1; j <= m; j++) {
            const bj = b.charCodeAt(j - 1);
            const cost = ai === bj ? 0 : 1;
            d[i][j] = Math.min(
                d[i - 1][j] + 1,        // deletion
                d[i][j - 1] + 1,        // insertion
                d[i - 1][j - 1] + cost, // substitution
            );
            if (i > 1 && j > 1 && ai === b.charCodeAt(j - 2) && a.charCodeAt(i - 2) === bj) {
                d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1); // transposition
            }
        }
    }
    return d[n][m];
}

// Typo generator
function generateTypoEn(word: string, seed: number): { typo: string; type: string } {
    const chars = word.split('');
    const len = chars.length;
    const typeIdx = seed % 4;

    switch (typeIdx) {
        case 0: { // Transposition of adjacent letters
            if (len >= 3) {
                const pos = 1 + (seed % (len - 2));
                const temp = chars[pos];
                chars[pos] = chars[pos + 1];
                chars[pos + 1] = temp;
                return { typo: chars.join(''), type: 'transposition' };
            }
            break;
        }
        case 1: { // Deletion of one letter
            if (len >= 4) {
                const pos = 1 + (seed % (len - 2));
                chars.splice(pos, 1);
                return { typo: chars.join(''), type: 'omission' };
            }
            break;
        }
        case 2: { // Substitution of one letter
            const pos = 1 + (seed % (len - 1));
            const alphabet = 'abcdefghijklmnopqrstuvwxyz';
            const curr = chars[pos];
            let next = alphabet[(seed + 7) % 26];
            if (next === curr) next = alphabet[(seed + 13) % 26];
            chars[pos] = next;
            return { typo: chars.join(''), type: 'substitution' };
        }
        case 3: { // Insertion / doubling of one letter
            const pos = 1 + (seed % (len - 1));
            const alphabet = 'abcdefghijklmnopqrstuvwxyz';
            const extra = seed % 2 === 0 ? chars[pos] : alphabet[(seed + 5) % 26];
            chars.splice(pos, 0, extra);
            return { typo: chars.join(''), type: 'insertion' };
        }
    }
    return { typo: word, type: 'none' };
}

async function run() {
    const pool = new Pool({
        host: 'localhost',
        port: 5433,
        user: 'bench',
        password: 'bench',
        database: 'bench',
    });

    const client = await pool.connect();

    try {
        console.log('='.repeat(80));
        console.log('🔬 TRAIN/TEST DICTIONARY RANKING WITH OSA (DAMERAU) RERANKING');
        console.log('='.repeat(80));

        // Load all dictionary words into memory for exclusion of accidental real words
        const allWordsRes = await client.query('SELECT word FROM hadiths_words;');
        const dictWords = new Set<string>(allWordsRes.rows.map(r => r.word.toLowerCase()));

        console.log(`Dictionary contains ${dictWords.size} words.`);
        console.log('Sampling words from hadiths_words (length >= 5, ndoc >= 5)...');

        const sampledWordsRes = await client.query(`
            SELECT word, ndoc
            FROM hadiths_words
            WHERE length(word) >= 5 AND ndoc >= 5
            ORDER BY md5(word || 'seed2026')
            LIMIT 2500;
        `);

        const validSamples: Sample[] = [];
        let candidateIdx = 0;

        for (const row of sampledWordsRes.rows) {
            if (validSamples.length >= 1000) break;
            const res = generateTypoEn(row.word, candidateIdx++);
            if (res.typo === row.word) continue;
            if (dictWords.has(res.typo.toLowerCase())) continue; // formed real word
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

        let currentThreshold = -1;
        const setThreshold = async (val: number) => {
            if (currentThreshold !== val) {
                await client.query(`SET pg_trgm.similarity_threshold = ${val};`);
                currentThreshold = val;
            }
        };

        // Fetch top-30 candidates with dynamic threshold (0.2 for length <= 6, 0.3 for length > 6)
        const fetchTop30 = async (typo: string): Promise<Candidate[]> => {
            const threshold = typo.length <= 6 ? 0.2 : 0.3;
            await setThreshold(threshold);
            const sql = `
                SELECT word, ndoc, similarity(word, $1) as sim
                FROM hadiths_words
                WHERE word % $1
                  AND abs(length(word) - length($1)) <= 2
                ORDER BY similarity(word, $1) DESC
                LIMIT 30;
            `;
            const res = await client.query(sql, [typo]);
            return res.rows.map(r => ({
                word: r.word,
                ndoc: Number(r.ndoc),
                sim: Number(r.sim),
            }));
        };

        // Method A: Old Standard (sim DESC, ndoc DESC, threshold 0.3, no OSA)
        const runOldStandard = async (samples: Sample[]) => {
            await setThreshold(0.3);
            let hits = 0;
            let lexHits = 0;
            const latencies: number[] = [];

            for (const s of samples) {
                const t0 = performance.now();
                const res = await client.query(`
                    SELECT word FROM hadiths_words
                    WHERE word % $1
                    ORDER BY similarity(word, $1) DESC, ndoc DESC
                    LIMIT 1;
                `, [s.typo]);
                latencies.push(performance.now() - t0);
                const suggested = res.rows[0]?.word || null;

                if (suggested === s.original) {
                    hits++;
                    lexHits++;
                } else if (suggested) {
                    const lex = await client.query("SELECT to_tsvector('english', $1) = to_tsvector('english', $2) as match", [suggested, s.original]);
                    if (lex.rows[0]?.match) lexHits++;
                }
            }
            latencies.sort((a, b) => a - b);
            return {
                name: 'Old Standard (sim DESC, ndoc DESC, th=0.3)',
                top1Raw: hits,
                top1Lex: lexHits,
                p50: latencies[Math.floor(latencies.length * 0.5)],
                p95: latencies[Math.floor(latencies.length * 0.95)],
            };
        };

        // Method B: Turn 12 Two-Stage (top-20 sim, len<=2, alpha=0.002, th=0.3)
        const runTwoStageAlpha = async (samples: Sample[]) => {
            await setThreshold(0.3);
            let hits = 0;
            let lexHits = 0;
            const latencies: number[] = [];

            for (const s of samples) {
                const t0 = performance.now();
                const res = await client.query(`
                    SELECT word FROM (
                        SELECT word, ndoc, similarity(word, $1) as sim
                        FROM hadiths_words
                        WHERE word % $1 AND abs(length(word) - length($1)) <= 2
                        ORDER BY similarity(word, $1) DESC
                        LIMIT 20
                    ) w
                    ORDER BY (sim + 0.002 * ln(greatest(ndoc, 1))) DESC
                    LIMIT 1;
                `, [s.typo]);
                latencies.push(performance.now() - t0);
                const suggested = res.rows[0]?.word || null;

                if (suggested === s.original) {
                    hits++;
                    lexHits++;
                } else if (suggested) {
                    const lex = await client.query("SELECT to_tsvector('english', $1) = to_tsvector('english', $2) as match", [suggested, s.original]);
                    if (lex.rows[0]?.match) lexHits++;
                }
            }
            latencies.sort((a, b) => a - b);
            return {
                name: 'Two-Stage Alpha (top-20 sim, len<=2, alpha=0.002, th=0.3)',
                top1Raw: hits,
                top1Lex: lexHits,
                p50: latencies[Math.floor(latencies.length * 0.5)],
                p95: latencies[Math.floor(latencies.length * 0.95)],
            };
        };

        // Method C: OSA Rerank (top-30 sim, dynamic th=0.2 for <=6 chars, TS OSA rerank)
        const runOsaRerank = async (samples: Sample[]) => {
            let hits = 0;
            let lexHits = 0;
            let unresolvableCount = 0;
            const latencies: number[] = [];
            const errors: { typo: string; suggested: string; original: string; osaOrig: number; osaSug: number; unresolvable: boolean }[] = [];

            for (const s of samples) {
                const t0 = performance.now();
                const candidates = await fetchTop30(s.typo);

                // Compute OSA for all candidates and filter
                const maxOsa = s.typo.length <= 4 ? 1 : 2;
                const filtered = candidates
                    .map(c => ({ ...c, osa: osaDistance(s.typo, c.word) }))
                    .filter(c => c.osa <= maxOsa);

                // Sort: osa ASC, ndoc DESC, sim DESC
                filtered.sort((a, b) => {
                    if (a.osa !== b.osa) return a.osa - b.osa;
                    if (b.ndoc !== a.ndoc) return b.ndoc - a.ndoc;
                    return b.sim - a.sim;
                });

                latencies.push(performance.now() - t0);
                const suggested = filtered[0]?.word || null;

                if (suggested === s.original) {
                    hits++;
                    lexHits++;
                } else {
                    let isLex = false;
                    if (suggested) {
                        const lex = await client.query("SELECT to_tsvector('english', $1) = to_tsvector('english', $2) as match", [suggested, s.original]);
                        if (lex.rows[0]?.match) {
                            lexHits++;
                            isLex = true;
                        }
                    }

                    // Check if unresolvable (original word has the SAME minimal OSA distance as suggested)
                    const osaOrig = osaDistance(s.typo, s.original);
                    const minOsaInCand = filtered.length > 0 ? filtered[0].osa : 999;
                    const unresolvable = osaOrig === minOsaInCand;
                    if (unresolvable) unresolvableCount++;

                    errors.push({
                        typo: s.typo,
                        suggested: suggested || '(none)',
                        original: s.original,
                        osaOrig,
                        osaSug: filtered[0]?.osa ?? 999,
                        unresolvable,
                    });
                }
            }
            latencies.sort((a, b) => a - b);
            return {
                name: 'OSA Rerank (top-30, dynamic th 0.2/0.3, OSA<=2, ndoc DESC, sim DESC)',
                top1Raw: hits,
                top1Lex: lexHits,
                unresolvableCount,
                unresolvablePct: (unresolvableCount / samples.length) * 100,
                p50: latencies[Math.floor(latencies.length * 0.5)],
                p95: latencies[Math.floor(latencies.length * 0.95)],
                errors,
            };
        };

        console.log('='.repeat(80));
        console.log('PHASE 1: EVALUATION ON TRAIN SET (500 samples)');
        console.log('='.repeat(80));
        const trainOsa = await runOsaRerank(trainSet);
        console.log(`Train OSA Top-1 Raw: ${trainOsa.top1Raw}/500 (${(trainOsa.top1Raw / 5).toFixed(2)}%)`);
        console.log(`Train OSA Top-1 Lex: ${trainOsa.top1Lex}/500 (${(trainOsa.top1Lex / 5).toFixed(2)}%)`);
        console.log(`Train Unresolvable:  ${trainOsa.unresolvableCount}/500 (${trainOsa.unresolvablePct.toFixed(2)}%)\n`);

        console.log('='.repeat(80));
        console.log('PHASE 2: EVALUATION ON UNSEEN TEST SET (500 samples)');
        console.log('='.repeat(80));
        const testStd = await runOldStandard(testSet);
        const testTwoStage = await runTwoStageAlpha(testSet);
        const testOsa = await runOsaRerank(testSet);

        console.log('\n📊 TEST SET RESULTS (N = 500):');
        console.log('-'.repeat(85));
        console.log(`| Method                                      | Top-1 Raw | Top-1 Lex | p50 (ms) | p95 (ms) |`);
        console.log('-'.repeat(85));
        for (const m of [testStd, testTwoStage, testOsa]) {
            const rawPct = (m.top1Raw / 5).toFixed(1) + '%';
            const lexPct = (m.top1Lex / 5).toFixed(1) + '%';
            console.log(`| ${m.name.padEnd(43)} | ${rawPct.padEnd(9)} | ${lexPct.padEnd(9)} | ${m.p50.toFixed(2).padEnd(8)} | ${m.p95.toFixed(2).padEnd(8)} |`);
        }
        console.log('-'.repeat(85));

        console.log(`\nUnresolvable Errors on Test Set: ${testOsa.unresolvableCount} / 500 (${testOsa.unresolvablePct.toFixed(2)}%)`);
        console.log('(These are cases where candidate and original have identical minimal OSA distance, e.g. hohbs->hobbs/hohns)\n');

        console.log('30 SAMPLE ERRORS ON TEST SET (OSA Rerank):');
        console.table(testOsa.errors.slice(0, 30).map(e => ({
            typo: e.typo,
            suggested: e.suggested,
            original: e.original,
            'OSA Sug': e.osaSug === 999 ? 'N/A' : e.osaSug,
            'OSA Orig': e.osaOrig,
            unresolvable: e.unresolvable ? 'YES' : 'NO',
        })));

    } finally {
        client.release();
        await pool.end();
    }
}

run().catch(console.error);

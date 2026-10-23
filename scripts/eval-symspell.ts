import { Pool } from 'pg';
import { performance } from 'perf_hooks';
import * as fs from 'fs';
import * as path from 'path';
import { QueryProcessor } from '../src/core/query-processor';
import { TrigramSearchEngine, SearchTier } from '../src/engines/trigram-engine';
import { PgAdapter } from '../src/adapters/pg-adapter';

interface Sample {
    original: string;
    typo: string;
    type: string;
}

function generateTypoEn(word: string, seed: number): { typo: string; type: string } {
    const chars = word.split('');
    const len = chars.length;
    const typeIdx = seed % 4;

    switch (typeIdx) {
        case 0: { // Transposition
            if (len >= 3) {
                const pos = 1 + (seed % (len - 2));
                const temp = chars[pos];
                chars[pos] = chars[pos + 1];
                chars[pos + 1] = temp;
                return { typo: chars.join(''), type: 'transposition' };
            }
            break;
        }
        case 1: { // Deletion
            if (len >= 4) {
                const pos = 1 + (seed % (len - 2));
                chars.splice(pos, 1);
                return { typo: chars.join(''), type: 'omission' };
            }
            break;
        }
        case 2: { // Substitution
            const pos = 1 + (seed % (len - 1));
            const alphabet = 'abcdefghijklmnopqrstuvwxyz';
            const curr = chars[pos];
            let next = alphabet[(seed + 7) % 26];
            if (next === curr) next = alphabet[(seed + 13) % 26];
            chars[pos] = next;
            return { typo: chars.join(''), type: 'substitution' };
        }
        case 3: { // Insertion
            const pos = 1 + (seed % (len - 1));
            const alphabet = 'abcdefghijklmnopqrstuvwxyz';
            const extra = seed % 2 === 0 ? chars[pos] : alphabet[(seed + 5) % 26];
            chars.splice(pos, 0, extra);
            return { typo: chars.join(''), type: 'insertion' };
        }
    }
    return { typo: word, type: 'none' };
}

function generateTypo2En(word: string, seed: number): { typo: string; type: string } {
    let current = word;
    const first = generateTypoEn(current, seed);
    current = first.typo;
    const second = generateTypoEn(current, seed + 17);
    return { typo: second.typo, type: `${first.type}+${second.type}` };
}

async function run() {
    const pool = new Pool({
        host: process.env.PG_HOST || 'localhost',
        port: Number(process.env.PG_PORT) || 5433,
        user: process.env.PG_USER || 'bench',
        password: process.env.PG_PASSWORD || 'bench',
        database: process.env.PG_DATABASE || 'bench',
    });

    const adapter = new PgAdapter({
        host: process.env.PG_HOST || 'localhost',
        port: Number(process.env.PG_PORT) || 5433,
        user: process.env.PG_USER || 'bench',
        password: process.env.PG_PASSWORD || 'bench',
        database: process.env.PG_DATABASE || 'bench',
        max: 10,
    });

    const engine = new TrigramSearchEngine(adapter, {
        tableName: 'documents',
        searchColumns: ['text'],
        idColumn: 'id',
        ftsColumn: 'search_vector',
        tier: SearchTier.STANDARD,
        dictionary: {
            table: 'documents_words',
            deletesTable: 'documents_words_deletes',
            lexemeTable: 'documents_lexemes',
            minNdoc: 2,
        },
    });

    const client = await pool.connect();

    try {
        console.log('='.repeat(80));
        console.log('🔬 EVALUATION: SYMSPELL SYMMETRIC DELETE (SDK) VS GIN TRIGRAM + OSA ON EDIT-2');
        console.log('='.repeat(80));

        // Ensure documents_words_deletes table exists
        await client.query(`
            CREATE TABLE IF NOT EXISTS documents_words_deletes AS
            WITH words AS (
                SELECT word, ndoc FROM documents_words WHERE length(word) >= 3
            ),
            deletions AS (
                SELECT word as delete_variant, word, ndoc FROM words
                UNION ALL
                SELECT 
                    substring(word from 1 for i - 1) || substring(word from i + 1) as delete_variant,
                    word,
                    ndoc
                FROM words,
                LATERAL generate_series(1, length(word)) AS i
                WHERE length(word) > 3
            )
            SELECT DISTINCT delete_variant, word, ndoc
            FROM deletions
            WHERE length(delete_variant) >= 2;

            CREATE INDEX IF NOT EXISTS idx_documents_words_del ON documents_words_deletes (delete_variant);
        `);

        const allWordsRes = await client.query('SELECT word FROM documents_words;');
        const dictWords = new Set<string>(allWordsRes.rows.map(r => r.word.toLowerCase()));

        console.log(`Dictionary contains ${dictWords.size} words.`);
        console.log('Sampling words from documents_words (length >= 5, ndoc >= 5)...');

        const sampledWordsRes = await client.query(`
            SELECT word, ndoc
            FROM documents_words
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

        const edit2Samples: Sample[] = [];
        let edit2CandidateIdx = 10000;
        for (const row of sampledWordsRes.rows) {
            if (edit2Samples.length >= 200) break;
            const res = generateTypo2En(row.word, edit2CandidateIdx++);
            if (res.typo === row.word) continue;
            if (dictWords.has(res.typo.toLowerCase())) continue; // formed real word
            if (QueryProcessor.osaDistance(res.typo, row.word) !== 2) continue; // strictly distance 2
            edit2Samples.push({
                original: row.word,
                typo: res.typo,
                type: res.type,
            });
        }
        console.log(`Generated ${edit2Samples.length} clean non-word edit-2 typos.`);

        console.log(`Split: ${trainSet.length} train / ${testSet.length} test / ${edit2Samples.length} edit-2.\n`);

        // Evaluator function calling TrigramSearchEngine SDK directly
        const evaluateSymSpellSDK = async (dataset: Sample[], name: string) => {
            let hits = 0;
            let lexHits = 0;
            const latencies: number[] = [];
            let variantCountTotal = 0;

            for (const s of dataset) {
                const variants = QueryProcessor.generateSymSpellVariants(s.typo);
                variantCountTotal += variants.length;

                const t0 = performance.now();
                const outcome = await engine.lookupDictionaryCorrection(s.typo, { query: s.typo, language: 'english' });
                latencies.push(performance.now() - t0);

                const suggested = outcome?.correctedQuery || null;

                if (suggested === s.original) {
                    hits++;
                    lexHits++;
                } else if (suggested) {
                    const lex = await client.query("SELECT to_tsvector('english', $1) = to_tsvector('english', $2) as match", [suggested, s.original]);
                    if (lex.rows[0]?.match) lexHits++;
                }
            }

            latencies.sort((a, b) => a - b);
            const avgVariants = (variantCountTotal / dataset.length).toFixed(1);
            return {
                name,
                top1Raw: hits,
                top1RawPct: ((hits / dataset.length) * 100).toFixed(2),
                top1Lex: lexHits,
                top1LexPct: ((lexHits / dataset.length) * 100).toFixed(2),
                avgVariants,
                p50: latencies[Math.floor(latencies.length * 0.5)].toFixed(2),
                p95: latencies[Math.floor(latencies.length * 0.95)].toFixed(2),
            };
        };

        // Evaluator function for classic GIN Trigram (% similarity) + client-side OSA
        const evaluateGinTrigramOSA = async (dataset: Sample[], name: string) => {
            let hits = 0;
            let lexHits = 0;
            const latencies: number[] = [];

            for (const s of dataset) {
                const t0 = performance.now();
                const threshold = s.typo.length <= 6 ? 0.2 : 0.3;
                const ginRes = await client.query<{ word: string; ndoc: number; sim: number }>(
                    `SELECT word, ndoc, similarity(word, $1) as sim
                     FROM documents_words
                     WHERE word % $1 AND abs(length(word) - length($1)) <= 2 AND ndoc >= 2
                     ORDER BY similarity(word, $1) DESC
                     LIMIT 30`,
                    [s.typo]
                );

                const scored = ginRes.rows
                    .map(c => ({
                        ...c,
                        osa: QueryProcessor.osaDistance(s.typo, c.word),
                    }))
                    .filter(c => c.osa <= 2);

                scored.sort((a, b) => {
                    if (a.osa !== b.osa) return a.osa - b.osa;
                    if (b.ndoc !== a.ndoc) return b.ndoc - a.ndoc;
                    return b.sim - a.sim;
                });

                latencies.push(performance.now() - t0);
                const suggested = scored[0]?.word || null;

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
                name,
                top1Raw: hits,
                top1RawPct: ((hits / dataset.length) * 100).toFixed(2),
                top1Lex: lexHits,
                top1LexPct: ((lexHits / dataset.length) * 100).toFixed(2),
                avgVariants: '       -    ',
                p50: latencies[Math.floor(latencies.length * 0.5)].toFixed(2),
                p95: latencies[Math.floor(latencies.length * 0.95)].toFixed(2),
            };
        };

        console.log('Running Train Set (500) via SDK...');
        const trainResult = await evaluateSymSpellSDK(trainSet, 'Train Set (500)');

        console.log('Running Test Set (500) via SDK...');
        const testResult = await evaluateSymSpellSDK(testSet, 'Test Set (500)');

        console.log('Running Edit-2 Set (200) via SymSpell SDK...');
        const edit2Result = await evaluateSymSpellSDK(edit2Samples, 'Edit-2 Set (200)');

        console.log('Running Edit-2 Set (200) via GIN Trigram + OSA...');
        const edit2GinResult = await evaluateGinTrigramOSA(edit2Samples, 'Edit-2 (GIN+OSA)');

        const out = [
            '='.repeat(80),
            '📊 ACCURACY & PERFORMANCE RESULTS: SYMSPELL SYMMETRIC DELETE',
            '='.repeat(80),
            `Dataset           | Top-1 Raw    | Top-1 Lex    | Avg Variants | Latency p50 | Latency p95`,
            '-'.repeat(80),
            `${trainResult.name.padEnd(17)} | ${trainResult.top1Raw}/500 (${trainResult.top1RawPct}%) | ${trainResult.top1Lex}/500 (${trainResult.top1LexPct}%) | ${trainResult.avgVariants.padStart(12)} | ${trainResult.p50.padStart(9)}ms | ${trainResult.p95.padStart(9)}ms`,
            `${testResult.name.padEnd(17)} | ${testResult.top1Raw}/500 (${testResult.top1RawPct}%) | ${testResult.top1Lex}/500 (${testResult.top1LexPct}%) | ${testResult.avgVariants.padStart(12)} | ${testResult.p50.padStart(9)}ms | ${testResult.p95.padStart(9)}ms`,
            `${edit2Result.name.padEnd(17)} | ${edit2Result.top1Raw}/200 (${edit2Result.top1RawPct}%) | ${edit2Result.top1Lex}/200 (${edit2Result.top1LexPct}%) | ${edit2Result.avgVariants.padStart(12)} | ${edit2Result.p50.padStart(9)}ms | ${edit2Result.p95.padStart(9)}ms`,
            `${edit2GinResult.name.padEnd(17)} | ${edit2GinResult.top1Raw}/200 (${edit2GinResult.top1RawPct}%) | ${edit2GinResult.top1Lex}/200 (${edit2GinResult.top1LexPct}%) | ${edit2GinResult.avgVariants.padStart(12)} | ${edit2GinResult.p50.padStart(9)}ms | ${edit2GinResult.p95.padStart(9)}ms`,
            '='.repeat(80)
        ].join('\n');

        console.log('\n' + out);
        fs.writeFileSync('bench/raw/eval_symspell_edit2.log', out + '\n', 'utf-8');
        console.log('Saved to bench/raw/eval_symspell_edit2.log');

    } finally {
        client.release();
        await pool.end();
    }
}

run().catch(console.error);

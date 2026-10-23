import { Pool } from 'pg';
import { performance } from 'perf_hooks';

const pool = new Pool({
    connectionString: 'postgresql://bench:bench@localhost:5433/bench',
    max: 10,
});

interface TypoSample {
    docId: number;
    docText: string;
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

function generateTypoRu(word: string, typeIndex: number): { typo: string; type: TypoSample['type'] } {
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
            а: 'с', б: 'ю', в: 'ы', г: 'ш', д: 'л', е: 'н', ж: 'э', з: 'щ',
            и: 'м', й: 'ц', к: 'у', л: 'д', м: 'и', н: 'е', о: 'л', п: 'р',
            р: 'п', с: 'а', т: 'е', у: 'к', ф: 'я', х: 'ъ', ц: 'й', ч: 'с',
            ш: 'г', щ: 'з', ъ: 'х', ы: 'в', ь: 'т', э: 'ж', ю: 'б', я: 'ф'
        };
        const origChar = chars[idx].toLowerCase();
        chars[idx] = keyboardNeighbors[origChar] || 'о';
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
    const client = await pool.connect();
    try {
        console.log('='.repeat(80));
        console.log('1. SECURTY -> SECUR INVESTIGATION & SCORING COMPARISON');
        console.log('='.repeat(80));

        const simCheck = await client.query(`
            SELECT 
                w.word,
                w.ndoc,
                similarity(w.word, 'securty') as similarity,
                levenshtein(w.word, 'securty') as lev,
                (similarity(w.word, 'securty') + 0.05 * ln(greatest(w.ndoc, 1))) as freq_weighted_score
            FROM documents_words w
            WHERE w.word IN ('secur', 'security', 'secure')
            ORDER BY similarity DESC;
        `);
        console.table(simCheck.rows);

        console.log('\nTop 5 candidates for "securty" with pure similarity:');
        const pureSim = await client.query(`
            SELECT word, ndoc, similarity(word, 'securty') as sim
            FROM documents_words
            WHERE word % 'securty'
            ORDER BY similarity(word, 'securty') DESC, ndoc DESC
            LIMIT 5;
        `);
        console.table(pureSim.rows);

        console.log('\nTop 5 candidates for "securty" with frequency-weighted score (sim + 0.05 * ln(ndoc)):');
        const freqSim = await client.query(`
            SELECT word, ndoc, similarity(word, 'securty') as sim,
                   (similarity(word, 'securty') + 0.05 * ln(greatest(ndoc, 1))) as weighted_score
            FROM documents_words
            WHERE word % 'securty'
            ORDER BY (similarity(word, 'securty') + 0.05 * ln(greatest(ndoc, 1))) DESC
            LIMIT 5;
        `);
        console.table(freqSim.rows);

        console.log('\n' + '='.repeat(80));
        console.log('2. EVALUATING NDOC >= 2 FILTER ON DICTIONARY (EN: documents_words)');
        console.log('='.repeat(80));

        const dictStats = await client.query(`
            SELECT 
                COUNT(*) as total_words,
                COUNT(*) FILTER (WHERE ndoc >= 2) as words_ndoc_gte_2,
                COUNT(*) FILTER (WHERE ndoc = 1) as hapax_legomena
            FROM documents_words;
        `);
        console.log('Dictionary size stats:', dictStats.rows[0]);

        console.log('\n' + '='.repeat(80));
        console.log('3. 500-WORD HONEST EVALUATION ON DOCUMENTS (EN, 1M ROWS)');
        console.log('='.repeat(80));

        // Sample 500 documents and a word >= 5 chars from each document
        console.log('Sampling 500 documents with words >= 5 chars...');
        const docSamples = await client.query(`
            SELECT h.id as doc_id, h.text as doc_text, w.word
            FROM (
                SELECT id, text 
                FROM documents 
                TABLESAMPLE SYSTEM(1) 
                WHERE length(text) > 30 
                LIMIT 1500
            ) h
            CROSS JOIN LATERAL (
                SELECT word 
                FROM unnest(string_to_array(lower(regexp_replace(h.text, '[^a-zA-Z ]', ' ', 'g')), ' ')) word
                WHERE length(word) >= 5
                LIMIT 1
            ) w
            JOIN documents_words hw ON hw.word = w.word
            LIMIT 500;
        `);

        console.log(`Sampled ${docSamples.rows.length} test cases with document references.`);

        const enDataset: TypoSample[] = docSamples.rows.map((r, i) => {
            const { typo, type } = generateTypoEn(r.word, i);
            return {
                docId: r.doc_id,
                docText: r.doc_text,
                original: r.word,
                typo,
                type,
            };
        });

        // Let's test standard ranking vs freq-weighted ranking vs ndoc >= 2
        console.log('\nRunning evaluation: Top-1 Raw, Top-1 Lexeme, End-to-End Doc in Top 20...');
        
        await client.query(`SET pg_trgm.similarity_threshold = 0.3;`);

        // We will evaluate:
        // A) Standard: similarity DESC, ndoc DESC (all words)
        // B) Freq-weighted: (similarity + 0.05 * ln(greatest(ndoc, 1))) DESC (all words)
        // C) Freq-weighted with ndoc >= 2 filter
        // D) Freq-weighted + Levenshtein tie breaker

        interface EvalResult {
            name: string;
            top1Raw: number;
            top1Lexeme: number;
            endToEndHit: number;
            errors: { typo: string; suggested: string; original: string }[];
            latencies: number[];
        }

        const runTest = async (
            name: string,
            queryFn: (typo: string) => Promise<string | null>,
            filterNdoc2: boolean = false
        ): Promise<EvalResult> => {
            let top1Raw = 0;
            let top1Lexeme = 0;
            let endToEndHit = 0;
            const errors: { typo: string; suggested: string; original: string }[] = [];
            const latencies: number[] = [];

            for (const sample of enDataset) {
                const t0 = performance.now();
                const suggested = await queryFn(sample.typo);
                const t1 = performance.now();
                latencies.push(t1 - t0);

                if (!suggested) {
                    errors.push({ typo: sample.typo, suggested: '(none)', original: sample.original });
                    continue;
                }

                if (suggested === sample.original) {
                    top1Raw++;
                    top1Lexeme++;
                } else {
                    // Check lexeme match
                    const lexCheck = await client.query(`
                        SELECT to_tsvector('english', $1) = to_tsvector('english', $2) as match;
                    `, [suggested, sample.original]);
                    if (lexCheck.rows[0]?.match) {
                        top1Lexeme++;
                    } else {
                        errors.push({ typo: sample.typo, suggested, original: sample.original });
                    }
                }

                // Check end-to-end: is the document in top 20 of FTS for suggested query?
                const ftsCheck = await client.query(`
                    SELECT 1 
                    FROM documents, plainto_tsquery('english', $1) q
                    WHERE search_vector @@ q
                    ORDER BY ts_rank(search_vector, q) DESC
                    LIMIT 20;
                `, [suggested]);
                // Check if any results were returned (or if sample.docId is in results if we check IDs)
                // Let's specifically check if sample.docId is in the top 20 results:
                const ftsDocCheck = await client.query(`
                    WITH top20 AS (
                        SELECT id
                        FROM documents, plainto_tsquery('english', $1) q
                        WHERE search_vector @@ q
                        ORDER BY ts_rank(search_vector, q) DESC
                        LIMIT 20
                    )
                    SELECT 1 FROM top20 WHERE id = $2;
                `, [suggested, sample.docId]);

                if (ftsDocCheck.rows.length > 0) {
                    endToEndHit++;
                }
            }

            return { name, top1Raw, top1Lexeme, endToEndHit, errors, latencies };
        };

        console.log('\nEvaluating Option A: Standard (similarity DESC, ndoc DESC)...');
        const resA = await runTest('Standard (sim DESC, ndoc DESC)', async (typo) => {
            const r = await client.query(`
                SELECT word FROM documents_words
                WHERE word % $1
                ORDER BY similarity(word, $1) DESC, ndoc DESC
                LIMIT 1;
            `, [typo]);
            return r.rows[0]?.word || null;
        });

        console.log('Evaluating Option B: Freq-Weighted (sim + 0.05*ln(ndoc) DESC)...');
        const resB = await runTest('Freq-Weighted (sim + 0.05*ln(ndoc))', async (typo) => {
            const r = await client.query(`
                SELECT word FROM documents_words
                WHERE word % $1
                ORDER BY (similarity(word, $1) + 0.05 * ln(greatest(ndoc, 1))) DESC
                LIMIT 1;
            `, [typo]);
            return r.rows[0]?.word || null;
        });

        console.log('Evaluating Option C: Freq-Weighted + ndoc >= 2 filter...');
        const resC = await runTest('Freq-Weighted (ndoc >= 2)', async (typo) => {
            const r = await client.query(`
                SELECT word FROM documents_words
                WHERE word % $1 AND ndoc >= 2
                ORDER BY (similarity(word, $1) + 0.05 * ln(greatest(ndoc, 1))) DESC
                LIMIT 1;
            `, [typo]);
            return r.rows[0]?.word || null;
        }, true);

        console.log('Evaluating Option D: Freq-Weighted + Levenshtein tie-breaker...');
        const resD = await runTest('Freq-Weighted + Levenshtein tie', async (typo) => {
            const r = await client.query(`
                SELECT word FROM documents_words
                WHERE word % $1
                ORDER BY (similarity(word, $1) + 0.05 * ln(greatest(ndoc, 1))) DESC, levenshtein(word, $1) ASC
                LIMIT 1;
            `, [typo]);
            return r.rows[0]?.word || null;
        });

        const printSummary = (r: EvalResult) => {
            const n = enDataset.length;
            console.log(`\nResults for [${r.name}]:`);
            console.log(`  Top-1 Raw (exact string):   ${r.top1Raw}/${n} (${((r.top1Raw / n) * 100).toFixed(2)}%)`);
            console.log(`  Top-1 Lexeme (same stem):   ${r.top1Lexeme}/${n} (${((r.top1Lexeme / n) * 100).toFixed(2)}%)`);
            console.log(`  End-to-End Doc in Top 20:   ${r.endToEndHit}/${n} (${((r.endToEndHit / n) * 100).toFixed(2)}%)`);
            console.log(`  Latency: p50 = ${percentile(r.latencies, 50).toFixed(2)}ms | p95 = ${percentile(r.latencies, 95).toFixed(2)}ms | avg = ${(r.latencies.reduce((a,b)=>a+b,0)/n).toFixed(2)}ms`);
        };

        printSummary(resA);
        printSummary(resB);
        printSummary(resC);
        printSummary(resD);

        console.log('\n' + '='.repeat(80));
        console.log('30 TOP-1 ERROR EXAMPLES (Freq-Weighted):');
        console.log('='.repeat(80));
        console.table(resB.errors.slice(0, 30));

        console.log('\n' + '='.repeat(80));
        console.log('4. RUSSIAN EVALUATION ON LENTA_NEWS (500K ROWS)');
        console.log('='.repeat(80));

        // Check if lenta_words table exists
        const lentaWordsExists = await client.query(`
            SELECT 1 FROM information_schema.tables WHERE table_name = 'lenta_words';
        `);
        if (lentaWordsExists.rows.length === 0) {
            console.log('Creating lenta_words from lenta_news...');
            const t0 = performance.now();
            await client.query(`
                CREATE TABLE lenta_words AS
                SELECT word, ndoc
                FROM ts_stat('SELECT to_tsvector(''simple'', text) FROM lenta_news');
            `);
            await client.query(`
                DELETE FROM lenta_words
                WHERE NOT (word ~ '^[[:alpha:]]+$' AND length(word) >= 3);
            `);
            await client.query(`CREATE INDEX idx_lenta_words_trgm ON lenta_words USING gin (word gin_trgm_ops);`);
            await client.query(`ANALYZE lenta_words;`);
            console.log(`lenta_words created in ${((performance.now() - t0) / 1000).toFixed(2)}s.`);
        } else {
            console.log('lenta_words table already exists.');
        }

        const ruStats = await client.query(`
            SELECT 
                COUNT(*) as total_words,
                COUNT(*) FILTER (WHERE ndoc >= 2) as words_ndoc_gte_2,
                pg_size_pretty(pg_total_relation_size('lenta_words')) as total_size
            FROM lenta_words;
        `);
        console.log('lenta_words stats:', ruStats.rows[0]);

        console.log('Sampling 500 Russian test cases...');
        const ruDocSamples = await client.query(`
            SELECT h.id as doc_id, h.text as doc_text, w.word
            FROM (
                SELECT id, text 
                FROM lenta_news 
                TABLESAMPLE SYSTEM(1) 
                WHERE length(text) > 30 
                LIMIT 1500
            ) h
            CROSS JOIN LATERAL (
                SELECT word 
                FROM unnest(string_to_array(lower(regexp_replace(h.text, '[^а-яА-ЯёЁ ]', ' ', 'g')), ' ')) word
                WHERE length(word) >= 5
                LIMIT 1
            ) w
            JOIN lenta_words hw ON hw.word = w.word
            LIMIT 500;
        `);

        const ruDataset: TypoSample[] = ruDocSamples.rows.map((r, i) => {
            const { typo, type } = generateTypoRu(r.word, i);
            return {
                docId: r.doc_id,
                docText: r.doc_text,
                original: r.word,
                typo,
                type,
            };
        });

        console.log(`Sampled ${ruDataset.length} Russian typo test cases.`);
        let ruTop1Raw = 0;
        let ruTop1Lexeme = 0;
        let ruEndToEndHit = 0;
        const ruLatencies: number[] = [];
        const ruErrors: { typo: string; suggested: string; original: string }[] = [];

        await client.query(`SET pg_trgm.similarity_threshold = 0.3;`);

        for (const sample of ruDataset) {
            const t0 = performance.now();
            const r = await client.query(`
                SELECT word FROM lenta_words
                WHERE word % $1
                ORDER BY (similarity(word, $1) + 0.05 * ln(greatest(ndoc, 1))) DESC
                LIMIT 1;
            `, [sample.typo]);
            ruLatencies.push(performance.now() - t0);

            const suggested = r.rows[0]?.word || null;
            if (!suggested) {
                ruErrors.push({ typo: sample.typo, suggested: '(none)', original: sample.original });
                continue;
            }

            if (suggested === sample.original) {
                ruTop1Raw++;
                ruTop1Lexeme++;
            } else {
                const lexCheck = await client.query(`
                    SELECT to_tsvector('russian', $1) = to_tsvector('russian', $2) as match;
                `, [suggested, sample.original]);
                if (lexCheck.rows[0]?.match) {
                    ruTop1Lexeme++;
                } else {
                    ruErrors.push({ typo: sample.typo, suggested, original: sample.original });
                }
            }

            const ftsDocCheck = await client.query(`
                WITH top20 AS (
                    SELECT id
                    FROM lenta_news, plainto_tsquery('russian', $1) q
                    WHERE search_vector @@ q
                    ORDER BY ts_rank(search_vector, q) DESC
                    LIMIT 20
                )
                SELECT 1 FROM top20 WHERE id = $2;
            `, [suggested, sample.docId]);

            if (ftsDocCheck.rows.length > 0) {
                ruEndToEndHit++;
            }
        }

        const nRu = ruDataset.length;
        console.log(`\nRussian Dictionary Evaluation (500 typos):`);
        console.log(`  Top-1 Raw (exact string):   ${ruTop1Raw}/${nRu} (${((ruTop1Raw / nRu) * 100).toFixed(2)}%)`);
        console.log(`  Top-1 Lexeme (same stem):   ${ruTop1Lexeme}/${nRu} (${((ruTop1Lexeme / nRu) * 100).toFixed(2)}%)`);
        console.log(`  End-to-End Doc in Top 20:   ${ruEndToEndHit}/${nRu} (${((ruEndToEndHit / nRu) * 100).toFixed(2)}%)`);
        console.log(`  Latency: p50 = ${percentile(ruLatencies, 50).toFixed(2)}ms | p95 = ${percentile(ruLatencies, 95).toFixed(2)}ms`);

        // Test layout (ghbdtn) and translit on real words
        console.log('\nTesting Russian Layout Switching (e.g. en -> ru) and Transliteration:');
        const layoutTests = [
            { raw: 'ghbdtn', expected: 'привет' },
            { raw: 'vjcrdf', expected: 'москва' },
            { raw: 'hjccbz', expected: 'россия' },
            { raw: 'ghtpbltyn', expected: 'президент' },
            { raw: 'rfcnfybz', expected: 'компания' }, // typo or diff layout
        ];

        // Layout mapping function (en to ru)
        const enToRuMap: Record<string, string> = {
            'q': 'й', 'w': 'ц', 'e': 'у', 'r': 'к', 't': 'е', 'y': 'н', 'u': 'г', 'i': 'ш', 'o': 'щ', 'p': 'з', '[': 'х', ']': 'ъ',
            'a': 'ф', 's': 'ы', 'd': 'в', 'f': 'а', 'g': 'п', 'h': 'р', 'j': 'о', 'k': 'л', 'l': 'д', ';': 'ж', '\'': 'э',
            'z': 'я', 'x': 'ч', 'c': 'с', 'v': 'м', 'b': 'и', 'n': 'т', 'm': 'ь', ',': 'б', '.': 'ю'
        };
        const convertLayout = (s: string) => s.split('').map(c => enToRuMap[c.toLowerCase()] || c).join('');

        for (const t of layoutTests) {
            const converted = convertLayout(t.raw);
            const r = await client.query(`
                SELECT word FROM lenta_words
                WHERE word = $1 OR word % $1
                ORDER BY (word = $1) DESC, (similarity(word, $1) + 0.05 * ln(greatest(ndoc, 1))) DESC
                LIMIT 1;
            `, [converted]);
            console.log(`  Input: "${t.raw}" -> Layout Converted: "${converted}" -> Matched: "${r.rows[0]?.word || 'NONE'}" (Expected ~ "${t.expected}")`);
        }

        console.log('\nTesting Transliteration (Latin -> Cyrillic) against lenta_words:');
        const latinToCyrillicMap: [RegExp, string][] = [
            [/shch/g, 'щ'], [/yo/g, 'ё'], [/zh/g, 'ж'], [/ch/g, 'ч'], [/sh/g, 'ш'], [/yu/g, 'ю'], [/ya/g, 'я'],
            [/a/g, 'а'], [/b/g, 'б'], [/v/g, 'в'], [/g/g, 'г'], [/d/g, 'д'], [/e/g, 'е'], [/z/g, 'з'], [/i/g, 'и'],
            [/j/g, 'й'], [/k/g, 'к'], [/l/g, 'л'], [/m/g, 'м'], [/n/g, 'н'], [/o/g, 'о'], [/p/g, 'п'], [/r/g, 'р'],
            [/s/g, 'с'], [/t/g, 'т'], [/u/g, 'у'], [/f/g, 'ф'], [/h/g, 'х'], [/c/g, 'ц'], [/y/g, 'ы']
        ];
        const translitToRu = (s: string) => {
            let res = s.toLowerCase();
            for (const [pattern, cyr] of latinToCyrillicMap) {
                res = res.replace(pattern, cyr);
            }
            return res;
        };
        const translitTests = [
            { raw: 'rossiya', expected: 'россия' },
            { raw: 'moskva', expected: 'москва' },
            { raw: 'putin', expected: 'путин' },
            { raw: 'novosti', expected: 'новости' },
            { raw: 'prezident', expected: 'президент' },
        ];
        for (const t of translitTests) {
            const converted = translitToRu(t.raw);
            const r = await client.query(`
                SELECT word FROM lenta_words
                WHERE word = $1 OR word % $1
                ORDER BY (word = $1) DESC, (similarity(word, $1) + 0.05 * ln(greatest(ndoc, 1))) DESC
                LIMIT 1;
            `, [converted]);
            console.log(`  Input: "${t.raw}" -> Translit: "${converted}" -> Matched: "${r.rows[0]?.word || 'NONE'}" (Expected: "${t.expected}")`);
        }

        console.log('\n' + '='.repeat(80));
        console.log('5. FREQUENT WORD "POLICE" (33,214 ROWS) DEEP DIVE');
        console.log('='.repeat(80));

        // 5.1 ts_rank vs ORDER BY id DESC
        console.log('Measuring: ORDER BY ts_rank(...) DESC LIMIT 20:');
        const rankTimes: number[] = [];
        for (let i = 0; i < 5; i++) {
            const t0 = performance.now();
            await client.query(`
                SELECT id, text, ts_rank(search_vector, q) as rank
                FROM documents, plainto_tsquery('english', 'police') q
                WHERE search_vector @@ q
                ORDER BY rank DESC
                LIMIT 20;
            `);
            rankTimes.push(performance.now() - t0);
        }
        console.log(`  With ts_rank: median = ${percentile(rankTimes, 50).toFixed(2)}ms (runs: ${rankTimes.map(t=>t.toFixed(1)).join(', ')})`);

        console.log('Measuring: ORDER BY id DESC LIMIT 20 (no ts_rank):');
        const idOrderTimes: number[] = [];
        for (let i = 0; i < 5; i++) {
            const t0 = performance.now();
            await client.query(`
                SELECT id, text
                FROM documents, plainto_tsquery('english', 'police') q
                WHERE search_vector @@ q
                ORDER BY id DESC
                LIMIT 20;
            `);
            idOrderTimes.push(performance.now() - t0);
        }
        console.log(`  With ORDER BY id DESC: median = ${percentile(idOrderTimes, 50).toFixed(2)}ms (runs: ${idOrderTimes.map(t=>t.toFixed(1)).join(', ')})`);

        // 5.2 Prepared Statement: planning time vs execution time
        console.log('Measuring: Prepared Statement vs Ad-Hoc:');
        await client.query(`
            PREPARE fts_police AS
            SELECT id, text, ts_rank(search_vector, q) as rank
            FROM documents, plainto_tsquery('english', 'police') q
            WHERE search_vector @@ q
            ORDER BY rank DESC
            LIMIT 20;
        `);
        const preparedTimes: number[] = [];
        for (let i = 0; i < 5; i++) {
            const t0 = performance.now();
            await client.query(`EXECUTE fts_police;`);
            preparedTimes.push(performance.now() - t0);
        }
        console.log(`  Prepared statement EXECUTE: median = ${percentile(preparedTimes, 50).toFixed(2)}ms (runs: ${preparedTimes.map(t=>t.toFixed(1)).join(', ')})`);

        const explainAnalyze = await client.query(`
            EXPLAIN (ANALYZE, BUFFERS, TIMING)
            SELECT id, text, ts_rank(search_vector, q) as rank
            FROM documents, plainto_tsquery('english', 'police') q
            WHERE search_vector @@ q
            ORDER BY rank DESC
            LIMIT 20;
        `);
        console.log('\nEXPLAIN ANALYZE for police query:');
        explainAnalyze.rows.forEach(r => console.log('  ' + r['QUERY PLAN']));

        // 5.3 Hybrid Search breakdown: FTS vs Hedged ILIKE
        console.log('\nMeasuring: Parallel FTS vs ILIKE cost in Hybrid Search:');
        const t0Fts = performance.now();
        await client.query(`
            SELECT id, text, ts_rank(search_vector, q) as rank
            FROM documents, plainto_tsquery('english', 'police') q
            WHERE search_vector @@ q
            ORDER BY rank DESC
            LIMIT 20;
        `);
        const ftsDuration = performance.now() - t0Fts;

        const t0Ilike = performance.now();
        await client.query(`
            SELECT id, text
            FROM documents
            WHERE text ILIKE '%police%'
            LIMIT 20;
        `);
        const ilikeDuration = performance.now() - t0Ilike;

        console.log(`  FTS alone: ${ftsDuration.toFixed(2)}ms`);
        console.log(`  ILIKE alone: ${ilikeDuration.toFixed(2)}ms`);

    } finally {
        client.release();
        await pool.end();
    }
}

run().catch(console.error);

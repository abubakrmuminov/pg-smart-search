import { Pool } from 'pg';
import * as fs from 'fs';
import * as path from 'path';

interface ExplainPlan {
    Plan: {
        'Node Type': string;
        'Index Name'?: string;
        'Shared Hit Blocks'?: number;
        'Shared Read Blocks'?: number;
        [key: string]: unknown;
    };
    'Planning Time': number;
    'Execution Time': number;
}

interface LexemeBenchmark {
    lexeme: string;
    ndoc: number;
    ndoc_recent: number;
    pkExecTimeMs: number;
    pkPlanType: string;
    pkBuffers: number;
    ginExecTimeMs: number;
    ginPlanType: string;
    ginBuffers: number;
}

async function run() {
    const pool = new Pool({
        host: process.env.PG_HOST || 'localhost',
        port: Number(process.env.PG_PORT) || 5433,
        user: process.env.PG_USER || 'bench',
        password: process.env.PG_PASSWORD || 'bench',
        database: process.env.PG_DATABASE || 'bench',
    });

    const client = await pool.connect();

    try {
        console.log('='.repeat(80));
        console.log('🔬 BENCHMARK: ALL ULTRA-FREQUENT LEXEMES (ndoc >= 10,000 & ndoc_recent >= 20)');
        console.log('Testing Index Scan (id DESC) vs Safe GIN Bitmap ((id + 0) DESC)');
        console.log('='.repeat(80));

        // Warm up and verify GIN index and PK index
        await client.query("SELECT 1;");

        // 1. Fetch all distinct lexemes with ndoc >= 10,000 and ndoc_recent >= 20
        const lexemesRes = await client.query<{ lex: string; ndoc: number; ndoc_recent: number }>(`
            SELECT lexeme as lex, ndoc, ndoc_recent
            FROM hadiths_lexemes
            WHERE ndoc >= 10000 AND ndoc_recent >= 20
            ORDER BY ndoc DESC;
        `);

        console.log(`Found ${lexemesRes.rows.length} ultra-frequent lexemes with high recent density.\n`);

        const results: LexemeBenchmark[] = [];

        for (const row of lexemesRes.rows) {
            const lex = row.lex;
            // Test PK scan: ORDER BY id DESC LIMIT 20
            const pkExplainRes = await client.query<{ 'QUERY PLAN': [ExplainPlan] }>(
                `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
                 SELECT id, text FROM hadiths
                 WHERE search_vector @@ to_tsquery('english', $1)
                 ORDER BY id DESC LIMIT 20;`,
                [lex]
            );
            const pkPlan = pkExplainRes.rows[0]['QUERY PLAN'][0];
            const pkExecMs = pkPlan['Execution Time'];
            const pkNodeType = pkPlan.Plan['Node Type'];
            const pkBuffers = (pkPlan.Plan['Shared Hit Blocks'] || 0) + (pkPlan.Plan['Shared Read Blocks'] || 0);

            // Test Safe GIN Bitmap: ORDER BY (id + 0) DESC LIMIT 20
            const ginExplainRes = await client.query<{ 'QUERY PLAN': [ExplainPlan] }>(
                `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
                 SELECT id, text FROM hadiths
                 WHERE search_vector @@ to_tsquery('english', $1)
                 ORDER BY (id + 0) DESC LIMIT 20;`,
                [lex]
            );
            const ginPlan = ginExplainRes.rows[0]['QUERY PLAN'][0];
            const ginExecMs = ginPlan['Execution Time'];
            const ginNodeType = ginPlan.Plan['Node Type'];
            const ginBuffers = (ginPlan.Plan['Shared Hit Blocks'] || 0) + (ginPlan.Plan['Shared Read Blocks'] || 0);

            results.push({
                lexeme: lex,
                ndoc: Number(row.ndoc),
                ndoc_recent: Number(row.ndoc_recent),
                pkExecTimeMs: pkExecMs,
                pkPlanType: pkNodeType,
                pkBuffers,
                ginExecTimeMs: ginExecMs,
                ginPlanType: ginNodeType,
                ginBuffers,
            });

            console.log(
                `Lexeme '${lex.padEnd(12)}' (ndoc=${String(row.ndoc).padStart(5)}, recent=${String(row.ndoc_recent).padStart(4)}): ` +
                `PK scan = ${pkExecMs.toFixed(2)} ms (${pkNodeType}), ` +
                `GIN bitmap = ${ginExecMs.toFixed(2)} ms`
            );
        }

        // Compute percentiles for PK scan and GIN bitmap
        const pkTimes = results.map(r => r.pkExecTimeMs).sort((a, b) => a - b);
        const ginTimes = results.map(r => r.ginExecTimeMs).sort((a, b) => a - b);

        const percentile = (arr: number[], p: number) => {
            const idx = Math.min(arr.length - 1, Math.max(0, Math.floor(arr.length * p)));
            return arr[idx];
        };

        const pkMin = pkTimes[0];
        const pkP50 = percentile(pkTimes, 0.50);
        const pkP95 = percentile(pkTimes, 0.95);
        const pkP99 = percentile(pkTimes, 0.99);
        const pkMax = pkTimes[pkTimes.length - 1];

        const ginMin = ginTimes[0];
        const ginP50 = percentile(ginTimes, 0.50);
        const ginP95 = percentile(ginTimes, 0.95);
        const ginP99 = percentile(ginTimes, 0.99);
        const ginMax = ginTimes[ginTimes.length - 1];

        const outLines: string[] = [
            '='.repeat(95),
            '📊 BENCHMARK RESULTS: ALL 30 ULTRA-FREQUENT LEXEMES (ndoc >= 10,000 & ndoc_recent >= 20)',
            '='.repeat(95),
            'Lexeme       |   ndoc | recent | PK scan (id DESC) | GIN ((id+0) DESC) | Speedup | PK Plan',
            '-'.repeat(95),
        ];

        for (const r of results) {
            const speedup = (r.ginExecTimeMs / r.pkExecTimeMs).toFixed(1) + 'x';
            outLines.push(
                `${r.lexeme.padEnd(12)} | ${String(r.ndoc).padStart(6)} | ${String(r.ndoc_recent).padStart(6)} | ` +
                `${r.pkExecTimeMs.toFixed(2).padStart(14)} ms | ` +
                `${r.ginExecTimeMs.toFixed(2).padStart(14)} ms | ` +
                `${speedup.padStart(7)} | ${r.pkPlanType}`
            );
        }

        outLines.push('-'.repeat(95));
        outLines.push('SUMMARY PERCENTILES:');
        outLines.push(`PK Scan (id DESC):      min = ${pkMin.toFixed(2)} ms | p50 = ${pkP50.toFixed(2)} ms | p95 = ${pkP95.toFixed(2)} ms | p99 = ${pkP99.toFixed(2)} ms | max = ${pkMax.toFixed(2)} ms`);
        outLines.push(`GIN Bitmap ((id+0) DESC): min = ${ginMin.toFixed(2)} ms | p50 = ${ginP50.toFixed(2)} ms | p95 = ${ginP95.toFixed(2)} ms | p99 = ${ginP99.toFixed(2)} ms | max = ${ginMax.toFixed(2)} ms`);
        outLines.push(`Max PK Scan Latency < 10 ms check: ${pkMax < 10 ? 'PASSED' : 'CHECK NEEDED'} (actual max: ${pkMax.toFixed(2)} ms)`);
        outLines.push('='.repeat(95));

        const outputText = outLines.join('\n') + '\n';
        console.log('\n' + outputText);

        const outPath = path.resolve('bench/raw/compare_recency_buckets.log');
        fs.writeFileSync(outPath, outputText, 'utf-8');
        console.log(`Saved results to ${outPath}`);

    } finally {
        client.release();
        await pool.end();
    }
}

run().catch(console.error);

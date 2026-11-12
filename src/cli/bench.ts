#!/usr/bin/env node
import fs from 'fs/promises';
import path from 'path';
import pc from 'picocolors';
import { performance } from 'perf_hooks';
import { TrigramSearchEngine, SearchTier } from '../engines/trigram-engine';
import { PgAdapter } from '../adapters/pg-adapter';
import { SqlSanitizer } from '../core/sql-sanitizer';
import {
    CliCommonOptions,
    createDbPool,
    listPublicTables,
    listTextColumns,
    getTableRowCount,
    printBanner,
} from './cli-utils';

export interface BenchRunResult {
    concurrency: number;
    throughput: number;
    avg: number;
    p50: number;
    p95: number;
    p99: number;
    totalSearches: number;
    elapsedSeconds: number;
    pathBreakdown: Record<string, number>;
}

export interface BenchSuiteResult {
    table: string;
    datasetSize: number;
    runs: BenchRunResult[];
}

/**
 * Calculates exact percentiles using linear interpolation
 */
function getPercentile(sorted: number[], p: number): number {
    if (sorted.length === 0) return 0;
    const idx = (p / 100) * (sorted.length - 1);
    const low = Math.floor(idx);
    const high = Math.ceil(idx);
    const weight = idx - low;
    return sorted[low] * (1 - weight) + sorted[high] * weight;
}

/**
 * Introduces a realistic 1-character typo into a word
 */
function makeTypo(word: string): string {
    if (word.length <= 3) return word + 'z';
    const pos = Math.floor(word.length / 2);
    const alphabet = 'abcdefghijklmnopqrstuvwxyz';
    const char = alphabet[Math.floor(Math.random() * alphabet.length)];
    return word.slice(0, pos) + char + word.slice(pos + 1);
}

/**
 * Generates realistic 4-category benchmark workload from real user table
 */
async function generateWorkload(
    pool: any,
    table: string,
    column: string
): Promise<{ queries: Array<{ text: string; category: string }>; wordCount: number }> {
    const cleanTable = table.replace(/[^a-zA-Z0-9_]/g, '');
    const wordsTable = `${cleanTable}_words`;

    let sampleWords: string[] = [];

    // Attempt 1: Fetch from words dictionary table if available
    try {
        const wordsRes = await pool.query(`
            SELECT word FROM ${SqlSanitizer.quoteIdentifier(wordsTable)}
            WHERE length(word) >= 4 AND ndoc >= 2
            ORDER BY ndoc DESC
            LIMIT 200;
        `);
        sampleWords = wordsRes.rows.map((r: any) => r.word);
    } catch {}

    // Attempt 2: Sample directly from table column
    if (sampleWords.length < 10) {
        const qTable = SqlSanitizer.quoteIdentifier(table);
        const qCol = SqlSanitizer.quoteIdentifier(column);
        const textRes = await pool.query(`
            SELECT ${qCol} as txt FROM ${qTable}
            WHERE ${qCol} IS NOT NULL AND length(${qCol}) > 10
            LIMIT 100;
        `);
        for (const r of textRes.rows) {
            const tokens = String(r.txt || '').split(/\s+/).map(w => w.replace(/[^\w]/g, '').toLowerCase()).filter(w => w.length >= 4);
            sampleWords.push(...tokens);
            if (sampleWords.length >= 200) break;
        }
    }

    if (sampleWords.length === 0) {
        sampleWords = ['database', 'search', 'engine', 'performance', 'query', 'postgres', 'trigram', 'vector'];
    }

    const queries: Array<{ text: string; category: string }> = [];

    // 1. Exact matches (40%)
    const exactSlice = sampleWords.slice(0, 40);
    for (const w of exactSlice) {
        queries.push({ text: w, category: 'exact' });
    }

    // 2. Typos with 1-edit distance (25%)
    const typoSlice = sampleWords.slice(40, 65);
    for (const w of typoSlice) {
        queries.push({ text: makeTypo(w), category: 'typo' });
    }

    // 3. Substrings (20%)
    const subSlice = sampleWords.slice(65, 85);
    for (const w of subSlice) {
        queries.push({ text: w.slice(0, Math.min(w.length, 4)), category: 'substring' });
    }

    // 4. Misses (15%)
    for (let i = 0; i < 15; i++) {
        queries.push({ text: `nonexistenttoken${i}xyz`, category: 'miss' });
    }

    // Shuffle queries
    for (let i = queries.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [queries[i], queries[j]] = [queries[j], queries[i]];
    }

    return { queries, wordCount: sampleWords.length };
}

/**
 * Runs the benchmark suite on the user's database
 */
export async function runBenchmark(options: CliCommonOptions): Promise<BenchSuiteResult> {
    printBanner('Real-World Database Benchmark Suite');

    const pool = createDbPool(options);

    let table = options.table;
    if (!table) {
        const tables = await listPublicTables(pool);
        if (tables.length === 0) throw new Error('No public tables found.');
        table = tables[0];
        console.log(pc.yellow(`[Auto] Target table: "${table}"`));
    }

    let columns = options.columns;
    if (!columns || columns.length === 0) {
        columns = await listTextColumns(pool, table);
        if (columns.length === 0) throw new Error(`Table "${table}" has no text columns.`);
    }

    const rowCount = await getTableRowCount(pool, table);
    console.log(pc.dim(`   Dataset: ~${rowCount.toLocaleString()} rows in "${table}" | Search columns: ${columns.join(', ')}\n`));

    // Generate real-world workload
    console.log(pc.dim('   Extracting representative query dictionary...'));
    const { queries } = await generateWorkload(pool, table, columns[0]);
    console.log(pc.green(`   ✓ Generated ${queries.length} realistic queries across 4 categories (exact, typo, substring, miss)\n`));

    const concurrencyLevels = options.concurrency || [1, 8, 32];
    const durationSec = options.duration || 5;

    const cleanTable = table.replace(/[^a-zA-Z0-9_]/g, '');

    const adapter = new PgAdapter({
        connectionString: options.url || process.env.DATABASE_URL,
        host: options.host,
        port: options.port,
        user: options.user,
        password: options.password,
        database: options.database,
        max: 80,
        statementTimeoutMs: 15000,
    });

    const engine = new TrigramSearchEngine(adapter, {
        tableName: table,
        searchColumns: columns,
        ftsColumn: 'search_vector',
        dictionary: {
            table: `${cleanTable}_words`,
            deletesTable: `${cleanTable}_words_deletes`,
            lexemeTable: `${cleanTable}_lexemes`,
        },
        tier: options.tier ? SearchTier[options.tier] : SearchTier.STANDARD,
    });

    const runs: BenchRunResult[] = [];

    try {
        // Warm up database cache with a few queries
        console.log(pc.dim('   Warming buffer pool...'));
        for (let i = 0; i < Math.min(queries.length, 10); i++) {
            await engine.search({ query: queries[i].text, limit: 20, skipTotalCount: true }).catch(() => {});
        }

        console.log(pc.bold(pc.white('\nExecuting Multi-Concurrency Benchmark Passes:')));
        console.log(pc.dim('-----------------------------------------------------------------------------'));

        for (const c of concurrencyLevels) {
            process.stdout.write(pc.yellow(`Running C=${c} benchmark (${durationSec}s continuous workload)... `));

            const latencies: number[] = [];
            const pathCounts: Record<string, number> = {};

            let stop = false;
            let counter = 0;
            const t0 = performance.now();

            const timer = setTimeout(() => {
                stop = true;
            }, durationSec * 1000);

            const worker = async () => {
                while (!stop) {
                    const qObj = queries[counter++ % queries.length];
                    const start = performance.now();
                    try {
                        const res = await engine.search({ query: qObj.text, limit: 20, skipTotalCount: true });
                        const p = (res.metadata as any)?.path || 'other';
                        pathCounts[p] = (pathCounts[p] || 0) + 1;
                    } catch {
                        pathCounts['error'] = (pathCounts['error'] || 0) + 1;
                    }
                    const end = performance.now();
                    latencies.push(end - start);
                }
            };

            const workers: Promise<void>[] = [];
            for (let w = 0; w < c; w++) {
                workers.push(worker());
            }

            await Promise.all(workers);
            clearTimeout(timer);

            const elapsedSec = (performance.now() - t0) / 1000;
            latencies.sort((a, b) => a - b);

            const throughput = Math.round(latencies.length / elapsedSec);
            const avg = latencies.reduce((sum, v) => sum + v, 0) / latencies.length;
            const p50 = getPercentile(latencies, 50);
            const p95 = getPercentile(latencies, 95);
            const p99 = getPercentile(latencies, 99);

            const runResult: BenchRunResult = {
                concurrency: c,
                throughput,
                avg: parseFloat(avg.toFixed(2)),
                p50: parseFloat(p50.toFixed(2)),
                p95: parseFloat(p95.toFixed(2)),
                p99: parseFloat(p99.toFixed(2)),
                totalSearches: latencies.length,
                elapsedSeconds: parseFloat(elapsedSec.toFixed(2)),
                pathBreakdown: pathCounts,
            };

            runs.push(runResult);
            console.log(pc.green(`✓ Completed: ${pc.bold(throughput + ' RPS')} (p50: ${p50.toFixed(2)}ms, p95: ${p95.toFixed(2)}ms)`));
        }

        // Print Summary Table
        console.log(pc.dim('-----------------------------------------------------------------------------\n'));
        console.log(pc.bold(pc.white(`📊 Benchmark Results Summary for "${table}":\n`)));
        console.log('| Concurrency | Throughput | Avg Latency | p50 | p95 | p99 | Total Searches |');
        console.log('|:---:|:---:|:---:|:---:|:---:|:---:|:---:|');
        for (const r of runs) {
            console.log(`| **C=${r.concurrency}** | **${r.throughput.toLocaleString()} RPS** | ${r.avg.toFixed(2)} ms | ${r.p50.toFixed(2)} ms | ${r.p95.toFixed(2)} ms | ${r.p99.toFixed(2)} ms | ${r.totalSearches.toLocaleString()} |`);
        }

        // Print Path Distribution
        console.log(pc.bold(pc.cyan('\n🛣️  Search Routing Paths Distribution:')));
        const combinedPaths: Record<string, number> = {};
        for (const r of runs) {
            for (const [k, v] of Object.entries(r.pathBreakdown)) {
                combinedPaths[k] = (combinedPaths[k] || 0) + v;
            }
        }
        const totalQueries = Object.values(combinedPaths).reduce((a, b) => a + b, 0);
        for (const [pName, count] of Object.entries(combinedPaths)) {
            const pct = ((count / totalQueries) * 100).toFixed(1);
            console.log(`  - \`${pName}\`: ${pc.bold(count.toLocaleString())} queries (${pct}%)`);
        }
        console.log('');

        return {
            table,
            datasetSize: rowCount,
            runs,
        };

    } finally {
        await adapter.end().catch(() => {});
        await pool.end().catch(() => {});
    }
}

if (require.main === module) {
    const { parseArgs } = require('./cli-utils');
    const { options } = parseArgs(process.argv.slice(2));
    runBenchmark(options).catch(err => {
        console.error(pc.red(`\n❌ Benchmark failed: ${err.message}`));
        process.exit(1);
    });
}

#!/usr/bin/env ts-node
/**
 * Real-World Benchmark: pg-smart-search vs actual PostgreSQL with 1M rows.
 * Run via: npm run bench:real
 */
import pc from 'picocolors';
import fs from 'fs/promises';
import path from 'path';
import { TrigramSearchEngine } from '../engines/trigram-engine';
import { MemoryCacheProvider } from '../providers/cache-provider';
import { PgAdapter } from '../adapters/pg-adapter';
import { SqlSanitizer } from '../core/sql-sanitizer';
import { Client } from 'pg';

interface Row { id: number; text: string; source: string; }

export type Category = 'exact' | 'substring' | 'typo' | 'miss';
export interface BenchQuery { q: string; category: Category; }
export interface Sample {
    ms: number;
    category: Category;
    path: string;
    roundTrips?: number;
    timings?: Record<string, number>;
    q?: string;
}

// Statistical helper to calculate exact percentiles with linear interpolation
function getPercentile(sortedArray: number[], percentile: number): number {
    if (sortedArray.length === 0) return 0;
    const index = (percentile / 100) * (sortedArray.length - 1);
    const lower = Math.floor(index);
    const upper = Math.ceil(index);
    const weight = index - lower;
    return sortedArray[lower] * (1 - weight) + sortedArray[upper] * weight;
}

function typo(w: string): string {
    if (w.length < 5) return w + w[w.length - 1];
    const i = 1 + Math.floor(Math.random() * (w.length - 2));
    return w.slice(0, i) + w[i + 1] + w[i] + w.slice(i + 2); // swap neighbours
}

// Generate realistic categorized queries sampled across the table
async function buildQuerySet(
    adapter: PgAdapter,
    tableName: string,
    column: string,
    perCategory: number,
): Promise<BenchQuery[]> {
    const t = SqlSanitizer.quoteIdentifier(tableName);
    const c = SqlSanitizer.quoteIdentifier(column);

    console.log(pc.dim(`   Extracting sample words across table ${tableName} to build query dictionary...`));
    let rows: { text: string }[] = [];
    try {
        rows = await adapter.query<{ text: string }>(
            `SELECT ${c} AS text FROM ${t} TABLESAMPLE SYSTEM (1) WHERE ${c} IS NOT NULL LIMIT 3000`,
            [],
        );
    } catch {
        rows = await adapter.query<{ text: string }>(
            `SELECT ${c} AS text FROM ${t} WHERE ${c} IS NOT NULL LIMIT 3000`,
            [],
        );
    }

    const words = [
        ...new Set(
            rows.flatMap((r) =>
                (r.text || '')
                    .split(/\s+/)
                    .map((w) => w.replace(/[^\wа-яёА-ЯЁ]/gi, ''))
                    .filter((w) => w.length >= 6),
            ),
        ),
    ];

    const fallbackWords = ['knowledge', 'believes', 'merciful', 'brother', 'actions', 'intentions', 'hardship'];
    const pick = () => (words.length > 0
        ? words[Math.floor(Math.random() * words.length)]
        : fallbackWords[Math.floor(Math.random() * fallbackWords.length)]);

    const out: BenchQuery[] = [];
    for (let i = 0; i < perCategory; i++) {
        const w = pick();
        out.push({ q: w, category: 'exact' });                  // FTS path
        out.push({ q: w.slice(1, -1), category: 'substring' }); // FTS miss (stemming), ILIKE hit
        out.push({ q: typo(w), category: 'typo' });              // standard miss -> fuzzy
        out.push({ q: 'zq' + Math.random().toString(36).slice(2, 9), category: 'miss' }); // whole fallback chain
    }
    return out.sort(() => Math.random() - 0.5);
}

// Concurrent execution pool tracking samples by category and path
async function runConcurrentBench(
    engine: TrigramSearchEngine,
    queries: BenchQuery[],
    concurrency: number,
    iterations: number,
    skipTotalCount = true,
    language = 'en',
): Promise<{ latencies: number[]; samples: Sample[]; elapsed: number }> {
    const samples: Sample[] = [];
    const latencies: number[] = [];
    const t0 = performance.now();

    let launched = 0;

    const runWorker = async () => {
        while (launched < iterations) {
            const index = launched++;
            const item = queries[index % queries.length];
            const start = performance.now();
            const res = await engine.search<Row>({
                query: item.q,
                limit: 20,
                skipTotalCount,
                language,
            });
            const end = performance.now();
            const ms = end - start;
            latencies.push(ms);
            samples.push({
                ms,
                category: item.category,
                path: String(res.metadata?.path ?? '?'),
                roundTrips: res.metadata?.roundTrips as number | undefined,
                timings: res.metadata?.timings as Record<string, number> | undefined,
                q: item.q,
            });
        }
    };

    const workers: Promise<void>[] = [];
    const numWorkers = Math.min(concurrency, iterations);
    for (let w = 0; w < numWorkers; w++) {
        workers.push(runWorker());
    }

    await Promise.all(workers);
    const elapsed = performance.now() - t0;
    return { latencies, samples, elapsed };
}

import { execSync } from 'child_process';

function getDockerStats(): string {
    try {
        const out = execSync('docker stats pg-bench-db --no-stream --format "CPU: {{.CPUPerc}} | Mem: {{.MemUsage}} ({{.MemPerc}})"', { encoding: 'utf-8', timeout: 3000 });
        return out.trim();
    } catch {
        return 'N/A';
    }
}

function reportBreakdown(
    samples: Sample[],
    key: 'category' | 'path',
    elapsedMs?: number,
): Record<string, { count: number; p50: number; p95: number; p99: number; rps: number }> {
    const groups = new Map<string, number[]>();
    for (const s of samples) {
        const k = s[key];
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k)!.push(s.ms);
    }
    const result: Record<string, { count: number; p50: number; p95: number; p99: number; rps: number }> = {};
    for (const [k, arr] of groups) {
        arr.sort((a, b) => a - b);
        const p50 = parseFloat(getPercentile(arr, 50).toFixed(1));
        const p95 = parseFloat(getPercentile(arr, 95).toFixed(1));
        const p99 = parseFloat(getPercentile(arr, 99).toFixed(1));
        const rps = elapsedMs ? parseFloat(((arr.length / (elapsedMs / 1000))).toFixed(1)) : 0;
        result[k] = { count: arr.length, p50, p95, p99, rps };
        console.log(
            pc.dim(
                `     ${k.padEnd(18)} count=${String(arr.length).padStart(4)}  p50=${p50.toFixed(1)}ms  p95=${p95.toFixed(1)}ms  p99=${p99.toFixed(1)}ms  rps=${rps.toFixed(1)}`,
            ),
        );
    }
    return result;
}

function reportCategoryByPathTable(samples: Sample[]): Record<string, Record<string, number>> {
    const categories: Category[] = ['exact', 'substring', 'typo', 'miss'];
    const paths = Array.from(new Set(samples.map(s => s.path))).sort();

    const matrix: Record<string, Record<string, number>> = {};
    for (const cat of categories) {
        matrix[cat] = {};
        for (const p of paths) {
            matrix[cat][p] = 0;
        }
    }

    for (const s of samples) {
        if (!matrix[s.category]) matrix[s.category] = {};
        matrix[s.category][s.path] = (matrix[s.category][s.path] || 0) + 1;
    }

    console.log(pc.yellow('\n     📊 Contingency Matrix: Category × Execution Path'));
    const header = '     Category'.padEnd(16) + paths.map(p => p.padStart(17)).join('') + 'Total'.padStart(10);
    console.log(pc.bold(header));
    console.log('     ' + '-'.repeat(header.length - 5));

    for (const cat of categories) {
        let rowTotal = 0;
        let line = `     ${cat.padEnd(11)}`;
        for (const p of paths) {
            const count = matrix[cat][p] || 0;
            rowTotal += count;
            line += String(count).padStart(17);
        }
        line += String(rowTotal).padStart(10);
        console.log(line);
    }
    console.log('');
    return matrix;
}

function reportStageBreakdown(samples: Sample[]): Record<string, { count: number; p50: number; p95: number; avg: number }> {
    const dictSamples = samples.filter(s => s.path === 'dictionary_fuzzy');
    const result: Record<string, { count: number; p50: number; p95: number; avg: number }> = {};
    if (dictSamples.length === 0) return result;

    const stages: Record<string, number[]> = {
        total: [],
        fts_first: [],
        dict_lookup: [],
        ilike: [],
        fts_corrected: [],
    };
    const roundTrips: number[] = [];

    for (const s of dictSamples) {
        if (s.roundTrips !== undefined) roundTrips.push(s.roundTrips);
        const t = s.timings;
        if (t) {
            if (t.total_ms !== undefined) stages.total.push(t.total_ms);
            if (t.fts_first_ms !== undefined) stages.fts_first.push(t.fts_first_ms);
            if (t.dict_lookup_ms !== undefined) stages.dict_lookup.push(t.dict_lookup_ms);
            if (t.ilike_ms !== undefined) stages.ilike.push(t.ilike_ms);
            if (t.fts_corrected_ms !== undefined) stages.fts_corrected.push(t.fts_corrected_ms);
        }
    }

    console.log(pc.yellow(`\n     ⏱️  Stage Latencies for dictionary_fuzzy (N=${dictSamples.length}):`));
    console.log(pc.bold('     Stage'.padEnd(18) + 'Count'.padStart(8) + 'p50 (ms)'.padStart(12) + 'p95 (ms)'.padStart(12) + 'Avg (ms)'.padStart(12)));
    console.log('     ' + '-'.repeat(62));

    for (const [stage, arr] of Object.entries(stages)) {
        if (arr.length === 0) continue;
        arr.sort((a, b) => a - b);
        const p50 = parseFloat(getPercentile(arr, 50).toFixed(2));
        const p95 = parseFloat(getPercentile(arr, 95).toFixed(2));
        const avg = parseFloat((arr.reduce((a, b) => a + b, 0) / arr.length).toFixed(2));
        result[stage] = { count: arr.length, p50, p95, avg };
        console.log(`     ${stage.padEnd(18)}${String(arr.length).padStart(8)}${p50.toFixed(2).padStart(12)}${p95.toFixed(2).padStart(12)}${avg.toFixed(2).padStart(12)}`);
    }

    if (roundTrips.length > 0) {
        const avgRt = (roundTrips.reduce((a, b) => a + b, 0) / roundTrips.length).toFixed(1);
        console.log(pc.dim(`     Avg SQL round-trips: ${avgRt}`));
    }
    return result;
}

function reportSlowestQueries(samples: Sample[], topN = 5): void {
    const sorted = [...samples].sort((a, b) => b.ms - a.ms).slice(0, topN);
    console.log(pc.yellow(`\n     🐢 Top ${topN} Slowest Queries:`));
    for (const s of sorted) {
        console.log(pc.dim(`     [${s.category}] "${s.q}" -> path=${s.path} took ${s.ms.toFixed(1)}ms`));
    }
}

const DB_CONFIG = {
    host: process.env.PG_HOST || 'localhost',
    port: Number(process.env.PG_PORT) || (process.env.PG_HOST === 'postgres' ? 5432 : 5433),
    user: process.env.PG_USER || 'bench',
    password: process.env.PG_PASSWORD || 'bench',
    database: process.env.PG_DATABASE || 'bench',
};

async function startStatActivityMonitor(concurrency: number, logPath: string) {
    const monitorClient = new Client(DB_CONFIG);
    await monitorClient.connect().catch(() => {});
    let stopped = false;
    const interval = setInterval(async () => {
        if (stopped) return;
        try {
            const res = await monitorClient.query(`
                SELECT 
                    COALESCE(state, 'none') as state,
                    COALESCE(wait_event_type, 'CPU/Active') as wait_event_type,
                    COALESCE(wait_event, 'running') as wait_event,
                    count(*)::int as count
                FROM pg_stat_activity 
                WHERE datname = 'bench' AND pid <> pg_backend_pid()
                GROUP BY state, wait_event_type, wait_event
                ORDER BY count DESC
            `);
            const timestamp = new Date().toISOString();
            const summary = res.rows.map((r: any) => `${r.state}:${r.wait_event_type}/${r.wait_event}(${r.count})`).join(', ');
            await fs.appendFile(logPath, `[${timestamp}] [C=${concurrency}] ${summary}\n`);
        } catch {}
    }, 200);

    return async () => {
        stopped = true;
        clearInterval(interval);
        await monitorClient.end().catch(() => {});
    };
}

async function measureColdStart(queries: BenchQuery[], withWarmup: boolean) {
    const adapter = new PgAdapter({ ...DB_CONFIG, max: 20 });
    const engine = new TrigramSearchEngine(adapter, {
        tableName: 'hadiths',
        searchColumns: ['text'],
        ftsColumn: 'search_vector',
        dictionary: {
            table: 'hadiths_words',
            minNdoc: 2,
            threshold: 0.3,
        },
    });
    try {
        let warmupMs = 0;
        if (withWarmup) {
            const w = performance.now();
            await adapter.warmup(8, 'SELECT 1 FROM hadiths LIMIT 1');
            warmupMs = performance.now() - w;
        }
        const burst = queries.slice(0, 8);
        const s = performance.now();
        const lat = await Promise.all(
            burst.map(async ({ q }) => {
                const t = performance.now();
                await engine.search({ query: q, limit: 20, skipTotalCount: true });
                return performance.now() - t;
            }),
        );
        const total = performance.now() - s;
        console.log(
            pc.cyan(
                `  • Cold start ${withWarmup ? 'WITH' : 'WITHOUT'} warmup: warmup=${warmupMs.toFixed(0)}ms, ` +
                `first burst max=${Math.max(...lat).toFixed(1)}ms, total=${total.toFixed(1)}ms`,
            ),
        );
    } finally {
        await adapter.end();
    }
}

async function runRealBench() {
    console.log(pc.bold(pc.cyan('\n📊 pg-smart-search Real-World Benchmark Suite (v2.1)')));
    console.log(pc.dim('   PostgreSQL 16 | 1,000,000 rows | GIN + GiST indexes | Path Diagnostics\n'));

    const adapter = new PgAdapter({
        ...DB_CONFIG,
        max: 80,                 // Up to concurrency 64 + cancel pool (10) within PG max_connections=200
        connectionTimeoutMs: 30_000, // Raise timeout for high-concurrency warmup
        statementTimeoutMs: 60_000,  // Allow slower queries at peak load
    });

    try {
        // Verify database state
        const countRes = await adapter.query<any>('SELECT COUNT(*) as count FROM hadiths', []);
        const rowCount = Number(countRes[0]?.count || 0);
        if (rowCount === 0) {
            throw new Error('Database table "hadiths" is empty. Please run "npm run db:seed" first.');
        }
        console.log(pc.green(`✅ Verified database table "hadiths" contains ${rowCount.toLocaleString()} rows.`));

        // Generate query dictionary with categories (exactly 75 per category = 300 total)
        const queries = await buildQuerySet(adapter, 'hadiths', 'text', 75);
        console.log(pc.green(`✅ Generated dictionary of ${queries.length} realistic categorized search queries.`));

        // Phase 0: Measure True Cold Start
        console.log(pc.yellow('\n  • Measuring Cold Start baseline...'));
        await measureColdStart(queries, false);
        await measureColdStart(queries, true);

        const concurrencyLevels = [1, 8, 32, 64];
        const iterations = 300; // 300 measurements per point

        const statLogPath = path.resolve(__dirname, '../../bench/raw/pg_stat_activity.log');
        await fs.writeFile(statLogPath, `=== pg_stat_activity Sampling (200ms) ===\nStarted: ${new Date().toISOString()}\n\n`);

        const reportData: any = {
            timestamp: new Date().toISOString(),
            datasetSize: rowCount,
            iterations,
            concurrencyLevels,
            poolMax: 80,
            cold: {},
            hot: {},
        };

        for (const concurrency of concurrencyLevels) {
            console.log(`\n${pc.bold(pc.white(`[${new Date().toISOString()}] 🧪 TESTING CONCURRENCY LEVEL: ${concurrency} parallel worker(s)`))}`);
            console.log(pc.cyan(`    Pool Max: 80 connections | Active Workers: ${concurrency}`));

            // fresh cache provider for each concurrency level
            const cache = new MemoryCacheProvider({ maxEntries: 10000 });

            // fresh engine with cache for Hot
            const hotEngine = new TrigramSearchEngine(adapter, {
                tableName: 'hadiths',
                searchColumns: ['text'],
                ftsColumn: 'search_vector',
                cacheProvider: cache,
                dictionary: {
                    table: 'hadiths_words',
                    minNdoc: 2,
                    threshold: 0.3,
                },
            });

            // fresh engine without cache for Cold
            const coldEngine = new TrigramSearchEngine(adapter, {
                tableName: 'hadiths',
                searchColumns: ['text'],
                ftsColumn: 'search_vector',
                dictionary: {
                    table: 'hadiths_words',
                    minNdoc: 2,
                    threshold: 0.3,
                },
            });

            console.log(pc.yellow(`[${new Date().toISOString()}]   • Pre-warming connection pool (${concurrency} workers)...`));
            await adapter.warmup(concurrency, 'SELECT 1 FROM hadiths LIMIT 1');

            console.log(pc.yellow(`[${new Date().toISOString()}]   • Running ${iterations} Cold Strikes...`));
            const stopMonitor = await startStatActivityMonitor(concurrency, statLogPath);
            const coldRes = await runConcurrentBench(coldEngine, queries, concurrency, iterations, true);
            await stopMonitor();
            const coldLatencies = coldRes.latencies.sort((a, b) => a - b);

            const coldAvg = coldLatencies.reduce((a, b) => a + b, 0) / coldLatencies.length;
            const coldP50 = getPercentile(coldLatencies, 50);
            const coldP90 = getPercentile(coldLatencies, 90);
            const coldP95 = getPercentile(coldLatencies, 95);
            const coldP99 = getPercentile(coldLatencies, 99);
            const coldThroughput = Math.round((coldLatencies.length / (coldRes.elapsed / 1000)));

            reportData.cold[concurrency] = {
                avg: parseFloat(coldAvg.toFixed(2)),
                p50: parseFloat(coldP50.toFixed(2)),
                p90: parseFloat(coldP90.toFixed(2)),
                p95: parseFloat(coldP95.toFixed(2)),
                p99: parseFloat(coldP99.toFixed(2)),
                throughput: coldThroughput,
            };

            console.log(pc.dim(`    Cold Avg: ${coldAvg.toFixed(2)}ms | p50: ${coldP50.toFixed(2)}ms | p95: ${coldP95.toFixed(2)}ms | p99: ${coldP99.toFixed(2)}ms | Throughput: ${coldThroughput} req/sec`));
            console.log(pc.dim('    Breakdown by Category:'));
            const catStats = reportBreakdown(coldRes.samples, 'category', coldRes.elapsed);
            console.log(pc.dim('    Breakdown by Execution Path:'));
            const pathStats = reportBreakdown(coldRes.samples, 'path', coldRes.elapsed);
            const matrix = reportCategoryByPathTable(coldRes.samples);
            const stageStats = reportStageBreakdown(coldRes.samples);
            reportSlowestQueries(coldRes.samples, 5);
            const dockerStats = getDockerStats();
            console.log(pc.cyan(`    Docker Container Stats: ${dockerStats}`));
            reportData.cold[concurrency].categories = catStats;
            reportData.cold[concurrency].paths = pathStats;
            reportData.cold[concurrency].matrix = matrix;
            reportData.cold[concurrency].stages = stageStats;
            reportData.cold[concurrency].docker = dockerStats;

            console.log(pc.yellow(`[${new Date().toISOString()}]   • Priming in-memory cache...`));
            for (const q of queries) {
                await hotEngine.search<Row>({ query: q.q, limit: 20, skipTotalCount: true });
            }

            console.log(pc.yellow(`[${new Date().toISOString()}]   • Running ${iterations} Hot Strikes (100% Cache hits)...`));
            const hotRes = await runConcurrentBench(hotEngine, queries, concurrency, iterations, true);
            const hotLatencies = hotRes.latencies.sort((a, b) => a - b);

            const hotAvg = hotLatencies.reduce((a, b) => a + b, 0) / hotLatencies.length;
            const hotP50 = getPercentile(hotLatencies, 50);
            const hotP90 = getPercentile(hotLatencies, 90);
            const hotP95 = getPercentile(hotLatencies, 95);
            const hotP99 = getPercentile(hotLatencies, 99);
            const hotThroughput = Math.round((hotLatencies.length / (hotRes.elapsed / 1000)));

            const hotPathStats = reportBreakdown(hotRes.samples, 'path', hotRes.elapsed);

            reportData.hot[concurrency] = {
                avg: parseFloat(hotAvg.toFixed(3)),
                p50: parseFloat(hotP50.toFixed(3)),
                p90: parseFloat(hotP90.toFixed(3)),
                p95: parseFloat(hotP95.toFixed(3)),
                p99: parseFloat(hotP99.toFixed(3)),
                throughput: hotThroughput,
                paths: hotPathStats,
            };

            console.log(pc.dim(`    Hot Avg: ${hotAvg.toFixed(3)}ms | p50: ${hotP50.toFixed(3)}ms | p95: ${hotP95.toFixed(3)}ms | p99: ${hotP99.toFixed(3)}ms | Throughput: ${hotThroughput} req/sec`));
        }

        // --- PRINT FINAL REPORT ---
        console.log(`\n\n  ${pc.bold(pc.bgGreen(pc.black(' PERFORMANCE REPORT ')))} (Pool Max: 80)`);
        console.log(pc.dim('  ┌─────────────┬─────────────┬─────────────┬─────────────┬─────────────┬─────────────┐'));
        console.log(pc.dim('  │ Concurrency │ Avg Latency │ p50 Latency │ p95 Latency │ p99 Latency │ Throughput  │'));
        console.log(pc.dim('  ├─────────────┼─────────────┼─────────────┼─────────────┼─────────────┼─────────────┤'));

        console.log(`  │ ${pc.bold(pc.blue('COLD CORES'))}  │             │             │             │             │             │`);
        for (const conc of concurrencyLevels) {
            const data = reportData.cold[conc];
            const cStr = `${conc} worker(s)`.padEnd(11);
            const avg = `${data.avg.toFixed(1)} ms`.padStart(11);
            const p50 = `${data.p50.toFixed(1)} ms`.padStart(11);
            const p95 = `${data.p95.toFixed(1)} ms`.padStart(11);
            const p99 = `${data.p99.toFixed(1)} ms`.padStart(11);
            const tps = `${data.throughput.toLocaleString()} rps`.padStart(11);
            console.log(pc.dim(`  │ ${pc.white(cStr)} │ ${pc.magenta(avg)} │ ${pc.magenta(p50)} │ ${pc.magenta(p95)} │ ${pc.magenta(p99)} │ ${pc.magenta(tps)} │`));
        }

        console.log(pc.dim('  ├─────────────┼─────────────┼─────────────┼─────────────┼─────────────┼─────────────┤'));
        console.log(`  │ ${pc.bold(pc.green('HOT CACHED'))}  │             │             │             │             │             │`);
        for (const conc of concurrencyLevels) {
            const data = reportData.hot[conc];
            const cStr = `${conc} worker(s)`.padEnd(11);
            const avg = `${data.avg.toFixed(3)} ms`.padStart(11);
            const p50 = `${data.p50.toFixed(3)} ms`.padStart(11);
            const p95 = `${data.p95.toFixed(3)} ms`.padStart(11);
            const p99 = `${data.p99.toFixed(3)} ms`.padStart(11);
            const tps = `${data.throughput.toLocaleString()} rps`.padStart(11);
            console.log(pc.dim(`  │ ${pc.white(cStr)} │ ${pc.green(avg)} │ ${pc.green(p50)} │ ${pc.green(p95)} │ ${pc.green(p99)} │ ${pc.green(tps)} │`));
        }
        console.log(pc.dim('  └─────────────┴─────────────┴─────────────┴─────────────┴─────────────┴─────────────┘'));

        // Save to results json (v3.0.0)
        const benchDir = path.resolve(__dirname, '../../bench');
        await fs.mkdir(benchDir, { recursive: true });
        const filePath = path.join(benchDir, 'results-3.0.0.json');
        await fs.writeFile(filePath, JSON.stringify(reportData, null, 2));
        console.log(pc.green(`\n✅ Saved benchmark report to: ${pc.bold(filePath)}`));

    } catch (err: any) {
        console.error(pc.red('\n❌ Benchmark failed:'), err?.message || err);
        if (err?.stack) console.error(err.stack);
        process.exit(1);
    } finally {
        await adapter.end();
    }
}

runRealBench().catch((err) => {
    console.error(pc.red('\n❌ Critical Error:'), err?.message || err);
    if (err?.stack) console.error(err.stack);
    process.exit(1);
});

#!/usr/bin/env node
/**
 * Real-World Benchmark: pg-smart-search vs actual PostgreSQL with 1M rows.
 * Run via: npm run bench:real
 */
import pc from 'picocolors';
import fs from 'fs/promises';
import path from 'path';
import inspector from 'inspector';
import { monitorEventLoopDelay } from 'perf_hooks';
import { spawn } from 'child_process';
import { Client } from 'pg';
import { TrigramSearchEngine } from '../engines/trigram-engine';
import { MemoryCacheProvider } from '../providers/cache-provider';
import { PgAdapter } from '../adapters/pg-adapter';
import { SqlSanitizer } from '../core/sql-sanitizer';

async function resetPgStatStatements(adapter: PgAdapter): Promise<void> {
    try {
        await adapter.query('SELECT pg_stat_statements_reset()', []);
    } catch {}
}

async function logPgStatStatements(adapter: PgAdapter, phaseName: string, logPath: string): Promise<{ rows: any[]; totalCalls: number }> {
    try {
        const rows = await adapter.query<any>(`
            SELECT 
                query,
                calls,
                round(total_exec_time::numeric, 2) as total_ms,
                round(mean_exec_time::numeric, 2) as mean_ms,
                rows
            FROM pg_stat_statements
            WHERE dbid = (SELECT oid FROM pg_database WHERE datname = 'bench')
              AND query NOT LIKE '%pg_stat_activity%'
              AND query NOT LIKE '%pg_stat_statements_reset%'
            ORDER BY total_exec_time DESC
            LIMIT 10
        `, []);
        const totalCallsRes = await adapter.query<any>(`
            SELECT COALESCE(sum(calls), 0)::bigint as total_calls
            FROM pg_stat_statements
            WHERE dbid = (SELECT oid FROM pg_database WHERE datname = 'bench')
              AND query NOT LIKE '%pg_stat_activity%'
              AND query NOT LIKE '%pg_stat_statements_reset%'
        `, []);
        const totalCalls = Number(totalCallsRes[0]?.total_calls ?? 0);

        const timestamp = new Date().toISOString();
        let text = `\n[${timestamp}] === Top 10 pg_stat_statements (${phaseName}) [Total SQL calls: ${totalCalls}] ===\n`;
        text += 'Query'.padEnd(50) + 'Calls'.padStart(8) + 'Total(ms)'.padStart(12) + 'Mean(ms)'.padStart(12) + 'Rows'.padStart(10) + '\n';
        text += '-'.repeat(92) + '\n';
        for (const r of rows) {
            const q = String(r.query || '').replace(/\s+/g, ' ').slice(0, 48);
            text += `${q.padEnd(50)}${String(r.calls).padStart(8)}${String(r.total_ms).padStart(12)}${String(r.mean_ms).padStart(12)}${String(r.rows).padStart(10)}\n`;
        }
        await fs.appendFile(logPath, text);
        return { rows, totalCalls };
    } catch {
        return { rows: [], totalCalls: 0 };
    }
}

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
    correctedQuery?: string;
    minNdoc?: number;
    correctedOrderBy?: string;
    ftsCorrectedMs?: number;
}

/**
 * High-performance fixed-bucket latency histogram.
 * Tracks 100% of all requests across arbitrary durations with 0.1ms granularity
 * in constant memory (< 200 KB per instance), completely eliminating memory bloat (#Turn19).
 */
export class LatencyHistogram {
    // Two-scale high-precision histogram:
    // Range 0..5.0 ms: 1000 buckets of 0.005 ms (5 microseconds)
    // Range 5.0..5000.0 ms: 49950 buckets of 0.1 ms (100 microseconds)
    private static readonly SUB_SPLIT = 5.0;
    private static readonly SUB_STEP = 0.005;
    private static readonly SUB_BUCKETS = 1000;
    private static readonly MAIN_STEP = 0.1;
    private static readonly TOTAL_BUCKETS = 50950;

    private readonly buckets = new Int32Array(50950);
    public count = 0;
    public sum = 0;
    public min = Infinity;
    public max = 0;
    public overflowCount = 0;

    record(ms: number): void {
        this.count++;
        this.sum += ms;
        if (ms < this.min) this.min = ms;
        if (ms > this.max) this.max = ms;

        if (ms < 0) {
            this.buckets[0]++;
        } else if (ms < LatencyHistogram.SUB_SPLIT) {
            const idx = Math.floor(ms / LatencyHistogram.SUB_STEP);
            this.buckets[Math.min(idx, LatencyHistogram.SUB_BUCKETS - 1)]++;
        } else if (ms < 5000.0) {
            const idx = LatencyHistogram.SUB_BUCKETS + Math.floor((ms - LatencyHistogram.SUB_SPLIT) / LatencyHistogram.MAIN_STEP);
            this.buckets[Math.min(idx, LatencyHistogram.TOTAL_BUCKETS - 1)]++;
        } else {
            this.overflowCount++;
        }
    }

    percentile(p: number): number {
        if (this.count === 0) return 0;
        const rank = Math.ceil((p / 100) * this.count);
        let accumulated = 0;
        for (let i = 0; i < LatencyHistogram.TOTAL_BUCKETS; i++) {
            accumulated += this.buckets[i];
            if (accumulated >= rank) {
                if (i < LatencyHistogram.SUB_BUCKETS) {
                    return parseFloat(((i + 0.5) * LatencyHistogram.SUB_STEP).toFixed(3));
                } else {
                    const offset = i - LatencyHistogram.SUB_BUCKETS;
                    return parseFloat((LatencyHistogram.SUB_SPLIT + (offset + 0.5) * LatencyHistogram.MAIN_STEP).toFixed(2));
                }
            }
        }
        return parseFloat(this.max.toFixed(3));
    }

    get mean(): number {
        return this.count > 0 ? parseFloat((this.sum / this.count).toFixed(3)) : 0;
    }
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

async function runWarmup(
    engine: TrigramSearchEngine,
    queries: BenchQuery[],
    concurrency: number,
    durationSec: number,
): Promise<void> {
    const endTime = performance.now() + durationSec * 1000;
    let idx = 0;
    const worker = async () => {
        while (performance.now() < endTime) {
            const item = queries[(idx++) % queries.length];
            await engine.search<Row>({ query: item.q, limit: 20, skipTotalCount: true }).catch(() => {});
        }
    };
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
}

export interface BenchPhaseResult {
    histogram: LatencyHistogram;
    pathHistograms: Map<string, LatencyHistogram>;
    categoryHistograms: Map<string, LatencyHistogram>;
    matrix: Record<string, Record<string, number>>;
    samples: Sample[];
    elapsed: number;
    cpuMsPerQuery: number;
    eventLoopDelay: { min: number; p50: number; p95: number; p99: number; max: number; mean: number };
    poolStats?: { avgTotal: number; avgIdle: number; avgWaiting: number; maxWaiting: number };
    dedupHits: number;
}

// Concurrent duration-based benchmark execution tracking histogram, CPU usage, event loop delay, and pool stats
async function runConcurrentBenchDuration(
    engine: TrigramSearchEngine,
    queries: BenchQuery[],
    concurrency: number,
    durationSeconds: number,
    adapter?: PgAdapter,
    skipTotalCount = true,
    language = 'en',
): Promise<BenchPhaseResult> {
    const eld = monitorEventLoopDelay({ resolution: 1 });
    eld.enable();
    engine.metrics.resetDedupHits();
    const cpuStart = process.cpuUsage();
    const t0 = performance.now();
    const endTime = t0 + durationSeconds * 1000;

    const poolSnapshots: { total: number; idle: number; waiting: number }[] = [];
    let poolTimer: NodeJS.Timeout | undefined;
    if (adapter) {
        poolTimer = setInterval(() => {
            const stats = adapter.getPoolStats();
            poolSnapshots.push({
                total: stats.total,
                idle: stats.idle,
                waiting: stats.waiting,
            });
        }, 200);
    }

    let queryIndex = 0;
    const histogram = new LatencyHistogram();
    const pathHistograms = new Map<string, LatencyHistogram>();
    const categoryHistograms = new Map<string, LatencyHistogram>();
    const matrix: Record<string, Record<string, number>> = {};
    const samples: Sample[] = [];

    const runWorker = async () => {
        while (performance.now() < endTime) {
            const idx = queryIndex++;
            const item = queries[idx % queries.length];
            const start = performance.now();
            const res = await engine.search<Row>({
                query: item.q,
                limit: 20,
                skipTotalCount,
                language,
            });
            const end = performance.now();
            const ms = end - start;
            const pathStr = String(res.metadata?.path ?? '?');

            histogram.record(ms);

            let pHist = pathHistograms.get(pathStr);
            if (!pHist) {
                pHist = new LatencyHistogram();
                pathHistograms.set(pathStr, pHist);
            }
            pHist.record(ms);

            let cHist = categoryHistograms.get(item.category);
            if (!cHist) {
                cHist = new LatencyHistogram();
                categoryHistograms.set(item.category, cHist);
            }
            cHist.record(ms);

            if (!matrix[item.category]) matrix[item.category] = {};
            matrix[item.category][pathStr] = (matrix[item.category][pathStr] || 0) + 1;

            if (samples.length < 500) {
                samples.push({
                    ms,
                    category: item.category,
                    path: pathStr,
                    roundTrips: res.metadata?.roundTrips as number | undefined,
                    timings: res.metadata?.timings as Record<string, number> | undefined,
                    q: item.q,
                    correctedQuery: res.metadata?.correctedQuery as string | undefined,
                    minNdoc: res.metadata?.minNdoc as number | undefined,
                    correctedOrderBy: res.metadata?.correctedOrderBy as string | undefined,
                    ftsCorrectedMs: (res.metadata?.timings as any)?.fts_corrected_ms,
                });
            }
        }
    };

    const workers = Array.from({ length: concurrency }, () => runWorker());
    await Promise.all(workers);

    if (poolTimer) clearInterval(poolTimer);
    const elapsed = performance.now() - t0;
    const cpuDiff = process.cpuUsage(cpuStart);
    eld.disable();

    const cpuTotalMs = (cpuDiff.user + cpuDiff.system) / 1000;
    const cpuMsPerQuery = histogram.count > 0 ? parseFloat((cpuTotalMs / histogram.count).toFixed(3)) : 0;

    const rawMin = eld.min / 1e6;
    const rawMean = eld.mean / 1e6;
    const isValidEld = Number.isFinite(rawMean) && rawMin < 100000;
    const eventLoopDelay = isValidEld ? {
        min: parseFloat(rawMin.toFixed(2)),
        p50: parseFloat((eld.percentile(50) / 1e6).toFixed(2)),
        p95: parseFloat((eld.percentile(95) / 1e6).toFixed(2)),
        p99: parseFloat((eld.percentile(99) / 1e6).toFixed(2)),
        max: parseFloat((eld.max / 1e6).toFixed(2)),
        mean: parseFloat(rawMean.toFixed(2)),
    } : {
        min: 0,
        p50: 0,
        p95: 0,
        p99: 0,
        max: 0,
        mean: 0,
    };

    let poolStats: { avgTotal: number; avgIdle: number; avgWaiting: number; maxWaiting: number; totalConnects?: number } | undefined;
    if (poolSnapshots.length > 0) {
        const avgTotal = poolSnapshots.reduce((a, b) => a + b.total, 0) / poolSnapshots.length;
        const avgIdle = poolSnapshots.reduce((a, b) => a + b.idle, 0) / poolSnapshots.length;
        const avgWaiting = poolSnapshots.reduce((a, b) => a + b.waiting, 0) / poolSnapshots.length;
        const maxWaiting = Math.max(...poolSnapshots.map(s => s.waiting));
        poolStats = {
            avgTotal: parseFloat(avgTotal.toFixed(1)),
            avgIdle: parseFloat(avgIdle.toFixed(1)),
            avgWaiting: parseFloat(avgWaiting.toFixed(1)),
            maxWaiting,
            totalConnects: adapter?.getPoolStats().totalConnects,
        };
    }

    const dedupHits = engine.metrics.getDedupHits();
    return { histogram, pathHistograms, categoryHistograms, matrix, samples, elapsed, cpuMsPerQuery, eventLoopDelay, poolStats, dedupHits };
}

interface DockerMetrics {
    avgCpu: number;
    peakCpu: number;
    memUsage: string;
}

function startDockerStatsMonitor(): () => DockerMetrics {
    const cpuSamples: number[] = [];
    let lastMem = 'N/A';
    let buffer = '';

    const child = spawn('docker', ['stats', 'pg-bench-db', '--format', '{{json .}}'], {
        stdio: ['ignore', 'pipe', 'ignore'],
    });

    child.stdout.on('data', (chunk: Buffer) => {
        buffer += chunk.toString('utf-8');
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            try {
                const parsed = JSON.parse(trimmed);
                if (parsed.CPUPerc) {
                    const cpuVal = parseFloat(String(parsed.CPUPerc).replace('%', ''));
                    if (!isNaN(cpuVal)) cpuSamples.push(cpuVal);
                }
                if (parsed.MemUsage) {
                    lastMem = String(parsed.MemUsage).trim();
                }
            } catch {}
        }
    });

    child.on('error', () => {
        // Ignore docker execution errors
    });

    return () => {
        try {
            child.kill();
        } catch {}
        const avgCpu = cpuSamples.length > 0 ? parseFloat((cpuSamples.reduce((a, b) => a + b, 0) / cpuSamples.length).toFixed(1)) : 0;
        const peakCpu = cpuSamples.length > 0 ? Math.max(...cpuSamples) : 0;
        return {
            avgCpu,
            peakCpu,
            memUsage: lastMem,
        };
    };
}

function reportBreakdown(
    histograms: Map<string, LatencyHistogram>,
    elapsedMs?: number,
): Record<string, { count: number; p50: number; p95: number; p99: number; rps: number }> {
    const result: Record<string, { count: number; p50: number; p95: number; p99: number; rps: number }> = {};
    for (const [k, hist] of histograms) {
        const p50 = hist.percentile(50);
        const p95 = hist.percentile(95);
        const p99 = hist.percentile(99);
        const rps = elapsedMs ? parseFloat((hist.count / (elapsedMs / 1000)).toFixed(1)) : 0;
        result[k] = { count: hist.count, p50, p95, p99, rps };
        console.log(
            pc.dim(
                `     ${k.padEnd(18)} count=${String(hist.count).padStart(7)}  p50=${p50.toFixed(1)}ms  p95=${p95.toFixed(1)}ms  p99=${p99.toFixed(1)}ms  rps=${rps.toFixed(1)}`,
            ),
        );
    }
    return result;
}

function reportCategoryByPathTable(matrix: Record<string, Record<string, number>>): Record<string, Record<string, number>> {
    const categories: Category[] = ['exact', 'substring', 'typo', 'miss'];
    const pathSet = new Set<string>();
    for (const cat of Object.keys(matrix)) {
        for (const p of Object.keys(matrix[cat])) pathSet.add(p);
    }
    const paths = Array.from(pathSet).sort();

    console.log(pc.yellow('\n     📊 Contingency Matrix: Category × Execution Path'));
    const header = '     Category'.padEnd(16) + paths.map(p => p.padStart(17)).join('') + 'Total'.padStart(10);
    console.log(pc.bold(header));
    console.log('     ' + '-'.repeat(header.length - 5));

    for (const cat of categories) {
        let rowTotal = 0;
        let line = `     ${cat.padEnd(11)}`;
        for (const p of paths) {
            const count = matrix[cat]?.[p] || 0;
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

function reportSlowestFtsCorrected(samples: Sample[], topN = 10): void {
    const dictSamples = samples.filter(s => s.path === 'dictionary_fuzzy' && s.ftsCorrectedMs !== undefined);
    const sorted = [...dictSamples].sort((a, b) => (b.ftsCorrectedMs || 0) - (a.ftsCorrectedMs || 0)).slice(0, topN);
    if (sorted.length === 0) return;

    console.log(pc.yellow(`\n     🔍 Top ${sorted.length} Slowest fts_corrected Queries (word, ndoc, orderBy, ms):`));
    console.log(pc.bold('     Query'.padEnd(20) + 'Corrected'.padEnd(20) + 'ndoc'.padStart(10) + 'orderBy'.padStart(12) + 'fts_corr (ms)'.padStart(16) + 'total (ms)'.padStart(14)));
    console.log('     ' + '-'.repeat(92));
    for (const s of sorted) {
        console.log(
            `     ${(s.q || '').padEnd(20)}${(s.correctedQuery || '').padEnd(20)}${String(s.minNdoc ?? 'N/A').padStart(10)}${(s.correctedOrderBy || 'N/A').padStart(12)}${(s.ftsCorrectedMs?.toFixed(1) || '0').padStart(16)}${s.ms.toFixed(1).padStart(14)}`
        );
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
    const activeCounts: number[] = [];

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
            const activeRow = res.rows.find((r: any) => r.state === 'active');
            const activeCount = activeRow ? Number(activeRow.count) : 0;
            activeCounts.push(activeCount);
            const summary = res.rows.map((r: any) => `${r.state}:${r.wait_event_type}/${r.wait_event}(${r.count})`).join(', ');
            await fs.appendFile(logPath, `[${timestamp}] [C=${concurrency}] ${summary}\n`);
        } catch {}
    }, 200);

    return async (): Promise<{ avgActiveBackends: number; maxActiveBackends: number }> => {
        stopped = true;
        clearInterval(interval);
        await monitorClient.end().catch(() => {});
        const avg = activeCounts.length > 0 ? activeCounts.reduce((a, b) => a + b, 0) / activeCounts.length : 0;
        const max = activeCounts.length > 0 ? Math.max(...activeCounts) : 0;
        return {
            avgActiveBackends: parseFloat(avg.toFixed(1)),
            maxActiveBackends: max,
        };
    };
}

async function runRealBench() {
    console.log(pc.bold(pc.cyan('\n📊 pg-smart-search Real-World Benchmark Suite (v3.0.0)')));
    console.log(pc.dim('   PostgreSQL 16 | 1,000,000 rows | Dictionary Trigram + FTS + Negative Cache\n'));

    const adapter = new PgAdapter({
        ...DB_CONFIG,
        max: 80,                     // Concurrency up to 64 + cancel pool (10) within PG max_connections=200
        connectionTimeoutMs: 30_000,
        statementTimeoutMs: 60_000,
    });

    try {
        // Verify database state
        const countRes = await adapter.query<any>('SELECT COUNT(*) as count FROM documents', []);
        const rowCount = Number(countRes[0]?.count || 0);
        if (rowCount === 0) {
            throw new Error('Database table "documents" is empty. Please run "npm run db:seed" first.');
        }
        console.log(pc.green(`✅ Verified database table "documents" contains ${rowCount.toLocaleString()} rows.`));

        // Generate query dictionary with categories (100 per category = 400 total)
        const queries = await buildQuerySet(adapter, 'documents', 'text', 100);
        console.log(pc.green(`✅ Generated dictionary of ${queries.length} realistic categorized search queries.`));

        const concurrencyLevels = process.env.BENCH_CONCURRENCY
            ? process.env.BENCH_CONCURRENCY.split(',').map(s => Number(s.trim()))
            : [1, 8, 32, 64];
        const coldOnly = process.env.BENCH_COLD_ONLY === 'true';
        const durationSec = Number(process.env.BENCH_DURATION) || 30;
        const warmupSec = Number(process.env.BENCH_WARMUP) || 5;

        console.log(pc.cyan(`   Mode: Duration-based (${warmupSec}s warmup + ${durationSec}s benchmark per concurrency level)`));

        const statLogPath = path.resolve(__dirname, '../../bench/raw/pg_stat_activity.log');
        await fs.writeFile(statLogPath, `=== pg_stat_activity Sampling (200ms) ===\nStarted: ${new Date().toISOString()}\n\n`);

        const pgStatLogPath = path.resolve(__dirname, '../../bench/raw/pg_stat_statements.log');
        await fs.writeFile(pgStatLogPath, `=== pg_stat_statements Log ===\nStarted: ${new Date().toISOString()}\n\n`);

        const reportData: any = {
            timestamp: new Date().toISOString(),
            datasetSize: rowCount,
            durationSec,
            warmupSec,
            concurrencyLevels,
            poolMax: 80,
            cold: {},
            hot: {},
            slowestFtsCorrected: [],
        };

        const allColdSamples: Sample[] = [];

        for (const concurrency of concurrencyLevels) {
            console.log(`\n${pc.bold(pc.white(`[${new Date().toISOString()}] 🧪 TESTING CONCURRENCY LEVEL: ${concurrency} parallel worker(s)`))}`);
            console.log(pc.cyan(`    Pool Max: 80 connections | Active Workers: ${concurrency}`));

            // Fresh cache provider for each concurrency level
            const cache = new MemoryCacheProvider({ maxEntries: 10000 });

            // Fresh engine with cache for Hot
            const hotEngine = new TrigramSearchEngine(adapter, {
                tableName: 'documents',
                searchColumns: ['text'],
                ftsColumn: 'search_vector',
                cacheProvider: cache,
                dictionary: {
                    table: 'documents_words',
                    deletesTable: 'documents_words_deletes',
                    lexemeTable: 'documents_lexemes',
                    minNdoc: 2,
                    threshold: 0.3,
                    frequentNdocThreshold: 3000,
                },
            });

            // Fresh engine without cache for Cold
            const coldEngine = new TrigramSearchEngine(adapter, {
                tableName: 'documents',
                searchColumns: ['text'],
                ftsColumn: 'search_vector',
                dictionary: {
                    table: 'documents_words',
                    deletesTable: 'documents_words_deletes',
                    lexemeTable: 'documents_lexemes',
                    minNdoc: 2,
                    threshold: 0.3,
                    frequentNdocThreshold: 3000,
                },
            });

            console.log(pc.yellow(`[${new Date().toISOString()}]   • Pre-warming connection pool (${concurrency} workers)...`));
            await adapter.warmup(concurrency, 'SELECT 1 FROM documents LIMIT 1');

            if (warmupSec > 0) {
                console.log(pc.yellow(`[${new Date().toISOString()}]   • Running ${warmupSec}s Warmup...`));
                await runWarmup(coldEngine, queries, concurrency, warmupSec);
            }

            // Reset pg_stat_statements strictly before the cold run
            await resetPgStatStatements(adapter);

            let profilerSession: inspector.Session | null = null;
            if (concurrency === 64) {
                console.log(pc.magenta(`[${new Date().toISOString()}]   • Starting V8 CPU profiler strictly for C=64 Cold run...`));
                profilerSession = new inspector.Session();
                profilerSession.connect();
                profilerSession.post('Profiler.enable');
                profilerSession.post('Profiler.start');
            }

            console.log(pc.yellow(`[${new Date().toISOString()}]   • Running ${durationSec}s Cold Strikes...`));
            const stopMonitor = await startStatActivityMonitor(concurrency, statLogPath);
            const stopDocker = startDockerStatsMonitor();
            const coldRes = await runConcurrentBenchDuration(coldEngine, queries, concurrency, durationSec, adapter, true);
            const dbActivity = await stopMonitor();
            const dockerMetrics = stopDocker();

            if (profilerSession) {
                await new Promise<void>((resolve) => {
                    profilerSession!.post('Profiler.stop', async (err, { profile }) => {
                        profilerSession!.disconnect();
                        const profPath = path.resolve(__dirname, '../../bench/raw/c64_cold_container.cpuprofile');
                        await fs.writeFile(profPath, JSON.stringify(profile));
                        console.log(pc.green(`    ✅ Saved V8 CPU profile strictly during C=64 Cold to ${profPath}`));
                        resolve();
                    });
                });
            }

            // Capture top-10 pg_stat_statements for this phase
            const topStatements = await logPgStatStatements(adapter, `Cold C=${concurrency}`, pgStatLogPath);

            allColdSamples.push(...coldRes.samples);

            const coldAvg = coldRes.histogram.mean;
            const coldP50 = coldRes.histogram.percentile(50);
            const coldP90 = coldRes.histogram.percentile(90);
            const coldP95 = coldRes.histogram.percentile(95);
            const coldP99 = coldRes.histogram.percentile(99);
            const coldThroughput = Math.round((coldRes.histogram.count / (coldRes.elapsed / 1000)));
            const sqlRatio = coldRes.histogram.count > 0 ? parseFloat((topStatements.totalCalls / coldRes.histogram.count).toFixed(2)) : 0;

            reportData.cold[concurrency] = {
                queriesExecuted: coldRes.histogram.count,
                avg: parseFloat(coldAvg.toFixed(2)),
                p50: parseFloat(coldP50.toFixed(2)),
                p90: parseFloat(coldP90.toFixed(2)),
                p95: parseFloat(coldP95.toFixed(2)),
                p99: parseFloat(coldP99.toFixed(2)),
                throughput: coldThroughput,
                cpuMsPerQuery: coldRes.cpuMsPerQuery,
                eventLoopDelay: coldRes.eventLoopDelay,
                poolStats: coldRes.poolStats,
                dbActivity,
                dedupHits: coldRes.dedupHits,
                totalSqlCalls: topStatements.totalCalls,
                sqlCallsPerSearch: sqlRatio,
                pgStatStatements: topStatements.rows,
            };

            console.log(pc.dim(`    Cold Avg: ${coldAvg.toFixed(2)}ms | p50: ${coldP50.toFixed(2)}ms | p95: ${coldP95.toFixed(2)}ms | p99: ${coldP99.toFixed(2)}ms | Throughput: ${coldThroughput} req/sec (${coldRes.histogram.count} queries)`));
            console.log(pc.cyan(`    Node CPU: ${coldRes.cpuMsPerQuery.toFixed(3)} ms/query | Total SQL: ${topStatements.totalCalls} (${sqlRatio} / search) | Dedup Hits: ${coldRes.dedupHits} | EventLoopDelay p50: ${coldRes.eventLoopDelay.p50}ms, p99: ${coldRes.eventLoopDelay.p99}ms, max: ${coldRes.eventLoopDelay.max}ms`));
            if (coldRes.poolStats) {
                console.log(pc.cyan(`    Pool: total=${coldRes.poolStats.avgTotal}, idle=${coldRes.poolStats.avgIdle}, waiting=${coldRes.poolStats.avgWaiting} (max=${coldRes.poolStats.maxWaiting}) | DB active backends: avg=${dbActivity.avgActiveBackends}, max=${dbActivity.maxActiveBackends}`));
            }
            console.log(pc.dim('    Breakdown by Category:'));
            const catStats = reportBreakdown(coldRes.categoryHistograms, coldRes.elapsed);
            console.log(pc.dim('    Breakdown by Execution Path:'));
            const pathStats = reportBreakdown(coldRes.pathHistograms, coldRes.elapsed);
            const matrix = reportCategoryByPathTable(coldRes.matrix);
            const stageStats = reportStageBreakdown(coldRes.samples);
            console.log(pc.cyan(`    Docker Container (during run): avgCPU=${dockerMetrics.avgCpu}%, peakCPU=${dockerMetrics.peakCpu}%, Mem=${dockerMetrics.memUsage}`));
            reportData.cold[concurrency].categories = catStats;
            reportData.cold[concurrency].paths = pathStats;
            reportData.cold[concurrency].matrix = matrix;
            reportData.cold[concurrency].stages = stageStats;
            reportData.cold[concurrency].docker = dockerMetrics;

            // Collect slowest fts_corrected strictly from C=1 Cold and generate EXPLAIN (ANALYZE, BUFFERS) (#Turn17, #Turn19)
            if (concurrency === 1) {
                const c1Dict = coldRes.samples.filter(s => s.path === 'dictionary_fuzzy' && s.ftsCorrectedMs !== undefined);
                c1Dict.sort((a, b) => (b.ftsCorrectedMs || 0) - (a.ftsCorrectedMs || 0));

                const uniqueC1Dict: typeof c1Dict = [];
                const seenQueries = new Set<string>();
                for (const s of c1Dict) {
                    const k = (s.correctedQuery || s.q || '').toLowerCase();
                    if (!seenQueries.has(k)) {
                        seenQueries.add(k);
                        uniqueC1Dict.push(s);
                    }
                    if (uniqueC1Dict.length >= 3) break;
                }

                reportData.slowestFtsCorrected = uniqueC1Dict.map(s => ({
                    query: s.q,
                    corrected: s.correctedQuery,
                    minNdoc: s.minNdoc,
                    orderBy: s.correctedOrderBy,
                    ftsCorrectedMs: s.ftsCorrectedMs,
                    totalMs: s.ms,
                }));

                let explainOut = `=== EXPLAIN (ANALYZE, BUFFERS) for Top-3 Slowest fts_corrected (C=1) ===\nDate: ${new Date().toISOString()}\n\n`;
                for (let i = 0; i < uniqueC1Dict.length; i++) {
                    const item = uniqueC1Dict[i];
                    explainOut += `------------------------------------------------------------\n`;
                    explainOut += `#${i + 1}: query="${item.q}", corrected="${item.correctedQuery}", ndoc=${item.minNdoc}, orderBy=${item.correctedOrderBy}, fts_ms=${item.ftsCorrectedMs}\n`;
                    try {
                        const orderExpr = item.correctedOrderBy === 'recency_pk'
                            ? 'documents.id DESC'
                            : (item.correctedOrderBy === 'recency' ? '(documents.id + 0) DESC' : 'ts_rank(search_vector, q) DESC');
                        const planRows = await adapter.query<{ 'QUERY PLAN': string }>(`
                            EXPLAIN (ANALYZE, BUFFERS)
                            WITH query AS (SELECT websearch_to_tsquery('english', $1) AS q)
                            SELECT id, text
                            FROM documents, query
                            WHERE search_vector @@ q
                            ORDER BY ${orderExpr}
                            LIMIT 20
                        `, [item.correctedQuery]);
                        explainOut += planRows.map(r => r['QUERY PLAN']).join('\n') + '\n\n';
                    } catch (e: any) {
                        explainOut += `Error: ${e.message}\n\n`;
                    }
                }
                const explainPath = path.resolve(__dirname, '../../bench/raw/explain_slowest_c1.log');
                await fs.writeFile(explainPath, explainOut);
                console.log(pc.green(`    ✅ Saved EXPLAIN plans for top-3 slowest C=1 queries to ${explainPath}`));
            }

            if (!coldOnly) {
                console.log(pc.yellow(`[${new Date().toISOString()}]   • Pausing 6s for cooldown...`));
                await new Promise(r => setTimeout(r, 6000));

                console.log(pc.yellow(`[${new Date().toISOString()}]   • Priming in-memory cache...`));
                for (const q of queries) {
                    await hotEngine.search<Row>({ query: q.q, limit: 20, skipTotalCount: true });
                }

                if (warmupSec > 0) {
                    console.log(pc.yellow(`[${new Date().toISOString()}]   • Running ${warmupSec}s Hot Warmup...`));
                    await runWarmup(hotEngine, queries, concurrency, warmupSec);
                }

                console.log(pc.yellow(`[${new Date().toISOString()}]   • Running ${durationSec}s Hot Strikes (100% Cache hits)...`));
                const hotRes = await runConcurrentBenchDuration(hotEngine, queries, concurrency, durationSec, adapter, true);

                const hotAvg = hotRes.histogram.mean;
                const hotP50 = hotRes.histogram.percentile(50);
                const hotP90 = hotRes.histogram.percentile(90);
                const hotP95 = hotRes.histogram.percentile(95);
                const hotP99 = hotRes.histogram.percentile(99);
                const hotThroughput = Math.round((hotRes.histogram.count / (hotRes.elapsed / 1000)));

                const hotPathStats = reportBreakdown(hotRes.pathHistograms, hotRes.elapsed);

                reportData.hot[concurrency] = {
                    queriesExecuted: hotRes.histogram.count,
                    avg: parseFloat(hotAvg.toFixed(3)),
                    p50: parseFloat(hotP50.toFixed(3)),
                    p90: parseFloat(hotP90.toFixed(3)),
                    p95: parseFloat(hotP95.toFixed(3)),
                    p99: parseFloat(hotP99.toFixed(3)),
                    throughput: hotThroughput,
                    cpuMsPerQuery: hotRes.cpuMsPerQuery,
                    paths: hotPathStats,
                };

                console.log(pc.dim(`    Hot Avg: ${hotAvg.toFixed(3)}ms | p50: ${hotP50.toFixed(3)}ms | p95: ${hotP95.toFixed(3)}ms | p99: ${hotP99.toFixed(3)}ms | Throughput: ${hotThroughput} req/sec (${hotRes.histogram.count} queries)`));
            }
        }

        // Top slowest fts_corrected printed from C=1
        if (reportData.slowestFtsCorrected.length > 0) {
            reportSlowestFtsCorrected(reportData.slowestFtsCorrected as Sample[], 10);
        }

        // --- PRINT FINAL REPORT ---
        console.log(`\n\n  ${pc.bold(pc.bgGreen(pc.black(' PERFORMANCE REPORT ')))} (Pool Max: 80)`);
        console.log(pc.dim('  ┌─────────────┬─────────────┬─────────────┬─────────────┬─────────────┬─────────────┬─────────────┐'));
        console.log(pc.dim('  │ Concurrency │ Avg Latency │ p50 Latency │ p95 Latency │ p99 Latency │ Throughput  │ Queries     │'));
        console.log(pc.dim('  ├─────────────┼─────────────┼─────────────┼─────────────┼─────────────┼─────────────┼─────────────┤'));

        console.log(`  │ ${pc.bold(pc.blue('COLD CORES'))}  │             │             │             │             │             │             │`);
        for (const conc of concurrencyLevels) {
            const data = reportData.cold[conc];
            if (!data) continue;
            const cStr = `${conc} worker(s)`.padEnd(11);
            const avg = `${data.avg.toFixed(1)} ms`.padStart(11);
            const p50 = `${data.p50.toFixed(1)} ms`.padStart(11);
            const p95 = `${data.p95.toFixed(1)} ms`.padStart(11);
            const p99 = `${data.p99.toFixed(1)} ms`.padStart(11);
            const tps = `${data.throughput.toLocaleString()} rps`.padStart(11);
            const qCount = `${data.queriesExecuted}`.padStart(11);
            console.log(pc.dim(`  │ ${pc.white(cStr)} │ ${pc.magenta(avg)} │ ${pc.magenta(p50)} │ ${pc.magenta(p95)} │ ${pc.magenta(p99)} │ ${pc.magenta(tps)} │ ${pc.white(qCount)} │`));
        }

        if (!coldOnly) {
            console.log(pc.dim('  ├─────────────┼─────────────┼─────────────┼─────────────┼─────────────┼─────────────┼─────────────┤'));
            console.log(`  │ ${pc.bold(pc.green('HOT CACHED'))}  │             │             │             │             │             │             │`);
            for (const conc of concurrencyLevels) {
                const data = reportData.hot[conc];
                if (!data) continue;
                const cStr = `${conc} worker(s)`.padEnd(11);
                const avg = `${data.avg.toFixed(3)} ms`.padStart(11);
                const p50 = `${data.p50.toFixed(3)} ms`.padStart(11);
                const p95 = `${data.p95.toFixed(3)} ms`.padStart(11);
                const p99 = `${data.p99.toFixed(3)} ms`.padStart(11);
                const tps = `${data.throughput.toLocaleString()} rps`.padStart(11);
                const qCount = `${data.queriesExecuted}`.padStart(11);
                console.log(pc.dim(`  │ ${pc.white(cStr)} │ ${pc.green(avg)} │ ${pc.green(p50)} │ ${pc.green(p95)} │ ${pc.green(p99)} │ ${pc.green(tps)} │ ${pc.white(qCount)} │`));
            }
        }
        console.log(pc.dim('  └─────────────┴─────────────┴─────────────┴─────────────┴─────────────┴─────────────┴─────────────┘'));

        // Save to results json (v3.0.0)
        const benchDir = path.resolve(__dirname, '../../bench');
        await fs.mkdir(benchDir, { recursive: true });
        const outFileName = process.env.BENCH_OUT_FILE || 'results-3.0.0.json';
        const filePath = path.resolve(benchDir, outFileName);
        await fs.mkdir(path.dirname(filePath), { recursive: true });
        await fs.writeFile(filePath, JSON.stringify(reportData, null, 2));
        console.log(pc.green(`\n✅ Saved benchmark report to: ${pc.bold(filePath)}`));
        if (outFileName !== 'results-3.0.0.json') {
            await fs.writeFile(path.join(benchDir, 'results-3.0.0.json'), JSON.stringify(reportData, null, 2));
        }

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

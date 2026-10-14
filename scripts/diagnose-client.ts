import { Pool } from 'pg';
import { performance, monitorEventLoopDelay } from 'perf_hooks';

const PG_HOST = process.env.PG_HOST || 'localhost';
const PG_PORT = Number(process.env.PG_PORT || (PG_HOST === 'localhost' ? 5433 : 5432));
const PG_USER = process.env.PG_USER || 'bench';
const PG_PASSWORD = process.env.PG_PASSWORD || 'bench';
const PG_DATABASE = process.env.PG_DATABASE || 'bench';

function getPercentile(arr: number[], p: number): number {
    if (arr.length === 0) return 0;
    const sorted = [...arr].sort((a, b) => a - b);
    const idx = (p / 100) * (sorted.length - 1);
    const low = Math.floor(idx);
    const high = Math.ceil(idx);
    const w = idx - low;
    return sorted[low] * (1 - w) + sorted[high] * w;
}

async function runSelect1Bench(concurrency: number, iterations: number) {
    const pool = new Pool({
        host: PG_HOST,
        port: PG_PORT,
        user: PG_USER,
        password: PG_PASSWORD,
        database: PG_DATABASE,
        max: 64,
        idleTimeoutMillis: 30000,
        connectionTimeoutMillis: 10000,
    });

    // Pre-warm pool connections before starting the measurement timer
    const warmupClients = await Promise.all(
        Array.from({ length: Math.min(concurrency, 64) }, () => pool.connect())
    );
    warmupClients.forEach(c => c.release());

    const eld = monitorEventLoopDelay({ resolution: 10 });
    eld.enable();

    const connectTimes: number[] = [];
    const queryTimes: number[] = [];
    const totalTimes: number[] = [];

    let completed = 0;
    let launched = 0;

    let maxWaiting = 0;
    let minIdle = 64;
    let maxTotal = 0;

    const tStart = performance.now();

    const worker = async () => {
        while (launched < iterations) {
            launched++;
            const t0 = performance.now();

            maxWaiting = Math.max(maxWaiting, pool.waitingCount);
            minIdle = Math.min(minIdle, pool.idleCount);
            maxTotal = Math.max(maxTotal, pool.totalCount);

            const client = await pool.connect();
            const tConn = performance.now();

            await client.query('SELECT 1');
            const tQuery = performance.now();

            client.release();

            connectTimes.push(tConn - t0);
            queryTimes.push(tQuery - tConn);
            totalTimes.push(tQuery - t0);

            completed++;
        }
    };

    const workers = Array.from({ length: Math.min(concurrency, iterations) }, () => worker());
    await Promise.all(workers);

    const tTotal = performance.now() - tStart;
    eld.disable();

    await pool.end();

    const rps = (completed / (tTotal / 1000)).toFixed(1);
    const eldMean = (eld.mean / 1e6).toFixed(3);
    const eldMax = (eld.max / 1e6).toFixed(3);
    const eldPercentile95 = (eld.percentile(95) / 1e6).toFixed(3);

    return {
        concurrency,
        iterations: completed,
        elapsedMs: tTotal.toFixed(1),
        rps,
        poolStats: {
            maxTotalCount: maxTotal,
            minIdleCount: minIdle,
            maxWaitingCount: maxWaiting,
        },
        eventLoopDelayMs: {
            resolution: 10,
            min: (eld.min / 1e6).toFixed(3),
            p50: (eld.percentile(50) / 1e6).toFixed(3),
            mean: eldMean,
            p95: eldPercentile95,
            p99: (eld.percentile(99) / 1e6).toFixed(3),
            max: eldMax,
        },
        totalLatencyMs: {
            p50: getPercentile(totalTimes, 50).toFixed(3),
            p90: getPercentile(totalTimes, 90).toFixed(3),
            p95: getPercentile(totalTimes, 95).toFixed(3),
            p99: getPercentile(totalTimes, 99).toFixed(3),
            avg: (totalTimes.reduce((a, b) => a + b, 0) / totalTimes.length).toFixed(3),
        },
        connectLatencyMs: {
            p50: getPercentile(connectTimes, 50).toFixed(3),
            p95: getPercentile(connectTimes, 95).toFixed(3),
            avg: (connectTimes.reduce((a, b) => a + b, 0) / connectTimes.length).toFixed(3),
        },
        queryLatencyMs: {
            p50: getPercentile(queryTimes, 50).toFixed(3),
            p95: getPercentile(queryTimes, 95).toFixed(3),
            avg: (queryTimes.reduce((a, b) => a + b, 0) / queryTimes.length).toFixed(3),
        },
    };
}

async function main() {
    console.log(`================================================================`);
    console.log(`🔌 SELECT 1 BENCHMARK & CLIENT BOTTLENECK DIAGNOSTICS`);
    console.log(`Target: ${PG_HOST}:${PG_PORT} (${PG_DATABASE})`);
    console.log(`================================================================`);

    // Warmup
    await runSelect1Bench(1, 50);

    console.log('\n--- Running Concurrency = 1 (1000 iterations) ---');
    const c1 = await runSelect1Bench(1, 1000);
    console.log(JSON.stringify(c1, null, 2));

    console.log('\n--- Running Concurrency = 64 (5000 iterations) ---');
    const c64 = await runSelect1Bench(64, 5000);
    console.log(JSON.stringify(c64, null, 2));
}

main().catch(console.error);

import { Worker, isMainThread, parentPort, workerData } from 'worker_threads';
import { Pool } from 'pg';
import { performance } from 'perf_hooks';

const PG_HOST = process.env.PG_HOST || 'localhost';
const PG_PORT = Number(process.env.PG_PORT || (PG_HOST === 'localhost' ? 5433 : 5432));
const PG_USER = process.env.PG_USER || 'bench';
const PG_PASSWORD = process.env.PG_PASSWORD || 'bench';
const PG_DATABASE = process.env.PG_DATABASE || 'bench';

if (!isMainThread) {
    // Worker Thread execution
    const { concurrency, iterations } = workerData;
    const pool = new Pool({
        host: PG_HOST,
        port: PG_PORT,
        user: PG_USER,
        password: PG_PASSWORD,
        database: PG_DATABASE,
        max: concurrency,
        idleTimeoutMillis: 30000,
        connectionTimeoutMillis: 10000,
    });

    (async () => {
        let completed = 0;
        let launched = 0;
        const tStart = performance.now();

        const worker = async () => {
            while (launched < iterations) {
                launched++;
                const client = await pool.connect();
                await client.query('SELECT 1');
                client.release();
                completed++;
            }
        };

        const workers = Array.from({ length: concurrency }, () => worker());
        await Promise.all(workers);
        const elapsedMs = performance.now() - tStart;
        await pool.end();

        parentPort?.postMessage({ completed, elapsedMs });
    })().catch(err => {
        console.error(err);
        process.exit(1);
    });
} else {
    // Main thread runner
    async function runCluster(numWorkers: number, concurrencyPerWorker: number, totalIterations: number) {
        const iterPerWorker = Math.floor(totalIterations / numWorkers);
        const tStart = performance.now();

        const promises = Array.from({ length: numWorkers }, (_, i) => {
            return new Promise<{ completed: number; elapsedMs: number }>((resolve, reject) => {
                const w = new Worker(__filename, {
                    workerData: {
                        concurrency: concurrencyPerWorker,
                        iterations: iterPerWorker,
                    },
                });
                w.on('message', resolve);
                w.on('error', reject);
            });
        });

        const results = await Promise.all(promises);
        const totalElapsedMs = performance.now() - tStart;
        const totalCompleted = results.reduce((sum, r) => sum + r.completed, 0);
        const totalRps = (totalCompleted / (totalElapsedMs / 1000)).toFixed(1);

        return {
            numWorkers,
            totalConcurrency: numWorkers * concurrencyPerWorker,
            totalCompleted,
            totalElapsedMs: totalElapsedMs.toFixed(1),
            totalRps,
        };
    }

    async function main() {
        console.log(`================================================================`);
        console.log(`⚡ MULTI-WORKER SELECT 1 SCALING (worker_threads)`);
        console.log(`Target: ${PG_HOST}:${PG_PORT} (${PG_DATABASE})`);
        console.log(`================================================================`);

        for (const w of [1, 2, 4, 8]) {
            const concPerWorker = Math.max(1, Math.floor(64 / w));
            const iters = 8000;
            const res = await runCluster(w, concPerWorker, iters);
            console.log(`Workers: ${res.numWorkers.toString().padStart(2)} | Concurrency: ${res.totalConcurrency.toString().padStart(2)} | Time: ${res.totalElapsedMs.padStart(7)} ms | RPS: ${res.totalRps.padStart(8)}`);
        }
    }

    main().catch(console.error);
}

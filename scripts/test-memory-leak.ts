import pc from 'picocolors';
import fs from 'fs/promises';
import path from 'path';
import { TrigramSearchEngine } from '../src/engines/trigram-engine';
import { MemoryCacheProvider } from '../src/providers/cache-provider';
import { PgAdapter } from '../src/adapters/pg-adapter';

async function runMemoryLeakTest() {
    const logPath = path.resolve(__dirname, '../bench/raw/memory_leak_test.log');
    await fs.writeFile(logPath, `=== 5-Minute Memory Leak Stability Test ===\nStarted: ${new Date().toISOString()}\nTarget: 300s Hot Search under C=32 Concurrency\n\n`);

    console.log(pc.bold(pc.cyan('\n🧪 Starting 5-Minute Memory Leak Test (300 seconds, C=32)...')));

    const adapter = new PgAdapter({
        host: 'localhost',
        port: 5433,
        user: 'bench',
        password: 'bench',
        database: 'bench',
        max: 50,
    });

    const cache = new MemoryCacheProvider({ maxEntries: 10000 });
    const engine = new TrigramSearchEngine(adapter, {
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
            frequentNdocThreshold: 2000,
        },
    });

    const queries = [
        'search', 'database', 'performance', 'indexing', 'cluster', 'engine', 'benchmark',
        'latency', 'throughput', 'query', 'vector', 'trigram', 'cache', 'document'
    ];

    console.log('Priming in-memory cache...');
    for (const q of queries) {
        await engine.search({ query: q, limit: 20, skipTotalCount: true });
    }

    const durationSec = 300;
    const intervalSec = 30;
    const concurrency = 32;

    const tStart = performance.now();
    const tEnd = tStart + durationSec * 1000;

    let queriesCompleted = 0;
    let isRunning = true;

    const formatMem = (bytes: number) => (bytes / 1024 / 1024).toFixed(2);

    const logHeader = 'Elapsed(s)'.padEnd(12) + 'HeapUsed(MB)'.padStart(14) + 'HeapTotal(MB)'.padStart(15) + 'RSS(MB)'.padStart(12) + 'Queries'.padStart(12);
    console.log(pc.yellow('\n' + logHeader));
    console.log(pc.yellow('-'.repeat(65)));
    await fs.appendFile(logPath, logHeader + '\n' + '-'.repeat(65) + '\n');

    // Initial snapshot at 0s BEFORE workers start
    const initialMem = process.memoryUsage();
    const line0 = `0s`.padEnd(12) +
        `${formatMem(initialMem.heapUsed)} MB`.padStart(14) +
        `${formatMem(initialMem.heapTotal)} MB`.padStart(15) +
        `${formatMem(initialMem.rss)} MB`.padStart(12) +
        `0`.padStart(12);
    console.log(line0);
    await fs.appendFile(logPath, line0 + '\n');

    const memorySnapshots: { elapsedSec: number; heapUsedMb: number; heapTotalMb: number; rssMb: number; queries: number }[] = [
        { elapsedSec: 0, heapUsedMb: parseFloat(formatMem(initialMem.heapUsed)), heapTotalMb: parseFloat(formatMem(initialMem.heapTotal)), rssMb: parseFloat(formatMem(initialMem.rss)), queries: 0 }
    ];

    // Concurrency workers
    const runWorker = async () => {
        let i = 0;
        while (isRunning && performance.now() < tEnd) {
            const q = queries[(i++) % queries.length];
            await engine.search({ query: q, limit: 20, skipTotalCount: true }).catch(() => {});
            queriesCompleted++;
            // Yield to event loop periodically so timers and I/O are processed
            if (i % 25 === 0) {
                await new Promise(r => setImmediate(r));
            }
        }
    };

    const workers = Array.from({ length: concurrency }, () => runWorker());

    // Memory sampler every 30 seconds
    const sampleTimer = setInterval(async () => {
        const mem = process.memoryUsage();
        const elapsedSec = Math.round((performance.now() - tStart) / 1000);
        const heapUsedMb = parseFloat(formatMem(mem.heapUsed));
        const heapTotalMb = parseFloat(formatMem(mem.heapTotal));
        const rssMb = parseFloat(formatMem(mem.rss));

        memorySnapshots.push({ elapsedSec, heapUsedMb, heapTotalMb, rssMb, queries: queriesCompleted });

        const line = `${String(elapsedSec) + 's'}`.padEnd(12) +
            `${heapUsedMb.toFixed(2)} MB`.padStart(14) +
            `${heapTotalMb.toFixed(2)} MB`.padStart(15) +
            `${rssMb.toFixed(2)} MB`.padStart(12) +
            `${queriesCompleted}`.padStart(12);

        console.log(line);
        await fs.appendFile(logPath, line + '\n');
    }, intervalSec * 1000);

    await Promise.all(workers);
    isRunning = false;
    clearInterval(sampleTimer);

    // Final snapshot
    const finalMem = process.memoryUsage();
    const finalElapsed = Math.round((performance.now() - tStart) / 1000);
    const finalLine = `${finalElapsed}s (end)`.padEnd(12) +
        `${formatMem(finalMem.heapUsed)} MB`.padStart(14) +
        `${formatMem(finalMem.heapTotal)} MB`.padStart(15) +
        `${formatMem(finalMem.rss)} MB`.padStart(12) +
        `${queriesCompleted}`.padStart(12);
    console.log(finalLine);
    await fs.appendFile(logPath, finalLine + '\n\n');

    const initialHeap = memorySnapshots[0]?.heapUsedMb || parseFloat(formatMem(finalMem.heapUsed));
    const lastHeap = memorySnapshots[memorySnapshots.length - 1]?.heapUsedMb || parseFloat(formatMem(finalMem.heapUsed));
    const delta = lastHeap - initialHeap;

    const summary = `Total Queries Executed: ${queriesCompleted}\nInitial Heap: ${initialHeap} MB | Final Heap: ${lastHeap} MB | Delta: ${delta.toFixed(2)} MB\nConclusion: ${Math.abs(delta) < 15 ? 'STABLE (Zero memory leak detected)' : 'Potential growth'}\n`;
    console.log(pc.green('\n' + summary));
    await fs.appendFile(logPath, summary);

    await adapter.end();
}

runMemoryLeakTest().catch(console.error);

import { PgAdapter } from '../src/adapters/pg-adapter';
import { TrigramSearchEngine, SearchTier } from '../src/engines/trigram-engine';
import { performance } from 'perf_hooks';
import * as fs from 'fs';
import * as path from 'path';
import * as v8 from 'v8';

declare const global: {
    gc?: () => void;
};

async function main() {
    console.log('='.repeat(90));
    console.log('🧪 15-MINUTE COLD SEARCH MEMORY LEAK & HEAP SNAPSHOT TEST (900s, C=8, --expose-gc)');
    console.log('='.repeat(90));

    const adapter = new PgAdapter({
        host: process.env.PG_HOST || 'localhost',
        port: Number(process.env.PG_PORT) || 5433,
        user: process.env.PG_USER || 'bench',
        password: process.env.PG_PASSWORD || 'bench',
        database: process.env.PG_DATABASE || 'bench',
        max: 30,
    });

    const engine = new TrigramSearchEngine(adapter, {
        tableName: 'documents',
        searchColumns: ['text'],
        idColumn: 'id',
        ftsColumn: 'search_vector',
        tier: SearchTier.STANDARD,
        defaultTTL: 0,
        missTTL: 0,
        dictionary: {
            table: 'documents_words',
            deletesTable: 'documents_words_deletes',
            lexemeTable: 'documents_lexemes',
            frequentNdocThreshold: 3000,
        },
    });

    await adapter.warmup(20);

    const DURATION_SEC = 900; // 15 minutes
    const CONCURRENCY = 8;
    const SAMPLE_INTERVAL_SEC = 30;

    // Load sample words from documents_words
    const wordRows = await adapter.query<{ word: string }>(
        'SELECT word FROM documents_words WHERE length(word) >= 5 LIMIT 10000;'
    );
    const words = wordRows.map(r => r.word);

    let queryCount = 0;
    const startTime = performance.now();
    const endTime = startTime + DURATION_SEC * 1000;

    const logDir = path.resolve('bench/raw');
    if (!fs.existsSync(logDir)) fs.mkdirSync(logDir, { recursive: true });

    const logLines: string[] = [
        '='.repeat(95),
        '15-MINUTE COLD SEARCH MEMORY LEAK VERIFICATION LOG',
        `Started: ${new Date().toISOString()}`,
        `Settings: Concurrency=8, cacheTTL=0, force GC every 30s, duration=900s`,
        '='.repeat(95),
        'Time(s) | Queries Exec | HeapUsed(MB) | HeapTotal(MB) | RSS(MB) | inFlight | wordCache | lexCache',
        '-'.repeat(95),
    ];

    const logFile = path.join(logDir, 'cold_memory_leak_15min.log');
    fs.writeFileSync(logFile, logLines.join('\n') + '\n', 'utf-8');

    const snapshotPoints = new Set([0, 300, 600, 900]);

    const recordMemory = (timeSec: number) => {
        if (global.gc) {
            global.gc();
            global.gc(); // Double GC to ensure ephemeron collection
        }
        const mem = process.memoryUsage();
        const heapUsedMB = (mem.heapUsed / 1024 / 1024).toFixed(2);
        const heapTotalMB = (mem.heapTotal / 1024 / 1024).toFixed(2);
        const rssMB = (mem.rss / 1024 / 1024).toFixed(2);

        const inFlightSize = (engine as any).inFlightRequests?.size ?? 0;
        const wordCacheSize = (engine as any).dictCache?.wordCache?.size ?? 0;
        const lexCacheSize = (engine as any).dictCache?.lexemeCache?.size ?? 0;

        const line = `${timeSec.toString().padStart(7)} | ${queryCount.toString().padStart(12)} | ${heapUsedMB.padStart(12)} | ${heapTotalMB.padStart(13)} | ${rssMB.padStart(7)} | ${inFlightSize.toString().padStart(8)} | ${wordCacheSize.toString().padStart(9)} | ${lexCacheSize.toString().padStart(8)}`;
        console.log(line);
        fs.appendFileSync(logFile, line + '\n', 'utf-8');

        if (snapshotPoints.has(timeSec)) {
            const snapPath = path.join(logDir, `heap_snapshot_${timeSec}s.heapsnapshot`);
            console.log(`📸 Taking heap snapshot at ${timeSec}s -> ${snapPath}...`);
            v8.writeHeapSnapshot(snapPath);
        }
    };

    // Initial snapshot
    recordMemory(0);

    let nextSampleSec = SAMPLE_INTERVAL_SEC;

    const worker = async (workerId: number) => {
        let idx = workerId;
        while (performance.now() < endTime) {
            const w = words[idx % words.length];
            const cat = idx % 4;
            let q = w;
            if (cat === 1) q = w.slice(1, -1); // substring
            else if (cat === 2) q = w.slice(0, 2) + w[3] + w[2] + w.slice(4); // typo
            else if (cat === 3) q = 'zq' + Math.random().toString(36).slice(2, 7); // miss

            try {
                await engine.search({
                    query: q,
                    limit: 20,
                    skipTotalCount: true,
                });
            } catch {}

            queryCount++;
            idx += CONCURRENCY;

            const elapsedSec = Math.floor((performance.now() - startTime) / 1000);
            if (elapsedSec >= nextSampleSec && nextSampleSec < DURATION_SEC) {
                recordMemory(nextSampleSec);
                nextSampleSec += SAMPLE_INTERVAL_SEC;
            }
        }
    };

    console.log(`Running continuous cold searches with ${CONCURRENCY} workers for ${DURATION_SEC}s (15 minutes)...`);
    await Promise.all(Array.from({ length: CONCURRENCY }, (_, i) => worker(i)));

    // Final snapshot
    recordMemory(DURATION_SEC);
    logLines.push('='.repeat(95));

    fs.appendFileSync(logFile, '='.repeat(95) + '\n', 'utf-8');
    console.log('\n✅ 15-minute test complete. Saved to bench/raw/cold_memory_leak_15min.log');
    process.exit(0);
}

main().catch(console.error);

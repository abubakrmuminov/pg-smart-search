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

interface Row { id: number; text: string; source: string; }

// Statistical helper to calculate exact percentiles with linear interpolation
function getPercentile(sortedArray: number[], percentile: number): number {
    if (sortedArray.length === 0) return 0;
    const index = (percentile / 100) * (sortedArray.length - 1);
    const lower = Math.floor(index);
    const upper = Math.ceil(index);
    const weight = index - lower;
    return sortedArray[lower] * (1 - weight) + sortedArray[upper] * weight;
}

// Generate 500+ unique queries from the database corpus
async function generateUniqueQueries(adapter: PgAdapter, tableName: string, column: string, count: number): Promise<string[]> {
    const quotedTable = SqlSanitizer.quoteIdentifier(tableName);
    const quotedCol = SqlSanitizer.quoteIdentifier(column);
    
    console.log(pc.dim(`   Extracting words from table ${tableName} to build query dictionary...`));
    const rows = await adapter.query<any>(`SELECT ${quotedCol} as text FROM ${quotedTable} WHERE ${quotedCol} IS NOT NULL LIMIT 1500`, []);
    
    const queries = new Set<string>();
    
    // Target keywords from generator
    const targetKeywords = ['Great', 'AI', 'Impacts', 'PostgreSQL', 'Search', 'Future', 'Tech'];
    for (const kw of targetKeywords) {
        queries.add(kw);
    }
    
    for (const row of rows) {
        if (!row.text) continue;
        // Clean words
        const words = row.text.split(/\s+/)
            .map((w: string) => w.replace(/[^\wа-яА-ЯёЁ]/g, ''))
            .filter((w: string) => w.length >= 3);
            
        if (words.length === 0) continue;
        
        // Single word
        queries.add(words[Math.floor(Math.random() * words.length)]);
        
        // Two words
        if (words.length >= 2) {
            const idx = Math.floor(Math.random() * (words.length - 1));
            queries.add(`${words[idx]} ${words[idx+1]}`);
        }
        
        // Three words
        if (words.length >= 3) {
            const idx = Math.floor(Math.random() * (words.length - 2));
            queries.add(`${words[idx]} ${words[idx+1]} ${words[idx+2]}`);
        }
        
        if (queries.size >= count) break;
    }
    
    // If not enough unique queries, pad with combinations of target keywords
    while (queries.size < count) {
        const w1 = targetKeywords[Math.floor(Math.random() * targetKeywords.length)];
        const w2 = targetKeywords[Math.floor(Math.random() * targetKeywords.length)];
        queries.add(`${w1} ${w2}`);
    }
    
    return Array.from(queries).slice(0, count);
}

// Concurrent execution pool
async function runConcurrentBench(
    engine: TrigramSearchEngine,
    queries: string[],
    concurrency: number,
    iterations: number,
    skipTotalCount = true
): Promise<{ latencies: number[]; elapsed: number }> {
    const latencies: number[] = [];
    const t0 = performance.now();
    
    let launched = 0;
    
    const runWorker = async () => {
        while (launched < iterations) {
            const index = launched++;
            const query = queries[index % queries.length];
            const start = performance.now();
            await engine.search<Row>({ query, limit: 20, skipTotalCount });
            const end = performance.now();
            latencies.push(end - start);
        }
    };
    
    const workers: Promise<void>[] = [];
    const numWorkers = Math.min(concurrency, iterations);
    for (let w = 0; w < numWorkers; w++) {
        workers.push(runWorker());
    }
    
    await Promise.all(workers);
    const elapsed = performance.now() - t0;
    return { latencies, elapsed };
}

async function runRealBench() {
    console.log(pc.bold(pc.cyan('\n📊 pg-smart-search Real-World Benchmark Suite')));
    console.log(pc.dim('   PostgreSQL 16 | 1,000,000 rows | GIN + GiST indexes\n'));

    const adapter = new PgAdapter({
        max: 70,                 // Stay within postgres max_connections=100 (70 + cancel pool + reserve)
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
        
        // Generate query dictionary
        const queries = await generateUniqueQueries(adapter, 'hadiths', 'text', 550);
        console.log(pc.green(`✅ Generated dictionary of ${queries.length} unique search queries.`));
        
        const concurrencyLevels = [1, 8, 32, 64];
        const iterations = 500; // Required: minimum 500 measurements per point
        
        const reportData: any = {
            timestamp: new Date().toISOString(),
            datasetSize: rowCount,
            iterations,
            concurrencyLevels,
            cold: {},
            hot: {}
        };
        
        for (const concurrency of concurrencyLevels) {
            console.log(`\n${pc.bold(pc.white(`🧪 TESTING CONCURRENCY LEVEL: ${concurrency} parallel worker(s)`))}`);
            
            // fresh cache provider for each concurrency level
            const cache = new MemoryCacheProvider({ maxEntries: 10000 });
            
            // fresh engine with cache for Hot
            const hotEngine = new TrigramSearchEngine(adapter, {
                tableName: 'hadiths',
                searchColumns: ['text'],
                ftsColumn: 'search_vector',
                cacheProvider: cache
            });
            
            // fresh engine without cache for Cold
            const coldEngine = new TrigramSearchEngine(adapter, {
                tableName: 'hadiths',
                searchColumns: ['text'],
                ftsColumn: 'search_vector',
            });
            
            // Invalidate Postgres shared_buffers advisory hints (does not close pool connections)
            console.log(pc.yellow(`  • Flushing PostgreSQL plan cache and stats...`));
            // Run DISCARD PLANS on several connections to clear prepared statement caches
            // (DISCARD ALL resets only the session it runs on; we run it serially on N connections)
            const discardPromises: Promise<void>[] = [];
            for (let d = 0; d < Math.min(concurrency, 10); d++) {
                discardPromises.push(adapter.execute('DISCARD PLANS', []));
            }
            await Promise.all(discardPromises);
            // Small pause to let the pool stabilize before firing all concurrent workers
            await new Promise(r => setTimeout(r, 200));
            
            console.log(pc.yellow(`  • Running ${iterations} Cold Strikes...`));
            const coldRes = await runConcurrentBench(coldEngine, queries, concurrency, iterations, true);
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
                throughput: coldThroughput
            };
            
            console.log(pc.dim(`    Cold Avg: ${coldAvg.toFixed(2)}ms | p50: ${coldP50.toFixed(2)}ms | p95: ${coldP95.toFixed(2)}ms | p99: ${coldP99.toFixed(2)}ms | Throughput: ${coldThroughput} req/sec`));
            
            console.log(pc.yellow(`  • Priming in-memory cache...`));
            for (const q of queries) {
                await hotEngine.search<Row>({ query: q, limit: 20, skipTotalCount: true });
            }
            
            console.log(pc.yellow(`  • Running ${iterations} Hot Strikes (100% Cache hits)...`));
            const hotRes = await runConcurrentBench(hotEngine, queries, concurrency, iterations, true);
            const hotLatencies = hotRes.latencies.sort((a, b) => a - b);
            
            const hotAvg = hotLatencies.reduce((a, b) => a + b, 0) / hotLatencies.length;
            const hotP50 = getPercentile(hotLatencies, 50);
            const hotP90 = getPercentile(hotLatencies, 90);
            const hotP95 = getPercentile(hotLatencies, 95);
            const hotP99 = getPercentile(hotLatencies, 99);
            const hotThroughput = Math.round((hotLatencies.length / (hotRes.elapsed / 1000)));
            
            reportData.hot[concurrency] = {
                avg: parseFloat(hotAvg.toFixed(3)),
                p50: parseFloat(hotP50.toFixed(3)),
                p90: parseFloat(hotP90.toFixed(3)),
                p95: parseFloat(hotP95.toFixed(3)),
                p99: parseFloat(hotP99.toFixed(3)),
                throughput: hotThroughput
            };
            
            console.log(pc.dim(`    Hot Avg: ${hotAvg.toFixed(3)}ms | p50: ${hotP50.toFixed(3)}ms | p95: ${hotP95.toFixed(3)}ms | p99: ${hotP99.toFixed(3)}ms | Throughput: ${hotThroughput} req/sec`));
        }
        
        // --- PRINT FINAL REPORT ---
        console.log(`\n\n  ${pc.bold(pc.bgGreen(pc.black(' PERFORMANCE REPORT ')))}`);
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
        
        // Save to baseline json
        const benchDir = path.resolve(__dirname, '../../bench');
        await fs.mkdir(benchDir, { recursive: true });
        const filePath = path.join(benchDir, 'baseline-1.4.1.json');
        await fs.writeFile(filePath, JSON.stringify(reportData, null, 2));
        console.log(pc.green(`\n✅ Saved baseline report to: ${pc.bold(filePath)}`));
        
    } catch (err: any) {
        console.error(pc.red('\n❌ Benchmark failed:'), err.message);
        process.exit(1);
    } finally {
        await adapter.end();
    }
}

runRealBench().catch((err) => {
    console.error(pc.red('\n❌ Critical Error:'), err.message);
    process.exit(1);
});

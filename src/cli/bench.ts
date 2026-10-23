#!/usr/bin/env node
import pc from 'picocolors';
import path from 'path';
import fs from 'fs/promises';
import { TrigramSearchEngine } from '../engines/trigram-engine';
import { DatabaseAdapter } from '../adapters/base-adapter';
import { MemoryCacheProvider } from '../providers/cache-provider';
import { PgAdapter } from '../adapters/pg-adapter';
import { SqlSanitizer } from '../core/sql-sanitizer';

// Statistical helper to calculate exact percentiles with linear interpolation
function getPercentile(sortedArray: number[], percentile: number): number {
    if (sortedArray.length === 0) return 0;
    const index = (percentile / 100) * (sortedArray.length - 1);
    const lower = Math.floor(index);
    const upper = Math.ceil(index);
    const weight = index - lower;
    return sortedArray[lower] * (1 - weight) + sortedArray[upper] * weight;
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
            await engine.search({ query, limit: 20, skipTotalCount });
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

async function runProfessionalBench() {
    console.log(pc.bold(pc.cyan('\n📊 pg-smart-search Real-World CLI Benchmark (v2)\n')));
    
    // Attempt to load search-config.js from the current directory
    let config: any = null;
    const configPath = path.resolve(process.cwd(), 'search-config.js');
    
    try {
        await fs.access(configPath);
        config = require(configPath);
        console.log(pc.green(`✅ Loaded configuration from search-config.js for table: "${config.tableName}"`));
    } catch (err) {
        console.log(pc.yellow(`⚠️  No search-config.js found in the current directory. Falling back to default bench table: "documents"`));
        config = {
            tableName: 'documents',
            searchColumns: ['text'],
            ftsColumn: 'search_vector'
        };
    }

    const adapter = new PgAdapter({
        max: 40,
        statementTimeoutMs: 10000,
        connectionTimeoutMs: 5000
    });

    try {
        // Test database connection
        const countRes = await adapter.query<any>(`SELECT COUNT(*) as count FROM ${SqlSanitizer.quoteIdentifier(config.tableName)}`, []);
        const rowCount = Number(countRes[0]?.count || 0);
        console.log(pc.green(`✅ Connected to database. Target table "${config.tableName}" contains ${rowCount.toLocaleString()} rows.`));
        
        if (rowCount === 0) {
            console.log(pc.red(`❌ Target table "${config.tableName}" is empty. Run seed/migration scripts first.`));
            await adapter.end();
            process.exit(1);
        }

        // Generate query dictionary from the table
        console.log(pc.dim('   Extracting search terms from target table...'));
        const searchCol = config.searchColumns[0];
        const rows = await adapter.query<any>(`
            SELECT ${SqlSanitizer.quoteIdentifier(searchCol)} as text 
            FROM ${SqlSanitizer.quoteIdentifier(config.tableName)} 
            WHERE ${SqlSanitizer.quoteIdentifier(searchCol)} IS NOT NULL 
            LIMIT 500
        `, []);
        
        const queries: string[] = [];
        for (const row of rows) {
            if (!row.text) continue;
            const words = row.text.split(/\s+/).map((w: string) => w.replace(/[^\wа-яА-ЯёЁ]/g, '')).filter((w: string) => w.length >= 3);
            if (words.length > 0) {
                queries.push(words[Math.floor(Math.random() * words.length)]);
            }
            if (queries.length >= 100) break;
        }

        // Fallbacks if table was small or empty of text
        if (queries.length < 5) {
            queries.push('AI', 'PostgreSQL', 'Search', 'Future', 'Tech');
        }

        console.log(pc.green(`✅ Generated dictionary of ${queries.length} search queries.`));
        
        const cache = new MemoryCacheProvider({ maxEntries: 1000 });
        
        const coldEngine = new TrigramSearchEngine(adapter, config);
        const hotEngine = new TrigramSearchEngine(adapter, {
            ...config,
            cacheProvider: cache
        });

        const concurrency = 8;
        const iterations = 100;
        
        console.log(pc.yellow(`\nPhase 1: Measuring Pure Cold Strike (No Cache, Concurrency ${concurrency})...`));
        await adapter.execute('DISCARD ALL;', []);
        const coldRes = await runConcurrentBench(coldEngine, queries, concurrency, iterations);
        
        console.log(pc.yellow(`Phase 2: Measuring Elite Throughput (Cached, Concurrency ${concurrency})...`));
        for (const q of queries) {
            await hotEngine.search({ query: q, limit: 20, skipTotalCount: true });
        }
        const hotRes = await runConcurrentBench(hotEngine, queries, concurrency, iterations);
        
        const coldLatencies = coldRes.latencies.sort((a, b) => a - b);
        const hotLatencies = hotRes.latencies.sort((a, b) => a - b);

        const coldAvg = coldLatencies.reduce((a, b) => a + b, 0) / coldLatencies.length;
        const coldP50 = getPercentile(coldLatencies, 50);
        const coldP95 = getPercentile(coldLatencies, 95);
        const coldP99 = getPercentile(coldLatencies, 99);
        const coldThroughput = Math.round((coldLatencies.length / (coldRes.elapsed / 1000)));

        const hotAvg = hotLatencies.reduce((a, b) => a + b, 0) / hotLatencies.length;
        const hotP50 = getPercentile(hotLatencies, 50);
        const hotP95 = getPercentile(hotLatencies, 95);
        const hotP99 = getPercentile(hotLatencies, 99);
        const hotThroughput = Math.round((hotLatencies.length / (hotRes.elapsed / 1000)));

        console.log(pc.green('\n✅ Performance Report:'));
        console.log(pc.dim('---------------------------------------------------------'));
        console.log(`${pc.magenta('Elite Tier (Cached):')}       ${pc.bold(hotAvg.toFixed(3) + 'ms')} ${pc.dim(`(p50: ${hotP50.toFixed(3)}ms, p95: ${hotP95.toFixed(3)}ms)`)}`);
        console.log(`${pc.cyan('Cold Strike (Parallel):')}    ${pc.bold(coldAvg.toFixed(1) + 'ms')} ${pc.dim(`(p50: ${coldP50.toFixed(1)}ms, p95: ${coldP95.toFixed(1)}ms)`)}`);
        console.log(pc.dim('---------------------------------------------------------'));
        console.log(`${pc.white('Max Throughput (Hot):')}      ${pc.bold(hotThroughput + ' req/sec')}`);
        console.log(`${pc.white('Throughput (Cold):')}          ${pc.bold(coldThroughput + ' req/sec')}`);
        console.log(`${pc.blue('Cache Hits (Total):')}         ${pc.bold(hotEngine.metrics.getSummary().cacheHits)}`);
        console.log(pc.dim('---------------------------------------------------------'));
        
        console.log(pc.white('\n💡 Elite Analysis:'));
        console.log(pc.dim('- Cold Strike latency represents raw DB + Parallel Orchestration overhead.'));
        console.log(pc.dim('- Discarded prepared plans between phases to measure true database performance.'));

    } catch (err: any) {
        console.log(pc.red(`\n❌ Database connection failed: ${err.message}`));
        console.log(pc.yellow('Make sure PostgreSQL is running and environment variables (PG_HOST, PG_DATABASE, etc.) are correctly set.'));
        process.exit(1);
    } finally {
        await adapter.end();
    }
}

runProfessionalBench().catch(console.error);

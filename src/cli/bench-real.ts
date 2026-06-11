#!/usr/bin/env ts-node
/**
 * Real-World Benchmark: pg-smart-search vs actual PostgreSQL with 1M rows.
 * Run via: npm run bench:real
 */
import pc from 'picocolors';
import { TrigramSearchEngine } from '../engines/trigram-engine';
import { MemoryCacheProvider } from '../providers/cache-provider';
import { PgAdapter } from '../adapters/pg-adapter';

interface Row { id: number; text: string; source: string; }

async function sleep(ms: number) {
    return new Promise(r => setTimeout(r, ms));
}

async function runRealBench() {
    console.log(pc.bold(pc.cyan('\n📊 pg-smart-search Real-World Benchmark')));
    console.log(pc.dim('   PostgreSQL 16 | 1,000,000 rows | GIN + GiST indexes\n'));

    const adapter = new PgAdapter();
    const cache = new MemoryCacheProvider();

    // Engine 1: Cold (No Cache)
    const coldEngine = new TrigramSearchEngine(adapter, {
        tableName: 'hadiths',
        searchColumns: ['text'],
        ftsColumn: 'search_vector',
    });

    // Engine 2: Hot (With Cache)
    const hotEngine = new TrigramSearchEngine(adapter, {
        tableName: 'hadiths',
        searchColumns: ['text'],
        ftsColumn: 'search_vector',
        cacheProvider: cache,
    });

    // Specific multi-word queries that return realistic result sets
    const queries = [
        'Great AI Impacts',
        'Breaking Tech Transforms',
        'Recent Space Triggers',
        'Major Health Challenges',
        'Shocking World Redefines'
    ];

    // --- Phase 1: Cold strikes ---
    console.log(`\n${pc.bold(pc.white('🧪 PHASE 1:'))} ${pc.yellow('Cold Strikes (Index-only Search)')}`);
    console.log(pc.dim('   Simulating new user searches without previous cache\n'));
    
    const coldTimes: number[] = [];

    for (let i = 0; i < 20; i++) {
        const query = queries[i % queries.length];
        const t0 = performance.now();
        const result = await coldEngine.search<Row>({ query, limit: 20, skipTotalCount: true });
        const elapsed = performance.now() - t0;
        coldTimes.push(elapsed);
        
        const status = elapsed < 500 ? pc.green('⚡ PASS') : pc.red('🐢 SLOW');
        console.log(`  ${status}  ${pc.white(query.padEnd(25))} ${pc.dim('→')} ${pc.cyan(result.data.length.toString().padStart(2))} rows ${pc.dim('|')} ${pc.bold(elapsed.toFixed(1).padStart(5) + 'ms')}`);
    }

    const coldAvg = (coldTimes.reduce((a, b) => a + b, 0) / coldTimes.length).toFixed(2);
    const coldP95 = coldTimes.sort((a, b) => a - b)[Math.floor(coldTimes.length * 0.95)].toFixed(2);
    const coldRps = Math.round(1000 / Number(coldAvg));

    // --- Phase 2: Warm cache ---
    console.log(`\n${pc.bold(pc.white('🔥 PHASE 2:'))} ${pc.yellow('Priming Cache Engines')}`);
    for (const q of queries) {
        process.stdout.write(pc.dim('  • '));
        await hotEngine.search<Row>({ query: q, limit: 20, skipTotalCount: true });
        console.log(`${pc.dim('Cached:')} ${pc.italic(q)}`);
    }

    // --- Phase 3: Hot (Cached) ---
    console.log(`\n${pc.bold(pc.white('⚡ PHASE 3:'))} ${pc.yellow('Hot Strikes (In-Memory Cache)')}`);
    console.log(pc.dim('   Firing 1,000 concurrent-style requests...\n'));
    
    const hotTimes: number[] = [];
    const startTime = performance.now();

    for (let i = 0; i < 1000; i++) {
        const query = queries[i % queries.length];
        const t0 = performance.now();
        await hotEngine.search<Row>({ query, limit: 20, skipTotalCount: true });
        hotTimes.push(performance.now() - t0);
        
        if (i % 100 === 0) {
            process.stdout.write(pc.green('█'));
        }
    }
    console.log(pc.green(' Done! ') + pc.dim(`(${Math.round(performance.now() - startTime)}ms)`));

    const hotAvg = (hotTimes.reduce((a, b) => a + b, 0) / hotTimes.length).toFixed(3);
    const hotRps = Math.round(1000 / Number(hotAvg));

    // --- Print report ---
    console.log(`\n\n  ${pc.bold(pc.bgGreen(pc.black(' PERFORMANCE REPORT ')))}`);
    console.log(pc.dim('  ┌──────────────────────────────────────────────────────────┐'));
    
    const printRow = (label: string, value: string, color = pc.white) => {
        const line = `  │ ${pc.dim(label.padEnd(25))} ${pc.bold(color(value.padStart(28)))} │`;
        console.log(line);
    };

    printRow('Database Engine', 'PostgreSQL 16.x', pc.blue);
    printRow('Dataset Magnitude', '1,000,000 Rows', pc.blue);
    printRow('Search Strategies', 'GIN FTS + GiST Trigram', pc.blue);
    console.log(pc.dim('  ├──────────────────────────────────────────────────────────┤'));
    printRow('Cold Latency (AVG)', coldAvg + ' ms', pc.magenta);
    printRow('Cold Latency (P95)', coldP95 + ' ms', pc.magenta);
    printRow('Cold Throughput', coldRps.toLocaleString() + ' req/sec', pc.magenta);
    console.log(pc.dim('  ├──────────────────────────────────────────────────────────┤'));
    const metrics = hotEngine.metrics.getSummary();
    const hitRatio = ((metrics.cacheHits / (metrics.cacheHits + metrics.cacheMisses)) * 100).toFixed(1);

    printRow('Cached Latency (AVG)', hotAvg + ' ms', pc.green);
    printRow('Cached Throughput', hotRps.toLocaleString() + ' req/sec', pc.green);
    printRow('Cache Hit Ratio', `${hitRatio}%`, pc.green);
    console.log(pc.dim('  └──────────────────────────────────────────────────────────┘'));

    console.log(pc.white('\n💡 Analysis:'));
    console.log(pc.dim(`  - Cold search over 1M rows with index: ${coldAvg}ms`));
    console.log(pc.dim(`  - Cache reduces latency by ${Math.round((1 - Number(hotAvg) / Number(coldAvg)) * 100)}%`));
    console.log(pc.dim(`  - GIN index enables sub-${Math.ceil(Number(coldAvg))}ms full-text search`));

    await adapter.end();
}

runRealBench().catch((err) => {
    console.error(pc.red('\n❌ Benchmark failed:'), err.message);
    process.exit(1);
});

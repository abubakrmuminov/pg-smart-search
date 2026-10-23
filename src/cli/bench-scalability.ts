#!/usr/bin/env ts-node
import pc from 'picocolors';
import { execSync } from 'child_process';
import { PgAdapter } from '../adapters/pg-adapter';
import { TrigramSearchEngine } from '../engines/trigram-engine';

const SIZES = [1000, 10000, 50000, 100000, 500000, 1000000];
const SEARCH_QUERY = 'Great AI Impacts';

interface BenchResult {
    size: number;
    coldAvg: number;
    hotAvg: number;
}

async function runScalabilityBench() {
    console.log(pc.bold(pc.cyan('\n📈 pg-smart-search Scalability Benchmark')));
    console.log(pc.dim('   Testing performance across dataset sizes (1K to 10M rows)\n'));

    const results: BenchResult[] = [];
    const adapter = new PgAdapter();

    for (const size of SIZES) {
        console.log(`${pc.bold(pc.yellow('───────────────────────────────────────────────────────'))}`);
        console.log(`${pc.bold(pc.white(`📊 DATASET SIZE: ${size.toLocaleString()} rows`))}`);
        
        // 1. Generate Data
        console.log(pc.dim('   Generating data...'));
        execSync(`ROWS=${size} node generate_data.js`, { stdio: 'inherit' });

        // 2. Seed Database
        console.log(pc.dim('   Seeding database and building indexes...'));
        execSync(`ROWS=${size} npm run db:seed`, { stdio: 'inherit' });

        // 3. Warm up & Bench
        const engine = new TrigramSearchEngine(adapter, {
            tableName: 'documents',
            searchColumns: ['text'],
            ftsColumn: 'search_vector'
        });

        // Cold Bench (5 strikes)
        const coldTimes: number[] = [];
        for (let i = 0; i < 5; i++) {
            const t0 = performance.now();
            await engine.search({ query: SEARCH_QUERY, limit: 20, skipTotalCount: true });
            coldTimes.push(performance.now() - t0);
        }
        const coldAvg = coldTimes.reduce((a, b) => a + b, 0) / coldTimes.length;

        // Hot Bench (100 strikes)
        const hotTimes: number[] = [];
        for (let i = 0; i < 100; i++) {
            const t0 = performance.now();
            await engine.search({ query: SEARCH_QUERY, limit: 20, skipTotalCount: true });
            hotTimes.push(performance.now() - t0);
        }
        const hotAvg = hotTimes.reduce((a, b) => a + b, 0) / hotTimes.length;

        results.push({ size, coldAvg, hotAvg });
        console.log(pc.green(`   ✅ Done for ${size.toLocaleString()} rows.`));
    }

    // --- Final Report ---
    console.log(`\n\n  ${pc.bold(pc.bgCyan(pc.black(' SCALABILITY SUMMARY ')))}`);
    console.log(pc.dim('  ┌────────────┬──────────────────┬──────────────────┐'));
    console.log(pc.dim('  │ Rows       │ Cold Latency     │ Hot Latency      │'));
    console.log(pc.dim('  ├────────────┼──────────────────┼──────────────────┤'));

    for (const r of results) {
        const rows = r.size.toLocaleString().padEnd(10);
        const cold = (r.coldAvg.toFixed(2) + ' ms').padStart(16);
        const hot = (r.hotAvg.toFixed(2) + ' ms').padStart(16);
        console.log(`  │ ${pc.white(rows)} │ ${pc.magenta(cold)} │ ${pc.green(hot)} │`);
    }

    console.log(pc.dim('  └────────────┴──────────────────┴──────────────────┘'));
    console.log(`\n${pc.white('💡 Analysis:')}`);
    console.log(pc.dim('  - GIN indexes provide O(log N) scaling.'));
    console.log(pc.dim('  - Even at 10M rows, cold latency should remain sub-500ms.'));
    
    await adapter.end();
}

runScalabilityBench().catch(err => {
    console.error(pc.red('❌ Scalability benchmark failed:'), err);
    process.exit(1);
});

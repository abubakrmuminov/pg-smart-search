import { execSync } from 'child_process';
import fs from 'fs/promises';
import path from 'path';

interface BenchResult {
    target: 'Local' | 'Bridge';
    mode: 'Simple' | 'Prepared';
    workload: string;
    concurrency: number;
    threads: number;
    tps: number;
    latencyAvgMs: number;
    rawOutput: string;
}

function parsePgbench(output: string): { tps: number; latencyAvgMs: number } {
    const tpsMatch = output.match(/tps = ([0-9.]+)/);
    const latMatch = output.match(/latency average = ([0-9.]+) ms/);
    return {
        tps: tpsMatch ? parseFloat(tpsMatch[1]) : 0,
        latencyAvgMs: latMatch ? parseFloat(latMatch[1]) : 0,
    };
}

async function run() {
    const logPath = path.resolve(__dirname, '../bench/raw/network_pgbench.log');
    let logContent = `=== Comparative Network pgbench Suite: Side-by-Side Local vs Bridge ===\nDate: ${new Date().toISOString()}\n\n`;

    const results: BenchResult[] = [];

    // Copy test sql files into pg-bench-db
    const select1Path = path.resolve(__dirname, 'select1.sql').replace(/\\/g, '/');
    const ftsSqlLocalPath = path.resolve(__dirname, 'fts_single.sql').replace(/\\/g, '/');
    execSync(`docker cp "${select1Path}" pg-bench-db:/tmp/select1.sql`);
    execSync(`docker cp "${ftsSqlLocalPath}" pg-bench-db:/tmp/fts_single.sql`);

    const runPgbench = (
        target: 'Local' | 'Bridge',
        workload: string,
        sqlFile: string,
        mode: 'Simple' | 'Prepared',
        c: number,
        j: number,
        durationSec: number = 6
    ): BenchResult => {
        const prepFlag = mode === 'Prepared' ? '-M prepared' : '';
        let cmd = '';
        const ftsSqlPath = path.resolve(__dirname, 'fts_single.sql').replace(/\\/g, '/');
        if (target === 'Local') {
            cmd = `docker exec -i pg-bench-db sh -c "PGPASSWORD=bench pgbench -U bench -n -c ${c} -j ${j} -T ${durationSec} ${prepFlag} -f ${sqlFile} bench"`;
        } else {
            cmd = `docker run --rm --network pg-smart-search_default -v "${ftsSqlPath}:/tmp/fts_single.sql" postgres:16-alpine sh -c "echo 'SELECT 1;' > /tmp/select1.sql && PGPASSWORD=bench pgbench -h pg-bench-db -U bench -n -c ${c} -j ${j} -T ${durationSec} ${prepFlag} -f ${sqlFile} bench"`;
        }

        console.log(`>>> Running [${target}] ${workload} (${mode}, C=${c}, j=${j}, T=${durationSec}s)...`);
        let raw = '';
        try {
            raw = execSync(cmd, { encoding: 'utf-8', timeout: 60000 });
        } catch (err: any) {
            raw = err.stdout ? String(err.stdout) : String(err.message);
        }

        const parsed = parsePgbench(raw);
        console.log(`    TPS: ${parsed.tps.toFixed(1)} | Avg Latency: ${parsed.latencyAvgMs.toFixed(3)} ms`);

        const res: BenchResult = {
            target,
            mode,
            workload,
            concurrency: c,
            threads: j,
            tps: parsed.tps,
            latencyAvgMs: parsed.latencyAvgMs,
            rawOutput: raw,
        };
        results.push(res);

        logContent += `================================================================\n`;
        logContent += `>>> ${target} ${workload} (${mode}, C=${c}, j=${j})\n`;
        logContent += `Command: ${cmd}\n`;
        logContent += `================================================================\n`;
        logContent += raw + `\n\n`;

        return res;
    };

    // 1. SELECT 1 Simple
    for (const c of [1, 8, 64]) {
        const j = c === 64 ? 12 : c;
        runPgbench('Local', 'SELECT 1', '/tmp/select1.sql', 'Simple', c, j);
        runPgbench('Bridge', 'SELECT 1', '/tmp/select1.sql', 'Simple', c, j);
    }

    // 2. SELECT 1 Prepared
    for (const c of [1, 8, 64]) {
        const j = c === 64 ? 12 : c;
        runPgbench('Local', 'SELECT 1', '/tmp/select1.sql', 'Prepared', c, j);
        runPgbench('Bridge', 'SELECT 1', '/tmp/select1.sql', 'Prepared', c, j);
    }

    // 3. Single FTS Query (Recency)
    for (const c of [1, 8, 64]) {
        const j = c === 64 ? 12 : c;
        runPgbench('Local', 'FTS Recency', '/tmp/fts_single.sql', 'Simple', c, j, 8);
        runPgbench('Bridge', 'FTS Recency', '/tmp/fts_single.sql', 'Simple', c, j, 8);
    }

    // Comparison summary table
    let table = `\n=== Summary Table: Local vs Bridge ===\n`;
    table += 'Workload'.padEnd(16) + 'Mode'.padEnd(10) + 'C'.padStart(4) + 'Local TPS'.padStart(12) + 'Bridge TPS'.padStart(12) + 'Ratio(B/L)'.padStart(12) + 'Local Lat(ms)'.padStart(15) + 'Bridge Lat(ms)'.padStart(15) + '\n';
    table += '-'.repeat(96) + '\n';

    const grouped = new Map<string, { local?: BenchResult; bridge?: BenchResult }>();
    for (const r of results) {
        const key = `${r.workload}|${r.mode}|${r.concurrency}`;
        if (!grouped.has(key)) grouped.set(key, {});
        if (r.target === 'Local') grouped.get(key)!.local = r;
        else grouped.get(key)!.bridge = r;
    }

    for (const [key, pair] of grouped) {
        const [workload, mode, c] = key.split('|');
        const lTps = pair.local ? pair.local.tps.toFixed(1) : 'N/A';
        const bTps = pair.bridge ? pair.bridge.tps.toFixed(1) : 'N/A';
        const ratio = pair.local && pair.bridge && pair.local.tps > 0 ? (pair.bridge.tps / pair.local.tps).toFixed(2) : 'N/A';
        const lLat = pair.local ? pair.local.latencyAvgMs.toFixed(3) : 'N/A';
        const bLat = pair.bridge ? pair.bridge.latencyAvgMs.toFixed(3) : 'N/A';

        table += `${workload.padEnd(16)}${mode.padEnd(10)}${c.padStart(4)}${lTps.padStart(12)}${bTps.padStart(12)}${ratio.padStart(12)}${lLat.padStart(15)}${bLat.padStart(15)}\n`;
    }

    logContent += table;
    console.log(table);
    await fs.writeFile(logPath, logContent);
    console.log(`Saved results to ${logPath}`);
}

run().catch(console.error);

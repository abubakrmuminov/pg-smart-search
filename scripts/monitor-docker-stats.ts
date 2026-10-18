import { execSync } from 'child_process';
import fs from 'fs/promises';
import path from 'path';

async function monitor() {
    const logPath = path.resolve(__dirname, '../bench/raw/docker_stats_bench_real.log');
    await fs.writeFile(logPath, `=== Host Docker Stats Monitor (1s interval) ===\nStarted: ${new Date().toISOString()}\nFormat: Timestamp\tContainer\tCPU\tMemUsage\tMemPerc\tPIDs\n\n`);

    console.log(`Monitoring docker stats to ${logPath}...`);

    let running = true;
    process.on('SIGINT', () => { running = false; });
    process.on('SIGTERM', () => { running = false; });

    while (running) {
        try {
            const out = execSync('docker stats --no-stream --format "{{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}\t{{.MemPerc}}\t{{.PIDs}}"', { encoding: 'utf-8', timeout: 3000 });
            const ts = new Date().toISOString();
            const relevantLines = out
                .trim()
                .split('\n')
                .filter(l => l.includes('pg-bench-db') || l.includes('pg-bench-runner') || l.includes('bench'))
                .map(l => `[${ts}]\t${l}`);
            if (relevantLines.length > 0) {
                await fs.appendFile(logPath, relevantLines.join('\n') + '\n');
            }
        } catch {}
        await new Promise(r => setTimeout(r, 1000));
    }
}

monitor().catch(console.error);

const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const logFile = path.resolve(__dirname, '../bench/raw/pgbench_matrix.log');
fs.writeFileSync(logFile, '=== pgbench Suite Benchmark: Server Ceiling & Real FTS ===\nDate: ' + new Date().toISOString() + '\n\n');

function appendLog(str) {
    fs.appendFileSync(logFile, str + '\n');
    process.stdout.write(str + '\n');
}

function captureStats() {
    const stats = [];
    const interval = setInterval(() => {
        try {
            const out = execSync('docker stats pg-bench-db --no-stream --format "{{.CPUPerc}} | {{.MemUsage}}"', { encoding: 'utf-8', timeout: 2000 });
            stats.push(out.trim());
        } catch {}
    }, 500);
    return () => {
        clearInterval(interval);
        return stats;
    };
}

async function runCommand(cmd) {
    appendLog(`>>> ${cmd}`);
    const stopStats = captureStats();
    let output = '';
    try {
        output = execSync(cmd, { encoding: 'utf-8', timeout: 60000 });
    } catch (e) {
        output = e.stdout || e.message;
    }
    const stats = stopStats();
    appendLog(output.trim());
    appendLog(`[Docker Stats during run (CPU | Mem)]: ${stats.slice(-6).join(' || ')}\n`);
}

async function main() {
    // 1. Prepare select1.sql inside container
    execSync('docker exec pg-bench-db sh -c "echo \'SELECT 1;\' > /tmp/select1.sql"');

    // 2. Prepare 10 real FTS query files inside container
    const words = [
        'court',
        'police',
        'government',
        'minister',
        'hospital',
        'council',
        'election',
        'australia',
        'water',
        'security'
    ];

    let ftsArgs = '';
    for (let i = 0; i < words.length; i++) {
        const w = words[i];
        const q = `SELECT id, text, ts_rank(search_vector, websearch_to_tsquery('english', '${w}'), 32) as relevance FROM documents WHERE search_vector @@ websearch_to_tsquery('english', '${w}') ORDER BY relevance DESC LIMIT 20;`;
        execSync(`docker exec pg-bench-db sh -c "echo \\"${q}\\" > /tmp/fts_${i}.sql"`);
        ftsArgs += ` -f /tmp/fts_${i}.sql`;
    }

    appendLog('================================================================');
    appendLog('PHASE 1: SELECT 1 — Simple Query Mode');
    appendLog('================================================================');
    for (const c of [1, 4, 12, 64]) {
        const j = Math.min(c, 12);
        appendLog(`--- Concurrency: ${c}, Threads: ${j}, Mode: simple ---`);
        await runCommand(`docker exec pg-bench-db pgbench -U bench -n -c ${c} -j ${j} -T 5 -f /tmp/select1.sql bench`);
    }

    appendLog('================================================================');
    appendLog('PHASE 2: SELECT 1 — Prepared Query Mode (-M prepared)');
    appendLog('================================================================');
    for (const c of [1, 4, 12, 64]) {
        const j = Math.min(c, 12);
        appendLog(`--- Concurrency: ${c}, Threads: ${j}, Mode: prepared ---`);
        await runCommand(`docker exec pg-bench-db pgbench -U bench -n -c ${c} -j ${j} -T 5 -M prepared -f /tmp/select1.sql bench`);
    }

    appendLog('================================================================');
    appendLog('PHASE 3: REAL FTS WORKLOAD (1M rows documents, GIN search_vector)');
    appendLog('================================================================');
    for (const c of [1, 8, 32, 64]) {
        const j = Math.min(c, 12);
        appendLog(`--- Concurrency: ${c}, Threads: ${j}, Real FTS ---`);
        await runCommand(`docker exec pg-bench-db pgbench -U bench -n -c ${c} -j ${j} -T 8 ${ftsArgs} bench`);
    }

    appendLog('================================================================');
    appendLog('pgbench Suite Complete');
    appendLog('================================================================');
}

main().catch(console.error);

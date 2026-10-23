const { execSync, spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const logFile = path.resolve(__dirname, '../bench/raw/network_pgbench.log');
fs.writeFileSync(logFile, '=== Comparative Network pgbench Suite: Cross-Container vs Local ===\nDate: ' + new Date().toISOString() + '\n\n');

function appendLog(str) {
    fs.appendFileSync(logFile, str + '\n');
    process.stdout.write(str + '\n');
}

async function runWithHostStats(label, cmd) {
    appendLog(`\n================================================================`);
    appendLog(`>>> ${label}`);
    appendLog(`Command: ${cmd}`);
    appendLog(`================================================================`);

    const stats = [];
    const statProc = spawn('docker', ['stats', 'pg-bench-db', '--format', '{{.Name}} | {{.CPUPerc}} | {{.MemUsage}} | {{.PIDs}}']);
    statProc.stdout.on('data', d => {
        const lines = d.toString().split('\n').filter(Boolean);
        for (const l of lines) {
            stats.push(`[${new Date().toISOString()}] ${l.trim()}`);
        }
    });

    let output = '';
    try {
        output = execSync(cmd, { encoding: 'utf-8', timeout: 60000 });
    } catch (e) {
        output = e.stdout || e.message;
    } finally {
        statProc.kill();
    }

    appendLog(output.trim());
    appendLog('\n--- Live Docker Stats from Host during run ---');
    appendLog(stats.slice(-8).join('\n'));
    appendLog('----------------------------------------------\n');
}

async function main() {
    // 1. Prepare 10 FTS queries script file on host to mount or inject into container
    const words = [
        'court', 'police', 'government', 'minister', 'hospital',
        'council', 'election', 'australia', 'water', 'security'
    ];
    let ftsSql = '';
    for (const w of words) {
        ftsSql += `SELECT id, text, ts_rank(search_vector, websearch_to_tsquery('english', '${w}'), 32) as relevance FROM documents WHERE search_vector @@ websearch_to_tsquery('english', '${w}') ORDER BY relevance DESC LIMIT 20;\n`;
    }
    const hostFtsFile = path.resolve(__dirname, 'fts_net.sql');
    fs.writeFileSync(hostFtsFile, ftsSql);

    // Copy to pg-bench-db as well
    execSync(`docker cp "${hostFtsFile}" pg-bench-db:/tmp/fts_net.sql`);

    const network = 'pg-smart-search_default';

    // Matrix: C in [1, 8, 64]
    appendLog('\n################################################################');
    appendLog('PART 1: SELECT 1 — Cross-Container (docker network)');
    appendLog('################################################################');

    for (const c of [1, 8, 64]) {
        const j = Math.min(c, 12);
        // Simple mode
        await runWithHostStats(
            `Cross-Container SELECT 1 (Simple Mode, C=${c}, j=${j})`,
            `docker run --rm --network ${network} postgres:16-alpine sh -c "echo 'SELECT 1;' > /tmp/select1.sql && PGPASSWORD=bench pgbench -h pg-bench-db -U bench -n -c ${c} -j ${j} -T 6 -f /tmp/select1.sql bench"`
        );
        // Prepared mode
        await runWithHostStats(
            `Cross-Container SELECT 1 (Prepared Mode, C=${c}, j=${j})`,
            `docker run --rm --network ${network} postgres:16-alpine sh -c "echo 'SELECT 1;' > /tmp/select1.sql && PGPASSWORD=bench pgbench -h pg-bench-db -U bench -n -c ${c} -j ${j} -T 6 -M prepared -f /tmp/select1.sql bench"`
        );
    }

    appendLog('\n################################################################');
    appendLog('PART 2: Real FTS — Cross-Container (docker network)');
    appendLog('################################################################');

    for (const c of [1, 8, 64]) {
        const j = Math.min(c, 12);
        await runWithHostStats(
            `Cross-Container Real FTS (C=${c}, j=${j})`,
            `docker run --rm --network ${network} -v "${hostFtsFile}:/tmp/fts_net.sql" postgres:16-alpine sh -c "PGPASSWORD=bench pgbench -h pg-bench-db -U bench -n -c ${c} -j ${j} -T 8 -f /tmp/fts_net.sql bench"`
        );
    }

    appendLog('\n================================================================');
    appendLog('Network Comparative Suite Complete');
    appendLog('================================================================');
}

main().catch(console.error);

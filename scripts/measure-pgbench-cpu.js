const { spawn, execSync } = require('child_process');
const fs = require('fs');

async function testWithStats(name, cmd) {
    console.log(`Testing: ${name}`);
    const samples = [];
    const statProc = spawn('docker', ['stats', 'pg-bench-db', '--format', '{{.CPUPerc}} | {{.MemUsage}}']);
    statProc.stdout.on('data', d => {
        const lines = d.toString().split('\n').filter(Boolean);
        for (const l of lines) {
            samples.push(l.trim());
            console.log(`   [stat] ${l.trim()}`);
        }
    });

    try {
        const out = execSync(cmd, { encoding: 'utf-8', timeout: 30000 });
        console.log(out.split('\n').filter(l => l.includes('tps =')).join('\n'));
    } catch (e) {
        console.error(e.message);
    } finally {
        statProc.kill();
    }
    fs.appendFileSync('bench/raw/pgbench_matrix.log', `\n[Live Stats for ${name}]:\n` + samples.join('\n') + '\n');
}

async function run() {
    await testWithStats(
        'SELECT 1 (C=64, -M prepared)',
        'docker exec pg-bench-db pgbench -U bench -n -c 64 -j 12 -T 6 -M prepared -f /tmp/select1.sql bench'
    );
    await testWithStats(
        'Real FTS (C=32, 10 scripts)',
        'docker exec pg-bench-db pgbench -U bench -n -c 32 -j 12 -T 8 -f /tmp/fts_0.sql -f /tmp/fts_1.sql -f /tmp/fts_2.sql -f /tmp/fts_3.sql -f /tmp/fts_4.sql -f /tmp/fts_5.sql -f /tmp/fts_6.sql -f /tmp/fts_7.sql -f /tmp/fts_8.sql -f /tmp/fts_9.sql bench'
    );
}

run();

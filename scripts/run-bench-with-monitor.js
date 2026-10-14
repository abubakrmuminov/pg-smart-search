const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const rawDir = path.resolve(__dirname, '../bench/raw');
if (!fs.existsSync(rawDir)) fs.mkdirSync(rawDir, { recursive: true });

const statsLog = path.join(rawDir, 'docker_stats_bench_real.log');
const benchLog = path.join(rawDir, 'bench_real_docker.log');

fs.writeFileSync(statsLog, `=== Docker Stats Log ===\nStarted: ${new Date().toISOString()}\n\n`);
fs.writeFileSync(benchLog, `=== bench:real Execution Log ===\nStarted: ${new Date().toISOString()}\n\n`);

console.log('Starting live Docker stats monitor...');
const statProc = spawn('docker', ['stats', 'pg-bench-db', '--format', '{{.Name}} | {{.CPUPerc}} | {{.MemUsage}} | {{.PIDs}}']);

statProc.stdout.on('data', data => {
    const timestamp = new Date().toISOString();
    const lines = data.toString().split('\n').filter(Boolean);
    for (const l of lines) {
        fs.appendFileSync(statsLog, `[${timestamp}] ${l.trim()}\n`);
    }
});

console.log('Running docker compose bench:real...');
const benchProc = spawn('docker', [
    'compose',
    '-f',
    'docker-compose.bench.yml',
    'run',
    '--rm',
    'bench',
    'npm',
    'run',
    'bench:real'
], { shell: true });

benchProc.stdout.on('data', d => {
    process.stdout.write(d);
    fs.appendFileSync(benchLog, d);
});

benchProc.stderr.on('data', d => {
    process.stderr.write(d);
    fs.appendFileSync(benchLog, d);
});

benchProc.on('close', code => {
    console.log(`\nBench completed with exit code ${code}. Stopping monitor.`);
    statProc.kill();
    fs.appendFileSync(statsLog, `\nFinished: ${new Date().toISOString()} (Exit Code: ${code})\n`);
    fs.appendFileSync(benchLog, `\nFinished: ${new Date().toISOString()} (Exit Code: ${code})\n`);
    process.exit(code);
});

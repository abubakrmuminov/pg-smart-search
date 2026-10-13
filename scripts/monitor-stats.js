const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const logFile = path.resolve(__dirname, '../bench/raw/docker_stats_bench_real.log');
fs.writeFileSync(logFile, '=== Docker Stats Live Capture: pg-bench-db ===\nDate: ' + new Date().toISOString() + '\n\n');

const interval = setInterval(() => {
    try {
        const out = execSync('docker stats --no-stream', { encoding: 'utf-8', timeout: 3000 });
        const time = new Date().toISOString();
        fs.appendFileSync(logFile, `[${time}]\n${out.trim()}\n\n`);
    } catch (e) {
        // ignore errors if container is stopping or busy
    }
}, 1000);

process.on('SIGINT', () => { clearInterval(interval); process.exit(0); });
process.on('SIGTERM', () => { clearInterval(interval); process.exit(0); });

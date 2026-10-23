import { Pool } from 'pg';
import { execSync, spawn } from 'child_process';
import * as fs from 'fs';

async function main() {
    const pool = new Pool({
        host: process.env.PG_HOST || 'localhost',
        port: Number(process.env.PG_PORT) || 5433,
        user: process.env.PG_USER || 'bench',
        password: process.env.PG_PASSWORD || 'bench',
        database: process.env.PG_DATABASE || 'bench',
    });

    const logLines: string[] = [];
    logLines.push('=== FTS Scaling and Wait Event Diagnostic ===');

    // Step 1: Check GIN metapage info
    await pool.query('CREATE EXTENSION IF NOT EXISTS pageinspect;');
    const metaRes = await pool.query<{
        n_pending_pages: string;
        n_pending_tuples: string;
        n_total_pages: string;
        n_entries: string;
    }>("SELECT n_pending_pages, n_pending_tuples, n_total_pages, n_entries FROM gin_metapage_info(get_raw_page('idx_documents_fts', 0));");
    logLines.push('\n[GIN Metapage Info (idx_documents_fts)]');
    logLines.push(JSON.stringify(metaRes.rows[0], null, 2));

    // Helper to run pgbench asynchronously inside docker
    const runPgbenchAsync = (concurrency: number, duration: number) => {
        return new Promise<string>((resolve, reject) => {
            const proc = spawn('docker', [
                'exec', 'pg-bench-db', 'pgbench',
                '-U', 'bench', '-d', 'bench',
                '-c', String(concurrency),
                '-j', String(Math.min(concurrency, 12)),
                '-T', String(duration),
                '-P', '2',
                '-f', '/tmp/fts_single.sql'
            ]);
            let stdout = '';
            let stderr = '';
            proc.stdout.on('data', d => stdout += d.toString());
            proc.stderr.on('data', d => stderr += d.toString());
            proc.on('close', code => {
                if (code === 0) resolve(stdout);
                else reject(new Error(`pgbench failed (${code}): ${stderr}`));
            });
        });
    };

    // Helper to poll pg_stat_activity while a promise is running
    const pollWaitEventsWhile = async <T>(taskPromise: Promise<T>): Promise<{ result: T; waitEvents: Map<string, number> }> => {
        const waitCounts = new Map<string, number>();
        let active = true;
        const interval = setInterval(async () => {
            if (!active) return;
            try {
                const res = await pool.query<{ wait_event_type: string | null; wait_event: string | null; state: string }>(
                    "SELECT wait_event_type, wait_event, state FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND datname = 'bench';"
                );
                for (const r of res.rows) {
                    if (r.state === 'active') {
                        const key = `${r.wait_event_type || 'CPU'}:${r.wait_event || 'active'}`;
                        waitCounts.set(key, (waitCounts.get(key) || 0) + 1);
                    }
                }
            } catch {}
        }, 200);

        try {
            const result = await taskPromise;
            return { result, waitEvents: waitCounts };
        } finally {
            active = false;
            clearInterval(interval);
        }
    };

    // Step 2: C=1 run (baseline)
    console.log('Running C=1 pgbench baseline (10s)...');
    const outC1 = await runPgbenchAsync(1, 10);
    logLines.push('\n[Baseline C=1 Output]');
    logLines.push(outC1);

    // Step 3: C=64 run with wait event polling
    console.log('Running C=64 pgbench with wait event polling (10s)...');
    const { result: outC64, waitEvents } = await pollWaitEventsWhile(runPgbenchAsync(64, 10));
    logLines.push('\n[Baseline C=64 Output]');
    logLines.push(outC64);

    logLines.push('\n[Wait Event Distribution during C=64 (polled every 200ms)]');
    for (const [k, v] of Array.from(waitEvents.entries()).sort((a, b) => b[1] - a[1])) {
        logLines.push(`  ${k}: ${v}`);
    }

    // Step 4: VACUUM and fastupdate = off test
    console.log('Testing fastupdate = off and VACUUM...');
    await pool.query('ALTER INDEX idx_documents_fts SET (fastupdate = off);');
    await pool.query('VACUUM ANALYZE documents;');

    logLines.push('\n[Post-VACUUM & fastupdate=off C=1 Output]');
    const outC1Post = await runPgbenchAsync(1, 10);
    logLines.push(outC1Post);

    logLines.push('\n[Post-VACUUM & fastupdate=off C=64 Output]');
    const outC64Post = await runPgbenchAsync(64, 10);
    logLines.push(outC64Post);

    fs.writeFileSync('bench/raw/fts_scaling_diagnosis.log', logLines.join('\n') + '\n', 'utf-8');
    console.log('Saved to bench/raw/fts_scaling_diagnosis.log');
    await pool.end();
}

main().catch(console.error);

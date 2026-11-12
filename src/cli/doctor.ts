#!/usr/bin/env node
import pc from 'picocolors';
import { Pool } from 'pg';
import { SqlSanitizer } from '../core/sql-sanitizer';
import {
    CliCommonOptions,
    createDbPool,
    listPublicTables,
    listTextColumns,
    getTableRowCount,
    printBanner,
} from './cli-utils';

export type CheckStatus = 'OK' | 'WARN' | 'MISSING';

export interface DoctorCheck {
    title: string;
    status: CheckStatus;
    details: string;
    fixCommand?: string;
}

export interface DoctorReport {
    table: string;
    checks: DoctorCheck[];
    summary: { ok: number; warn: number; missing: number };
}

/**
 * Runs the diagnostic audit on a target table
 */
export async function runDoctor(options: CliCommonOptions): Promise<DoctorReport> {
    printBanner('Database & Schema Doctor');

    const pool = createDbPool(options);
    const checks: DoctorCheck[] = [];

    let table = options.table;

    try {
        // Test connection
        try {
            await pool.query('SELECT 1;');
        } catch (err: any) {
            console.error(pc.red(`❌ Database connection error: ${err.message}`));
            console.error(pc.yellow('Please specify a valid --url or set DATABASE_URL.'));
            throw err;
        }

        // Auto-detect table if not provided
        if (!table) {
            const tables = await listPublicTables(pool);
            if (tables.length === 0) {
                throw new Error('No public tables found to inspect. Please specify --table.');
            }
            table = tables[0];
            console.log(pc.yellow(`[Auto] Inspecting table: "${table}" (use --table to change)`));
        }

        const cleanTable = table.replace(/[^a-zA-Z0-9_]/g, '');
        const qTable = SqlSanitizer.quoteIdentifier(table, 'table');

        // Check 1: pg_trgm extension
        const trgmRes = await pool.query<{ extname: string }>(`SELECT extname FROM pg_extension WHERE extname = 'pg_trgm';`);
        if (trgmRes.rows.length > 0) {
            checks.push({
                title: 'PostgreSQL pg_trgm Extension',
                status: 'OK',
                details: 'Extension pg_trgm is installed and active.',
            });
        } else {
            checks.push({
                title: 'PostgreSQL pg_trgm Extension',
                status: 'MISSING',
                details: 'Extension pg_trgm is not installed. Trigram operations will fail.',
                fixCommand: `CREATE EXTENSION IF NOT EXISTS pg_trgm;`,
            });
        }

        // Check 2: Target table exists & row count
        const tblRes = await pool.query<{ cnt: string }>(`
            SELECT count(*) as cnt FROM information_schema.tables 
            WHERE table_schema = 'public' AND table_name = $1;
        `, [table]);

        if (parseInt(tblRes.rows[0]?.cnt || '0', 10) === 0) {
            checks.push({
                title: `Target Table "${table}"`,
                status: 'MISSING',
                details: `Table "${table}" does not exist in the public schema.`,
                fixCommand: `npx pg-smart-search init --table ${table}`,
            });
            return printReport({ table, checks, summary: { ok: 0, warn: 0, missing: 2 } });
        }

        const rowCount = await getTableRowCount(pool, table);
        checks.push({
            title: `Target Table "${table}"`,
            status: 'OK',
            details: `Table exists with ~${rowCount.toLocaleString()} rows.`,
        });

        // Check 3: search_vector tsvector column
        const vectorRes = await pool.query<{ column_name: string; generation_expression: string }>(`
            SELECT column_name, generation_expression 
            FROM information_schema.columns 
            WHERE table_schema = 'public' 
              AND table_name = $1 
              AND (data_type = 'tsvector' OR udt_name = 'tsvector');
        `, [table]);

        if (vectorRes.rows.length > 0) {
            const col = vectorRes.rows[0];
            checks.push({
                title: 'Full-Text Search Vector (Turbo Mode)',
                status: 'OK',
                details: `Generated tsvector column "${col.column_name}" exists (${col.generation_expression ? 'STORED' : 'manual'}).`,
            });
        } else {
            checks.push({
                title: 'Full-Text Search Vector (Turbo Mode)',
                status: 'WARN',
                details: 'No tsvector column found. Searches will fall back to live text parsing or ILIKE scans.',
                fixCommand: `npx pg-smart-search init --table ${table}`,
            });
        }

        // Check 4: GIN index on search_vector
        const ftsIdxRes = await pool.query<{ indexname: string; indexdef: string }>(`
            SELECT indexname, indexdef FROM pg_indexes 
            WHERE schemaname = 'public' AND tablename = $1 AND indexdef LIKE '%gin%search_vector%';
        `, [table]);

        if (ftsIdxRes.rows.length > 0) {
            checks.push({
                title: 'GIN Full-Text Search Index',
                status: 'OK',
                details: `Index "${ftsIdxRes.rows[0].indexname}" is active on search_vector.`,
            });
        } else {
            checks.push({
                title: 'GIN Full-Text Search Index',
                status: 'WARN',
                details: 'Missing GIN index on search_vector. FTS queries will perform sequential scans.',
                fixCommand: `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_${cleanTable}_fts ON ${qTable} USING gin (search_vector);`,
            });
        }

        // Check 5: GIN Trigram index on text columns
        const trgmIdxRes = await pool.query<{ indexname: string; indexdef: string }>(`
            SELECT indexname, indexdef FROM pg_indexes 
            WHERE schemaname = 'public' AND tablename = $1 AND indexdef LIKE '%gin_trgm_ops%';
        `, [table]);

        if (trgmIdxRes.rows.length > 0) {
            checks.push({
                title: 'GIN Trigram Index (gin_trgm_ops)',
                status: 'OK',
                details: `Index "${trgmIdxRes.rows[0].indexname}" provides ultra-fast substring and typo pre-filtering.`,
            });
        } else {
            const textCols = await listTextColumns(pool, table);
            const firstCol = textCols[0] || 'text';
            checks.push({
                title: 'GIN Trigram Index (gin_trgm_ops)',
                status: 'WARN',
                details: 'Missing GIN index with gin_trgm_ops. Substring and fuzzy queries cannot use index acceleration.',
                fixCommand: `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_${cleanTable}_trgm ON ${qTable} USING gin ("${firstCol}" gin_trgm_ops);`,
            });
        }

        // Check 6: Words dictionary table (*_words)
        const wordsTable = `${cleanTable}_words`;
        const wordsRes = await pool.query<{ cnt: string }>(`
            SELECT count(*) as cnt FROM information_schema.tables 
            WHERE table_schema = 'public' AND table_name = $1;
        `, [wordsTable]);

        if (parseInt(wordsRes.rows[0]?.cnt || '0', 10) > 0) {
            const countRows = await pool.query<{ cnt: string }>(`SELECT count(*) as cnt FROM ${SqlSanitizer.quoteIdentifier(wordsTable)};`);
            const wordsCount = parseInt(countRows.rows[0]?.cnt || '0', 10);
            checks.push({
                title: `Dictionary Table "${wordsTable}"`,
                status: 'OK',
                details: `Table contains ${wordsCount.toLocaleString()} unstemmed natural words.`,
            });
        } else {
            checks.push({
                title: `Dictionary Table "${wordsTable}"`,
                status: 'WARN',
                details: `Table "${wordsTable}" is missing. Typo correction lookup will be disabled.`,
                fixCommand: `npx pg-smart-search dict:create --table ${table} --columns <columns>`,
            });
        }

        // Check 7: SymSpell deletes table (*_words_deletes)
        const deletesTable = `${cleanTable}_words_deletes`;
        const delRes = await pool.query<{ cnt: string }>(`
            SELECT count(*) as cnt FROM information_schema.tables 
            WHERE table_schema = 'public' AND table_name = $1;
        `, [deletesTable]);

        if (parseInt(delRes.rows[0]?.cnt || '0', 10) > 0) {
            const countDel = await pool.query<{ cnt: string }>(`SELECT count(*) as cnt FROM ${SqlSanitizer.quoteIdentifier(deletesTable)};`);
            const delCount = parseInt(countDel.rows[0]?.cnt || '0', 10);
            checks.push({
                title: `SymSpell Deletions Table "${deletesTable}"`,
                status: 'OK',
                details: `Table contains ${delCount.toLocaleString()} precomputed delete-1 variants for microsecond typo correction.`,
            });
        } else {
            checks.push({
                title: `SymSpell Deletions Table "${deletesTable}"`,
                status: 'WARN',
                details: `Table "${deletesTable}" is missing. Typo correction will fall back to slower trigram scans.`,
                fixCommand: `npx pg-smart-search dict:create --table ${table} --columns <columns>`,
            });
        }

        // Check 8: Stemmed lexemes & recency stats (*_lexemes)
        const lexemesTable = `${cleanTable}_lexemes`;
        const lexRes = await pool.query<{ cnt: string }>(`
            SELECT count(*) as cnt FROM information_schema.tables 
            WHERE table_schema = 'public' AND table_name = $1;
        `, [lexemesTable]);

        if (parseInt(lexRes.rows[0]?.cnt || '0', 10) > 0) {
            const statsRes = await pool.query<{ total: string; with_recent: string }>(`
                SELECT count(*) as total, count(*) FILTER (WHERE ndoc_recent > 0) as with_recent 
                FROM ${SqlSanitizer.quoteIdentifier(lexemesTable)};
            `);
            const totalLex = parseInt(statsRes.rows[0]?.total || '0', 10);
            const withRecent = parseInt(statsRes.rows[0]?.with_recent || '0', 10);

            if (withRecent === 0 && rowCount > 1000) {
                checks.push({
                    title: `Stemmed Lexemes Table "${lexemesTable}"`,
                    status: 'WARN',
                    details: `Table exists (${totalLex.toLocaleString()} lexemes) but ndoc_recent is all 0. Recency routing is inactive.`,
                    fixCommand: `npx pg-smart-search dict:refresh --table ${table} --columns <columns>`,
                });
            } else {
                checks.push({
                    title: `Stemmed Lexemes Table "${lexemesTable}"`,
                    status: 'OK',
                    details: `Table has ${totalLex.toLocaleString()} lexemes (${withRecent.toLocaleString()} active in recent window) for stem routing.`,
                });
            }
        } else {
            checks.push({
                title: `Stemmed Lexemes Table "${lexemesTable}"`,
                status: 'WARN',
                details: `Table "${lexemesTable}" is missing. Stem routing (recency and recency_pk) will be disabled.`,
                fixCommand: `npx pg-smart-search dict:create --table ${table} --columns <columns>`,
            });
        }

        // Check 9: GIN index pending pages & usage
        try {
            const statRes = await pool.query<{ indexrelname: string; idx_scan: string; idx_tup_read: string }>(`
                SELECT indexrelname, idx_scan, idx_tup_read 
                FROM pg_stat_user_indexes 
                WHERE relname = $1;
            `, [table]);

            if (statRes.rows.length > 0) {
                const totalScans = statRes.rows.reduce((sum, r) => sum + parseInt(r.idx_scan || '0', 10), 0);
                checks.push({
                    title: 'Index Statistics & Usage',
                    status: 'OK',
                    details: `${statRes.rows.length} indexes tracked on table (${totalScans.toLocaleString()} total scans served).`,
                });
            }
        } catch {}

        const summary = {
            ok: checks.filter(c => c.status === 'OK').length,
            warn: checks.filter(c => c.status === 'WARN').length,
            missing: checks.filter(c => c.status === 'MISSING').length,
        };

        return printReport({ table, checks, summary });

    } finally {
        await pool.end().catch(() => {});
    }
}

/**
 * Prints the structured checklist and remediation recommendations
 */
function printReport(report: DoctorReport): DoctorReport {
    console.log(pc.bold(pc.white(`Diagnostic Audit Checklist for "${report.table}":`)));
    console.log(pc.dim('---------------------------------------------------------'));

    for (const check of report.checks) {
        let badge = pc.green('✅ OK     ');
        if (check.status === 'WARN') badge = pc.yellow('⚠️ WARN   ');
        if (check.status === 'MISSING') badge = pc.red('❌ MISSING');

        console.log(`${badge} ${pc.bold(check.title)}`);
        console.log(`          ${pc.dim(check.details)}`);
        if (check.fixCommand) {
            console.log(`          ${pc.cyan('Fix:')} \`${check.fixCommand}\``);
        }
    }

    console.log(pc.dim('---------------------------------------------------------'));
    const { ok, warn, missing } = report.summary;
    console.log(pc.bold(`Summary: ${pc.green(`${ok} passed`)}, ${pc.yellow(`${warn} warnings`)}, ${pc.red(`${missing} missing`)}\n`));

    if (missing === 0 && warn === 0) {
        console.log(pc.bold(pc.green('🎉 Outstanding! Your schema is fully tuned for v3.0.0 peak performance (~920 RPS).\n')));
    } else {
        console.log(pc.bold(pc.yellow('💡 Recommended Remediation Action:')));
        console.log(`  Run ${pc.cyan(`npx pg-smart-search init --table ${report.table}`)} to automatically configure missing components.\n`);
    }

    return report;
}

if (require.main === module) {
    const { parseArgs } = require('./cli-utils');
    const { options } = parseArgs(process.argv.slice(2));
    runDoctor(options).catch(err => {
        console.error(pc.red(`\n❌ Doctor failed: ${err.message}`));
        process.exit(1);
    });
}

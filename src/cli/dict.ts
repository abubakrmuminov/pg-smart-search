#!/usr/bin/env node
import pc from 'picocolors';
import { performance } from 'perf_hooks';
import { SqlSanitizer } from '../core/sql-sanitizer';
import { CliCommonOptions, createDbPool, printBanner } from './cli-utils';

export interface DictStats {
    wordsCount: number;
    deletesCount: number;
    lexemesCount: number;
    topLexemes: Array<{ lexeme: string; ndoc: number; ndoc_recent: number }>;
    recencyCount: number;
    recencyPkCount: number;
    elapsedSeconds: number;
}

/**
 * Builds multi-column text expression for ts_stat
 */
function buildColumnsExpr(columns: string[]): string {
    if (columns.length === 1) {
        return `coalesce(${SqlSanitizer.quoteIdentifier(columns[0])}, '''')`;
    }
    const parts = columns.map(c => `coalesce(${SqlSanitizer.quoteIdentifier(c)}, '''')`);
    return parts.join(` || '' '' || `);
}

/**
 * Creates or refreshes the 3 dictionary tables with zero downtime
 */
export async function createDictionary(options: CliCommonOptions): Promise<DictStats> {
    const table = options.table;
    const columns = options.columns && options.columns.length > 0
        ? options.columns
        : (options.column ? [options.column] : []);

    if (!table) {
        throw new Error('--table option is required for dict:create / dict:refresh.');
    }
    if (columns.length === 0) {
        throw new Error('--columns option is required for dict:create / dict:refresh.');
    }

    const outputPrefix = options.output || table;
    const language = options.language || 'english';
    const recentWindow = options.recentWindow || 50000;
    const minLength = options.minLength || 3;
    const minNdoc = options.minNdoc || 2;

    const ftsLang = SqlSanitizer.validateLanguage(language);
    const cleanPrefix = outputPrefix.replace(/[^a-zA-Z0-9_]/g, '');
    const cleanTable = table.replace(/[^a-zA-Z0-9_]/g, '');

    // Table names
    const wordsTable = `${cleanPrefix}_words`;
    const wordsTableNew = `${cleanPrefix}_words_new`;
    const deletesTable = `${cleanPrefix}_words_deletes`;
    const deletesTableNew = `${cleanPrefix}_words_deletes_new`;
    const lexemesTable = `${cleanPrefix}_lexemes`;
    const lexemesTableNew = `${cleanPrefix}_lexemes_new`;

    // Index names
    const idxWordsTrgm = `idx_${cleanPrefix}_words_trgm`;
    const idxWordsTrgmNew = `idx_${cleanPrefix}_words_trgm_new`;
    const idxWordsWord = `idx_${cleanPrefix}_words_word`;
    const idxWordsWordNew = `idx_${cleanPrefix}_words_word_new`;

    const idxDeletes = `idx_${cleanPrefix}_words_del`;
    const idxDeletesNew = `idx_${cleanPrefix}_words_del_new`;

    const idxLexemes = `idx_${cleanPrefix}_lex`;
    const idxLexemesNew = `idx_${cleanPrefix}_lex_new`;

    // Quoted identifiers
    const qSourceTable = SqlSanitizer.quoteIdentifier(table, 'table');
    const qWordsTable = SqlSanitizer.quoteIdentifier(wordsTable);
    const qWordsTableNew = SqlSanitizer.quoteIdentifier(wordsTableNew);
    const qDeletesTable = SqlSanitizer.quoteIdentifier(deletesTable);
    const qDeletesTableNew = SqlSanitizer.quoteIdentifier(deletesTableNew);
    const qLexemesTable = SqlSanitizer.quoteIdentifier(lexemesTable);
    const qLexemesTableNew = SqlSanitizer.quoteIdentifier(lexemesTableNew);

    const colsExpr = buildColumnsExpr(columns);

    const pool = createDbPool(options);
    const client = await pool.connect();
    const t0 = performance.now();

    try {
        printBanner('Zero-Downtime Dictionary Creator & Recency Indexer');
        console.log(pc.dim(`   Target: ${table} (${columns.join(', ')}) | Window: ${recentWindow.toLocaleString()} rows | Lang: ${ftsLang}\n`));

        // Step 0: Ensure pg_trgm extension exists
        await client.query('CREATE EXTENSION IF NOT EXISTS pg_trgm;');

        // Clean any stale staging tables from interrupted runs
        await client.query(`DROP TABLE IF EXISTS ${qWordsTableNew} CASCADE;`);
        await client.query(`DROP TABLE IF EXISTS ${qDeletesTableNew} CASCADE;`);
        await client.query(`DROP TABLE IF EXISTS ${qLexemesTableNew} CASCADE;`);

        // =================================================================
        // Step 1: Build staging words table via ts_stat ('simple' unstemmed)
        // =================================================================
        console.log(pc.yellow(`1/4 Building staging table ${wordsTableNew} via ts_stat (unstemmed)...`));
        const s1 = performance.now();
        const statQuery = `
            CREATE TABLE ${qWordsTableNew} AS
            SELECT word, ndoc
            FROM ts_stat('SELECT to_tsvector(''simple'', ' || '${colsExpr}' || ') FROM ' || quote_ident('${cleanTable}'));
        `;
        await client.query(statQuery);

        // Filter valid alphabetic tokens (length >= minLength, ndoc >= 1)
        await client.query(`
            DELETE FROM ${qWordsTableNew}
            WHERE NOT (word ~ '^[[:alpha:]]+$' AND length(word) >= ${Number(minLength)} AND ndoc >= 1);
        `);

        // Build indexes on staging words table
        await client.query(`CREATE INDEX ${idxWordsTrgmNew} ON ${qWordsTableNew} USING gin (word gin_trgm_ops);`);
        await client.query(`CREATE UNIQUE INDEX ${idxWordsWordNew} ON ${qWordsTableNew} (word);`);
        await client.query(`ANALYZE ${qWordsTableNew};`);
        console.log(pc.green(`   ✓ Staging words table built and indexed in ${((performance.now() - s1) / 1000).toFixed(2)}s`));

        // =================================================================
        // Step 2: Build staging SymSpell delete-1 variants table
        // =================================================================
        console.log(pc.yellow(`2/4 Building staging SymSpell delete variants table ${deletesTableNew}...`));
        const s2 = performance.now();
        await client.query(`
            CREATE TABLE ${qDeletesTableNew} AS
            WITH words AS (
                SELECT word, ndoc FROM ${qWordsTableNew} WHERE length(word) >= 3
            ),
            deletions AS (
                SELECT word as delete_variant, word, ndoc FROM words
                UNION ALL
                SELECT 
                    substring(word from 1 for i - 1) || substring(word from i + 1) as delete_variant,
                    word,
                    ndoc
                FROM words,
                LATERAL generate_series(1, length(word)) AS i
                WHERE length(word) > 3
            )
            SELECT DISTINCT delete_variant, word, ndoc
            FROM deletions
            WHERE length(delete_variant) >= 2;

            CREATE INDEX ${idxDeletesNew} ON ${qDeletesTableNew} (delete_variant);
            ANALYZE ${qDeletesTableNew};
        `);
        console.log(pc.green(`   ✓ SymSpell variants precomputed and indexed in ${((performance.now() - s2) / 1000).toFixed(2)}s`));

        // =================================================================
        // Step 3: Build staging stemmed lexemes table with recent stats
        // =================================================================
        console.log(pc.yellow(`3/4 Building staging stemmed lexemes table ${lexemesTableNew} (${ftsLang})...`));
        const s3 = performance.now();
        await client.query(`
            CREATE TABLE ${qLexemesTableNew} AS
            SELECT word as lexeme, ndoc, 0::int as ndoc_recent
            FROM ts_stat('SELECT to_tsvector(' || quote_literal('${ftsLang}') || ', ' || '${colsExpr}' || ') FROM ' || quote_ident('${cleanTable}'));

            WITH recent_stats AS (
                SELECT word as lexeme, ndoc as ndoc_recent
                FROM ts_stat('SELECT to_tsvector(' || quote_literal('${ftsLang}') || ', ' || '${colsExpr}' || ') FROM ' || quote_ident('${cleanTable}') || ' WHERE id > (SELECT COALESCE(max(id), 0) - ${Number(recentWindow)} FROM ' || quote_ident('${cleanTable}') || ')')
            )
            UPDATE ${qLexemesTableNew} l
            SET ndoc_recent = r.ndoc_recent
            FROM recent_stats r
            WHERE l.lexeme = r.lexeme;

            CREATE UNIQUE INDEX ${idxLexemesNew} ON ${qLexemesTableNew} (lexeme);
            ANALYZE ${qLexemesTableNew};
        `);
        console.log(pc.green(`   ✓ Stemmed lexemes built with recent window in ${((performance.now() - s3) / 1000).toFixed(2)}s`));

        // =================================================================
        // Step 4: Atomic zero-downtime swap of all 3 tables in one transaction
        // =================================================================
        console.log(pc.yellow(`4/4 Performing atomic zero-downtime swap of all 3 dictionary tables...`));
        const s4 = performance.now();
        const MAX_RETRIES = 3;

        for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
            try {
                await client.query(`
                    BEGIN;
                    SET LOCAL lock_timeout = '2s';

                    -- 1. Words table swap
                    DROP TABLE IF EXISTS ${qWordsTable} CASCADE;
                    ALTER TABLE ${qWordsTableNew} RENAME TO ${wordsTable};
                    ALTER INDEX ${idxWordsTrgmNew} RENAME TO ${idxWordsTrgm};
                    ALTER INDEX ${idxWordsWordNew} RENAME TO ${idxWordsWord};

                    -- 2. Deletes table swap
                    DROP TABLE IF EXISTS ${qDeletesTable} CASCADE;
                    ALTER TABLE ${qDeletesTableNew} RENAME TO ${deletesTable};
                    ALTER INDEX ${idxDeletesNew} RENAME TO ${idxDeletes};

                    -- 3. Lexemes table swap
                    DROP TABLE IF EXISTS ${qLexemesTable} CASCADE;
                    ALTER TABLE ${qLexemesTableNew} RENAME TO ${lexemesTable};
                    ALTER INDEX ${idxLexemesNew} RENAME TO ${idxLexemes};

                    COMMIT;
                `);
                break;
            } catch (swapErr: any) {
                await client.query('ROLLBACK;').catch(() => {});
                if (attempt === MAX_RETRIES) {
                    throw new Error(`Atomic swap failed after ${MAX_RETRIES} attempts: ${swapErr.message}`);
                }
                console.log(pc.yellow(`   ⚠ Lock timeout on swap (attempt ${attempt}/${MAX_RETRIES}). Retrying in 1s...`));
                await new Promise(r => setTimeout(r, 1000));
            }
        }
        console.log(pc.green(`   ✓ Atomic swap completed in ${(performance.now() - s4).toFixed(2)}ms`));

        // =================================================================
        // Gather Statistics
        // =================================================================
        const wordsRes = await client.query<{ cnt: string }>(`SELECT count(*) as cnt FROM ${qWordsTable};`);
        const delRes = await client.query<{ cnt: string }>(`SELECT count(*) as cnt FROM ${qDeletesTable};`);
        const lexRes = await client.query<{ cnt: string }>(`SELECT count(*) as cnt FROM ${qLexemesTable};`);

        const topLexRes = await client.query<{ lexeme: string; ndoc: string; ndoc_recent: string }>(`
            SELECT lexeme, ndoc, ndoc_recent 
            FROM ${qLexemesTable} 
            ORDER BY ndoc DESC 
            LIMIT 5;
        `);

        const recencyRes = await client.query<{ cnt: string }>(`
            SELECT count(*) as cnt FROM ${qLexemesTable} WHERE ndoc > 3000;
        `);

        const recencyPkRes = await client.query<{ cnt: string }>(`
            SELECT count(*) as cnt FROM ${qLexemesTable} WHERE ndoc >= 10000 AND ndoc_recent >= 20;
        `);

        const totalElapsed = (performance.now() - t0) / 1000;
        const stats: DictStats = {
            wordsCount: parseInt(wordsRes.rows[0]?.cnt || '0', 10),
            deletesCount: parseInt(delRes.rows[0]?.cnt || '0', 10),
            lexemesCount: parseInt(lexRes.rows[0]?.cnt || '0', 10),
            topLexemes: topLexRes.rows.map(r => ({
                lexeme: r.lexeme,
                ndoc: parseInt(r.ndoc, 10),
                ndoc_recent: parseInt(r.ndoc_recent, 10),
            })),
            recencyCount: parseInt(recencyRes.rows[0]?.cnt || '0', 10),
            recencyPkCount: parseInt(recencyPkRes.rows[0]?.cnt || '0', 10),
            elapsedSeconds: parseFloat(totalElapsed.toFixed(2)),
        };

        // Display summary
        console.log(pc.bold(pc.green(`\n🎉 All 3 dictionary tables built successfully in ${stats.elapsedSeconds}s!\n`)));
        console.log(`  Table \`${wordsTable}\`:           ${pc.bold(stats.wordsCount.toLocaleString())} natural words`);
        console.log(`  Table \`${deletesTable}\`:   ${pc.bold(stats.deletesCount.toLocaleString())} SymSpell delete-1 variants`);
        console.log(`  Table \`${lexemesTable}\`:         ${pc.bold(stats.lexemesCount.toLocaleString())} stemmed lexemes`);

        console.log(pc.cyan('\n📊 Top-5 Most Frequent Lexemes:'));
        console.log('  | Lexeme | ndoc (Total) | ndoc_recent (Window) | Eligible Bucket |');
        console.log('  |:---|:---:|:---:|:---|');
        for (const row of stats.topLexemes) {
            let bucket = pc.dim('standard');
            if (row.ndoc >= 10000 && row.ndoc_recent >= 20) {
                bucket = pc.green('recency_pk (0.6ms B-Tree)');
            } else if (row.ndoc > 3000) {
                bucket = pc.yellow('recency ((id+0) GIN)');
            }
            console.log(`  | \`${row.lexeme}\` | ${row.ndoc.toLocaleString()} | ${row.ndoc_recent.toLocaleString()} | ${bucket} |`);
        }

        console.log(pc.cyan('\n⚡ Routing Classification Summary:'));
        console.log(`  - Stem-routed lexemes (ndoc > 3000):          ${pc.bold(stats.recencyCount.toLocaleString())}`);
        console.log(`  - Ultra-frequent PK-eligible (ndoc >= 10k, recent >= 20): ${pc.bold(stats.recencyPkCount.toLocaleString())}`);
        console.log(pc.dim(`\nAll search queries on "${table}" will now leverage SymSpell typo corrections and stem routing.\n`));

        return stats;

    } finally {
        client.release();
        await pool.end().catch(() => {});
    }
}

if (require.main === module) {
    const { parseArgs } = require('./cli-utils');
    const { options } = parseArgs(process.argv.slice(2));
    createDictionary(options).catch(err => {
        console.error(pc.red(`\n❌ Dictionary creation failed: ${err.message}`));
        process.exit(1);
    });
}

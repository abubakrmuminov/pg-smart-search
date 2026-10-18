#!/usr/bin/env node
import { Pool } from 'pg';
import pc from 'picocolors';
import { performance } from 'perf_hooks';
import { SqlSanitizer } from '../core/sql-sanitizer';

export interface DictCreateOptions {
    table: string;
    column: string;
    output?: string;
    language?: string;
    minLength?: number;
    minNdoc?: number;
    host?: string;
    port?: number;
    user?: string;
    password?: string;
    database?: string;
}

export async function createDictionary(options: DictCreateOptions): Promise<void> {
    const {
        table,
        column,
        output = `${table}_words`,
        language = 'simple',
        minLength = 3,
        minNdoc = 2,
    } = options;

    if (!table || !column) {
        throw new Error('Both --table and --column options are required.');
    }

    const pool = new Pool({
        host: options.host || process.env.PG_HOST || 'localhost',
        port: options.port || Number(process.env.PG_PORT) || 5433,
        user: options.user || process.env.PG_USER || 'bench',
        password: options.password || process.env.PG_PASSWORD || 'bench',
        database: options.database || process.env.PG_DATABASE || 'bench',
    });

    const client = await pool.connect();
    const t0 = performance.now();

    try {
        console.log(pc.bold(pc.cyan('\n📚 pg-smart-search: Zero-Downtime Dictionary Creator')));
        console.log(pc.dim(`   Source: ${table}.${column} | Lang: ${language} | Output: ${output}\n`));

        // Sanitized identifiers
        const finalName = output.replace(/[^a-zA-Z0-9_]/g, '');
        const tempName = `${finalName}_new`;
        const finalIndexName = `idx_${finalName}_trgm`;
        const tempIndexName = `idx_${tempName}_trgm`;

        const quotedSourceTable = SqlSanitizer.quoteIdentifier(table, 'table');
        const quotedSourceCol = SqlSanitizer.quoteIdentifier(column, 'column');
        const quotedFinalTable = SqlSanitizer.quoteIdentifier(finalName, 'output');
        const quotedTempTable = SqlSanitizer.quoteIdentifier(tempName, 'temp_output');

        // Step 0: Ensure pg_trgm extension exists
        await client.query('CREATE EXTENSION IF NOT EXISTS pg_trgm;');

        // Clean any leftover staging table or indexes from a previous crashed run
        await client.query(`DROP TABLE IF EXISTS ${quotedTempTable};`);
        const tempBtreeName = `idx_${tempName}_word`;
        const finalBtreeName = `idx_${finalName}_word`;
        await client.query(`DROP INDEX IF EXISTS ${tempIndexName};`);
        await client.query(`DROP INDEX IF EXISTS ${tempBtreeName};`);

        // Step 1: Create staging table via ts_stat with unstemmed 'simple' config
        // Note: 'simple' is mandatory so the dictionary contains natural words rather than stems
        const dictConfig = (language && language !== 'simple') ? 'simple' : 'simple';
        console.log(pc.yellow(`1/5 Creating staging table ${tempName} via ts_stat (config: ${dictConfig})...`));
        const s1 = performance.now();
        const statQuery = `
            CREATE TABLE ${quotedTempTable} AS
            SELECT word, ndoc
            FROM ts_stat('SELECT to_tsvector(' || quote_literal('${dictConfig}') || ', ' || quote_ident('${column}') || ') FROM ' || quote_ident('${table}'));
        `;
        await client.query(statQuery);
        console.log(pc.green(`   ✓ Staging table created in ${((performance.now() - s1) / 1000).toFixed(2)}s`));

        // Step 2: Clean tokens: preserve all valid words with ndoc >= 1 (#Turn13)
        // minNdoc is applied only at query time to fuzzy candidates, so exact-lookup can verify rare words
        console.log(pc.yellow(`2/5 Filtering tokens (alpha only, length >= ${minLength}, ndoc >= 1)...`));
        const s2 = performance.now();
        await client.query(`
            DELETE FROM ${quotedTempTable}
            WHERE NOT (word ~ '^[[:alpha:]]+$' AND length(word) >= ${Number(minLength)} AND ndoc >= 1);
        `);
        console.log(pc.green(`   ✓ Cleaned in ${((performance.now() - s2) / 1000).toFixed(2)}s`));

        // Step 3: Create GIN Trigram index and B-Tree index on staging table
        console.log(pc.yellow(`3/5 Building GIN trigram and B-Tree indexes on ${tempName}...`));
        const s3 = performance.now();
        await client.query(`
            CREATE INDEX ${tempIndexName} ON ${quotedTempTable} USING gin (word gin_trgm_ops);
        `);
        await client.query(`
            CREATE UNIQUE INDEX ${tempBtreeName} ON ${quotedTempTable} (word);
        `);
        console.log(pc.green(`   ✓ Indexes built in ${((performance.now() - s3) / 1000).toFixed(2)}s`));

        // Step 4: ANALYZE staging table before swap (#Turn12)
        console.log(pc.yellow(`4/5 Running ANALYZE on staging table ${tempName} before swap...`));
        await client.query(`ANALYZE ${quotedTempTable};`);

        // Step 5: Atomic zero-downtime swap with lock_timeout and 3 retries (#Turn12, #Turn13)
        console.log(pc.yellow(`5/5 Performing atomic zero-downtime table and index swap...`));
        const s5 = performance.now();
        const MAX_RETRIES = 3;
        for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
            try {
                await client.query(`
                    BEGIN;
                    SET LOCAL lock_timeout = '2s';
                    DROP TABLE IF EXISTS ${quotedFinalTable};
                    DROP INDEX IF EXISTS ${finalIndexName};
                    DROP INDEX IF EXISTS ${finalBtreeName};
                    ALTER TABLE ${quotedTempTable} RENAME TO ${finalName};
                    ALTER INDEX ${tempIndexName} RENAME TO ${finalIndexName};
                    ALTER INDEX ${tempBtreeName} RENAME TO ${finalBtreeName};
                    COMMIT;
                `);
                break;
            } catch (err: any) {
                await client.query('ROLLBACK;').catch(() => {});
                if (attempt === MAX_RETRIES) {
                    throw new Error(`Atomic swap failed after ${MAX_RETRIES} attempts: ${err.message}`);
                }
                console.log(pc.yellow(`   ⚠ Lock timeout on swap (attempt ${attempt}/${MAX_RETRIES}). Retrying in 1s...`));
                await new Promise((r) => setTimeout(r, 1000));
            }
        }
        console.log(pc.green(`   ✓ Atomic swap completed in ${((performance.now() - s5)).toFixed(2)}ms`));

        // Step 6: Create or update SymSpell delete-1 variants table (#Turn17, #Turn18)
        const deletesTable = `${finalName}_deletes`;
        const quotedDeletesTable = SqlSanitizer.quoteIdentifier(deletesTable, 'deletesTable');
        const deletesIndex = `idx_${finalName}_del`;
        console.log(pc.yellow(`6/7 Precomputing SymSpell delete-1 variants in ${deletesTable}...`));
        const s6 = performance.now();
        await client.query(`
            DROP TABLE IF EXISTS ${quotedDeletesTable};
            CREATE TABLE ${quotedDeletesTable} AS
            WITH words AS (
                SELECT word, ndoc FROM ${quotedFinalTable} WHERE length(word) >= 3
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

            CREATE INDEX ${deletesIndex} ON ${quotedDeletesTable} (delete_variant);
            ANALYZE ${quotedDeletesTable};
        `);
        console.log(pc.green(`   ✓ SymSpell table built in ${((performance.now() - s6) / 1000).toFixed(2)}s`));

        // Step 7: Create or update stemmed lexemes table for stem routing (#Turn17, #Turn18)
        const baseTable = table;
        const lexTable = `${baseTable}_lexemes`;
        const quotedLexTable = SqlSanitizer.quoteIdentifier(lexTable, 'lexTable');
        const lexIndex = `idx_${baseTable}_lex`;
        const ftsLang = SqlSanitizer.validateLanguage(language);
        console.log(pc.yellow(`7/7 Building stemmed lexemes frequency table ${lexTable} (lang: ${ftsLang})...`));
        const s7 = performance.now();
        await client.query(`
            DROP TABLE IF EXISTS ${quotedLexTable};
            CREATE TABLE ${quotedLexTable} AS
            SELECT word as lexeme, ndoc, 0::int as ndoc_recent
            FROM ts_stat('SELECT to_tsvector(' || quote_literal('${ftsLang}') || ', ' || quote_ident('${column}') || ') FROM ' || quote_ident('${table}'));

            WITH recent_stats AS (
                SELECT word as lexeme, ndoc as ndoc_recent
                FROM ts_stat('SELECT to_tsvector(' || quote_literal('${ftsLang}') || ', ' || quote_ident('${column}') || ') FROM ' || quote_ident('${table}') || ' WHERE id > (SELECT COALESCE(max(id), 0) - 50000 FROM ' || quote_ident('${table}') || ')')
            )
            UPDATE ${quotedLexTable} l
            SET ndoc_recent = r.ndoc_recent
            FROM recent_stats r
            WHERE l.lexeme = r.lexeme;

            CREATE UNIQUE INDEX ${lexIndex} ON ${quotedLexTable} (lexeme);
            ANALYZE ${quotedLexTable};
        `);
        console.log(pc.green(`   ✓ Lexemes table built in ${((performance.now() - s7) / 1000).toFixed(2)}s`));

        // Stats
        const countRes = await client.query(`SELECT COUNT(*) as cnt FROM ${quotedFinalTable};`);
        const delCountRes = await client.query(`SELECT COUNT(*) as cnt FROM ${quotedDeletesTable};`);
        const lexCountRes = await client.query(`SELECT COUNT(*) as cnt FROM ${quotedLexTable};`);
        const sizeRes = await client.query(`
            SELECT 
                pg_size_pretty(pg_relation_size('${quotedFinalTable}')) as table_size,
                pg_size_pretty(pg_total_relation_size('${quotedFinalTable}')) as total_size;
        `);

        const totalElapsed = ((performance.now() - t0) / 1000).toFixed(2);
        console.log(pc.bold(pc.green(`\n🎉 Dictionary created successfully in ${totalElapsed}s!`)));
        console.log(`   Table:      ${finalName}`);
        console.log(`   Words:      ${Number(countRes.rows[0].cnt).toLocaleString()}`);
        console.log(`   Deletes:    ${Number(delCountRes.rows[0].cnt).toLocaleString()} (${deletesTable})`);
        console.log(`   Lexemes:    ${Number(lexCountRes.rows[0].cnt).toLocaleString()} (${lexTable})`);
        console.log(`   Table Size: ${sizeRes.rows[0].table_size}`);
        console.log(`   Total Size: ${sizeRes.rows[0].total_size}`);

    } finally {
        client.release();
        await pool.end();
    }
}

// CLI argument parsing
function parseArgs(): DictCreateOptions | null {
    const args = process.argv.slice(2);
    const options: Partial<DictCreateOptions> = {};

    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (arg === '--table' && args[i + 1]) options.table = args[++i];
        else if (arg === '--column' && args[i + 1]) options.column = args[++i];
        else if (arg === '--output' && args[i + 1]) options.output = args[++i];
        else if (arg === '--language' && args[i + 1]) options.language = args[++i];
        else if (arg === '--min-length' && args[i + 1]) options.minLength = parseInt(args[++i], 10);
        else if (arg === '--min-ndoc' && args[i + 1]) options.minNdoc = parseInt(args[++i], 10);
        else if (arg === '--host' && args[i + 1]) options.host = args[++i];
        else if (arg === '--port' && args[i + 1]) options.port = parseInt(args[++i], 10);
        else if (arg === '--user' && args[i + 1]) options.user = args[++i];
        else if (arg === '--password' && args[i + 1]) options.password = args[++i];
        else if (arg === '--database' && args[i + 1]) options.database = args[++i];
    }

    if (!options.table || !options.column) {
        return null;
    }
    return options as DictCreateOptions;
}

if (require.main === module) {
    const opts = parseArgs();
    if (!opts) {
        console.log(pc.red('Error: Missing required arguments.'));
        console.log('Usage: pg-smart-search dict:create --table <tbl> --column <col> [--output <dict_tbl>] [--language <simple|english|russian>] [--min-ndoc <2>]');
        process.exit(1);
    }
    createDictionary(opts).catch((err) => {
        console.error(pc.red(`\n❌ Dictionary creation failed: ${err.message}`));
        process.exit(1);
    });
}

#!/usr/bin/env node
import fs from 'fs/promises';
import path from 'path';
import pc from 'picocolors';
import { performance } from 'perf_hooks';
import { TrigramSearchEngine, SearchTier } from '../engines/trigram-engine';
import { PgAdapter } from '../adapters/pg-adapter';
import { SqlSanitizer } from '../core/sql-sanitizer';
import {
    CliCommonOptions,
    createDbPool,
    listPublicTables,
    listTextColumns,
    printBanner,
} from './cli-utils';

export interface QueryResultInfo {
    query: string;
    correctedFrom?: string;
    path: string;
    elapsedMs: number;
    rowsFound: number;
    items: any[];
    explainPlan?: string;
}

/**
 * Attempts to load search-config.(js|ts) from current working directory
 */
async function loadLocalConfig(): Promise<any | null> {
    const cwd = process.cwd();
    const jsPath = path.resolve(cwd, 'search-config.js');
    try {
        await fs.access(jsPath);
        return require(jsPath);
    } catch {}
    return null;
}

/**
 * Executes interactive search query and diagnostics
 */
export async function runQuery(
    searchText: string,
    options: CliCommonOptions
): Promise<QueryResultInfo> {
    if (!searchText) {
        throw new Error('Search query text is required. Usage: npx pg-smart-search query "<text>"');
    }

    printBanner(`Search Query X-Ray: "${searchText}"`);

    const localConfig = await loadLocalConfig();
    const table = options.table || localConfig?.tableName || localConfig?.searchEngine?.config?.tableName;

    const pool = createDbPool(options);

    let resolvedTable = table;
    if (!resolvedTable) {
        const tables = await listPublicTables(pool);
        if (tables.length === 0) throw new Error('No public tables found.');
        resolvedTable = tables[0];
        console.log(pc.yellow(`[Auto] Using table: "${resolvedTable}"`));
    }

    let columns = options.columns || localConfig?.searchColumns || localConfig?.searchEngine?.config?.searchColumns;
    if (!columns || columns.length === 0) {
        columns = await listTextColumns(pool, resolvedTable);
        if (columns.length === 0) throw new Error(`Table "${resolvedTable}" has no text columns.`);
        console.log(pc.yellow(`[Auto] Using search columns: ${columns.join(', ')}`));
    }

    const adapter = new PgAdapter({
        connectionString: options.url || process.env.DATABASE_URL,
        host: options.host,
        port: options.port,
        user: options.user,
        password: options.password,
        database: options.database,
        max: 5,
        statementTimeoutMs: 10000,
    });

    const cleanTable = resolvedTable.replace(/[^a-zA-Z0-9_]/g, '');

    const engine = new TrigramSearchEngine(adapter, {
        tableName: resolvedTable,
        searchColumns: columns,
        ftsColumn: 'search_vector',
        dictionary: {
            table: `${cleanTable}_words`,
            deletesTable: `${cleanTable}_words_deletes`,
            lexemeTable: `${cleanTable}_lexemes`,
        },
        tier: options.tier ? SearchTier[options.tier] : SearchTier.STANDARD,
    });

    const limit = options.limit || 10;
    const skipTotalCount = !options.count;

    // 1. Warm up database connection & apply startup settings
    const connT0 = performance.now();
    await adapter.query('SELECT 1;');
    const connMs = parseFloat((performance.now() - connT0).toFixed(2));

    // 2. Execute target search (Cold execution)
    const coldT0 = performance.now();
    try {
        const searchRes = await engine.search({
            query: searchText,
            limit,
            skipTotalCount,
        });
        const coldMs = parseFloat((performance.now() - coldT0).toFixed(2));

        // 3. Measure warm in-memory & buffer pool latency
        const warmT0 = performance.now();
        await engine.search({
            query: searchText,
            limit,
            skipTotalCount,
        });
        const warmMs = parseFloat((performance.now() - warmT0).toFixed(2));

        const queryPath = (searchRes.metadata as any)?.path || 'unknown';
        const correctedFrom = (searchRes.metadata as any)?.correctedFrom as string | undefined;
        const correctedQuery = (searchRes.metadata as any)?.correctedQuery as string | undefined;

        // Print X-Ray Header
        console.log(pc.bold(pc.white('Search Routing & Diagnostics:')));
        console.log(pc.dim('---------------------------------------------------------'));
        console.log(`  Query:          "${pc.bold(searchText)}"`);
        if (correctedFrom && correctedQuery) {
            console.log(`  Typo Correction: ${pc.yellow(`"${correctedFrom}"`)} ➔ ${pc.green(`"${correctedQuery}"`)} (via SymSpell delete-1 variants)`);
        } else if (correctedFrom) {
            console.log(`  Typo Correction: corrected from ${pc.yellow(`"${correctedFrom}"`)}`);
        } else {
            console.log(`  Typo Correction: ${pc.dim('None (exact token lookup)')}`);
        }
        console.log(`  Routing Path:   ${pc.bold(pc.cyan(queryPath))}`);
        console.log(`  Execution Time: ${pc.bold(pc.green(`${warmMs} ms`))} ${pc.dim(`(cold: ${coldMs} ms, connection handshake: ${connMs} ms)`)}`);
        const totalMatches = searchRes.pagination?.total !== undefined
            ? searchRes.pagination.total.toLocaleString()
            : `${searchRes.data.length}${searchRes.pagination?.hasNext ? '+' : ''}`;
        console.log(`  Matches Found:  ${totalMatches}`);
        console.log(pc.dim('---------------------------------------------------------\n'));

        // Print Results Table
        console.log(pc.bold(pc.white(`Top ${Math.min(searchRes.data.length, limit)} Results:`)));
        if (searchRes.data.length === 0) {
            console.log(pc.yellow('  (No records matched this query)\n'));
        } else {
            console.log('  | # | ID | Relevance | Content Preview |');
            console.log('  |:---|:---:|:---:|:---|');
            searchRes.data.slice(0, limit).forEach((item: any, idx: number) => {
                const id = item.id !== undefined ? String(item.id) : '-';
                const rel = item.relevance !== undefined ? parseFloat(item.relevance).toFixed(3) : '1.000';
                const firstCol = columns[0];
                const rawContent = String(item[firstCol] || item.text || item.title || item.name || Object.values(item)[1] || '');
                const preview = rawContent.replace(/\s+/g, ' ').slice(0, 60);
                console.log(`  | ${idx + 1} | ${id} | ${rel} | ${preview} |`);
            });
            console.log('');
        }

        // Handle --explain
        let explainPlan: string | undefined;
        if (options.explain) {
            console.log(pc.bold(pc.yellow('🔍 PostgreSQL EXPLAIN (ANALYZE, BUFFERS) Plan:')));
            console.log(pc.dim('---------------------------------------------------------'));

            const qTable = SqlSanitizer.quoteIdentifier(resolvedTable);
            const ftsLang = SqlSanitizer.validateLanguage(options.language || 'english');

            try {
                // Run EXPLAIN based on path
                let explainSql = '';
                if (queryPath.startsWith('fts')) {
                    explainSql = `
                        EXPLAIN (ANALYZE, BUFFERS)
                        SELECT *, ts_rank("search_vector", websearch_to_tsquery('${ftsLang}', '${searchText.replace(/'/g, "''")}')) as relevance
                        FROM ${qTable}
                        WHERE "search_vector" @@ websearch_to_tsquery('${ftsLang}', '${searchText.replace(/'/g, "''")}')
                        ORDER BY relevance DESC
                        LIMIT ${limit};
                    `;
                } else {
                    const firstCol = SqlSanitizer.quoteIdentifier(columns[0]);
                    explainSql = `
                        EXPLAIN (ANALYZE, BUFFERS)
                        SELECT *, similarity(${firstCol}, '${searchText.replace(/'/g, "''")}') as relevance
                        FROM ${qTable}
                        WHERE ${firstCol} % '${searchText.replace(/'/g, "''")}'
                        ORDER BY relevance DESC
                        LIMIT ${limit};
                    `;
                }

                const planRes = await pool.query<{ 'QUERY PLAN': string }>(explainSql);
                explainPlan = planRes.rows.map(r => r['QUERY PLAN']).join('\n');
                console.log(pc.dim(explainPlan));
            } catch (explainErr: any) {
                explainPlan = `EXPLAIN error: ${explainErr.message}`;
                console.log(pc.red(explainPlan));
            }
            console.log(pc.dim('---------------------------------------------------------\n'));
        }

        return {
            query: searchText,
            correctedFrom,
            path: queryPath,
            elapsedMs: warmMs,
            rowsFound: searchRes.data.length,
            items: searchRes.data,
            explainPlan,
        };

    } finally {
        await adapter.end().catch(() => {});
        await pool.end().catch(() => {});
    }
}

if (require.main === module) {
    const { parseArgs } = require('./cli-utils');
    const { positional, options } = parseArgs(process.argv.slice(2));
    const term = positional.join(' ');
    runQuery(term, options).catch(err => {
        console.error(pc.red(`\n❌ Query failed: ${err.message}`));
        process.exit(1);
    });
}

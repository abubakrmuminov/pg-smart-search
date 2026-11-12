import { Pool, PoolConfig } from 'pg';
import pc from 'picocolors';
import { SqlSanitizer } from '../core/sql-sanitizer';

export interface CliCommonOptions {
    url?: string;
    table?: string;
    columns?: string[];
    language?: string;
    tier?: 'LITE' | 'STANDARD' | 'ADVANCED';
    yes?: boolean;
    dryRun?: boolean;
    outputSql?: string;
    configOut?: string;
    withDict?: boolean;
    recentWindow?: number;
    minLength?: number;
    minNdoc?: number;
    concurrency?: number[];
    duration?: number;
    iterations?: number;
    limit?: number;
    explain?: boolean;
    host?: string;
    port?: number;
    user?: string;
    password?: string;
    database?: string;
    [key: string]: any;
}

/**
 * Universal command-line argument parser for pg-smart-search
 */
export function parseArgs(rawArgs: string[]): { command: string; positional: string[]; options: CliCommonOptions } {
    let command = '';
    const positional: string[] = [];
    const options: CliCommonOptions = {
        language: 'english',
        recentWindow: 50000,
        minLength: 3,
        minNdoc: 2,
        limit: 10,
        duration: 10,
        concurrency: [1, 8, 32],
    };

    let i = 0;
    while (i < rawArgs.length) {
        const arg = rawArgs[i];

        if (!arg.startsWith('-') && !command) {
            command = arg;
            i++;
            continue;
        }

        if (!arg.startsWith('-') && command) {
            positional.push(arg);
            i++;
            continue;
        }

        // Flags & options
        const [key, inlineVal] = arg.includes('=') ? arg.split('=', 2) : [arg, undefined];
        const nextVal = () => (inlineVal !== undefined ? inlineVal : rawArgs[++i]);

        switch (key) {
            case '--url':
            case '-u':
                options.url = nextVal();
                break;
            case '--table':
            case '-t':
                options.table = nextVal();
                break;
            case '--columns':
            case '--column':
            case '-c': {
                const val = nextVal();
                if (val) {
                    options.columns = val.split(',').map(s => s.trim()).filter(Boolean);
                }
                break;
            }
            case '--language':
            case '--lang':
            case '-l':
                options.language = nextVal();
                break;
            case '--tier': {
                const t = (nextVal() || '').toUpperCase();
                if (t === 'LITE' || t === 'STANDARD' || t === 'ADVANCED') {
                    options.tier = t;
                }
                break;
            }
            case '--yes':
            case '-y':
                options.yes = true;
                break;
            case '--dry-run':
                options.dryRun = true;
                break;
            case '--output-sql':
                options.outputSql = nextVal();
                break;
            case '--config-out':
                options.configOut = nextVal();
                break;
            case '--with-dict':
                options.withDict = true;
                break;
            case '--recent-window':
                options.recentWindow = parseInt(nextVal(), 10) || 50000;
                break;
            case '--min-length':
                options.minLength = parseInt(nextVal(), 10) || 3;
                break;
            case '--min-ndoc':
                options.minNdoc = parseInt(nextVal(), 10) || 2;
                break;
            case '--concurrency': {
                const cVal = nextVal();
                if (cVal) {
                    options.concurrency = cVal.split(',').map(s => parseInt(s.trim(), 10)).filter(n => !isNaN(n) && n > 0);
                }
                break;
            }
            case '--duration':
            case '-d':
                options.duration = parseInt(nextVal(), 10) || 10;
                break;
            case '--iterations':
                options.iterations = parseInt(nextVal(), 10);
                break;
            case '--limit':
                options.limit = parseInt(nextVal(), 10) || 10;
                break;
            case '--explain':
                options.explain = true;
                break;
            case '--host':
            case '-h':
                if (key === '-h' && i === 0) options.help = true;
                else options.host = nextVal();
                break;
            case '--port':
            case '-p':
                options.port = parseInt(nextVal(), 10);
                break;
            case '--user':
                options.user = nextVal();
                break;
            case '--password':
                options.password = nextVal();
                break;
            case '--database':
            case '--db':
                options.database = nextVal();
                break;
            case '--help':
                options.help = true;
                break;
            case '--version':
            case '-v':
                options.version = true;
                break;
            default:
                // Unknown options stored as boolean or string
                if (inlineVal !== undefined) {
                    options[key.replace(/^--?/, '')] = inlineVal;
                } else if (rawArgs[i + 1] && !rawArgs[i + 1].startsWith('-')) {
                    options[key.replace(/^--?/, '')] = rawArgs[++i];
                } else {
                    options[key.replace(/^--?/, '')] = true;
                }
                break;
        }
        i++;
    }

    return { command, positional, options };
}

/**
 * Resolves PostgreSQL pool configuration from options and environment variables
 */
export function getDbConfig(options: CliCommonOptions): PoolConfig {
    if (options.url || process.env.DATABASE_URL) {
        return {
            connectionString: options.url || process.env.DATABASE_URL,
            max: 10,
        };
    }

    return {
        host: options.host || process.env.PGHOST || 'localhost',
        port: options.port || Number(process.env.PGPORT) || (process.env.DATABASE_URL ? undefined : 5432),
        user: options.user || process.env.PGUSER || 'postgres',
        password: options.password || process.env.PGPASSWORD || 'postgres',
        database: options.database || process.env.PGDATABASE || 'postgres',
        max: 10,
    };
}

/**
 * Creates a connected Pool instance
 */
export function createDbPool(options: CliCommonOptions): Pool {
    const config = getDbConfig(options);
    return new Pool(config);
}

/**
 * Inspects public tables in database
 */
export async function listPublicTables(pool: Pool): Promise<string[]> {
    const res = await pool.query<{ table_name: string }>(`
        SELECT table_name 
        FROM information_schema.tables 
        WHERE table_schema = 'public' 
          AND table_type = 'BASE TABLE'
          AND table_name NOT LIKE '%_words'
          AND table_name NOT LIKE '%_words_deletes'
          AND table_name NOT LIKE '%_lexemes'
        ORDER BY table_name;
    `);
    return res.rows.map(r => r.table_name);
}

/**
 * Inspects text/varchar columns in a given table
 */
export async function listTextColumns(pool: Pool, table: string): Promise<string[]> {
    const res = await pool.query<{ column_name: string }>(`
        SELECT column_name 
        FROM information_schema.columns 
        WHERE table_schema = 'public' 
          AND table_name = $1 
          AND data_type IN ('text', 'character varying', 'varchar')
        ORDER BY ordinal_position;
    `, [table]);
    return res.rows.map(r => r.column_name);
}

/**
 * Returns row count of a table
 */
export async function getTableRowCount(pool: Pool, table: string): Promise<number> {
    const quotedTable = SqlSanitizer.quoteIdentifier(table, 'table');
    const res = await pool.query<{ cnt: string }>(`SELECT count(*) as cnt FROM ${quotedTable};`);
    return parseInt(res.rows[0]?.cnt || '0', 10);
}

/**
 * Recommends SearchTier based on row count
 */
export function recommendTier(rowCount: number): 'LITE' | 'STANDARD' | 'ADVANCED' {
    if (rowCount < 100000) return 'LITE';
    if (rowCount < 1000000) return 'STANDARD';
    return 'ADVANCED';
}

/**
 * Prints styled banner header
 */
export function printBanner(title: string): void {
    console.log(pc.bold(pc.cyan(`\n⚡ pg-smart-search v3.0.0 — ${title}\n`)));
}

#!/usr/bin/env node
import pc from 'picocolors';
import { parseArgs } from './cli-utils';
import { runInit } from './init';
import { createDictionary } from './dict';
import { runDoctor } from './doctor';
import { runQuery } from './query';
import { runBenchmark } from './bench';

const VERSION = '3.0.0';

function printHelp(): void {
    console.log(pc.bold(pc.cyan(`\n⚡ pg-smart-search CLI v${VERSION}\n`)));
    console.log(`High-performance fuzzy search engine and toolkit for PostgreSQL.\n`);
    console.log(pc.bold('Usage:'));
    console.log(`  npx pg-smart-search ${pc.green('<command>')} [options]\n`);

    console.log(pc.bold('Commands:'));
    console.log(`  ${pc.green('init')}                   Interactive & automated wizard to set up search vectors, GIN indexes & SDK config`);
    console.log(`  ${pc.green('dict:create')}            Zero-downtime build of natural words, SymSpell deletes, and stemmed lexemes tables`);
    console.log(`  ${pc.green('dict:refresh')}           Alias for dict:create (zero-downtime atomic refresh with lock_timeout)`);
    console.log(`  ${pc.green('doctor')}                 Diagnostic health-check of table, extensions, GIN indexes, and recency window`);
    console.log(`  ${pc.green('query <text>')}            Test search query directly from terminal with routing X-Ray & --explain`);
    console.log(`  ${pc.green('bench')}                  Multi-concurrency benchmark against real user data with realistic query mix\n`);

    console.log(pc.bold('Global Options:'));
    console.log(`  ${pc.yellow('--url, -u <dsn>')}         PostgreSQL connection string (defaults to DATABASE_URL)`);
    console.log(`  ${pc.yellow('--table, -t <name>')}      Target table name`);
    console.log(`  ${pc.yellow('--columns, -c <c1,c2>')}   Comma-separated list of text columns to index`);
    console.log(`  ${pc.yellow('--language, -l <lang>')}   FTS language dictionary (default: english)`);
    console.log(`  ${pc.yellow('--tier <TIER>')}           Search Tier (LITE, STANDARD, ADVANCED)`);
    console.log(`  ${pc.yellow('--yes, -y')}               Non-interactive mode (use defaults or flags for CI/CD)`);
    console.log(`  ${pc.yellow('--dry-run')}               Print generated SQL migrations without modifying database`);
    console.log(`  ${pc.yellow('--help, -h')}              Show this help message`);
    console.log(`  ${pc.yellow('--version, -v')}           Show CLI version\n`);

    console.log(pc.bold('Examples:'));
    console.log(pc.dim('  # Interactive setup wizard with table auto-discovery'));
    console.log(`  npx pg-smart-search init\n`);
    console.log(pc.dim('  # Non-interactive migration dry-run with SQL export'));
    console.log(`  npx pg-smart-search init --table articles --columns title,body --dry-run --output-sql setup.sql\n`);
    console.log(pc.dim('  # Build SymSpell dictionary and recency statistics'));
    console.log(`  npx pg-smart-search dict:create --table articles --columns title,body\n`);
    console.log(pc.dim('  # Check schema health and missing indexes'));
    console.log(`  npx pg-smart-search doctor --table articles\n`);
    console.log(pc.dim('  # Test search query with PostgreSQL execution plan'));
    console.log(`  npx pg-smart-search query "postgresql perfformance" --table articles --explain\n`);
    console.log(pc.dim('  # Run 3-phase concurrency benchmark on user data'));
    console.log(`  npx pg-smart-search bench --table articles --concurrency 1,8,32 --duration 5\n`);
}

async function main(): Promise<void> {
    const rawArgs = process.argv.slice(2);
    const { command, positional, options } = parseArgs(rawArgs);

    if (options.version || command === 'version' || command === '-v' || command === '--version') {
        console.log(`pg-smart-search v${VERSION}`);
        return;
    }

    if (options.help || !command || command === 'help') {
        printHelp();
        return;
    }

    switch (command) {
        case 'init':
            await runInit(options);
            break;

        case 'dict:create':
        case 'dict:refresh':
        case 'dict':
            await createDictionary(options);
            break;

        case 'doctor':
        case 'check':
        case 'audit':
            await runDoctor(options);
            break;

        case 'query':
        case 'search': {
            const queryText = positional.join(' ') || (options.query as string);
            if (!queryText) {
                console.error(pc.red('Error: Missing search query text.'));
                console.log('Usage: npx pg-smart-search query "<search text>" [--explain] [--table <table>]');
                process.exit(1);
            }
            await runQuery(queryText, options);
            break;
        }

        case 'bench':
        case 'benchmark':
            await runBenchmark(options);
            break;

        default:
            console.error(pc.red(`\nUnknown command: "${command}"`));
            printHelp();
            process.exit(1);
    }
}

if (require.main === module) {
    main().catch(err => {
        console.error(pc.red(`\n❌ Error: ${err.message}`));
        process.exit(1);
    });
}

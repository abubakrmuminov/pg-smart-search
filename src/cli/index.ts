#!/usr/bin/env node
import pc from 'picocolors';
import { createDictionary } from './dict';

const subcommand = process.argv[2];

async function main() {
    if (subcommand === 'dict:create') {
        const args = process.argv.slice(3);
        const options: any = {};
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
            console.error(pc.red('Error: --table and --column are required for dict:create.'));
            console.log('Usage: pg-smart-search dict:create --table <tbl> --column <col> [--output <dict_tbl>] [--language <simple>] [--min-ndoc <2>]');
            process.exit(1);
        }

        await createDictionary(options);
    } else {
        console.log(pc.bold(pc.cyan('\n🔍 pg-smart-search CLI\n')));
        console.log('Commands:');
        console.log(pc.green('  dict:create    ') + 'Builds a pre-aggregated word dictionary for fast fuzzy search');
        console.log(pc.dim('\nExample:'));
        console.log(pc.dim('  pg-smart-search dict:create --table documents --column text --output documents_words --min-ndoc 2\n'));
    }
}

main().catch((err) => {
    console.error(pc.red(`Error: ${err.message}`));
    process.exit(1);
});

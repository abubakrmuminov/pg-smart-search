#!/usr/bin/env ts-node
/**
 * Explain tool: runs EXPLAIN (ANALYZE, BUFFERS) for each search strategy
 * and writes the physical plans to bench/explain_plans.txt.
 * Run via: npm run bench:explain
 */
import pc from 'picocolors';
import fs from 'fs/promises';
import path from 'path';
import { TrigramSearchEngine, SearchTier } from '../engines/trigram-engine';
import { PgAdapter } from '../adapters/pg-adapter';
import { DatabaseAdapter } from '../adapters/base-adapter';

interface PlanEntry {
    tier: string;
    sql: string;
    plan: string;
}

class ExplainAdapter implements DatabaseAdapter {
    public plans: PlanEntry[] = [];
    private currentTier: string = 'UNKNOWN';

    constructor(private realAdapter: PgAdapter) {}

    setTier(tier: string) {
        this.currentTier = tier;
    }

    async query<T = Record<string, unknown>>(
        sql: string,
        params?: unknown[],
        options?: { signal?: AbortSignal },
    ): Promise<T[]> {
        const trimmed = sql.trim().toUpperCase();
        
        // We only want to explain SELECT queries, not GUC settings (SETLOCAL, BEGIN, COMMIT, etc.)
        if (trimmed.startsWith('SELECT')) {
            const explainSql = `EXPLAIN (ANALYZE, BUFFERS) ${sql}`;
            try {
                const planRows = await this.realAdapter.query<any>(explainSql, params, options);
                const planText = planRows.map(r => r['QUERY PLAN'] || Object.values(r)[0]).join('\n');
                
                this.plans.push({
                    tier: this.currentTier,
                    sql: this.formatSqlWithParams(sql, params),
                    plan: planText
                });
            } catch (err: any) {
                this.plans.push({
                    tier: this.currentTier,
                    sql: this.formatSqlWithParams(sql, params),
                    plan: `FAILED TO EXPLAIN: ${err.message}`
                });
            }
            // Return empty rows so the mapping logic doesn't crash on null and continues normally
            return [] as T[];
        }
        
        return this.realAdapter.query<T>(sql, params, options);
    }

    async execute(
        sql: string,
        params?: unknown[],
        options?: { signal?: AbortSignal },
    ): Promise<void> {
        await this.query(sql, params, options);
    }

    async transaction<T>(
        callback: (adapter: DatabaseAdapter) => Promise<T>,
        options?: { signal?: AbortSignal },
    ): Promise<T> {
        return callback(this);
    }

    private formatSqlWithParams(sql: string, params?: unknown[]): string {
        if (!params || params.length === 0) return sql;
        const paramComments = params.map((p, i) => `-- $${i + 1} = ${JSON.stringify(p)}`).join('\n');
        return `${paramComments}\n${sql}`;
    }
}

async function runExplain() {
    console.log(pc.bold(pc.cyan('\n🔍 pg-smart-search Query Plan Explainer')));
    console.log(pc.dim('   Generating EXPLAIN (ANALYZE, BUFFERS) for search strategies...\n'));

    const baseAdapter = new PgAdapter();
    const explainAdapter = new ExplainAdapter(baseAdapter);

    try {
        // Verify database has tables
        const countRes = await baseAdapter.query<any>("SELECT COUNT(*) as count FROM hadiths", []);
        const count = Number(countRes[0]?.count || 0);
        console.log(pc.green(`✅ Connected to database with ${count.toLocaleString()} rows in "hadiths".`));

        const searchQuery = 'Great AI Impacts';

        // 1. LITE strategy
        console.log(pc.yellow('  • Explaining LITE Tier query...'));
        explainAdapter.setTier('LITE');
        const liteEngine = new TrigramSearchEngine(explainAdapter, {
            tableName: 'hadiths',
            searchColumns: ['text'],
            tier: SearchTier.LITE
        });
        await liteEngine.search({ query: searchQuery, limit: 20 });

        // 2. STANDARD strategy (Hybrid FTS + Trigram standard search)
        console.log(pc.yellow('  • Explaining STANDARD Tier query...'));
        explainAdapter.setTier('STANDARD');
        const standardEngine = new TrigramSearchEngine(explainAdapter, {
            tableName: 'hadiths',
            searchColumns: ['text'],
            ftsColumn: 'search_vector',
            tier: SearchTier.STANDARD
        });
        await standardEngine.search({ query: searchQuery, limit: 20 });

        // 3. ADVANCED strategy
        console.log(pc.yellow('  • Explaining ADVANCED Tier query...'));
        explainAdapter.setTier('ADVANCED');
        const advancedEngine = new TrigramSearchEngine(explainAdapter, {
            tableName: 'hadiths',
            searchColumns: ['text'],
            tier: SearchTier.ADVANCED
        });
        await advancedEngine.search({ query: searchQuery, limit: 20 });

        // 4. VECTOR strategy (optional, check if embedding exists first)
        console.log(pc.yellow('  • Checking for VECTOR Tier feasibility...'));
        const columnsRes = await baseAdapter.query<any>(`
            SELECT column_name 
            FROM information_schema.columns 
            WHERE table_name = 'hadiths' AND column_name = 'embedding'
        `, []);
        
        if (columnsRes.length > 0) {
            console.log(pc.yellow('  • Explaining VECTOR Tier query...'));
            explainAdapter.setTier('VECTOR');
            const vectorEngine = new TrigramSearchEngine(explainAdapter, {
                tableName: 'hadiths',
                searchColumns: ['text'],
                tier: SearchTier.VECTOR
            });
            // Mock embedding for explain
            await vectorEngine.search({ query: searchQuery, limit: 20 });
        } else {
            console.log(pc.dim('  • Skipping VECTOR Tier (no "embedding" column on table "hadiths")'));
        }

        // --- Save plans to file ---
        const benchDir = path.resolve(__dirname, '../../bench');
        await fs.mkdir(benchDir, { recursive: true });
        const filePath = path.join(benchDir, 'explain_plans.txt');
        
        let outputText = `=========================================================\n`;
        outputText += `pg-smart-search QUERY PLAN REPORT\n`;
        outputText += `Generated: ${new Date().toISOString()}\n`;
        outputText += `=========================================================\n\n`;

        for (const entry of explainAdapter.plans) {
            outputText += `#########################################################\n`;
            outputText += `### TIER: ${entry.tier}\n`;
            outputText += `#########################################################\n\n`;
            outputText += `--- SQL QUERY ---\n`;
            outputText += `${entry.sql.trim()}\n\n`;
            outputText += `--- PHYSICAL QUERY PLAN ---\n`;
            outputText += `${entry.plan}\n\n\n`;
        }

        await fs.writeFile(filePath, outputText);
        console.log(pc.green(`\n✅ Saved explain plans to: ${pc.bold(filePath)}`));

    } catch (err: any) {
        console.error(pc.red('\n❌ Explain failed:'), err.message);
        process.exit(1);
    } finally {
        await baseAdapter.end();
    }
}

runExplain().catch(console.error);

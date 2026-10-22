import { Pool, PoolClient } from 'pg';
import { DatabaseAdapter, QueryOptions, isAbortError } from './base-adapter';
import { ThresholdCalculator } from '../core/threshold-calculator';

/**
 * Reads the backend PID node-postgres already receives for free during the connection
 * handshake (BackendKeyData), guaranteed to be set before `pool.connect()` resolves.
 * Avoids a `SELECT pg_backend_pid()` round trip on every single query (#C1). Not in
 * @types/pg's public surface, hence the narrow cast; falls back to undefined (meaning
 * "cancellation unavailable for this query") if a future driver version removes it.
 */
function getProcessId(client: PoolClient): number | undefined {
    const pid = (client as unknown as { processID?: number }).processID;
    return typeof pid === 'number' ? pid : undefined;
}

const STARTUP_SETTINGS: Record<string, string> = {
    'pg_trgm.word_similarity_threshold': String(ThresholdCalculator.MIN_THRESHOLD),
    'pg_trgm.similarity_threshold': '0.2',
};

/** Session-level GUC values currently applied on each pooled connection. */
const sessionSettings = new WeakMap<PoolClient, Map<string, string>>();

async function applySessionSettings(client: PoolClient, wanted?: Record<string, string>): Promise<void> {
    if (!wanted) return;
    let current = sessionSettings.get(client);
    if (!current) {
        // new connection: it starts with the values from `options: -c ...`
        current = new Map(Object.entries(STARTUP_SETTINGS));
        sessionSettings.set(client, current);
    }
    for (const [name, value] of Object.entries(wanted)) {
        if (current.get(name) === value) continue;
        await client.query('SELECT set_config($1, $2, false)', [name, value]);
        current.set(name, value);
    }
}

/** Connection-level defaults shared by the primary pool and the cancellation pool. */
interface PgAdapterConnectionConfig {
    host?: string;
    port?: number;
    user?: string;
    password?: string;
    database?: string;
    max?: number;
    /** Server-side statement_timeout in ms; a stuck query is killed instead of holding a pool slot forever (default: 30000, #C8) */
    statementTimeoutMs?: number;
    /** Time to wait for a new connection before failing (default: 10000, #C8) */
    connectionTimeoutMs?: number;
    /** Time an idle pooled connection is kept open before being closed (default: 30000, #C8) */
    idleTimeoutMs?: number;
}

/**
 * Real PostgreSQL adapter using the `pg` library.
 * Use this for integration and benchmarking against an actual database.
 */
export class PgAdapter implements DatabaseAdapter {
    private pool: Pool;
    private cancelPool: Pool;
    private readonly maxConnections: number;
    private totalConnects = 0;

    constructor(connectionConfig?: PgAdapterConnectionConfig) {
        this.maxConnections = connectionConfig?.max || 20;
        const finalConfig = {
            host: connectionConfig?.host || process.env.PG_HOST || 'localhost',
            port: connectionConfig?.port || Number(process.env.PG_PORT) || 5432,
            user: connectionConfig?.user || process.env.PG_USER || 'postgres',
            password: connectionConfig?.password || process.env.PG_PASSWORD || 'postgres',
            database: connectionConfig?.database || process.env.PG_DATABASE || 'postgres',
            application_name: 'pg-smart-search',
            statement_timeout: connectionConfig?.statementTimeoutMs ?? 30_000,
            connectionTimeoutMillis: connectionConfig?.connectionTimeoutMs ?? 10_000,
            idleTimeoutMillis: connectionConfig?.idleTimeoutMs ?? 30_000,
            // (#D1) Set the most permissive word_similarity threshold once, as a libpq
            // startup option -- applied to every new connection with zero extra round
            // trips, unlike the old per-query `SET LOCAL` inside a dedicated transaction.
            // AdvancedStrategy/fuzzySearch enforce the real per-query dynamic threshold
            // themselves via a bind-parameter re-check; this GUC only needs to stay wide
            // enough that the `<%` operator's index pre-filter never excludes candidates
            // a stricter dynamic threshold would otherwise want to see.
            options: `-c pg_trgm.word_similarity_threshold=${ThresholdCalculator.MIN_THRESHOLD} -c pg_trgm.similarity_threshold=0.2`,
        };

        this.pool = new Pool({
            ...finalConfig,
            max: this.maxConnections,
        });
        if (typeof this.pool.on === 'function') {
            this.pool.on('connect', () => {
                this.totalConnects++;
            });
        }

        this.cancelPool = new Pool({
            ...finalConfig,
            max: 10, // Dedicated pool for cancellations (#Turn6/Turn9)
        });
    }

    /**
     * Pre-warms pooled database connections and cancellation pool to eliminate
     * cold-start connection and catalog cache latency.
     */
    async warmup(connections = 20, warmupSql = 'SELECT 1'): Promise<void> {
        const n = Math.min(connections, this.maxConnections);
        const clients = await Promise.all(
            Array.from({ length: n }, () => this.pool.connect()),
        );
        try {
            await Promise.all(clients.map(c => c.query(warmupSql)));
        } finally {
            clients.forEach(c => c.release());
        }
        const canceller = await this.cancelPool.connect();
        canceller.release();
    }

    async query<T = Record<string, unknown>>(
        sql: string,
        params?: unknown[],
        options?: QueryOptions,
    ): Promise<T[]> {
        if (options?.signal?.aborted) {
            throw new Error('AbortError');
        }

        const client = await this.pool.connect();
        const pid = getProcessId(client);
        // (#C2) Guards against cancelling a *different* query: once this query has
        // settled and the connection is released back to the pool, a late abort event
        // must be a no-op instead of calling pg_cancel_backend on whatever new query
        // happens to be running on the reused connection by then.
        let done = false;
        let releaseErr: Error | undefined;

        const abortHandler = async () => {
            if (done || pid === undefined) return;
            const canceller = await this.cancelPool.connect();
            try {
                await canceller.query('SELECT pg_cancel_backend($1)', [pid]);
            } catch (err) {
                // Ignore cancellation errors
            } finally {
                canceller.release();
            }
        };

        if (options?.signal) {
            options.signal.addEventListener('abort', abortHandler, { once: true });
        }

        try {
            await applySessionSettings(client, options?.settings);
            const result = await client.query(sql, params as any[]);
            return result.rows as T[];
        } catch (err) {
            // If set_config failed, the cached state is no longer trustworthy
            if (!isAbortError(err)) {
                sessionSettings.delete(client);
            }
            throw err;
        } finally {
            // (#C3) Always unregister the listener, including on the error path --
            // previously this only ran after a successful query, leaking a listener on
            // the caller's AbortSignal for every failed query.
            done = true;
            if (options?.signal) {
                options.signal.removeEventListener('abort', abortHandler);
            }
            client.release(releaseErr);
        }
    }

    async execute(
        sql: string,
        params?: unknown[],
        options?: QueryOptions,
    ): Promise<void> {
        await this.query(sql, params, options);
    }

    async transaction<T>(
        callback: (adapter: DatabaseAdapter) => Promise<T>,
        options?: { signal?: AbortSignal },
    ): Promise<T> {
        const client = await this.pool.connect();
        if (options?.signal?.aborted) {
            client.release();
            throw new Error('AbortError');
        }

        let releaseErr: Error | undefined;
        try {
            await client.query('BEGIN');
            const txAdapter = new PgClientAdapter(client, this.cancelPool);
            const result = await callback(txAdapter);
            await client.query('COMMIT');
            return result;
        } catch (err) {
            try {
                await client.query('ROLLBACK');
            } catch (rollbackErr) {
                // (#C4) ROLLBACK itself failed, so the connection is in an unknown
                // state. Mark it for the pool to destroy instead of returning a
                // poisoned connection that would break the next borrower. The
                // *original* error is still what's surfaced to the caller.
                releaseErr = rollbackErr as Error;
            }
            throw err;
        } finally {
            client.release(releaseErr);
        }
    }

    getPoolStats(): { total: number; idle: number; waiting: number; max: number; totalConnects: number } {
        return {
            total: this.pool.totalCount,
            idle: this.pool.idleCount,
            waiting: this.pool.waitingCount,
            max: this.maxConnections,
            totalConnects: this.totalConnects,
        };
    }

    async end(): Promise<void> {
        await Promise.all([
            this.pool.end(),
            this.cancelPool.end()
        ]);
    }
}

/** Internal adapter wrapping a single pool client for transaction use */
class PgClientAdapter implements DatabaseAdapter {
    private localSettings = new Map<string, string>();

    constructor(
        private client: PoolClient,
        private cancelPool: Pool,
    ) {}

    private async applyLocalSettings(wanted?: Record<string, string>): Promise<void> {
        if (!wanted) return;
        for (const [name, value] of Object.entries(wanted)) {
            if (this.localSettings.get(name) === value) continue;
            // Inside a transaction, use LOCAL so it is scoped to the transaction
            await this.client.query('SELECT set_config($1, $2, true)', [name, value]);
            this.localSettings.set(name, value);
        }
    }

    async query<T = Record<string, unknown>>(
        sql: string,
        params?: unknown[],
        options?: QueryOptions,
    ): Promise<T[]> {
        if (options?.signal?.aborted) {
            throw new Error('AbortError');
        }

        const pid = getProcessId(this.client);
        // (#C2) A transaction can run several sequential queries on this same client;
        // guard against a late abort (fired for THIS query, but only actually reaching
        // pg_cancel_backend after this query already finished) cancelling whichever
        // next query is now running on the same connection.
        let done = false;

        const abortHandler = async () => {
            if (done || pid === undefined) return;
            const canceller = await this.cancelPool.connect();
            try {
                await canceller.query('SELECT pg_cancel_backend($1)', [pid]);
            } catch (_) {
                // Ignore cancellation errors
            } finally {
                canceller.release();
            }
        };

        if (options?.signal) {
            options.signal.addEventListener('abort', abortHandler, { once: true });
        }

        try {
            await this.applyLocalSettings(options?.settings);
            const result = await this.client.query(sql, params as any[]);
            return result.rows as T[];
        } finally {
            done = true;
            if (options?.signal) {
                options.signal.removeEventListener('abort', abortHandler);
            }
        }
    }

    async execute(
        sql: string,
        params?: unknown[],
        options?: QueryOptions,
    ): Promise<void> {
        await this.query(sql, params, options);
    }

    async transaction<T>(callback: (adapter: DatabaseAdapter) => Promise<T>): Promise<T> {
        return callback(this);
    }
}

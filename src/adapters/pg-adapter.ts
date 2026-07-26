import { Pool, PoolClient } from 'pg';
import { DatabaseAdapter } from './base-adapter';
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

    constructor(connectionConfig?: PgAdapterConnectionConfig) {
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
            options: `-c pg_trgm.word_similarity_threshold=${ThresholdCalculator.MIN_THRESHOLD}`,
        };

        this.pool = new Pool({
            ...finalConfig,
            max: connectionConfig?.max || 20,
        });

        this.cancelPool = new Pool({
            ...finalConfig,
            max: 3, // Small dedicated pool for cancellations
        });
    }

    async query<T = Record<string, unknown>>(
        sql: string,
        params?: unknown[],
        options?: { signal?: AbortSignal },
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
            const result = await client.query(sql, params as any[]);
            return result.rows as T[];
        } finally {
            // (#C3) Always unregister the listener, including on the error path --
            // previously this only ran after a successful query, leaking a listener on
            // the caller's AbortSignal for every failed query.
            done = true;
            if (options?.signal) {
                options.signal.removeEventListener('abort', abortHandler);
            }
            client.release();
        }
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

    async end(): Promise<void> {
        await Promise.all([
            this.pool.end(),
            this.cancelPool.end()
        ]);
    }
}

/** Internal adapter wrapping a single pool client for transaction use */
class PgClientAdapter implements DatabaseAdapter {
    constructor(
        private client: PoolClient,
        private cancelPool: Pool,
    ) {}

    async query<T = Record<string, unknown>>(
        sql: string,
        params?: unknown[],
        options?: { signal?: AbortSignal },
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
        options?: { signal?: AbortSignal },
    ): Promise<void> {
        await this.query(sql, params, options);
    }

    async transaction<T>(callback: (adapter: DatabaseAdapter) => Promise<T>): Promise<T> {
        return callback(this);
    }
}

import { Pool, PoolClient } from 'pg';
import { DatabaseAdapter } from './base-adapter';

/**
 * Real PostgreSQL adapter using the `pg` library.
 * Use this for integration and benchmarking against an actual database.
 */
export class PgAdapter implements DatabaseAdapter {
    private pool: Pool;
    private cancelPool: Pool;

    constructor(connectionConfig?: {
        host?: string;
        port?: number;
        user?: string;
        password?: string;
        database?: string;
        max?: number;
    }) {
        const finalConfig = {
            host: connectionConfig?.host || process.env.PG_HOST || 'localhost',
            port: connectionConfig?.port || Number(process.env.PG_PORT) || 5432,
            user: connectionConfig?.user || process.env.PG_USER || 'postgres',
            password: connectionConfig?.password || process.env.PG_PASSWORD || 'postgres',
            database: connectionConfig?.database || process.env.PG_DATABASE || 'postgres',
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
        
        // v1.4.1: Safer PID retrieval via SQL instead of internal property access
        let pid: number | undefined;
        try {
            const pidResult = await client.query('SELECT pg_backend_pid() AS pid');
            pid = pidResult.rows[0].pid;
        } catch (err) {
            // Fallback: cancellation won't work but query continues
        }
        
        try {
            const abortHandler = async () => {
                if (pid) {
                    const canceller = await this.cancelPool.connect();
                    try {
                        await canceller.query('SELECT pg_cancel_backend($1)', [pid]);
                    } catch (err) {
                        // Ignore cancellation errors
                    } finally {
                        canceller.release();
                    }
                }
            };

            if (options?.signal) {
                options.signal.addEventListener('abort', abortHandler, { once: true });
            }

            const result = await client.query(sql, params as any[]);

            if (options?.signal) {
                options.signal.removeEventListener('abort', abortHandler);
            }
            return result.rows as T[];
        } finally {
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
        try {
            await client.query('BEGIN');
            const txAdapter = new PgClientAdapter(client, this.cancelPool);
            const result = await callback(txAdapter);
            await client.query('COMMIT');
            return result;
        } catch (err) {
            await client.query('ROLLBACK');
            throw err;
        } finally {
            client.release();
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

        // v1.4.1: Safer PID retrieval via SQL instead of internal property access
        let pid: number | undefined;
        try {
            const pidResult = await this.client.query('SELECT pg_backend_pid() AS pid');
            pid = pidResult.rows[0].pid;
        } catch (err) {
            // Ignore PID retrieval errors
        }

        const abortHandler = async () => {
            if (pid) {
                const canceller = await this.cancelPool.connect();
                try {
                    await canceller.query('SELECT pg_cancel_backend($1)', [pid]);
                } catch (_) {
                    // Ignore cancellation errors
                } finally {
                    canceller.release();
                }
            }
        };

        if (options?.signal) {
            options.signal.addEventListener('abort', abortHandler, { once: true });
        }

        try {
            const result = await this.client.query(sql, params as any[]);
            return result.rows as T[];
        } finally {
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

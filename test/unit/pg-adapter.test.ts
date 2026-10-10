import { PgAdapter } from '../../src/adapters/pg-adapter';

// Mock 'pg'
jest.mock('pg', () => {
    return {
        Pool: jest.fn().mockImplementation(() => {
            const mockClient = {
                processID: 12345,
                query: jest.fn().mockResolvedValue({ rows: [{ ok: 1 }] }),
                release: jest.fn(),
            };

            return {
                connect: jest.fn().mockResolvedValue(mockClient),
                query: jest.fn().mockResolvedValue({ rows: [{ ok: 1 }] }),
                end: jest.fn().mockResolvedValue(undefined),
                _mockClient: mockClient,
            };
        }),
    };
});

describe('PgAdapter — warmup & session settings', () => {
    it('warms up connections and the cancel pool', async () => {
        const adapter = new PgAdapter({ max: 5 });
        await adapter.warmup(3, 'SELECT 1');

        const pool = (adapter as any).pool;
        expect(pool.connect).toHaveBeenCalled();
        const client = pool._mockClient;
        expect(client.query).toHaveBeenCalledWith('SELECT 1');
        expect(client.release).toHaveBeenCalled();
    });

    it('clamps warmup connections to maxConnections (#Turn10)', async () => {
        const adapter = new PgAdapter({ max: 5 });
        const pool = (adapter as any).pool;
        pool.connect.mockClear();

        await adapter.warmup(20, 'SELECT 1');
        // Primary pool connect should be called 5 times (maxConnections)
        expect(pool.connect).toHaveBeenCalledTimes(5);
    });

    it('applies session settings and skips redundant set_config calls', async () => {
        const adapter = new PgAdapter({ max: 5 });
        const pool = (adapter as any).pool;
        const client = pool._mockClient;
        client.query.mockClear();

        await adapter.query('SELECT 1', [], {
            settings: { 'pg_trgm.word_similarity_threshold': '0.7' },
        });

        // First call should run set_config because wanted (0.7) !== startup (0.3)
        expect(client.query).toHaveBeenCalledWith(
            'SELECT set_config($1, $2, false)',
            ['pg_trgm.word_similarity_threshold', '0.7'],
        );

        client.query.mockClear();
        // Second call with same setting should NOT call set_config again
        await adapter.query('SELECT 1', [], {
            settings: { 'pg_trgm.word_similarity_threshold': '0.7' },
        });

        expect(client.query).not.toHaveBeenCalledWith(
            'SELECT set_config($1, $2, false)',
            ['pg_trgm.word_similarity_threshold', '0.7'],
        );
    });

    it('applies local settings within transactions', async () => {
        const adapter = new PgAdapter({ max: 5 });
        const pool = (adapter as any).pool;
        const client = pool._mockClient;
        client.query.mockClear();

        await adapter.transaction(async (tx) => {
            await tx.query('SELECT 1', [], {
                settings: { 'pg_trgm.word_similarity_threshold': '0.8' },
            });
        });

        // Inside transaction, it must use LOCAL (3rd parameter true)
        expect(client.query).toHaveBeenCalledWith(
            'SELECT set_config($1, $2, true)',
            ['pg_trgm.word_similarity_threshold', '0.8'],
        );
    });
});

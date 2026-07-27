import { withApiReliability, throwApiError, ApiResponseError } from '../../src/core/api-utils';
import { OpenAIProvider } from '../../src/providers/openai-provider';
import { GeminiProvider } from '../../src/providers/gemini-provider';

/** Builds a fake fetch Response for a given status + JSON body */
function jsonResponse(status: number, body: unknown, statusText = ''): Response {
    return {
        ok: status >= 200 && status < 300,
        status,
        statusText,
        json: async () => body,
    } as unknown as Response;
}

describe('withApiReliability retry classification', () => {
    it('retries a transient failure (network error then success) and eventually succeeds', async () => {
        let calls = 0;
        const fn = jest.fn(async () => {
            calls++;
            if (calls === 1) {
                throw new Error('network blip');
            }
            return 'ok';
        });

        const result = await withApiReliability(fn, { maxAttempts: 3, baseDelayMs: 1 });

        expect(result).toBe('ok');
        expect(calls).toBe(2);
    });

    it('retries a retryable ApiResponseError (503) and succeeds on second attempt', async () => {
        let calls = 0;
        const fn = jest.fn(async () => {
            calls++;
            if (calls === 1) {
                await throwApiError(jsonResponse(503, {}, 'Service Unavailable'), 'OpenAI');
            }
            return 'ok';
        });

        const result = await withApiReliability(fn, { maxAttempts: 3, baseDelayMs: 1 });

        expect(result).toBe('ok');
        expect(calls).toBe(2);
    });

    it('retries a 429 rate-limit error', async () => {
        let calls = 0;
        const fn = jest.fn(async () => {
            calls++;
            if (calls === 1) {
                await throwApiError(jsonResponse(429, { error: { message: 'rate limited' } }), 'OpenAI');
            }
            return 'ok';
        });

        const result = await withApiReliability(fn, { maxAttempts: 3, baseDelayMs: 1 });

        expect(result).toBe('ok');
        expect(calls).toBe(2);
    });

    it('fails after a single attempt on a permanent 401 error, without exhausting maxAttempts', async () => {
        const fn = jest.fn(async () => {
            await throwApiError(jsonResponse(401, { error: { message: 'Invalid API key' } }), 'OpenAI');
        });

        await expect(withApiReliability(fn, { maxAttempts: 3, baseDelayMs: 1 }))
            .rejects.toThrow('OpenAI API error: Invalid API key');

        expect(fn).toHaveBeenCalledTimes(1);
    });

    it('fails after a single attempt on a permanent 400 error', async () => {
        const fn = jest.fn(async () => {
            await throwApiError(jsonResponse(400, { error: { message: 'malformed request' } }), 'Gemini');
        });

        await expect(withApiReliability(fn, { maxAttempts: 3, baseDelayMs: 1 }))
            .rejects.toThrow('Gemini API error: malformed request');

        expect(fn).toHaveBeenCalledTimes(1);
    });

    it('exhausts maxAttempts when every attempt fails with a retryable error', async () => {
        const fn = jest.fn(async () => {
            await throwApiError(jsonResponse(503, {}, 'Service Unavailable'), 'OpenAI');
        });

        await expect(withApiReliability(fn, { maxAttempts: 3, baseDelayMs: 1 }))
            .rejects.toThrow('OpenAI API error: Service Unavailable');

        expect(fn).toHaveBeenCalledTimes(3);
    });

    it('surfaces the API error message thrown by throwApiError as an ApiResponseError with status', async () => {
        await expect(throwApiError(jsonResponse(404, { error: { message: 'model not found' } }), 'OpenAI'))
            .rejects.toMatchObject({ message: 'OpenAI API error: model not found', status: 404 });
    });

    it('classifies a timeout (AbortError) as retryable', async () => {
        let calls = 0;
        const fn = jest.fn(async () => {
            calls++;
            if (calls === 1) {
                const err = new Error('The operation was aborted');
                err.name = 'AbortError';
                throw err;
            }
            return 'ok';
        });

        const result = await withApiReliability(fn, { maxAttempts: 3, baseDelayMs: 1, timeoutMs: 50 });
        expect(result).toBe('ok');
        expect(calls).toBe(2);
    });
});

describe('OpenAIProvider error handling (mocked fetch)', () => {
    const originalFetch = global.fetch;

    afterEach(() => {
        global.fetch = originalFetch;
        jest.restoreAllMocks();
    });

    it('fails fast on a 401 without retrying', async () => {
        const fetchMock = jest.fn().mockResolvedValue(
            jsonResponse(401, { error: { message: 'Incorrect API key provided' } })
        );
        global.fetch = fetchMock as unknown as typeof fetch;

        const provider = new OpenAIProvider('bad-key', 'text-embedding-3-small', 3);

        await expect(provider.generateEmbedding('hello')).rejects.toThrow(
            'OpenAI API error: Incorrect API key provided'
        );
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('retries a 503 then succeeds', async () => {
        const fetchMock = jest.fn()
            .mockResolvedValueOnce(jsonResponse(503, {}, 'Service Unavailable'))
            .mockResolvedValueOnce({
                ok: true,
                status: 200,
                json: async () => ({ data: [{ embedding: [0.1, 0.2, 0.3] }] }),
            } as unknown as Response);
        global.fetch = fetchMock as unknown as typeof fetch;

        const provider = new OpenAIProvider('good-key', 'text-embedding-3-small', 3);
        const embedding = await provider.generateEmbedding('hello');

        expect(embedding).toEqual([0.1, 0.2, 0.3]);
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });
});

describe('GeminiProvider error handling (mocked fetch)', () => {
    const originalFetch = global.fetch;

    afterEach(() => {
        global.fetch = originalFetch;
        jest.restoreAllMocks();
    });

    it('fails fast on a 400 without retrying', async () => {
        const fetchMock = jest.fn().mockResolvedValue(
            jsonResponse(400, { error: { message: 'Invalid request payload' } })
        );
        global.fetch = fetchMock as unknown as typeof fetch;

        const provider = new GeminiProvider('bad-key', 'embedding-001', 3);

        await expect(provider.generateEmbedding('hello')).rejects.toThrow(
            'Gemini API error: Invalid request payload'
        );
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('retries a network error then succeeds', async () => {
        const fetchMock = jest.fn()
            .mockRejectedValueOnce(new Error('network blip'))
            .mockResolvedValueOnce({
                ok: true,
                status: 200,
                json: async () => ({ embedding: { values: [0.4, 0.5] } }),
            } as unknown as Response);
        global.fetch = fetchMock as unknown as typeof fetch;

        const provider = new GeminiProvider('good-key', 'embedding-001', 3);
        const embedding = await provider.generateEmbedding('hello');

        expect(embedding).toEqual([0.4, 0.5]);
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });
});

describe('ApiResponseError', () => {
    it('carries the HTTP status code', () => {
        const err = new ApiResponseError('boom', 500);
        expect(err.status).toBe(500);
        expect(err.message).toBe('boom');
        expect(err).toBeInstanceOf(Error);
    });
});

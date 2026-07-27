import PQueue from 'p-queue';

/** Options for API execution wrapper */
export interface ApiCallOptions {
    maxAttempts?: number;
    baseDelayMs?: number;
    timeoutMs?: number;
    queue?: PQueue;
}

/**
 * Error thrown for a non-OK HTTP response from an embedding provider.
 * Carries the HTTP status code so `withApiReliability` can decide whether
 * the failure is worth retrying (429/5xx) or permanent (other 4xx).
 */
export class ApiResponseError extends Error {
    constructor(message: string, public readonly status: number) {
        super(message);
        this.name = 'ApiResponseError';
    }
}

/**
 * Reads a non-OK fetch `Response`, extracts the provider's error message (if any),
 * and throws an `ApiResponseError` carrying the HTTP status. Shared by all
 * VectorProvider implementations so retry classification lives in one place.
 *
 * @param response - The non-OK Response returned by fetch
 * @param providerLabel - Human-readable provider name for the error message (e.g. "OpenAI")
 */
export async function throwApiError(response: Response, providerLabel: string): Promise<never> {
    let message = response.statusText;
    try {
        const body = await response.json() as { error?: { message?: string } };
        if (body?.error?.message) {
            message = body.error.message;
        }
    } catch {
        // Body wasn't valid JSON (or already consumed) - fall back to statusText
    }
    throw new ApiResponseError(`${providerLabel} API error: ${message}`, response.status);
}

/**
 * Decides whether a failed attempt is worth retrying.
 * - Timeouts/aborts and generic network errors: retryable (transient by nature).
 * - ApiResponseError: retryable only for 429 (rate limit) and 5xx (server error).
 *   Other 4xx (401 bad key, 400 malformed request, 404 unknown model, etc.) are
 *   permanent failures - retrying them just burns attempts and delay for nothing.
 */
function isRetryableError(err: unknown): boolean {
    if (err instanceof ApiResponseError) {
        return err.status === 429 || err.status >= 500;
    }
    return true;
}

/**
 * Shared wrapper for API calls that provides:
 * 1. Concurrency limiting (p-queue)
 * 2. Exponential backoff retry (skipped for non-retryable errors, see `isRetryableError`)
 * 3. Max timeout execution with real AbortSignal support
 */
export async function withApiReliability<T>(
    fn: (signal: AbortSignal) => Promise<T>,
    options: ApiCallOptions = {}
): Promise<T> {
    const {
        maxAttempts = 3,
        baseDelayMs = 500,
        timeoutMs = 15000,
        queue,
    } = options;

    const execute = async (): Promise<T> => {
        let lastError: unknown;

        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), timeoutMs);

            try {
                return await fn(controller.signal);
            } catch (err: unknown) {
                const retryable = isRetryableError(err);
                lastError = err;

                // If it was a timeout (aborted by our timer or external)
                if (err instanceof Error && (err.name === 'AbortError' || err.message.includes('timeout'))) {
                    lastError = new Error(`API call timed out after ${timeoutMs}ms`);
                }

                if (!retryable) {
                    throw lastError;
                }

                if (attempt < maxAttempts) {
                    const delay = baseDelayMs * Math.pow(2, attempt - 1);
                    await new Promise(resolve => setTimeout(resolve, delay));
                }
            } finally {
                clearTimeout(timer);
            }
        }
        throw lastError;
    };

    // p-queue@6.6.2's `add<TaskResultType>()` overload returns `Promise<TaskResultType>`
    // (no `| void` in its shipped .d.ts, confirmed in node_modules/p-queue/dist/index.d.ts),
    // so this already type-checks as `Promise<T>` without a cast. The `void` case that
    // cast used to paper over (e.g. `queue.clear()` racing a pending task) doesn't apply
    // here either: p-queue's `add()` never resolves for a task removed via `clear()`, it
    // just never settles - it doesn't resolve `undefined`.
    if (queue) {
        return queue.add(execute);
    }

    return execute();
}

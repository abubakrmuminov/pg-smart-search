/**
 * Utility functions for AbortSignal operations with backward-compatibility polyfills
 * for Node < 20.3 (AbortSignal.any) and Node < 17.3 (AbortSignal.timeout).
 */

export function anySignal(signals: (AbortSignal | undefined | null)[]): AbortSignal {
    const valid = signals.filter(Boolean) as AbortSignal[];
    if (valid.length === 0) {
        return new AbortController().signal;
    }
    if (valid.length === 1) {
        return valid[0];
    }
    if (typeof AbortSignal.any === 'function') {
        return AbortSignal.any(valid);
    }

    const controller = new AbortController();
    for (const sig of valid) {
        if (sig.aborted) {
            controller.abort(sig.reason);
            return controller.signal;
        }
        sig.addEventListener('abort', () => controller.abort(sig.reason), { once: true });
    }
    return controller.signal;
}

export function timeoutSignal(ms: number): AbortSignal {
    if (typeof AbortSignal.timeout === 'function') {
        return AbortSignal.timeout(ms);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => {
        controller.abort(new DOMException('The operation timed out.', 'TimeoutError'));
    }, ms);
    if (typeof (timer as any).unref === 'function') {
        (timer as any).unref();
    }
    return controller.signal;
}

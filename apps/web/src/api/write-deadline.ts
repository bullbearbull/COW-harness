export const WRITE_DEADLINE_MS = 30_000;

export class WriteDeadlineError extends Error {
  constructor() {
    super("The write result could not be confirmed before the deadline.");
    this.name = "WriteDeadlineError";
  }
}

/** Bound the whole request, including reading the response body. */
export async function withWriteDeadline<T>(
  parent: AbortSignal,
  request: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  parent.throwIfAborted();
  const controller = new AbortController();
  const signal = controller.signal;
  const cancel = () => controller.abort(parent.reason);
  parent.addEventListener("abort", cancel, { once: true });

  const timer = setTimeout(() => controller.abort(new WriteDeadlineError()), WRITE_DEADLINE_MS);
  let onAbort: (() => void) | undefined;
  const stopped = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });

  try {
    const response = await Promise.race([stopped, request(signal)]);
    signal.throwIfAborted();
    return response;
  } finally {
    clearTimeout(timer);
    parent.removeEventListener("abort", cancel);
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

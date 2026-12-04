const COALESCE_MS = 300;

/** Keep one read in flight and collapse updates during that read into one trailing refresh. */
export function createRefreshQueue(load: () => Promise<void>) {
  let inFlight = false;
  let trailing = false;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  async function run() {
    if (disposed) return;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (inFlight) {
      trailing = true;
      return;
    }
    inFlight = true;
    try {
      do {
        trailing = false;
        await load();
      } while (trailing && !disposed);
    } finally {
      inFlight = false;
    }
  }

  return {
    refresh: () => void run(),
    schedule() {
      if (disposed) return;
      if (inFlight) {
        trailing = true;
      } else if (timer === undefined) {
        timer = setTimeout(() => void run(), COALESCE_MS);
      }
    },
    dispose() {
      disposed = true;
      trailing = false;
      if (timer !== undefined) clearTimeout(timer);
    },
  };
}

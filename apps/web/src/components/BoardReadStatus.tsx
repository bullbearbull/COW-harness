interface ReadStatus {
  loading: boolean;
  data?: unknown;
  error?: string;
  reload: () => void;
}

export function BoardReadStatus({ read, label }: { read: ReadStatus; label: string }) {
  if (read.error !== undefined) {
    return (
      <div>
        <p role="alert">{read.error}</p>
        {read.data !== undefined && <p>The displayed {label} may be out of date.</p>}
        <button type="button" onClick={read.reload}>
          Refresh {label}
        </button>
      </div>
    );
  }
  return read.loading && read.data === undefined ? <p>Loading {label}…</p> : null;
}

export function LoadMore({
  read,
  label,
}: {
  read: { data?: { nextCursor: number | string | null }; loading: boolean; more: () => void };
  label: string;
}) {
  if (!read.data || read.data.nextCursor === null) return null;
  return (
    <button type="button" onClick={read.more} disabled={read.loading}>
      Load more {label}
    </button>
  );
}

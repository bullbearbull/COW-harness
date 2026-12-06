import { useCallback, useState } from "react";
import type { BoardClient } from "../api/board";
import { useBoardPages, useBoardRead } from "../api/board-read";
import { BoardReadStatus, LoadMore } from "./BoardReadStatus";

export function MemoryView({ api, revision }: { api: BoardClient; revision: number }) {
  const [subject, setSubject] = useState<string>();
  const load = useCallback(
    (cursor: string | undefined, signal: AbortSignal) => api.listMemory(cursor, signal),
    [api],
  );
  const subjects = useBoardPages(load, revision, { appendOnMore: true });
  return (
    <section aria-label="Project memory">
      <h2>Project memory</h2>
      <BoardReadStatus read={subjects} label="memory subjects" />
      {subjects.error === undefined && (
        <>
          {subjects.data?.rows.length === 0 && subjects.data.nextCursor === null && (
            <p>No memory subjects yet.</p>
          )}
          <ul>
            {subjects.data?.rows.map(({ id }) => (
              <li key={id}>
                <button type="button" aria-pressed={subject === id} onClick={() => setSubject(id)}>
                  {id}
                </button>
              </li>
            ))}
          </ul>
          <LoadMore read={subjects} label="memory subjects" />
          {subject !== undefined && (
            <MemoryDetail key={subject} api={api} subject={subject} revision={revision} />
          )}
        </>
      )}
    </section>
  );
}

function MemoryDetail({
  api,
  subject,
  revision,
}: {
  api: BoardClient;
  subject: string;
  revision: number;
}) {
  const load = useCallback((signal: AbortSignal) => api.getMemory(subject, signal), [api, subject]);
  const read = useBoardRead(load, revision);
  const memory = read.error === undefined ? read.data : undefined;
  return (
    <section aria-label="Memory detail">
      <h3>{subject}</h3>
      <BoardReadStatus read={read} label="memory detail" />
      {memory && (
        <>
          {memory.decisionMemoryProvenance !== undefined && (
            <p role="note">
              Some or all of this decision memory could not be verified as automatically recorded.
            </p>
          )}
          <pre className="board-content">{memory.content}</pre>
        </>
      )}
    </section>
  );
}

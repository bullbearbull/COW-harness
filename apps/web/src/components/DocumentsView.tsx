import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { ApiError } from "../api/client";
import type { DocumentsClient, DocumentText, ProjectDocument } from "../api/documents";
import { errorMessage } from "./MessageForm";

const blank = { title: "", body: "" };

function documentError(error: unknown) {
  return error instanceof ApiError && (error.status === 403 || error.status === 404)
    ? "문서를 찾을 수 없음"
    : errorMessage(error);
}

export function DocumentsView({ api }: { api: DocumentsClient }) {
  const [documents, setDocuments] = useState<ProjectDocument[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [listError, setListError] = useState("");
  const [firstPageFailed, setFirstPageFailed] = useState(false);
  const [listPending, setListPending] = useState(true);
  const listRead = useRef<AbortController | null>(null);
  const mounted = useRef(false);
  const detailRead = useRef<AbortController | null>(null);
  const [document, setDocument] = useState<ProjectDocument | null>(null);
  const [retryDocumentId, setRetryDocumentId] = useState<string | null>(null);
  const [detailPending, setDetailPending] = useState(false);
  const [form, setForm] = useState<"create" | "edit" | null>(null);
  const [draft, setDraft] = useState<DocumentText>(blank);
  const [error, setError] = useState("");
  const uncertainFields = useRef(new Set<keyof DocumentText>());
  const sending = useRef(false);
  const [sendingUi, setSendingUi] = useState(false);
  const attempt = useRef<{ input: DocumentText; key: string } | null>(null);

  const loadPage = useCallback(
    async (pageCursor?: string) => {
      if (listRead.current !== null || sending.current) return;
      const controller = new AbortController();
      listRead.current = controller;
      setListPending(true);
      setListError("");
      setFirstPageFailed(false);
      try {
        const page = await api.listDocuments(pageCursor, controller.signal);
        if (controller.signal.aborted) return;
        setDocuments((previous) => {
          if (pageCursor === undefined) {
            const included = new Set(page.documents.map((row) => row.id));
            return [...page.documents, ...previous.filter((row) => !included.has(row.id))];
          }
          const seen = new Set(previous.map((row) => row.id));
          return [...previous, ...page.documents.filter((row) => !seen.has(row.id))];
        });
        setCursor(page.nextCursor);
      } catch (failure) {
        if (!controller.signal.aborted) {
          setListError(documentError(failure));
          setFirstPageFailed(pageCursor === undefined);
        }
      } finally {
        if (listRead.current === controller) listRead.current = null;
        if (!controller.signal.aborted) setListPending(false);
      }
    },
    [api],
  );

  useEffect(() => {
    mounted.current = true;
    void loadPage();
    return () => {
      mounted.current = false;
      const list = listRead.current;
      listRead.current = null;
      list?.abort();
      detailRead.current?.abort();
    };
  }, [loadPage]);

  function storeDocument(saved: ProjectDocument) {
    uncertainFields.current.clear();
    setDocuments((previous) =>
      previous.some((row) => row.id === saved.id)
        ? previous.map((row) => (row.id === saved.id ? saved : row))
        : [...previous, saved],
    );
    setDocument(saved);
  }

  async function open(id: string, retainDocument = false) {
    detailRead.current?.abort();
    const controller = new AbortController();
    detailRead.current = controller;
    if (!retainDocument) setDocument(null);
    setForm(null);
    setError("");
    setRetryDocumentId(null);
    setDetailPending(true);
    try {
      const result = await api.getDocument(id, controller.signal);
      if (!controller.signal.aborted) storeDocument(result);
    } catch (failure) {
      if (!controller.signal.aborted) {
        if (failure instanceof ApiError && [401, 403, 404].includes(failure.status)) {
          setDocument(null);
        }
        setError(documentError(failure));
        setRetryDocumentId(id);
      }
    } finally {
      if (!controller.signal.aborted) setDetailPending(false);
    }
  }

  function cancel() {
    if (sending.current) return;
    if (form === "edit" && document !== null) {
      // Unconfirmed fields are only retried within the same edit, not a new draft.
      uncertainFields.current.clear();
      void open(document.id, true);
    } else {
      setForm(null);
      setError("");
    }
  }

  function startNew() {
    if (sending.current) return;
    detailRead.current?.abort();
    setDetailPending(false);
    setDocument(null);
    setDraft(blank);
    setError("");
    setRetryDocumentId(null);
    attempt.current = null;
    setForm("create");
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (sending.current || form === null || draft.title.trim() === "") return;
    const input = { title: draft.title.trim(), body: draft.body };
    sending.current = true;
    setSendingUi(true);
    setError("");
    let submitted: Partial<DocumentText> | undefined;
    try {
      if (form === "create") {
        const previous = attempt.current;
        const key =
          previous?.input.title === input.title && previous.input.body === input.body
            ? previous.key
            : globalThis.crypto.randomUUID();
        attempt.current = { input, key };
        const receipt = await api.createDocument(input, key);
        attempt.current = null;
        // The create response can be masked or replay an older snapshot.
        if (mounted.current) await open(receipt.id);
        return;
      }
      if (document === null) return;
      const fields: Partial<DocumentText> = {};
      if (input.title !== document.title || uncertainFields.current.has("title"))
        fields.title = input.title;
      if (input.body !== document.body || uncertainFields.current.has("body"))
        fields.body = input.body;
      if (Object.keys(fields).length > 0) {
        submitted = fields;
        const saved = await api.editDocument(document.id, fields);
        if (mounted.current) storeDocument(saved);
      }
      if (mounted.current) setForm(null);
    } catch (failure) {
      if (
        submitted !== undefined &&
        (!(failure instanceof ApiError) || failure.status === 408 || failure.status >= 500)
      ) {
        // A write without a confirmed response may already have reached the server.
        if (submitted.title !== undefined) uncertainFields.current.add("title");
        if (submitted.body !== undefined) uncertainFields.current.add("body");
      }
      setError(documentError(failure));
    } finally {
      sending.current = false;
      setSendingUi(false);
    }
  }

  return (
    <section aria-label="Project documents">
      <h2>Documents</h2>
      <button type="button" onClick={startNew} disabled={listPending || sendingUi}>
        New document
      </button>
      {listError && <p role="alert">{listError}</p>}
      {firstPageFailed && (
        <button type="button" onClick={() => void loadPage()} disabled={sendingUi}>
          Retry documents
        </button>
      )}
      {listPending && <p role="status">Loading documents…</p>}
      <ul aria-label="Documents list">
        {documents.map((row) => (
          <li key={row.id}>
            <button type="button" onClick={() => void open(row.id)} disabled={sendingUi}>
              {row.title}
            </button>
          </li>
        ))}
      </ul>
      {cursor !== null && (
        <button
          type="button"
          onClick={() => void loadPage(cursor)}
          disabled={listPending || sendingUi}
        >
          More documents
        </button>
      )}
      {error && <p role="alert">{error}</p>}
      {retryDocumentId !== null && (
        <button
          type="button"
          onClick={() => void open(retryDocumentId, document?.id === retryDocumentId)}
          disabled={sendingUi}
        >
          Retry document
        </button>
      )}
      {detailPending && <p role="status">Loading document…</p>}
      {form !== null ? (
        <form
          aria-label={form === "create" ? "New document" : "Edit document"}
          onSubmit={(event) => void save(event)}
        >
          <fieldset disabled={sendingUi}>
            <label>
              Title
              <input
                required
                value={draft.title}
                onChange={(event) => setDraft({ ...draft, title: event.currentTarget.value })}
              />
            </label>
            <label>
              Body
              <textarea
                value={draft.body}
                onChange={(event) => setDraft({ ...draft, body: event.currentTarget.value })}
              />
            </label>
            <button type="submit">{form === "create" ? "Create document" : "Save document"}</button>
            <button type="button" onClick={cancel}>
              Cancel
            </button>
          </fieldset>
        </form>
      ) : (
        document !== null && (
          <article aria-label="Document detail">
            <h3>{document.title}</h3>
            <p style={{ whiteSpace: "pre-wrap" }}>{document.body}</p>
            <button
              type="button"
              disabled={detailPending}
              onClick={() => {
                setDraft({ title: document.title, body: document.body });
                setError("");
                setRetryDocumentId(null);
                setForm("edit");
              }}
            >
              Edit document
            </button>
          </article>
        )
      )}
    </section>
  );
}

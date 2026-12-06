import { type FormEvent, useEffect, useRef, useState } from "react";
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
  const [listPending, setListPending] = useState(true);
  const listRead = useRef<AbortController | null>(null);
  const detailRead = useRef<AbortController | null>(null);
  const [document, setDocument] = useState<ProjectDocument | null>(null);
  const [detailPending, setDetailPending] = useState(false);
  const [form, setForm] = useState<"create" | "edit" | null>(null);
  const [draft, setDraft] = useState<DocumentText>(blank);
  const [error, setError] = useState("");
  const sending = useRef(false);
  const [sendingUi, setSendingUi] = useState(false);
  const attempt = useRef<{ input: DocumentText; key: string } | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    api
      .listDocuments(undefined, controller.signal)
      .then((page) => {
        if (!controller.signal.aborted) {
          setDocuments(page.documents);
          setCursor(page.nextCursor);
        }
      })
      .catch((failure: unknown) => {
        if (!controller.signal.aborted) setListError(documentError(failure));
      })
      .finally(() => {
        if (!controller.signal.aborted) setListPending(false);
      });
    return () => {
      controller.abort();
      listRead.current?.abort();
      detailRead.current?.abort();
    };
  }, [api]);

  async function loadMore() {
    if (cursor === null || listRead.current !== null || sending.current) return;
    const controller = new AbortController();
    listRead.current = controller;
    setListPending(true);
    setListError("");
    try {
      const page = await api.listDocuments(cursor, controller.signal);
      if (controller.signal.aborted) return;
      setDocuments((previous) => {
        const seen = new Set(previous.map((row) => row.id));
        return [...previous, ...page.documents.filter((row) => !seen.has(row.id))];
      });
      setCursor(page.nextCursor);
    } catch (failure) {
      if (!controller.signal.aborted) setListError(documentError(failure));
    } finally {
      listRead.current = null;
      if (!controller.signal.aborted) setListPending(false);
    }
  }

  async function open(id: string) {
    if (sending.current) return;
    detailRead.current?.abort();
    const controller = new AbortController();
    detailRead.current = controller;
    setDocument(null);
    setForm(null);
    setError("");
    setDetailPending(true);
    try {
      const result = await api.getDocument(id, controller.signal);
      if (!controller.signal.aborted) setDocument(result);
    } catch (failure) {
      if (!controller.signal.aborted) setError(documentError(failure));
    } finally {
      if (!controller.signal.aborted) setDetailPending(false);
    }
  }

  function startNew() {
    if (sending.current) return;
    detailRead.current?.abort();
    setDetailPending(false);
    setDocument(null);
    setDraft(blank);
    setError("");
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
    try {
      let saved: ProjectDocument;
      if (form === "create") {
        const previous = attempt.current;
        const key =
          previous?.input.title === input.title && previous.input.body === input.body
            ? previous.key
            : globalThis.crypto.randomUUID();
        attempt.current = { input, key };
        saved = await api.createDocument(input, key);
        attempt.current = null;
      } else {
        if (document === null) return;
        saved = await api.editDocument(document.id, input);
      }
      setDocuments((previous) =>
        previous.some((row) => row.id === saved.id)
          ? previous.map((row) => (row.id === saved.id ? saved : row))
          : [...previous, saved],
      );
      setDocument(saved);
      setForm(null);
    } catch (failure) {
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
        <button type="button" onClick={() => void loadMore()} disabled={listPending || sendingUi}>
          More documents
        </button>
      )}
      {error && <p role="alert">{error}</p>}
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
            <button
              type="button"
              onClick={() => {
                setForm(null);
                setError("");
              }}
            >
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
              onClick={() => {
                setDraft({ title: document.title, body: document.body });
                setError("");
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

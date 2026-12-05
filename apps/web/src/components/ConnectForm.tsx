import { type FormEvent, useEffect, useRef, useState } from "react";
import { normalizeApiAddress } from "../api/address";
import { ApiClient, type Connection, type ProjectSummary } from "../api/client";

interface Props {
  onConnect: (connection: Connection) => void;
  initialError?: string;
  fetchImpl?: typeof fetch | undefined;
}

export function ConnectForm({ onConnect, initialError, fetchImpl }: Props) {
  const [baseUrl, setBaseUrl] = useState("");
  const [token, setToken] = useState("");
  const [projectId, setProjectId] = useState("");
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [lookupMessage, setLookupMessage] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(initialError ?? "");
  const request = useRef<AbortController>(null);
  const fromPicker = useRef(false);
  const currentProject = useRef("");

  useEffect(() => () => request.current?.abort(), []);

  function selectProject(value: string, discovered: boolean) {
    currentProject.current = value;
    fromPicker.current = discovered;
    setProjectId(value);
  }

  function resetLookup() {
    request.current?.abort();
    request.current = null;
    setProjects([]);
    setLookupMessage("");
    setLoading(false);
    setError("");
    if (fromPicker.current) selectProject("", false);
  }

  function address(): string | undefined {
    try {
      return normalizeApiAddress(baseUrl);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Invalid API address.");
      return undefined;
    }
  }

  async function loadProjects() {
    const base = address();
    const credential = token.trim();
    if (base === undefined || !credential || request.current !== null) return;
    setError("");
    setLookupMessage("");
    setProjects([]);
    setLoading(true);
    const controller = new AbortController();
    request.current = controller;
    try {
      const list = await new ApiClient(
        { baseUrl: base, token: credential, projectId: "" },
        fetchImpl,
      ).listProjects(controller.signal);
      if (controller.signal.aborted) return;
      setProjects(list);
      const [only] = list;
      if (list.length === 1 && only !== undefined && !currentProject.current.trim())
        selectProject(only.id, true);
      if (list.length === 0) setLookupMessage("No projects are available for this token.");
    } catch {
      if (!controller.signal.aborted)
        setLookupMessage("Could not load projects. You can still enter a project ID manually.");
    } finally {
      if (request.current === controller) {
        request.current = null;
        setLoading(false);
      }
    }
  }

  function connect(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const base = address();
    const credential = token.trim();
    const project = projectId.trim();
    if (base === undefined || !credential || !project) return;
    request.current?.abort();
    onConnect({ baseUrl: base, token: credential, projectId: project });
  }

  return (
    <main className="connect">
      <h1>COW Harness</h1>
      <form onSubmit={connect}>
        <label>
          API address (optional)
          <input
            type="url"
            value={baseUrl}
            placeholder="Same origin"
            onChange={(event) => {
              resetLookup();
              setBaseUrl(event.target.value);
            }}
          />
        </label>
        <label>
          API token
          <input
            required
            type="password"
            autoComplete="off"
            value={token}
            onChange={(event) => {
              resetLookup();
              setToken(event.target.value);
            }}
          />
        </label>
        <button type="button" onClick={loadProjects} disabled={loading || !token.trim()}>
          {loading ? "Loading projects…" : "Find projects"}
        </button>
        {lookupMessage && <p role="status">{lookupMessage}</p>}
        {projects.length > 0 && (
          <label>
            Available projects
            <select
              value={projects.some(({ id }) => id === projectId) ? projectId : ""}
              onChange={(event) => selectProject(event.target.value, true)}
            >
              <option value="">Select a project</option>
              {projects.map(({ id, key, name }) => (
                <option key={id} value={id}>
                  {name} ({key})
                </option>
              ))}
            </select>
          </label>
        )}
        <label>
          Project ID
          <input
            required
            value={projectId}
            onChange={(event) => selectProject(event.target.value, false)}
          />
        </label>
        <button type="submit">Connect</button>
        {error && <p role="alert">{error}</p>}
      </form>
    </main>
  );
}

import { type FormEvent, useState } from "react";
import type { Connection } from "../api/client";

interface Props {
  onConnect: (connection: Connection) => void;
}

export function ConnectForm({ onConnect }: Props) {
  const [baseUrl, setBaseUrl] = useState("");
  const [token, setToken] = useState("");
  const [projectId, setProjectId] = useState("");
  const [error, setError] = useState("");

  function connect(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const address = baseUrl.trim();
    if (address !== "") {
      try {
        const parsed = new URL(address);
        if (
          !["http:", "https:"].includes(parsed.protocol) ||
          parsed.username ||
          parsed.password ||
          parsed.search ||
          parsed.hash
        ) {
          throw new Error();
        }
      } catch {
        setError("Enter an HTTP or HTTPS API address without credentials, query, or fragment.");
        return;
      }
    }
    const credential = token.trim();
    const project = projectId.trim();
    if (!credential || !project) return;
    onConnect({ baseUrl: address, token: credential, projectId: project });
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
            onChange={(event) => setBaseUrl(event.target.value)}
          />
        </label>
        <label>
          API token
          <input
            required
            type="password"
            autoComplete="off"
            value={token}
            onChange={(event) => setToken(event.target.value)}
          />
        </label>
        <label>
          Project ID
          <input
            required
            value={projectId}
            onChange={(event) => setProjectId(event.target.value)}
          />
        </label>
        <button type="submit">Connect</button>
        {error && <p role="alert">{error}</p>}
      </form>
    </main>
  );
}

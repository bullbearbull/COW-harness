import { type FormEvent, useState } from "react";
import { normalizeApiAddress } from "../api/address";
import type { Connection } from "../api/client";

interface Props {
  onConnect: (connection: Connection) => void;
  initialError?: string;
}

export function ConnectForm({ onConnect, initialError }: Props) {
  const [baseUrl, setBaseUrl] = useState("");
  const [token, setToken] = useState("");
  const [projectId, setProjectId] = useState("");
  const [error, setError] = useState(initialError ?? "");

  function connect(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    let address: string;
    try {
      address = normalizeApiAddress(baseUrl);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Invalid API address.");
      return;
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

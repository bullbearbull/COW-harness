import { normalizeApiAddress } from "./address";
import type { Connection } from "./client";

const CONNECTION_KEY = "cow.connection";
const MODE_KEY = "cow.token-storage";
export type TokenStorageMode = "tab" | "memory";

function readStorageMode(): TokenStorageMode {
  try {
    return sessionStorage.getItem(MODE_KEY) === "memory" ? "memory" : "tab";
  } catch {
    return "tab";
  }
}

export function clearStoredConnection(): void {
  try {
    sessionStorage.removeItem(CONNECTION_KEY);
  } catch {
    // Browsers can disable storage entirely.
  }
}

export function writeStorageMode(mode: TokenStorageMode): void {
  if (mode === "memory") clearStoredConnection();
  try {
    sessionStorage.setItem(MODE_KEY, mode);
  } catch {
    // The selected mode still applies to the live form.
  }
}

export function persistConnection(value: Connection, mode: TokenStorageMode): void {
  if (mode === "memory") {
    clearStoredConnection();
    return;
  }
  try {
    sessionStorage.setItem(CONNECTION_KEY, JSON.stringify(value));
  } catch {
    // Use the connection in memory when storage is unavailable.
  }
}

interface ConnectionState {
  mode: TokenStorageMode;
  memoryNotice?: boolean;
  connection: Connection | null;
  error?: string;
}

export function restoreConnection(): ConnectionState {
  const mode = readStorageMode();
  if (mode === "memory") {
    clearStoredConnection();
    return { connection: null, mode, memoryNotice: true };
  }
  try {
    const raw = sessionStorage.getItem(CONNECTION_KEY);
    if (raw === null) return { connection: null, mode };
    const value = JSON.parse(raw) as Partial<Connection> | null;
    if (
      value &&
      typeof value.baseUrl === "string" &&
      typeof value.token === "string" &&
      typeof value.projectId === "string"
    ) {
      try {
        return {
          mode,
          connection: {
            baseUrl: normalizeApiAddress(value.baseUrl),
            token: value.token,
            projectId: value.projectId,
          },
        };
      } catch (failure) {
        return {
          mode,
          connection: null,
          error: failure instanceof Error ? failure.message : "Invalid API address.",
        };
      }
    }
  } catch {
    // Storage can be unavailable; the connection form still works.
  }
  return { connection: null, mode };
}

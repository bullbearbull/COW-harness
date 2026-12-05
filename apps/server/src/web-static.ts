import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { getMimeType } from "hono/utils/mime";
import { browserSecurityHeaders } from "./security-headers.js";

type Fetch = (request: Request) => Response | Promise<Response>;
type WebFetch = (request: Request, rawTarget?: string) => Response | Promise<Response>;

type Files = { open: typeof open; realpath: typeof realpath; stat: typeof stat };
const nativeFiles: Files = { open, realpath, stat };
type StaticFailure = "missing_build" | "access_denied" | "io_error" | "unreadable_build";
export type WebUiHealth = { status: "ready" } | { status: "api_only"; reason: StaticFailure };

function failureReason(error: unknown): StaticFailure {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  if (code === "ENOENT" || code === "ENOTDIR") return "missing_build";
  if (code === "EACCES" || code === "EPERM") return "access_denied";
  if (code === "EIO") return "io_error";
  return "unreadable_build";
}

function requestedPath(target: string): string | undefined {
  // Keep the original request target here: WHATWG URLs normalize dot segments
  // (including encoded ones) before Hono or Fetch sees them.
  const absolute = /^https?:\/\/[^/?#]+(\/[^?#]*)?(?:[?#]|$)/iu.exec(target);
  const raw = target.startsWith("/")
    ? target.split(/[?#]/u, 1)[0]
    : absolute && (absolute[1] ?? "/");
  if (!raw?.startsWith("/") || raw.startsWith("//") || /%2f|%5c/iu.test(raw)) return undefined;
  try {
    const decoded = decodeURIComponent(raw);
    if (
      decoded.includes("\\") ||
      decoded.includes("%") ||
      Array.from(decoded).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) ||
      decoded.split("/").some((part) => part === "." || part === "..")
    )
      return undefined;
    return decoded;
  } catch {
    return undefined;
  }
}

function inside(root: string, destination: string): boolean {
  const suffix = relative(root, destination);
  return suffix !== ".." && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix);
}

type Served = Response | "missing";

async function fileResponse(
  files: Files,
  root: string,
  name: string,
  head: boolean,
): Promise<Served> {
  try {
    const candidate = await files.realpath(resolve(root, name));
    if (!inside(root, candidate))
      return new Response(null, { status: 404, headers: browserSecurityHeaders });
    // Build assets are read-only to the service user. Open the canonical file
    // without following a replacement link and never read a device or FIFO.
    const handle = await files.open(
      candidate,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const info = await handle.stat();
      if (!info.isFile()) return "missing";
      const data = head ? null : new Uint8Array(await handle.readFile());
      return new Response(data, {
        headers: {
          "content-type": getMimeType(name) ?? "application/octet-stream",
          "content-length": String(data?.byteLength ?? info.size),
          "cache-control": "no-cache",
          ...browserSecurityHeaders,
        },
      });
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (failureReason(error) === "missing_build") return "missing";
    // The canonical path can have been replaced after a symlink check.
    if (error instanceof Error && "code" in error && error.code === "ELOOP") {
      return new Response(null, { status: 404, headers: browserSecurityHeaders });
    }
    throw error;
  }
}

/** Serve the built web UI alongside Hono without installing static routes in the API. */
export async function withWebUi(
  api: Fetch,
  buildDirectory: string,
  options: { onStatus?(health: WebUiHealth): void; files?: Files } = {},
): Promise<WebFetch> {
  const files = options.files ?? nativeFiles;
  let degraded = false;
  const apiOnly = (reason: StaticFailure) => {
    if (degraded) return;
    degraded = true;
    options.onStatus?.({ status: "api_only", reason });
  };
  let root: string;
  try {
    root = await files.realpath(buildDirectory);
    if (!(await files.stat(root)).isDirectory()) {
      apiOnly("missing_build");
      return api;
    }
    const index = await fileResponse(files, root, "index.html", true);
    if (index === "missing" || !index.ok) {
      apiOnly(index === "missing" ? "missing_build" : "unreadable_build");
      return api;
    }
  } catch (error) {
    apiOnly(failureReason(error));
    return api;
  }
  options.onStatus?.({ status: "ready" });

  return async (request, rawTarget) => {
    if (degraded || (request.method !== "GET" && request.method !== "HEAD")) return api(request);
    const path = requestedPath(rawTarget ?? request.url);
    if (path === undefined)
      return new Response(null, { status: 400, headers: browserSecurityHeaders });
    const parts = path.split("/").filter(Boolean);
    if (parts[0] === "api" || path === "/mcp") return api(request);
    if (parts.some((part) => part.startsWith(".")))
      return new Response(null, { status: 404, headers: browserSecurityHeaders });
    const name = parts.join("/") || "index.html";
    const head = request.method === "HEAD";
    try {
      const file = await fileResponse(files, root, name, head);
      if (file !== "missing") return file;
      if (name !== "index.html") {
        const index = await fileResponse(files, root, "index.html", head);
        if (index !== "missing") return index;
      }
      apiOnly("missing_build");
    } catch (error) {
      apiOnly(failureReason(error));
    }
    return api(request);
  };
}

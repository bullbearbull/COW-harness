import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { getMimeType } from "hono/utils/mime";

type Fetch = (request: Request) => Response | Promise<Response>;
type WebFetch = (request: Request, rawTarget?: string) => Response | Promise<Response>;

function missing(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error.code === "ENOENT" || error.code === "ENOTDIR")
  );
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

async function fileResponse(root: string, name: string, head: boolean): Promise<Served> {
  try {
    const candidate = await realpath(resolve(root, name));
    if (!inside(root, candidate)) return new Response(null, { status: 404 });
    // Build assets are read-only to the service user. Open the canonical file
    // without following a replacement link and never read a device or FIFO.
    const handle = await open(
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
          "x-content-type-options": "nosniff",
        },
      });
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (missing(error)) return "missing";
    return new Response(null, { status: 404 });
  }
}

/** Serve the built web UI alongside Hono without installing static routes in the API. */
export async function withWebUi(api: Fetch, buildDirectory: string): Promise<WebFetch> {
  let root: string;
  try {
    root = await realpath(buildDirectory);
    if (!(await stat(root)).isDirectory()) return api;
  } catch (error) {
    if (missing(error)) return api;
    throw new Error("The web build directory could not be read.");
  }

  return async (request, rawTarget) => {
    if (request.method !== "GET" && request.method !== "HEAD") return api(request);
    const path = requestedPath(rawTarget ?? request.url);
    if (path === undefined) return new Response(null, { status: 400 });
    const parts = path.split("/").filter(Boolean);
    if (parts[0] === "api") return api(request);
    if (parts.some((part) => part.startsWith("."))) return new Response(null, { status: 404 });
    const name = parts.join("/") || "index.html";
    const head = request.method === "HEAD";
    const file = await fileResponse(root, name, head);
    if (file !== "missing") return file;
    if (name !== "index.html") {
      const index = await fileResponse(root, "index.html", head);
      if (index !== "missing") return index;
    }
    return api(request);
  };
}

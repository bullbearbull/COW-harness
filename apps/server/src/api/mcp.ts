import type { Context, Hono, MiddlewareHandler } from "hono";
import { z } from "zod";
import type { Engine } from "../engine.js";
import { ToolFailure } from "../tools/errors.js";
import type { ApiEnv } from "./app.js";
import { readBoardComments, readBoardIssue, readBoardIssues } from "./board.js";

const ENDPOINT = "/mcp";
const VERSION = "2026-07-28";
const VERSION_META = "io.modelcontextprotocol/protocolVersion";
const SERVER_INFO_META = "io.modelcontextprotocol/serverInfo";
const serverInfo = { name: "cow-harness", version: "0.0.0" };
const maxBody = 1024 * 1024;
// Small in-process read budget per authenticated person. The map is bounded by
// the configured bearer credentials, not by any identifier provided in the body.
const toolCallsPerMinute = 120;

export interface McpOptions {
  listenerPort: number;
}

const RpcId = z.union([z.string(), z.number().int()]);
const Rpc = z.strictObject({
  jsonrpc: z.literal("2.0"),
  id: RpcId,
  method: z.string().min(1),
  params: z.record(z.string(), z.unknown()).optional(),
});
const RecordValue = z.record(z.string(), z.unknown());
const Call = z.strictObject({
  name: z.string().min(1),
  arguments: RecordValue.optional(),
  _meta: RecordValue,
});
const EmptyParams = z.strictObject({ _meta: RecordValue });
const ListParams = EmptyParams.extend({ cursor: z.string().min(1).optional() });
const ID = z.string().min(1).max(250);
const Limit = z.number().int().min(1).max(200).default(50);

const IssueList = z.strictObject({
  projectId: ID,
  teamId: ID.optional(),
  status: ID.optional().describe("Issue status ID (REST statusIds filter)."),
  limit: Limit,
  cursor: z.number().int().positive().optional(),
});
const IssueInput = z.strictObject({ projectId: ID, issueId: ID });
const CommentList = IssueInput.extend({ limit: Limit, cursor: ID.optional() });

function tool<T extends { projectId: string }>(
  name: string,
  description: string,
  schema: z.ZodType<T>,
  read: (engine: Engine, project: ReturnType<Engine["requireMember"]>, args: T) => object,
) {
  return {
    definition: {
      name,
      description,
      inputSchema: z.toJSONSchema(schema, { io: "input" }),
      annotations: { readOnlyHint: true },
    },
    run(engine: Engine, personId: string, raw: Record<string, unknown>) {
      const args = schema.safeParse(raw);
      if (!args.success)
        return toolError("invalid_input", "The arguments do not match the tool schema.");
      try {
        const project = engine.requireMember(args.data.projectId, personId);
        return toolResult(read(engine, project, args.data));
      } catch (error) {
        if (!(error instanceof ToolFailure)) throw error;
        switch (error.error.code) {
          case "forbidden":
          case "not_found":
            return toolError("not_found", "The requested board resource was not found.");
          case "invalid_input":
            return toolError("invalid_input", "The requested board filter or cursor is invalid.");
          default:
            return toolError("upstream", "The board lookup did not complete.");
        }
      }
    },
  };
}

function findIssue(engine: Engine, projectId: string, issueId: string) {
  const issue = engine.board.getIssue(issueId);
  if (!issue || issue.projectId !== projectId)
    throw new ToolFailure("not_found", "The issue was not found.");
  return issue;
}

const tools = [
  tool("board_list_issues", "List issues in a project.", IssueList, (engine, project, args) =>
    readBoardIssues(
      engine.board,
      project,
      { limit: String(args.limit), cursor: args.cursor?.toString() },
      {
        teamId: args.teamId,
        statusIds: args.status === undefined ? undefined : [args.status],
      },
    ),
  ),
  tool("board_get_issue", "Read one issue.", IssueInput, (engine, project, args) =>
    readBoardIssue(findIssue(engine, project.id, args.issueId), project),
  ),
  tool("board_list_comments", "List comments on an issue.", CommentList, (engine, project, args) =>
    readBoardComments(engine.board, findIssue(engine, project.id, args.issueId), {
      limit: String(args.limit),
      cursor: args.cursor,
    }),
  ),
];

function toolResult(structuredContent: object, isError = false) {
  return {
    structuredContent,
    content: [{ type: "text", text: JSON.stringify(structuredContent) }],
    ...(isError ? { isError: true } : {}),
  };
}

function toolError(code: string, message: string) {
  return toolResult({ error: { code, message, retryable: false } }, true);
}

function result(c: Context<ApiEnv>, id: string | number, body: object) {
  return c.json({
    jsonrpc: "2.0",
    id,
    result: { resultType: "complete", _meta: { [SERVER_INFO_META]: serverInfo }, ...body },
  });
}

function rpcError(
  c: Context<ApiEnv>,
  id: string | number | null,
  code: number,
  message: string,
  status: 400 | 404 | 429 | 500 = 400,
  data?: object,
) {
  return c.json(
    { jsonrpc: "2.0", id, error: { code, message, ...(data ? { data } : {}) } },
    status,
  );
}

function decodeName(header: string | undefined) {
  if (!header || !/^[\x20-\x7e]+$/u.test(header)) return undefined;
  if (!header.startsWith("=?base64?") || !header.endsWith("?=")) return header;
  const encoded = header.slice(9, -2);
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.toString("base64") !== encoded) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

const tooLarge = Symbol("oversized MCP request");

async function readBody(request: Request): Promise<unknown> {
  const length = request.headers.get("Content-Length");
  if (length !== null && Number(length) > maxBody) throw tooLarge;
  const reader = request.body?.getReader();
  if (!reader) throw new Error("Missing body");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let data = "";
  let total = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      total += chunk.value.length;
      if (total > maxBody) throw tooLarge;
      data += decoder.decode(chunk.value, { stream: true });
    }
    return JSON.parse(data + decoder.decode());
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

function trustedOrigin(request: Request, listenerPort: number): boolean {
  const origin = request.headers.get("Origin");
  if (origin === null) return true;
  // Match the bundled web UI's same-origin rules, but never trust a client
  // Host/forwarded host as an allow-list on its own (DNS rebinding).
  const url = new URL(request.url);
  return (
    url.protocol === "http:" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) &&
    Number(url.port || "80") === listenerPort &&
    origin === url.origin
  );
}

export function registerMcp(
  app: Hono<ApiEnv>,
  engine: Engine,
  authenticate: MiddlewareHandler<ApiEnv>,
  options: McpOptions,
) {
  const windows = new Map<string, { minute: number; calls: number }>();
  app.use(ENDPOINT, async (c, next) => {
    c.header("Cache-Control", "no-store");
    if (!trustedOrigin(c.req.raw, options.listenerPort))
      return c.json({ error: { code: "forbidden", message: "Untrusted request origin." } }, 403);
    if (c.req.method !== "POST") {
      c.header("Allow", "POST");
      return c.body(null, 405);
    }
    await next();
  });
  app.post(ENDPOINT, authenticate, async (c) => {
    let body: unknown;
    try {
      body = await readBody(c.req.raw);
    } catch (error) {
      if (error === tooLarge)
        return c.json({ error: { code: "limit", message: "Request exceeds 1 MiB." } }, 413);
      return rpcError(c, null, -32700, "Parse error");
    }
    const request = Rpc.safeParse(body);
    if (!request.success) return rpcError(c, null, -32600, "Invalid request");
    const { id, method, params } = request.data;
    const meta = RecordValue.safeParse(params?._meta);
    const version = meta.data?.[VERSION_META];
    const headerVersion = c.req.header("MCP-Protocol-Version");
    const headerMethod = c.req.header("Mcp-Method");
    const nameSource = method === "resources/read" ? params?.uri : params?.name;
    const needsName = ["tools/call", "resources/read", "prompts/get"].includes(method);
    const headerName = decodeName(c.req.header("Mcp-Name"));
    if (
      typeof version !== "string" ||
      !/^\d{4}-\d{2}-\d{2}$/u.test(version) ||
      !headerVersion ||
      headerVersion !== version ||
      !headerMethod ||
      !/^[\x21-\x7e]+$/u.test(headerMethod) ||
      headerMethod !== method ||
      (needsName && (headerName === undefined || headerName !== nameSource))
    )
      return rpcError(
        c,
        id,
        -32020,
        "Required request metadata headers are missing or do not match.",
      );
    if (version !== VERSION)
      return rpcError(c, id, -32022, "Unsupported protocol version", 400, {
        supported: [VERSION],
        requested: version,
      });
    if (
      c.get("mcpReadOnly") &&
      method !== "server/discover" &&
      method !== "tools/list" &&
      method !== "tools/call"
    ) {
      return c.json(
        { error: { code: "forbidden", message: "A valid token is required.", retryable: false } },
        401,
      );
    }
    if (method === "server/discover" || method === "ping") {
      if (!EmptyParams.safeParse(params).success) return rpcError(c, id, -32602, "Invalid params");
      return result(
        c,
        id,
        method === "ping" ? {} : { supportedVersions: [VERSION], capabilities: { tools: {} } },
      );
    }
    if (method === "tools/list") {
      const input = ListParams.safeParse(params);
      if (!input.success || input.data.cursor !== undefined)
        return rpcError(c, id, -32602, "Invalid params");
      return result(c, id, { tools: tools.map(({ definition }) => definition) });
    }
    if (method === "tools/call") {
      const call = Call.safeParse(params);
      if (!call.success) return rpcError(c, id, -32602, "Invalid params");
      const entry = tools.find(({ definition }) => definition.name === call.data.name);
      if (!entry) return rpcError(c, id, -32602, "Unknown tool");
      const personId = c.get("personId");
      const tokenId = c.get("authTokenId");
      const now = performance.now();
      const minute = Math.floor(now / 60_000);
      const window = windows.get(tokenId);
      if (window?.minute === minute) {
        if (window.calls >= toolCallsPerMinute) {
          c.header("Retry-After", String(60 - Math.floor((now % 60_000) / 1000)));
          return rpcError(c, id, -32000, "Too many tool calls", 429);
        }
        window.calls++;
      } else {
        windows.set(tokenId, { minute, calls: 1 });
      }
      try {
        return result(c, id, entry.run(engine, personId, call.data.arguments ?? {}));
      } catch {
        return rpcError(c, id, -32603, "Internal error", 500);
      }
    }
    return rpcError(c, id, -32601, "Method not found", 404);
  });
}

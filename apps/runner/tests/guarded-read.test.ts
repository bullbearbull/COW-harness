import { mkdir, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { createRunnerHandler, ProcessTracker, RunnerClient, Workspaces } from "../src/index.js";
import { git, temp } from "./fixture.js";

const token = "placeholder-fixture-value";
const issueId = "iss_read";
const sessionId = "ses_read";

async function fixture() {
  const { root } = await temp();
  const workspaces = new Workspaces({ root });
  const bare = await workspaces.ensureRepo(issueId, "sha1");
  const seed = path.join(root, "seed");
  await mkdir(seed);
  git(seed, "init", "--quiet", "--initial-branch=main");
  git(seed, "config", "user.name", "Fixture Worker");
  git(seed, "config", "user.email", "fixture@example.invalid");
  await writeFile(path.join(seed, "readme.txt"), "Fixture content.\n");
  await writeFile(path.join(seed, ".gitignore"), "ignored.txt\n");
  git(seed, "add", ".");
  git(seed, "commit", "--quiet", "-m", "Fixture");
  const head = git(seed, "rev-parse", "HEAD");
  git(bare, "fetch", "--quiet", seed, "HEAD");
  const work = workspaces.worktreePath(issueId);
  git(bare, "worktree", "add", "--detach", work, head);

  // Use the real request handler without a socket or a live runner service.
  const handle = createRunnerHandler({ workspaces, tracker: new ProcessTracker(), token });
  const fetch = vi.fn<typeof globalThis.fetch>(async (url, options) => {
    const req = Object.assign(
      Readable.from(typeof options?.body === "string" ? [Buffer.from(options.body)] : []),
      {
        url: new URL(String(url)).pathname,
        method: options?.method ?? "GET",
        headers: { ...options?.headers },
        complete: true,
      },
    );
    let status = 500;
    let headers: HeadersInit | undefined;
    return await new Promise<Response>((resolve) => {
      const res = {
        destroyed: false,
        writeHead(code: number, values: HeadersInit) {
          status = code;
          headers = values;
        },
        end(body: string) {
          resolve(new Response(body, { status, headers }));
        },
      };
      handle(req as unknown as IncomingMessage, res as unknown as ServerResponse);
    });
  });
  return {
    client: new RunnerClient({ baseUrl: "https://runner.example.invalid", token, fetch }),
    fetch,
    head,
    work,
  };
}

describe("guarded detached checkout reads", () => {
  it("advertises and proves the requested detached SHA, and leaves normal reads compatible", async () => {
    const { client, head } = await fixture();
    const call = { issueId, sessionId, tool: "read_file" as const, input: { path: "readme.txt" } };
    await expect(client.health()).resolves.toEqual({ ok: true, readOnlyDetachedHead: true });
    await expect(client.call({ ...call, expectedDetachedHead: head })).resolves.toMatchObject({
      result: { content: "Fixture content.\n" },
      detachedHead: head,
    });
    await expect(client.call(call)).resolves.not.toHaveProperty("detachedHead");
    await expect(
      client.call({ ...call, expectedDetachedHead: "b".repeat(40) }),
    ).rejects.toMatchObject({
      error: { code: "conflict" },
    });
  });

  it("refuses named, dirty, untracked or ignored worktrees rather than treating them as pinned", async () => {
    const { client, head, work } = await fixture();
    const call = {
      issueId,
      sessionId,
      tool: "read_file" as const,
      input: { path: "readme.txt" },
      expectedDetachedHead: head,
    };
    git(work, "switch", "--quiet", "-c", "named");
    await expect(client.call(call)).rejects.toMatchObject({ error: { code: "conflict" } });
    git(work, "switch", "--quiet", "--detach", head);
    for (const name of ["new.txt", "ignored.txt", "readme.txt"]) {
      await writeFile(path.join(work, name), "Not from the pinned commit.\n");
      await expect(client.call(call)).rejects.toMatchObject({ error: { code: "conflict" } });
      git(work, "reset", "--hard", head);
      git(work, "clean", "-fx");
    }
  });

  it("rejects writes at both client and handler; a legacy result is not proof", async () => {
    const { client, fetch, head } = await fixture();
    const body = {
      issueId,
      sessionId,
      expectedDetachedHead: head,
      input: { path: "new.txt", content: "Fixture" },
    };
    await expect(client.call({ ...body, tool: "write_file" })).rejects.toMatchObject({
      error: { code: "forbidden" },
    });
    expect(fetch).not.toHaveBeenCalled();
    const response = await fetch("https://runner.example.invalid/v1/tools/write_file", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(response.status).toBe(403);
    const legacy = new RunnerClient({
      baseUrl: "https://runner.example.invalid",
      token,
      fetch: async () => Response.json({ result: "unverified" }),
    });
    await expect(legacy.call({ ...body, tool: "read_file" })).rejects.toMatchObject({
      error: { code: "upstream" },
    });
  });
});

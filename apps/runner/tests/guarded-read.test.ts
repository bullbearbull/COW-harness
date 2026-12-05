import { chmod, mkdir, stat, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { createRunnerHandler, ProcessTracker, RunnerClient, Workspaces } from "../src/index.js";
import { git, temp } from "./fixture.js";

const token = "placeholder-fixture-value";
const readToken = "second-placeholder-fixture-value";
const issueId = "iss_read";
const sessionId = "ses_read";

async function fixture(
  readEnabled = false,
  gitFixture: boolean | "recursive-clean" | "recursive-ignored" | "recursive-error" = false,
) {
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
  let guardedWorkspaces = workspaces;
  if (gitFixture === true) {
    const program = path.join(root, "slow-git");
    await writeFile(program, "#!/bin/sh\nexec sleep 10\n");
    await chmod(program, 0o700);
    guardedWorkspaces = new Workspaces({ root, git: program, guardedGitTimeoutMs: 40 });
  } else if (typeof gitFixture === "string") {
    // Synthetic Git output, no mutations to a real submodule index or config.
    const child = path.join(work, "vendor");
    const nested = path.join(child, "nested");
    await mkdir(path.join(child, ".git"), { recursive: true });
    await mkdir(path.join(nested, ".git"), { recursive: true });
    const program = path.join(root, "fixture-git");
    const output = [
      `#!${process.execPath}`,
      `const root = ${JSON.stringify(work)}; const child = ${JSON.stringify(child)}; const nested = ${JSON.stringify(nested)};`,
      `const oid = ${JSON.stringify(head)}; const mode = ${JSON.stringify(gitFixture)};`,
      "const cwd = process.cwd(); const options = process.argv.slice(2);",
      "if (![root, child, nested].includes(cwd)) process.exit(6);",
      // Simulate a different configured worktree unless the guarded argv pins the inspected directory.
      'if (!options.includes("--work-tree=" + cwd)) process.exit(11);',
      'if (options.includes("ls-files")) {',
      ' if (!options.includes("--stage")) process.exit(7);',
      ' const submodule = cwd === root ? "vendor" : cwd === child ? "nested" : "";',
      ' if (submodule) process.stdout.write("H 160000 " + oid + " 0\\t" + submodule + "\\0");',
      '} else if (options.includes("status")) {',
      ' if (!options.includes("--ignored") || !options.includes("--ignore-submodules=none")) process.exit(8);',
      ' if (cwd === root) process.stdout.write("# branch.oid " + oid + "\\0# branch.head (detached)\\0");',
      ' if (cwd === nested && mode === "recursive-ignored") process.stdout.write("! generated.txt\\0");',
      ' if (cwd === nested && mode === "recursive-error") process.exit(9);',
      "} else process.exit(10);",
    ].join("\n");
    await writeFile(program, `${output}\n`);
    await chmod(program, 0o700);
    guardedWorkspaces = new Workspaces({ root, git: program });
  }
  const tracker = new ProcessTracker();
  const handle = createRunnerHandler({
    workspaces: guardedWorkspaces,
    tracker,
    token,
    ...(readEnabled ? { readToken } : {}),
    commandPath: path.dirname(process.execPath),
  });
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
    root,
    work,
    tracker,
    workspaces: guardedWorkspaces,
    reader: new RunnerClient({
      baseUrl: "https://runner.example.invalid",
      token: readToken,
      fetch,
    }),
  };
}

describe("guarded detached checkout reads", () => {
  it.each(["h", "S", "s"])(
    "rejects a flagged tracked index entry (%s) before status",
    async (tag) => {
      const { client, head, workspaces } = await fixture();
      const gitCommand = vi.spyOn(workspaces, "runWorktreeGit").mockResolvedValueOnce({
        stdout: Buffer.from(`${tag} 100644 ${head} 0\treadme.txt\0`),
        truncated: false,
      });
      await expect(
        client.call({
          issueId,
          sessionId,
          expectedDetachedHead: head,
          tool: "read_file",
          input: { path: "readme.txt" },
        }),
      ).rejects.toMatchObject({ error: { code: "conflict" } });
      expect(gitCommand).toHaveBeenCalledExactlyOnceWith(
        issueId,
        ["ls-files", "-v", "--stage", "-z", "--cached"],
        { guarded: true },
      );
    },
  );

  it.each(["100644", "160000"])(
    "decodes only required submodule paths from the NUL index (%s)",
    async (kind) => {
      const { client, head, workspaces } = await fixture();
      vi.spyOn(workspaces, "runWorktreeGit").mockResolvedValueOnce({
        stdout: Buffer.concat([Buffer.from(`H ${kind} ${head} 0\t`), Buffer.from([0xff, 0])]),
        truncated: false,
      });
      const read = client.call({
        issueId,
        sessionId,
        expectedDetachedHead: head,
        tool: "read_file",
        input: { path: "readme.txt" },
      });
      if (kind === "160000")
        await expect(read).rejects.toMatchObject({ error: { code: "conflict" } });
      else await expect(read).resolves.toMatchObject({ detachedHead: head });
    },
  );

  it("enforces submodule dirtiness regardless of the repository's ignore preference", async () => {
    const { client, head, workspaces } = await fixture();
    const gitCommand = vi
      .spyOn(workspaces, "runWorktreeGit")
      .mockResolvedValueOnce({
        stdout: Buffer.from(`H 160000 ${head} 0\tdependency\0`),
        truncated: false,
      })
      .mockResolvedValueOnce({
        stdout: Buffer.from(
          `# branch.oid ${head}\0# branch.head (detached)\x001 .M S.M. 160000 160000 160000 ${head} ${head} dependency\0`,
        ),
        truncated: false,
      });
    await expect(
      client.call({
        issueId,
        sessionId,
        expectedDetachedHead: head,
        tool: "read_file",
        input: { path: "readme.txt" },
      }),
    ).rejects.toMatchObject({ error: { code: "conflict" } });
    expect(gitCommand).toHaveBeenNthCalledWith(
      2,
      issueId,
      expect.arrayContaining(["status", "--ignore-submodules=none"]),
      { guarded: true },
    );
  });

  it.each(["recursive-clean", "recursive-ignored", "recursive-error"] as const)(
    "verifies initialized nested submodules before the read (%s)",
    async (mode) => {
      const { client, head } = await fixture(false, mode);
      const read = client.call({
        issueId,
        sessionId,
        expectedDetachedHead: head,
        tool: "read_file",
        input: { path: "readme.txt" },
      });
      if (mode === "recursive-clean") {
        await expect(read).resolves.toMatchObject({ detachedHead: head });
      } else {
        await expect(read).rejects.toMatchObject({ error: { code: "conflict" } });
      }
    },
  );

  it("ignores a reused group only when a replacement leader is proven", async () => {
    const { work } = await fixture();
    const group = 424242;
    const original = { pid: group, ppid: 1, pgrp: group, start: "41", state: "S" };
    const replacement = { ...original, start: "98" };
    const signal = vi.fn();
    const known = new ProcessTracker(undefined, { readIdentity: () => original, signal });
    const unknown = new ProcessTracker(undefined, { readIdentity: () => undefined, signal });
    for (const tracker of [known, unknown]) {
      tracker.bindWorkspace(sessionId, work);
      tracker.track(sessionId, group);
    }
    const observed = (entry: typeof original) => async () => new Map([[entry.pid, entry]]);
    const exists = vi.fn(() => true);
    await expect(
      known.requireStoppedWorkspaceGroups(work, observed(replacement), exists),
    ).resolves.toBeUndefined();
    expect(exists).not.toHaveBeenCalled();
    await expect(
      known.requireStoppedWorkspaceGroups(work, observed(original), exists),
    ).rejects.toMatchObject({ error: { code: "conflict" } });
    await expect(
      known.requireStoppedWorkspaceGroups(work, observed({ ...original, pid: group + 1 }), exists),
    ).rejects.toMatchObject({ error: { code: "conflict" } });
    await expect(
      unknown.requireStoppedWorkspaceGroups(work, observed(replacement), exists),
    ).rejects.toMatchObject({ error: { code: "conflict" } });
    expect(signal).not.toHaveBeenCalled();
  });

  it("fails closed while a reaped command's tracked group is alive or unverifiable", async () => {
    const { client, tracker, head, work } = await fixture();
    const realGuard = tracker.requireStoppedWorkspaceGroups.bind(tracker);
    const gid = 424242;
    tracker.bindWorkspace(sessionId, work);
    tracker.track(sessionId, gid);
    const survivor = { pid: gid + 1, ppid: 1, pgrp: gid, start: "42", state: "S" };
    const snapshot = vi
      .fn<() => Promise<Map<number, typeof survivor>>>()
      .mockResolvedValueOnce(new Map([[survivor.pid, survivor]]))
      .mockRejectedValueOnce(new Error("unverifiable process table"))
      .mockResolvedValue(new Map());
    const groupExists = vi
      .fn<(_group: number) => boolean>()
      .mockReturnValueOnce(true)
      .mockReturnValue(false);
    vi.spyOn(tracker, "requireStoppedWorkspaceGroups").mockImplementation((workspace) =>
      realGuard(workspace, snapshot, groupExists),
    );
    const call = {
      issueId,
      sessionId,
      tool: "git_status" as const,
      input: {},
      expectedDetachedHead: head,
    };
    await expect(client.call(call)).rejects.toMatchObject({ error: { code: "conflict" } });
    await expect(client.call(call)).rejects.toMatchObject({ error: { code: "conflict" } });
    await expect(client.call(call)).rejects.toMatchObject({ error: { code: "conflict" } });
    await expect(client.call(call)).resolves.toMatchObject({ detachedHead: head });
    expect(snapshot).toHaveBeenCalledTimes(6);
    expect(groupExists.mock.calls).toEqual([[gid], [gid]]);
  });

  it("clears the issue queue after a guarded Git subprocess times out", async () => {
    const { client, head } = await fixture(false, true);
    const call = {
      issueId,
      sessionId,
      tool: "git_status" as const,
      input: {},
      expectedDetachedHead: head,
    };
    await expect(client.call(call)).rejects.toMatchObject({
      error: { code: "timeout", retryable: true },
    });
    await expect(client.call(call)).rejects.toMatchObject({
      error: { code: "timeout", retryable: true },
    });
  });

  it("advertises and proves the requested detached SHA, and leaves normal reads compatible", async () => {
    const { client, head } = await fixture();
    const call = { issueId, sessionId, tool: "read_file" as const, input: { path: "readme.txt" } };
    await expect(client.health()).resolves.toEqual({
      ok: true,
      readOnlyDetachedHead: true,
      workspaceGenerations: true,
      sessionOwnership: process.platform === "linux",
    });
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

  it("does not prove a checkout while any admitted child is still running", async () => {
    const { client, head, root } = await fixture();
    const ready = path.join(root, "child-ready");
    const release = path.join(root, "child-release");
    const call = { issueId, sessionId, tool: "read_file" as const, input: { path: "readme.txt" } };
    const command = (code: string, ...args: string[]) =>
      client.call({
        issueId,
        sessionId,
        tool: "run_command",
        allow: [{ program: "node", argsPrefix: ["-e"] }],
        input: { argv: ["node", "-e", code, ...args], timeoutMs: 8_000 },
      });
    const first = command(
      'const fs = require("node:fs"); const [ready, release] = process.argv.slice(1); const t = setInterval(() => { if (fs.existsSync(release)) clearInterval(t); }, 10); fs.writeFileSync(ready, "ready");',
      ready,
      release,
    );
    try {
      await vi.waitFor(() => stat(ready), { timeout: 5_000 });
      await expect(command("void 0")).resolves.toMatchObject({ result: { exitCode: 0 } });
      await expect(client.call({ ...call, expectedDetachedHead: head })).rejects.toMatchObject({
        error: { code: "conflict", message: expect.stringContaining("still running") },
      });
      await expect(client.call(call)).resolves.not.toHaveProperty("detachedHead");
    } finally {
      await writeFile(release, "exit");
      await first;
    }
    await expect(client.call({ ...call, expectedDetachedHead: head })).resolves.toMatchObject({
      detachedHead: head,
    });
  });

  it("accepts the optional read bearer only for guarded file and Git reads", async () => {
    const { reader, fetch, head } = await fixture(true);
    const base = { issueId, sessionId, input: {} };
    await expect(reader.health()).resolves.toEqual({
      ok: true,
      readOnlyDetachedHead: true,
      workspaceGenerations: true,
      sessionOwnership: process.platform === "linux",
    });
    await expect(
      reader.call({ ...base, tool: "git_status", expectedDetachedHead: head }),
    ).resolves.toMatchObject({ detachedHead: head });
    await expect(reader.call({ ...base, tool: "git_status" })).rejects.toMatchObject({
      error: { code: "forbidden" },
    });
    for (const route of [
      "/v1/repos/ensure",
      "/v1/workspaces/reset",
      "/v1/workspaces/remove",
      "/v1/sessions/stop",
      "/v1/tools/run_command",
      "/v1/tools/write_file",
      "/v1/tools/git_commit",
    ]) {
      const response = await fetch(`https://runner.example.invalid${route}`, {
        method: "POST",
        headers: { authorization: `Bearer ${readToken}`, "content-type": "application/json" },
        body: JSON.stringify({ ...base, expectedDetachedHead: head }),
      });
      expect(response.status, route).toBe(403);
      expect(await response.text()).not.toContain(readToken);
    }
  });

  it("rejects a read bearer when that credential is not configured", async () => {
    const { reader, fetch, head } = await fixture();
    const response = await fetch("https://runner.example.invalid/v1/tools/git_status", {
      method: "POST",
      headers: { authorization: `Bearer ${readToken}`, "content-type": "application/json" },
      body: JSON.stringify({ issueId, sessionId, input: {}, expectedDetachedHead: head }),
    });
    expect(response.status).toBe(401);
    await expect(reader.health()).resolves.toEqual({
      ok: true,
      readOnlyDetachedHead: true,
      workspaceGenerations: true,
      sessionOwnership: process.platform === "linux",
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

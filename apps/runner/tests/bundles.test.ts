import { once } from "node:events";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import path from "node:path";
import { expect, it, vi } from "vitest";
import {
  BUNDLE_LIMIT,
  IMPORT_BUNDLE,
  privateBundle,
  tidyBundles,
  workspaceBundle,
} from "../src/bundles.js";
import { createRunnerHandler, ProcessTracker, RunnerClient, Workspaces } from "../src/index.js";
import { git, makeFixture, temp } from "./fixture.js";

const failedCleanup = vi.hoisted(() => ({ path: "" }));
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return {
    ...actual,
    rm: async (...args: Parameters<typeof actual.rm>) => {
      if (args[0] === failedCleanup.path) throw new Error("Synthetic temporary cleanup failure");
      return actual.rm(...args);
    },
  };
});

it("preserves success when temp cleanup fails and removes the remainder on restart", async () => {
  const { root } = await temp();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  let folder = "";
  try {
    await expect(
      privateBundle(root, async (directory) => {
        failedCleanup.path = directory;
        folder = path.basename(directory);
        return "completed";
      }),
    ).resolves.toBe("completed");
    expect(warn).toHaveBeenCalledOnce();
    expect(await readdir(root)).toContain(folder);
    failedCleanup.path = "";
    await tidyBundles(root);
    expect(await readdir(root)).not.toContain(folder);
  } finally {
    failedCleanup.path = "";
    warn.mockRestore();
  }
});

it("transfers only a validated Git branch across the authenticated generation boundary", async () => {
  const fixture = await makeFixture();
  const { ws, issueId, branch, repo, first, second } = fixture;
  const sessionId = "ses_bundle";
  const token = "fixture-bundle-token";
  const server = createServer(
    createRunnerHandler({ workspaces: ws, tracker: new ProcessTracker(), token }),
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing listener.");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const client = new RunnerClient({ baseUrl, token });
  const root = path.dirname(path.dirname(path.dirname(repo)));
  const origin = path.join(root, "origin");
  const bundle = path.join(root, "fixture.bundle");
  const additional = path.join(root, "additional.bundle");
  try {
    const source = await client.prepare({ issueId, sessionId, branch, start: second });
    const exported = await client.exportBundle({
      issueId,
      sessionId,
      generation: source.generation,
      branch,
      base: first,
      head: second,
    });
    await writeFile(bundle, exported);
    expect(git(origin, "bundle", "list-heads", bundle)).toBe(`${second} refs/heads/${branch}`);
    git(origin, "branch", "extra", first);
    git(origin, "branch", branch, second);
    git(origin, "bundle", "create", additional, "extra", branch);
    const receiverId = "iss_bundleReceiver";
    const receiverRepo = (await client.ensureRepo(receiverId, "sha1")).path;
    git(origin, "push", "--quiet", receiverRepo, `${first}:refs/heads/main`);
    expect(() => git(receiverRepo, "cat-file", "-e", second)).toThrow();
    const receiver = await client.prepare({ issueId: receiverId, sessionId, branch, start: first });
    const input = {
      issueId: receiverId,
      sessionId,
      generation: receiver.generation,
      branch,
      base: first,
      head: second,
    };
    await expect(
      client.importBundle({ ...input, sessionId: "ses_wrong" }, exported),
    ).rejects.toMatchObject({
      error: { code: "conflict" },
    });
    await expect(
      client.importBundle({ ...input, head: "1".repeat(40) }, exported),
    ).rejects.toMatchObject({
      error: { code: "conflict" },
    });
    await expect(client.importBundle(input, await readFile(additional))).rejects.toMatchObject({
      error: { code: "conflict" },
    });
    await expect(
      client.importBundle(input, exported.subarray(0, exported.length - 20)),
    ).rejects.toMatchObject({
      error: { code: "invalid_input" },
    });
    git(origin, "checkout", "--orphan", "unrelated");
    git(origin, "commit", "--allow-empty", "-m", "Unrelated fixture history");
    const unrelatedHead = git(origin, "rev-parse", "HEAD");
    git(origin, "branch", "-f", branch, unrelatedHead);
    git(origin, "bundle", "create", additional, branch);
    await expect(
      client.importBundle({ ...input, head: unrelatedHead }, await readFile(additional)),
    ).rejects.toMatchObject({ error: { code: "conflict" } });

    const headers = {
      authorization: `Bearer ${token}`,
      "content-type": "application/octet-stream",
      "cow-issue": receiverId,
      "cow-session": sessionId,
      "cow-generation": receiver.generation,
      "cow-base": first,
      "cow-head": second,
      "cow-branch": encodeURIComponent(branch),
    };
    const endpoint = `${baseUrl}${IMPORT_BUNDLE}`;
    const denied = await new Promise((resolve, reject) => {
      const req = request(
        endpoint,
        {
          method: "POST",
          headers: { ...headers, "cow-session": "ses_wrong", "content-length": exported.length },
        },
        (res) => {
          res.resume();
          req.destroy();
          resolve(res.statusCode);
        },
      );
      req.on("error", reject);
      req.flushHeaders();
    });
    expect(denied).toBe(409);
    expect((await readdir(root)).filter((name) => name.startsWith(".runner-bundle-"))).toEqual([]);
    const status = await new Promise((resolve, reject) => {
      const req = request(
        endpoint,
        {
          method: "POST",
          headers: { ...headers, "content-length": BUNDLE_LIMIT + 1 },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      );
      req.on("error", reject);
      req.end();
    });
    expect(status).toBe(413);

    const interrupted = request(endpoint, {
      method: "POST",
      headers: { ...headers, "content-length": exported.length },
    });
    interrupted.on("error", () => {});
    const closed = new Promise<void>((resolve) => interrupted.on("close", resolve));
    interrupted.write(exported.subarray(0, 20));
    await vi.waitFor(async () => {
      expect((await readdir(root)).some((name) => name.startsWith(".runner-bundle-"))).toBe(true);
    });
    const otherId = "iss_bundleOther";
    const otherRepo = (await client.ensureRepo(otherId, "sha1")).path;
    git(origin, "push", "--quiet", otherRepo, `${first}:refs/heads/main`);
    const other = await client.prepare({ issueId: otherId, sessionId, branch, start: first });
    const secondUpload = request(endpoint, {
      method: "POST",
      headers: {
        ...headers,
        "cow-issue": otherId,
        "cow-generation": other.generation,
        "content-length": exported.length,
      },
    });
    secondUpload.on("error", () => {});
    try {
      secondUpload.write(exported.subarray(0, 20));
      await vi.waitFor(async () => {
        expect(
          (await readdir(root)).filter((name) => name.startsWith(".runner-bundle-")),
        ).toHaveLength(2);
      });
      const third = await fetch(endpoint, {
        method: "POST",
        headers,
        body: new Uint8Array(exported),
      });
      expect(third.status).toBe(413);
    } finally {
      secondUpload.destroy();
    }
    interrupted.destroy();
    await closed;
    await vi.waitFor(async () => {
      expect((await readdir(root)).filter((name) => name.startsWith(".runner-bundle-"))).toEqual(
        [],
      );
    });
    expect(await client.status(receiverId)).toMatchObject({ head: first, clean: true });
    expect(await client.importBundle(input, exported)).toEqual({ head: second });
    expect(await client.status(receiverId)).toMatchObject({ head: second, clean: true });
    expect(git(receiverRepo, "cat-file", "-t", second)).toBe("commit");
    expect(await readFile(path.join(receiver.path, "tracked.txt"), "utf8")).toBe(
      "Second revision\n",
    );
    expect((await readdir(root)).filter((name) => name.startsWith(".runner-bundle-"))).toEqual([]);
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }
});

it("cancels an invalid successful download body", async () => {
  const cancel = vi.fn();
  const body = new ReadableStream({ cancel });
  const client = new RunnerClient({
    baseUrl: "http://127.0.0.1",
    token: "fixture-bundle-token",
    fetch: async () => new Response(body, { headers: { "content-type": "text/html" } }),
  });
  await expect(
    client.exportBundle({
      issueId: "iss_fixture",
      sessionId: "ses_fixture",
      generation: "fixture",
      branch: "cow/fixture",
      base: "1".repeat(40),
      head: "2".repeat(40),
    }),
  ).rejects.toMatchObject({ error: { code: "upstream" } });
  expect(cancel).toHaveBeenCalledOnce();
});

it.runIf(process.platform !== "win32")(
  "verifies materialization before moving the ref, and distinguishes verified rollback from needed cleanup",
  async () => {
    const { issueId, branch, repo, first, second } = await makeFixture();
    const root = path.dirname(path.dirname(path.dirname(repo)));
    const origin = path.join(root, "origin");
    const wrapper = path.join(root, "git-fixture");
    const bundle = path.join(root, "fixture.bundle");
    const rollbackFailure = path.join(root, "fail-rollback");
    await writeFile(
      wrapper,
      `#!/bin/sh
case " $* " in
  *" read-tree -m -u "*) git "$@" && exit 1; exit $? ;;
  *" read-tree --reset -u "*) if test -f '${rollbackFailure}'; then exit 1; fi ;;
esac
exec git "$@"
`,
      { mode: 0o700 },
    );
    git(origin, "branch", branch, second);
    git(origin, "bundle", "create", bundle, branch, `^${first}`);
    const ws = new Workspaces({ root, git: wrapper });
    const sessionId = "ses_bundle";
    const { generation, path: work } = await ws.prepareBranch({
      issueId,
      sessionId,
      branch,
      start: first,
    });
    const input = { issueId, sessionId, generation, branch, base: first, head: second };
    const apply = () =>
      privateBundle(root, async (dir, file) => {
        await writeFile(file, await readFile(bundle));
        return workspaceBundle(ws, input, dir, file, "import", wrapper);
      });
    await expect(apply()).rejects.toMatchObject({
      error: { message: expect.stringContaining("were restored") },
    });
    expect(await ws.status(issueId, true)).toMatchObject({ head: first, clean: true });
    expect(await readFile(path.join(work, "tracked.txt"), "utf8")).toBe("First revision\n");
    await writeFile(rollbackFailure, "");
    await expect(apply()).rejects.toMatchObject({
      error: { message: expect.stringContaining("Workspace cleanup required") },
    });
    expect(await ws.status(issueId, true)).toMatchObject({ head: first, clean: false });
  },
);

it("refuses to move an initialized submodule's gitlink before touching the parent checkout", async () => {
  const { ws, issueId, branch, repo, first } = await makeFixture();
  const root = path.dirname(path.dirname(path.dirname(repo)));
  const origin = path.join(root, "origin");
  const child = path.join(root, "module");
  await mkdir(child);
  git(child, "init", "-q", "--initial-branch=main");
  git(child, "config", "user.name", "Fixture Worker");
  git(child, "config", "user.email", "fixture@example.invalid");
  git(child, "commit", "--allow-empty", "-m", "Module first");
  const old = git(child, "rev-parse", "HEAD");
  git(child, "commit", "--allow-empty", "-m", "Module second");
  const newer = git(child, "rev-parse", "HEAD");
  git(origin, "checkout", "-B", branch, first);
  await writeFile(
    path.join(origin, ".gitmodules"),
    '[submodule "sub"]\n\tpath = sub\n\turl = ./module\n',
  );
  git(origin, "add", ".gitmodules");
  git(origin, "update-index", "--add", "--cacheinfo", `160000,${old},sub`);
  git(origin, "commit", "-m", "Parent first");
  const base = git(origin, "rev-parse", "HEAD");
  git(origin, "update-index", "--cacheinfo", `160000,${newer},sub`);
  git(origin, "commit", "-m", "Parent second");
  const head = git(origin, "rev-parse", "HEAD");
  git(origin, "push", "--quiet", repo, `${base}:refs/heads/moduleBase`);
  const sessionId = "ses_bundle";
  const { generation, path: work } = await ws.prepareBranch({
    issueId,
    sessionId,
    branch,
    start: base,
  });
  git(work, "clone", "--quiet", child, "sub");
  git(path.join(work, "sub"), "checkout", "--quiet", "--detach", old);
  expect(await ws.status(issueId, true)).toMatchObject({ head: base, clean: true });
  await expect(
    privateBundle(root, async (dir, file) => {
      git(origin, "bundle", "create", file, branch, `^${base}`);
      return workspaceBundle(
        ws,
        { issueId, sessionId, generation, branch, base, head },
        dir,
        file,
        "import",
      );
    }),
  ).rejects.toMatchObject({
    error: { code: "conflict", message: expect.stringContaining("submodule") },
  });
  expect(await ws.status(issueId, true)).toMatchObject({ head: base, clean: true });
  expect(git(path.join(work, "sub"), "rev-parse", "HEAD")).toBe(old);
});

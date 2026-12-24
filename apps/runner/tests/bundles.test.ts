import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, type FSWatcher, watch } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { type ClientRequest, createServer, request } from "node:http";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { bundleStartupSweep } from "../src/bundle-storage.js";
import {
  BUNDLE_LIMIT,
  CHECKPOINT_BUNDLE,
  checkCheckoutBudget,
  checkpointAlias,
  EXPORT_BUNDLE,
  IMPORT_BUNDLE,
  importWorkspaceCheckpoint,
  PREPARE_BUNDLE,
  prepareWorkspaceBundle,
  privateBundle,
  reserveCheckoutVolume,
  workspaceBundle,
} from "../src/bundles.js";
import { CANCEL_PREPARATION } from "../src/generation.js";
import {
  createRunnerHandler,
  ProcessTracker,
  RunnerClient,
  RunnerError,
  Workspaces,
} from "../src/index.js";
import { readLinuxProcessTable, stillRunning } from "../src/processes.js";
import { git, makeFixture, temp } from "./fixture.js";

const failedCleanup = vi.hoisted(() => ({
  path: "",
  uploadWrite: false,
  procUnavailable: false,
  procFixtureScope: false,
  disk: 0n,
}));
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return {
    ...actual,
    statfs: (async (...args: Parameters<typeof actual.statfs>) =>
      failedCleanup.disk === 0n
        ? actual.statfs(...args)
        : { bavail: failedCleanup.disk, bsize: 1n }) as typeof actual.statfs,
    open: async (...args: Parameters<typeof actual.open>) => {
      const fd = await actual.open(...args);
      if (failedCleanup.uploadWrite && args[1] === "wx") {
        fd.writeFile = async () => {
          throw Object.assign(new Error("ENOSPC: fixture internal storage path"), {
            code: "ENOSPC",
          });
        };
      }
      return fd;
    },
    readdir: ((...args: Parameters<typeof actual.readdir>) => {
      if (failedCleanup.procUnavailable && args[0] === "/proc")
        throw Object.assign(new Error("Fixture process table unavailable"), { code: "EIO" });
      if (failedCleanup.procFixtureScope && args[0] === "/proc") return Promise.resolve([]);
      return actual.readdir(...args);
    }) as typeof actual.readdir,
    rm: async (...args: Parameters<typeof actual.rm>) => {
      if (args[0] === failedCleanup.path) throw new Error("Synthetic temporary cleanup failure");
      return actual.rm(...args);
    },
  };
});

/** These endpoint cases exercise their own gates after coverage was established. */
function coveredBundleTracker() {
  const tracker = new ProcessTracker();
  vi.spyOn(tracker, "canConfirmRuntimeAbsence").mockReturnValue(true);
  return tracker;
}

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
    await (await bundleStartupSweep(root, () => ({ covered: true, intents: new Set<string>() })))();
    expect(await readdir(root)).not.toContain(folder);
  } finally {
    failedCleanup.path = "";
    warn.mockRestore();
  }
});

it("warns once at PID 1 and rejects every bundle route before reading an unfinished body", async () => {
  const { ws, issueId, branch, first, second } = await makeFixture();
  const tracker = new ProcessTracker();
  const storage = vi.spyOn(ws, "withBundleStorage");
  const begin = vi.spyOn(tracker, "beginCommand");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const token = "fixture-bundle-init-token";
  const readToken = "fixture-bundle-init-read-token";
  const server = createServer(
    createRunnerHandler({ workspaces: ws, tracker, token, readToken, runtimePid: 1 }),
  );
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("Missing listener.");
    const origin = `http://127.0.0.1:${address.port}`;
    const unauthenticated = await fetch(`${origin}${IMPORT_BUNDLE}`, { method: "POST" });
    expect(unauthenticated.status).toBe(401);
    expect(await unauthenticated.json()).toMatchObject({ error: { code: "forbidden" } });
    const readOnly = await fetch(`${origin}${IMPORT_BUNDLE}`, {
      method: "POST",
      headers: { authorization: `Bearer ${readToken}` },
    });
    expect(readOnly.status).toBe(403);
    expect(await readOnly.json()).toMatchObject({ error: { code: "forbidden" } });
    const payload = {
      error: {
        code: "bundle_init_required",
        message: "Git bundle operations require an init process.",
        retryable: false,
      },
    };
    const headers = {
      authorization: `Bearer ${token}`,
      "cow-issue": issueId,
      "cow-session": "ses_initTest",
      "cow-branch": encodeURIComponent(branch),
      "cow-base": first,
      "cow-head": second,
      "content-length": "100",
    };
    for (const route of [PREPARE_BUNDLE, CHECKPOINT_BUNDLE, IMPORT_BUNDLE, EXPORT_BUNDLE]) {
      await new Promise<void>((resolve, reject) => {
        const req = request(`${origin}${route}`, { method: "POST", headers }, (response) => {
          void (async () => {
            const chunks: Buffer[] = [];
            for await (const chunk of response) chunks.push(chunk as Buffer);
            expect(response.statusCode).toBe(403);
            expect(JSON.parse(Buffer.concat(chunks).toString("utf8"))).toEqual(payload);
            resolve();
          })().catch(reject);
        });
        req.once("error", reject);
        req.setTimeout(2_000, () => req.destroy(new Error("Runner waited for the body.")));
        req.flushHeaders(); // Advertise an unfinished body; the guard must not consume it.
      });
    }
    const client = new RunnerClient({ baseUrl: origin, token });
    await expect(client.health()).resolves.toMatchObject({ ok: true });
    await expect(
      client.prepareBundle(
        { issueId, sessionId: "ses_initTest", branch, head: second },
        Buffer.alloc(0),
      ),
    ).rejects.toMatchObject(payload);
    expect(storage).toHaveBeenCalledTimes(1); // Ordinary startup sweep only.
    expect(begin).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledExactlyOnceWith("Runner startup: bundle_init_required.");
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
    warn.mockRestore();
  }
});

it("transfers only a validated Git branch across the authenticated generation boundary", async () => {
  const fixture = await makeFixture();
  const { ws, issueId, branch, repo, first, second } = fixture;
  const sessionId = "ses_bundle";
  const token = "fixture-bundle-token";
  const tracker = coveredBundleTracker();
  const server = createServer(
    createRunnerHandler({ workspaces: ws, tracker, token, runtimePid: 2 }),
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
    failedCleanup.uploadWrite = true;
    try {
      await expect(client.importBundle(input, exported)).rejects.toMatchObject({
        error: { code: "upstream", message: "The Git bundle operation did not complete." },
      });
      expect(await client.status(receiverId)).toMatchObject({ head: first, clean: true });
    } finally {
      failedCleanup.uploadWrite = false;
    }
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
    const completedAfterRemoval = new Promise<number | undefined>((resolve, reject) => {
      interrupted.on("response", (response) => {
        response.resume();
        resolve(response.statusCode);
      });
      interrupted.on("error", reject);
    });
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
    expect(await client.status(receiverId)).toMatchObject({ head: first, clean: true });
    await client.remove(receiverId, receiver.generation, sessionId);
    interrupted.end(exported.subarray(20));
    expect([404, 409]).toContain(await completedAfterRemoval);
    await closed;
    await client.ensureRepo(receiverId, "sha1");
    git(origin, "push", "--quiet", receiverRepo, `${first}:refs/heads/main`);
    const preparedAgain = await client.prepare({
      issueId: receiverId,
      sessionId,
      branch,
      start: first,
    });
    input.generation = preparedAgain.generation;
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

it.runIf(process.platform !== "win32")(
  "rejects a missing reachable object before importing an otherwise normal incremental bundle",
  async () => {
    const { issueId, branch, repo, second } = await makeFixture();
    const root = path.dirname(path.dirname(path.dirname(repo)));
    const origin = path.join(root, "origin");
    const wrapper = path.join(root, "git-fixture-connectivity");
    const missing = path.join(root, "fixture-missing");
    const base = second;
    git(origin, "checkout", "-B", branch, base);
    const change = path.join(origin, "incremental.txt");
    await writeFile(change, "Incremental revision\n");
    git(origin, "add", "incremental.txt");
    git(origin, "commit", "-m", "Intermediate fixture change");
    const intermediateBlob = git(origin, "rev-parse", "HEAD:incremental.txt");
    await writeFile(change, "Final revision\n");
    git(origin, "commit", "-am", "Final fixture change");
    const head = git(origin, "rev-parse", "HEAD");
    await writeFile(
      wrapper,
      `#!/bin/sh
case " $* " in
  *" rev-list --objects --no-object-names --missing=print "*)
    if test -f '${missing}'; then
      printf '%s\\n' '?${intermediateBlob}'
      exit 0
    fi ;;
esac
exec git "$@"
`,
      { mode: 0o700 },
    );
    const ws = new Workspaces({ root, git: wrapper });
    const sessionId = "ses_bundle";
    const { generation } = await ws.prepareBranch({ issueId, sessionId, branch, start: base });
    await privateBundle(root, async (dir, file) => {
      git(origin, "bundle", "create", file, branch, `^${base}`);
      const input = { issueId, sessionId, generation, branch, base, head };
      await writeFile(missing, "");
      await expect(workspaceBundle(ws, input, dir, file, "import", wrapper)).rejects.toMatchObject({
        error: { code: "invalid_input" },
      });
      expect(() => git(repo, "cat-file", "-e", head)).toThrow();
      expect(await ws.status(issueId, true)).toMatchObject({ head: base, clean: true });
    });
    const noFault = new Workspaces({ root });
    await privateBundle(root, async (dir, file) => {
      git(origin, "bundle", "create", file, branch, `^${base}`);
      const input = { issueId, sessionId, generation, branch, base, head };
      await workspaceBundle(noFault, input, dir, file, "import");
    });
    expect(git(repo, "cat-file", "-t", intermediateBlob)).toBe("blob");
    expect(await ws.status(issueId, true)).toMatchObject({ head, clean: true });
  },
);

it("imports 3000 small files without buffering the entire Git diff", async () => {
  const { ws, issueId, branch, repo, first: base } = await makeFixture();
  const root = path.dirname(path.dirname(path.dirname(repo)));
  const origin = path.join(root, "origin");
  git(origin, "checkout", "-B", branch, base);
  for (let start = 0; start < 3000; start += 100) {
    await Promise.all(
      Array.from({ length: 100 }, (_, i) =>
        writeFile(path.join(origin, `fixture-${start + i}.txt`), "Small fixture\n"),
      ),
    );
  }
  git(origin, "add", ".");
  git(origin, "commit", "-m", "Add sample files");
  const head = git(origin, "rev-parse", "HEAD");
  const sessionId = "ses_bundle";
  const { generation } = await ws.prepareBranch({ issueId, sessionId, branch, start: base });
  await privateBundle(root, async (dir, file) => {
    git(origin, "bundle", "create", file, branch, `^${base}`);
    await workspaceBundle(
      ws,
      { issueId, sessionId, generation, branch, base, head },
      dir,
      file,
      "import",
    );
  });
  expect(await ws.status(issueId, true)).toMatchObject({ head, clean: true });
}, 20_000);

it.runIf(process.platform === "linux")(
  "stops Git when the export crosses its streaming size limit, then removes temporary storage",
  async () => {
    const { repo, issueId, branch, first: base, second: head } = await makeFixture();
    const root = path.dirname(path.dirname(path.dirname(repo)));
    const wrapper = path.join(root, "git-fixture-export");
    const completed = path.join(root, "export-completed");
    await writeFile(
      wrapper,
      `#!/bin/sh
case " $* " in
  *" bundle create - "*)
    head -c ${BUNDLE_LIMIT * 4} /dev/zero && touch '${completed}'
    exit $? ;;
esac
exec git "$@"
`,
      { mode: 0o700 },
    );
    const ws = new Workspaces({ root, git: wrapper });
    const sessionId = "ses_bundle";
    const { generation } = await ws.prepareBranch({ issueId, sessionId, branch, start: head });
    await expect(
      privateBundle(root, (dir, file) =>
        workspaceBundle(
          ws,
          { issueId, sessionId, generation, branch, base, head },
          dir,
          file,
          "export",
          wrapper,
        ),
      ),
    ).rejects.toMatchObject({ error: { code: "limit" } });
    const remaining = await readdir(root);
    expect(remaining).not.toContain(path.basename(completed));
    expect(remaining.filter((name) => name.startsWith(".runner-bundle-"))).toEqual([]);
  },
  15_000,
);

it("uses one head value for bundle upload and response confirmation", async () => {
  const head = "2".repeat(40);
  const target = {
    issueId: "iss_bundle",
    sessionId: "ses_bundle",
    generation: "fixture",
    branch: "cow/fixture",
    base: "1".repeat(40),
    head,
  };
  const client = new RunnerClient({
    baseUrl: "http://127.0.0.1",
    token: "fixture-bundle-token",
    fetch: async (_url, init) => {
      expect(new Headers(init?.headers).get("cow-head")).toBe(head);
      target.head = "3".repeat(40);
      return Response.json({ head });
    },
  });
  await expect(client.importBundle(target, new Uint8Array([1]))).resolves.toEqual({ head });
});

const downloadFixture = {
  issueId: "iss_fixture",
  sessionId: "ses_fixture",
  generation: "fixture",
  branch: "cow/fixture",
  base: "1".repeat(40),
  head: "2".repeat(40),
};

it("preserves typed errors for bounded unsuccessful bundle downloads", async () => {
  const client = new RunnerClient({
    baseUrl: "http://127.0.0.1",
    token: "fixture-bundle-token",
    fetch: async () =>
      Response.json(
        { error: { code: "conflict", message: "Fixture conflict", retryable: false } },
        { status: 409 },
      ),
  });
  await expect(client.exportBundle(downloadFixture)).rejects.toMatchObject({
    error: { code: "conflict", message: "Fixture conflict" },
  });
});

it("cancels an unsuccessful download body once it exceeds the binary response limit", async () => {
  const cancel = vi.fn();
  const chunk = new Uint8Array(1024 * 1024);
  let produced = 0;
  const body = new ReadableStream({
    pull(controller) {
      produced++;
      controller.enqueue(chunk);
    },
    cancel,
  });
  const client = new RunnerClient({
    baseUrl: "http://127.0.0.1",
    token: "fixture-bundle-token",
    fetch: async () => new Response(body, { status: 502 }),
  });
  await expect(client.exportBundle(downloadFixture)).rejects.toMatchObject({
    error: { code: "limit" },
  });
  expect(produced).toBeGreaterThan(BUNDLE_LIMIT / chunk.length);
  expect(cancel).toHaveBeenCalledOnce();
});

it("releases both export slots after two clients stop reading their responses", async () => {
  const { ws, issueId, branch, first, second: head } = await makeFixture();
  const token = "fixture-bundle-token";
  const sessionId = "ses_export";
  const { generation } = await ws.prepareBranch({ issueId, sessionId, branch, start: head });
  const input = { issueId, sessionId, generation, branch, base: first, head };
  const deadlines = new Set<() => void>();
  const server = createServer();
  const held: Promise<boolean>[] = [];
  // Use real loopback clients and Runner responses, but hold the body at the
  // test HTTP boundary rather than depending on the kernel's socket capacity.
  server.on("request", (req, res) => {
    if (req.url !== EXPORT_BUNDLE || req.headers["x-fixture-hold-export"] !== "1") return;
    held.push(
      new Promise((resolve) => {
        res.once("close", () => resolve(res.statusCode === 200 && !res.writableFinished));
      }),
    );
    vi.spyOn(res, "end").mockImplementation(() => {
      res.flushHeaders();
      return res;
    });
  });
  server.on(
    "request",
    createRunnerHandler({
      workspaces: ws,
      tracker: coveredBundleTracker(),
      token,
      scheduleBundleExportDeadline(expire) {
        deadlines.add(expire);
        return () => {
          deadlines.delete(expire);
        };
      },
    }),
  );
  server.listen(0, "127.0.0.1");
  const pausedRequests: ClientRequest[] = [];
  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing listener.");
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const client = new RunnerClient({ baseUrl, token });
    const pauseDownload = () =>
      new Promise<number | undefined>((resolve, reject) => {
        const req = request(
          baseUrl + EXPORT_BUNDLE,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${token}`,
              "content-type": "application/json",
              "x-fixture-hold-export": "1",
            },
          },
          (res) => {
            res.on("error", () => {});
            res.pause();
            resolve(res.statusCode);
          },
        );
        pausedRequests.push(req);
        req.on("error", reject);
        req.end(JSON.stringify(input));
      });
    for (const pair of [1, 2]) {
      expect(await Promise.all([pauseDownload(), pauseDownload()])).toEqual([200, 200]);
      expect(deadlines.size).toBe(2);
      expect(held).toHaveLength(2);
      if (pair === 1) {
        await expect(client.exportBundle(input)).rejects.toMatchObject({
          error: { code: "limit" },
        });
      }
      for (const expire of [...deadlines]) expire();
      await expect(Promise.all(held.splice(0))).resolves.toEqual([true, true]);
      expect(deadlines.size).toBe(0);
    }
  } finally {
    for (const req of pausedRequests) req.destroy();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }
}, 10_000);

it.each([201, 206])("cancels an unexpected successful download response (%i)", async (status) => {
  const cancel = vi.fn();
  const fetch = vi.fn(
    async () =>
      new Response(new ReadableStream({ cancel }), {
        status,
        headers: { "content-type": "application/octet-stream" },
      }),
  );
  const client = new RunnerClient({
    baseUrl: "http://127.0.0.1",
    token: "fixture-bundle-token",
    fetch,
  });
  await expect(client.exportBundle(downloadFixture)).rejects.toMatchObject({
    error: { code: "upstream", retryable: true },
  });
  expect(cancel).toHaveBeenCalledOnce();
  expect(fetch).toHaveBeenCalledWith(
    expect.stringContaining(EXPORT_BUNDLE),
    expect.objectContaining({ method: "POST" }),
  );
});

it.runIf(process.platform !== "win32")(
  "keeps diagnostic-heavy verification, header errors, and ref acknowledgments distinct",
  async () => {
    const { ws, issueId, branch, repo, first, second } = await makeFixture();
    const root = path.resolve(repo, "../../..");
    const origin = path.join(root, "origin");
    const archive = path.join(root, "fixture.bundle");
    const wrapper = path.join(root, "git-bundle-fixture");
    const fault = path.join(root, "fixture-list-error");
    const updateFault = path.join(root, "fixture-ref-ack");
    const refuseRollback = path.join(root, "fixture-ref-rollback");
    await writeFile(
      wrapper,
      `#!/bin/sh
case " $* " in
  *" bundle list-heads "*) test ! -f '${fault}' || exit 9 ;;
  *" bundle verify "*) head -c 131072 /dev/zero; head -c 131072 /dev/zero >&2 ;;
  *" update-ref --no-deref "*)
    case " $* " in
      *" ${first} ${second} "*) test ! -f '${refuseRollback}' || exit 1 ;;
    esac
    if test -f '${updateFault}'; then git "$@" || exit $?; exit 1; fi
    ;;
esac
exec git "$@"
`,
      { mode: 0o700 },
    );
    git(origin, "branch", branch, second);
    git(origin, "bundle", "create", archive, branch, `^${first}`);
    const sessionId = "ses_bundle";
    const { generation } = await ws.prepareBranch({ issueId, sessionId, branch, start: first });
    const input = { issueId, sessionId, generation, branch, base: first, head: second };
    const apply = (data: Buffer) =>
      privateBundle(root, async (dir, file) => {
        await writeFile(file, data);
        return workspaceBundle(ws, input, dir, file, "import", wrapper);
      });
    const valid = await readFile(archive);
    await expect(apply(Buffer.from("not a Git archive\n"))).rejects.toMatchObject({
      error: { code: "invalid_input" },
    });
    await writeFile(fault, "");
    await expect(apply(valid)).rejects.toMatchObject({ error: { code: "upstream" } });
    await rm(fault);
    await writeFile(updateFault, "");
    await expect(apply(valid)).rejects.toMatchObject({
      error: { message: expect.stringContaining("were restored") },
    });
    expect(await ws.status(issueId, true)).toMatchObject({ head: first, clean: true });
    await writeFile(refuseRollback, "");
    await expect(apply(valid)).resolves.toBeUndefined();
    expect(await ws.status(issueId, true)).toMatchObject({ head: second, clean: true });
  },
);

it.runIf(process.platform === "linux")(
  "verifies timed-out unpackers stop and removes only this import's unfinished pack",
  async () => {
    const { ws, issueId, branch, repo, first, second } = await makeFixture();
    const root = path.resolve(repo, "../../..");
    const origin = path.join(root, "origin");
    const archive = path.join(root, "fixture.bundle");
    const wrapper = path.join(root, "git-controlled-unpack");
    const participant = path.join(root, "fixture-unpack-participant");
    const packDirectory = path.join(repo, "objects", "pack");
    await mkdir(packDirectory, { recursive: true });
    await writeFile(path.join(packDirectory, "tmp_pack_keep12"), "");
    await writeFile(
      wrapper,
      `#!/bin/sh
case " $* " in
  *" bundle unbundle "*)
    if test "$PWD" = '${repo}'; then
      touch objects/pack/tmp_pack_new123
      printf '%s\\n' "$$" > '${participant}'
      exec sleep 20
    fi
    ;;
esac
exec git "$@"
`,
      { mode: 0o700 },
    );
    git(origin, "branch", branch, second);
    git(origin, "bundle", "create", archive, branch, `^${first}`);
    const sessionId = "ses_bundle";
    const { generation } = await ws.prepareBranch({ issueId, sessionId, branch, start: first });
    const input = { issueId, sessionId, generation, branch, base: first, head: second };
    git(repo, "repack", "-a");
    const original = (await readdir(packDirectory)).sort();
    expect(original).toContain("tmp_pack_keep12");
    expect(original.some((name) => name.endsWith(".pack"))).toBe(true);
    await expect(
      privateBundle(root, async (dir, file) => {
        await writeFile(file, await readFile(archive));
        return workspaceBundle(ws, input, dir, file, "import", wrapper, { timeoutMs: 700 });
      }),
    ).rejects.toMatchObject({ error: { code: "timeout" } });
    const pid = Number((await readFile(participant, "utf8")).trim());
    expect(Number.isSafeInteger(pid) && pid > 1).toBe(true);
    const table = await readLinuxProcessTable(
      async () => [String(pid)],
      (member) => readFile(`/proc/${member}/stat`, "utf8"),
      true,
    );
    const remaining = table.get(pid);
    expect(remaining === undefined || !stillRunning(remaining)).toBe(true);
    expect((await readdir(packDirectory)).sort()).toEqual(original);
    expect(await ws.status(issueId, true)).toMatchObject({ head: first, clean: true });
  },
);

it.runIf(process.platform === "linux").each(["deadline", "signal"])(
  "preserves an unknown %s import and removes temporary storage only after verification",
  async (exit) => {
    const { ws, issueId, branch, repo, first, second } = await makeFixture();
    const root = path.resolve(repo, "../../..");
    const origin = path.join(root, "origin");
    const archive = path.join(root, "fixture.bundle");
    const wrapper = path.join(root, "git-unverified-unpack");
    await writeFile(
      wrapper,
      `#!/bin/sh
case " $* " in
  *" bundle unbundle "*)
    mkdir -p objects/pack
    touch objects/pack/tmp_pack_new123
    ${exit === "signal" ? "kill -TERM $$" : "sleep 20"}
    exit $?
    ;;
esac
exec git "$@"
`,
      { mode: 0o700 },
    );
    git(origin, "branch", branch, second);
    git(origin, "bundle", "create", archive, branch, `^${first}`);
    const sessionId = "ses_bundle";
    const { generation } = await ws.prepareBranch({ issueId, sessionId, branch, start: first });
    const configureGit = vi
      .spyOn(ws, "withBundleStorage")
      .mockImplementation((use) => use(root, wrapper));
    const tracker = coveredBundleTracker();
    const token = "fixture-short-unpack-token";
    const server = createServer(
      createRunnerHandler({
        workspaces: ws,
        tracker,
        token,
        bundleUnpackDeadlines: { timeoutMs: 650, stopTimeoutMs: 100 },
      }),
    );
    const realKill = process.kill.bind(process);
    let timedOutGroup: number | undefined;
    const kill = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (
        pid < 0 &&
        (signal === "SIGKILL" || (exit === "signal" && signal === 0 && timedOutGroup === undefined))
      ) {
        timedOutGroup = pid;
        failedCleanup.procUnavailable = true;
      }
      if (pid === timedOutGroup && signal === 0) {
        if (failedCleanup.procUnavailable) return true;
        throw Object.assign(new Error("Fixture group positively confirmed absent"), {
          code: "ESRCH",
        });
      }
      return realKill(pid, signal);
    });
    server.listen(0, "127.0.0.1");
    try {
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing listener.");
      const client = new RunnerClient({ baseUrl: `http://127.0.0.1:${address.port}`, token });
      const bytes = await readFile(archive);
      const input = { issueId, sessionId, generation, branch, base: first, head: second };
      await expect(client.importBundle(input, bytes)).rejects.toMatchObject({
        error: { code: "upstream", message: expect.stringContaining("result is unknown") },
      });
      const dirs = (await readdir(root)).filter((name) => name.startsWith(".runner-bundle-"));
      expect(dirs).toHaveLength(1);
      await expect(
        readFile(path.join(root, dirs[0] ?? "", "quarantine/objects/pack/tmp_pack_new123")),
      ).resolves.toEqual(Buffer.alloc(0));
      await expect(client.importBundle(input, bytes)).rejects.toMatchObject({
        error: { code: "absence_unverified" },
      });
      await expect(client.reset(issueId, first)).rejects.toMatchObject({
        error: { code: "absence_unverified" },
      });
      expect(
        tracker.beginCommand.bind(tracker, sessionId, ws.worktreePath(issueId), generation),
      ).toThrow("could not be verified");
      await expect(client.terminationStatus({ issueId, sessionId, generation })).resolves.toEqual({
        state: "unknown",
        reason: "absence_unverified",
      });
      const scope = { issueId, sessionId, generation };
      const cancel = () =>
        fetch(`http://127.0.0.1:${address.port}${CANCEL_PREPARATION}`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify(scope),
        });
      await expect(
        client.cancelPreparation({ ...scope, sessionId: "ses_wrong" }),
      ).rejects.toMatchObject({
        error: { code: "conflict", retryable: false },
      });
      const absentResponse = await cancel();
      expect(absentResponse.status).toBe(409);
      expect(await absentResponse.json()).toMatchObject({
        error: { code: "absence_unverified", retryable: false },
      });
      await expect(client.cancelPreparation(scope)).rejects.toMatchObject({
        error: {
          code: "absence_unverified",
          message: "The previous bundle process group could not be verified.",
          retryable: false,
        },
      });
      failedCleanup.procUnavailable = false;
      expect(timedOutGroup).toBeLessThan(-1);
      await expect
        .poll(async () => {
          const table = await readLinuxProcessTable(
            () => readdir("/proc"),
            (pid) => readFile(`/proc/${pid}/stat`, "utf8"),
            false,
          );
          return [...table.values()].some(
            (item) => item.pgrp === -Number(timedOutGroup) && stillRunning(item),
          );
        })
        .toBe(false);
      // The fixture only starts children in that group. Don't make the later
      // strict session scans depend on unrelated processes in the test host.
      failedCleanup.procFixtureScope = true;
      failedCleanup.path = path.join(root, dirs[0] ?? "");
      await expect(client.reset(issueId, first)).rejects.toMatchObject({
        error: {
          code: "cleanup_failed",
          message: "The runner could not finish temporary Git bundle cleanup.",
        },
      });
      await expect(client.terminationStatus({ issueId, sessionId, generation })).resolves.toEqual({
        state: "unknown",
        reason: "cleanup_failed",
      });
      const failedResponse = await cancel();
      expect(failedResponse.status).toBe(502);
      expect(await failedResponse.json()).toMatchObject({
        error: { code: "cleanup_failed", retryable: true },
      });
      await expect(client.cancelPreparation(scope)).rejects.toMatchObject({
        error: {
          code: "cleanup_failed",
          message: "The runner could not finish temporary Git bundle cleanup.",
          retryable: true,
        },
      });
      await expect(client.preparationStatus(scope)).resolves.toEqual({ state: "present" });
      failedCleanup.path = "";
      await expect(client.reset(issueId, first)).resolves.toBeDefined();
      expect((await readdir(root)).filter((name) => name.startsWith(".runner-bundle-"))).toEqual(
        [],
      );
    } finally {
      failedCleanup.path = "";
      kill.mockRestore();
      failedCleanup.procUnavailable = false;
      failedCleanup.procFixtureScope = false;
      configureGit.mockRestore();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    }
  },
  7_500,
);

it("preserves the admitted owner's bundle across a rejected stale removal", async () => {
  const { ws, issueId, branch, repo, first: base, second: head } = await makeFixture();
  const root = path.dirname(path.dirname(path.dirname(repo)));
  const origin = path.join(root, "origin");
  const sessionId = "ses_bundle";
  const token = "fixture-admission-token";
  const tracker = coveredBundleTracker();
  const server = createServer(createRunnerHandler({ workspaces: ws, tracker, token }));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing listener.");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const client = new RunnerClient({ baseUrl, token });
  try {
    const source = await client.prepare({ issueId, sessionId, branch, start: head });
    const exported = await client.exportBundle({
      issueId,
      sessionId,
      generation: source.generation,
      branch,
      base,
      head,
    });
    const receiverId = "iss_bundleOwned";
    const receiverRepo = (await client.ensureRepo(receiverId, "sha1")).path;
    git(origin, "push", "--quiet", receiverRepo, `${base}:refs/heads/main`);
    const { generation } = await client.prepare({
      issueId: receiverId,
      sessionId,
      branch,
      start: base,
    });
    const input = { issueId: receiverId, sessionId, generation, branch, base, head };
    const gate = vi.spyOn(tracker, "requireReconciledWorkspace");
    gate.mockRejectedValueOnce(new RunnerError("conflict", "Fixture command start is unresolved."));
    await expect(client.importBundle(input, exported)).rejects.toMatchObject({
      error: { code: "conflict", message: "Fixture command start is unresolved." },
    });
    const admission = vi.spyOn(tracker, "requireWorkspaceAdmission");
    admission.mockImplementationOnce(() => {
      throw new RunnerError("conflict", "Fixture workspace admission is closed.");
    });
    await expect(
      client.exportBundle({
        ...input,
        issueId,
        generation: source.generation,
      }),
    ).rejects.toMatchObject({
      error: { code: "conflict", message: "Fixture workspace admission is closed." },
    });
    await expect(client.status(receiverId)).resolves.toMatchObject({ head: base, clean: true });
    const startUpload = () => {
      let req: ClientRequest | undefined;
      const status = new Promise<number | undefined>((resolve, reject) => {
        req = request(
          `${baseUrl}${IMPORT_BUNDLE}`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${token}`,
              "content-type": "application/octet-stream",
              "content-length": exported.length,
              "cow-issue": receiverId,
              "cow-session": sessionId,
              "cow-generation": generation,
              "cow-base": base,
              "cow-head": head,
              "cow-branch": encodeURIComponent(branch),
            },
          },
          (response) => {
            response.resume();
            resolve(response.statusCode);
          },
        );
        req.on("error", reject);
        req.write(exported.subarray(0, 20));
      });
      void status.catch(() => {});
      if (!req) throw new Error("Missing upload request.");
      return { req, status };
    };
    const upload = startUpload();
    const awaitAdmitted = () =>
      vi.waitFor(async () => {
        expect((await readdir(root)).some((name) => name.startsWith(".runner-bundle-"))).toBe(true);
      });
    try {
      await awaitAdmitted();
      await expect(
        client.terminationStatus({ issueId: receiverId, sessionId, generation }),
      ).resolves.toEqual({ state: "unknown" });
      gate.mockRejectedValueOnce(
        new RunnerError("conflict", "Fixture reconciliation after upload."),
      );
      upload.req.end(exported.subarray(20));
      await expect(upload.status).resolves.toBe(409);
      expect(await client.status(receiverId)).toMatchObject({ head: base, clean: true });
    } finally {
      upload.req.destroy();
    }
    await vi.waitFor(async () => {
      expect((await readdir(root)).filter((name) => name.startsWith(".runner-bundle-"))).toEqual(
        [],
      );
    });
    const current = startUpload();
    try {
      await awaitAdmitted();
      await expect(client.remove(receiverId, randomUUID(), sessionId)).rejects.toMatchObject({
        error: { code: "conflict" },
      });
      current.req.end(exported.subarray(20));
      await expect(current.status).resolves.toBe(200);
      expect(await client.status(receiverId)).toMatchObject({ head, clean: true });
    } finally {
      current.req.destroy();
    }
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }
});

it("budgets expanded bytes for each changed path even when it reuses one blob", async () => {
  const { root } = await temp();
  const origin = path.join(root, "source");
  await mkdir(origin);
  git(origin, "init", "-q");
  git(origin, "config", "user.name", "Fixture");
  git(origin, "config", "user.email", "fixture@example.test");
  await writeFile(path.join(origin, "base"), "original");
  git(origin, "add", ".");
  git(origin, "commit", "-qm", "Base fixture");
  const base = git(origin, "rev-parse", "HEAD");
  for (const name of ["one", "two"]) await writeFile(path.join(origin, name), "x".repeat(4096));
  git(origin, "add", ".");
  git(origin, "commit", "-qm", "Add sample files");
  const head = git(origin, "rev-parse", "HEAD");
  await expect(checkCheckoutBudget(origin, root, "git", base, head, 14_000n)).rejects.toMatchObject(
    { error: { code: "limit" } },
  );
  await expect(
    checkCheckoutBudget(origin, root, "git", base, head, 26_000n),
  ).resolves.toBeUndefined();
});

it("charges each raw upper directory once across shared checkout paths", async () => {
  const { root } = await temp();
  const source = path.join(root, "directory-budget");
  await mkdir(source);
  git(source, "init", "-q");
  git(source, "config", "user.name", "Fixture");
  git(source, "config", "user.email", "fixture@example.test");
  git(source, "commit", "--allow-empty", "-qm", "Empty base");
  const base = git(source, "rev-parse", "HEAD");
  const shared = path.join(source, "shared", "nested");
  await mkdir(shared, { recursive: true });
  await writeFile(path.join(shared, "one.txt"), "a");
  await writeFile(path.join(shared, "two.txt"), "b");
  git(source, "add", ".");
  git(source, "commit", "-qm", "Add two leaves sharing both parents");
  const head = git(source, "rev-parse", "HEAD");
  const exact = 4n * 4096n + 2n;
  await expect(
    checkCheckoutBudget(source, root, "git", base, head, exact - 1n),
  ).rejects.toMatchObject({
    error: { code: "limit" },
  });
  await expect(
    checkCheckoutBudget(source, root, "git", base, head, exact),
  ).resolves.toBeUndefined();
});

it.each([
  ["text eol=lf", true],
  ["text eol=crlf", false],
  ["text", false],
])("only omits conservative CRLF expansion for explicit LF (%s)", async (attributes, fits) => {
  const { root } = await temp();
  const source = path.join(root, "line-ending-budget");
  await mkdir(source);
  git(source, "init", "-q");
  git(source, "config", "user.name", "Fixture");
  git(source, "config", "user.email", "fixture@example.test");
  await writeFile(path.join(source, ".gitattributes"), `*.txt ${attributes}\n`);
  git(source, "add", ".");
  git(source, "commit", "-qm", "Set checkout attributes");
  const base = git(source, "rev-parse", "HEAD");
  await writeFile(path.join(source, "new.txt"), "\n".repeat(4000));
  git(source, "add", ".");
  git(source, "commit", "-qm", "Add newline fixture");
  const head = git(source, "rev-parse", "HEAD");
  const check = checkCheckoutBudget(source, root, "git", base, head, 8192n);
  if (fits) await expect(check).resolves.toBeUndefined();
  else await expect(check).rejects.toMatchObject({ error: { code: "limit" } });
});

it("reserves old converted bytes for removed and shrinking paths", async () => {
  const { root } = await temp();
  const source = path.join(root, "rollback-budget");
  await mkdir(source);
  git(source, "init", "-q");
  git(source, "config", "user.name", "Fixture");
  git(source, "config", "user.email", "fixture@example.test");
  const previousAttrs = "*.txt text eol=crlf\n";
  const nextAttrs = "*.txt text eol=lf  \n";
  expect(previousAttrs.length).toBe(nextAttrs.length);
  await writeFile(path.join(source, ".gitattributes"), previousAttrs);
  await writeFile(path.join(source, "removed.txt"), "\n".repeat(6));
  await writeFile(path.join(source, "shrinks.txt"), "x\nx\n");
  git(source, "add", ".");
  git(source, "commit", "-qm", "Base uses CRLF");
  const base = git(source, "rev-parse", "HEAD");
  await writeFile(path.join(source, ".gitattributes"), nextAttrs);
  await rm(path.join(source, "removed.txt"));
  // The blob grows from four to five bytes, but the native checkout shrinks
  // from eight to five. Rollback still needs the old converted representation.
  await writeFile(path.join(source, "shrinks.txt"), "aa\nb\n");
  git(source, "add", ".");
  git(source, "commit", "-qm", "Remove a file and shrink the converted checkout");
  const head = git(source, "rev-parse", "HEAD");
  const exact = 4n * 4096n + BigInt(nextAttrs.length) + 12n + 8n + 10n;
  await expect(
    checkCheckoutBudget(source, root, "git", base, head, exact - 1n),
  ).rejects.toMatchObject({
    error: { code: "limit" },
  });
  await expect(
    checkCheckoutBudget(source, root, "git", base, head, exact),
  ).resolves.toBeUndefined();
});

it.runIf(process.platform !== "win32")(
  "holds removed-file bytes through destination CAS and rollback checkout",
  async () => {
    const { ws, issueId, branch, repo } = await makeFixture();
    const root = path.resolve(repo, "../../..");
    const source = path.join(root, "origin");
    const gone = path.join(source, "gone.txt");
    const oldBytes = 4096n;
    await writeFile(gone, "x".repeat(Number(oldBytes)));
    git(source, "add", ".");
    git(source, "commit", "-qm", "Add file to remove");
    const base = git(source, "rev-parse", "HEAD");
    git(source, "push", "--quiet", repo, `${base}:refs/heads/main`);
    await rm(gone);
    git(source, "commit", "-qam", "Remove file");
    const head = git(source, "rev-parse", "HEAD");
    git(source, "branch", branch, head);
    const archive = path.join(root, "rollback-capacity.bundle");
    git(source, "bundle", "create", archive, branch, `^${base}`);
    const sessionId = "ses_rollbackCapacity";
    const { generation } = await ws.prepareBranch({ issueId, sessionId, branch, start: base });
    const entered = path.join(root, "rollback-entered");
    const resume = path.join(root, "rollback-resume");
    const barrier = path.join(root, "rollback-barrier.cjs");
    const wrapper = path.join(root, "rollback-git");
    await writeFile(
      barrier,
      `const { existsSync, watch, writeFileSync } = require("node:fs");
const [directory, entered, resume] = process.argv.slice(2);
const release = () => {
  if (existsSync(resume)) watcher.close();
};
const watcher = watch(directory, release);
writeFileSync(entered, "");
release();
`,
    );
    await writeFile(
      wrapper,
      `#!/bin/sh
case " $* " in
  *" update-ref --no-deref refs/heads/${branch} ${head} ${base} "*)
    git "$@" && exit 1
    exit $?
    ;;
  *" read-tree --reset -u ${base} "*)
    '${process.execPath}' '${barrier}' '${root}' '${entered}' '${resume}' || exit $?
    ;;
esac
exec git "$@"
`,
      { mode: 0o700 },
    );
    // Subscribe before starting the import; rollback cannot proceed until this
    // test releases it, regardless of when the subprocess reaches this point.
    let enterWatcher: FSWatcher | undefined;
    const rollbackEntered = new Promise<void>((resolve, reject) => {
      enterWatcher = watch(root, () => {
        if (existsSync(entered)) resolve();
      }).once("error", reject);
    });
    const available = oldBytes + 4096n;
    failedCleanup.disk = 32n * 1024n * 1024n + available;
    const imported = privateBundle(root, async (dir, file) => {
      await writeFile(file, await readFile(archive));
      return workspaceBundle(
        ws,
        { issueId, sessionId, generation, branch, base, head },
        dir,
        file,
        "import",
        wrapper,
      );
    });
    try {
      await Promise.race([
        rollbackEntered,
        imported.then(
          () => {
            throw new Error("The import succeeded without entering rollback.");
          },
          (cause) => {
            throw new Error("The import failed without entering rollback.", { cause });
          },
        ),
      ]);
      expect(await readFile(entered, "utf8")).toBe("");
      expect(git(repo, "rev-parse", `refs/heads/${branch}`)).toBe(base);
      await expect(reserveCheckoutVolume(root, 1n)).rejects.toMatchObject({
        error: { code: "limit" },
      });
      await writeFile(resume, "");
      await expect(imported).rejects.toMatchObject({
        error: { code: "upstream", message: expect.stringContaining("were restored") },
      });
      expect(await readFile(path.join(ws.worktreePath(issueId), "gone.txt"), "utf8")).toHaveLength(
        Number(oldBytes),
      );
      expect(await ws.status(issueId, true)).toMatchObject({ head: base, clean: true });
      (await reserveCheckoutVolume(root, available))();
    } finally {
      enterWatcher?.close();
      await writeFile(resume, "").catch(() => {});
      await imported.catch(() => {});
      failedCleanup.disk = 0n;
    }
  },
);

it("reserves shared checkout capacity across directories on the same volume", async () => {
  const { home, work } = await temp();
  failedCleanup.disk = 32n * 1024n * 1024n + 100n;
  try {
    const [first, second] = await Promise.allSettled([
      reserveCheckoutVolume(home, 65n),
      reserveCheckoutVolume(work, 65n),
    ]);
    const results = [first, second];
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toMatchObject([
      { reason: { error: { code: "limit" } } },
    ]);
    for (const result of results)
      if (result.status === "fulfilled") {
        result.value();
        result.value();
      }
    (await reserveCheckoutVolume(work, 100n))();
  } finally {
    failedCleanup.disk = 0n;
  }
});

it("accounts for CRLF checkout expansion without spending the workspace", async () => {
  const { root } = await temp();
  const repo = path.join(root, "attrs");
  await mkdir(repo);
  git(repo, "init", "-q");
  git(repo, "config", "user.name", "Fixture");
  git(repo, "config", "user.email", "fixture@example.test");
  await writeFile(path.join(repo, ".gitattributes"), "*.txt text eol=crlf\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "Set checkout attributes");
  const base = git(repo, "rev-parse", "HEAD");
  await writeFile(path.join(repo, "sample.txt"), "\n".repeat(4000));
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "Add sample text");
  const head = git(repo, "rev-parse", "HEAD");
  await expect(checkCheckoutBudget(repo, root, "git", base, head, 10_000n)).rejects.toMatchObject({
    error: { code: "limit" },
  });
  await expect(
    checkCheckoutBudget(repo, root, "git", base, head, 13_000n),
  ).resolves.toBeUndefined();
});

it("prices only the paths with effective checkout attributes, not comment text", async () => {
  const { root } = await temp();
  const repo = path.join(root, "attrs");
  await mkdir(repo);
  git(repo, "init", "-q");
  git(repo, "config", "user.name", "Fixture");
  git(repo, "config", "user.email", "fixture@example.test");
  await writeFile(path.join(repo, ".gitattributes"), "# identity is only a comment\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "Initial attributes");
  const base = git(repo, "rev-parse", "HEAD");
  await writeFile(path.join(repo, "unrelated.bin"), Buffer.alloc(1024 * 1024));
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "Add binary file");
  const binary = git(repo, "rev-parse", "HEAD");
  await expect(
    checkCheckoutBudget(repo, root, "git", base, binary, 1_052_672n),
  ).resolves.toBeUndefined();
  await writeFile(path.join(repo, ".gitattributes"), "expanded.txt ident\n");
  await writeFile(path.join(repo, "expanded.txt"), "$Id$".repeat(1000));
  await writeFile(path.join(repo, "literal.txt"), "$Id$".repeat(1000));
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "Apply ident to one path");
  const one = git(repo, "rev-parse", "HEAD");
  await expect(checkCheckoutBudget(repo, root, "git", binary, one, 90_000n)).rejects.toMatchObject({
    error: { code: "limit" },
  });
  // Include the rollback copy of the shrinking .gitattributes file.
  await expect(
    checkCheckoutBudget(repo, root, "git", binary, one, 101_000n),
  ).resolves.toBeUndefined();
  await writeFile(path.join(repo, ".gitattributes"), "literal.txt filter=unsupported\n");
  await writeFile(path.join(repo, "literal.txt"), "new literal\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "Set unsupported conversion on one path");
  const unsupported = git(repo, "rev-parse", "HEAD");
  await expect(checkCheckoutBudget(repo, root, "git", one, unsupported)).rejects.toMatchObject({
    error: { code: "conflict", message: expect.stringContaining("unsupported path conversion") },
  });
});

it.runIf(process.platform !== "win32")(
  "returns the completed seed generation even when previous checkpoint listing fails",
  async () => {
    const { ws, repo, branch, second } = await makeFixture();
    const root = path.resolve(repo, "../../..");
    const origin = path.join(root, "origin");
    const wrapper = path.join(root, "git-fixture-checkpoint-list");
    await writeFile(
      wrapper,
      `#!/bin/sh
case " $* " in
  *" for-each-ref --format=%(objectname) %(refname) refs/cow/checkpoint/ "*) exit 2 ;;
esac
exec git "$@"
`,
      { mode: 0o700 },
    );
    git(origin, "update-ref", "refs/cow/seed", second);
    const seed = path.join(root, "completed-receipt-fixture.bundle");
    git(origin, "bundle", "create", seed, "refs/cow/seed");
    const issueId = "iss_CompletedReceipt";
    const sessionId = "ses_CompletedReceipt";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = await privateBundle(root, async (dir, file) => {
        await writeFile(file, await readFile(seed));
        return prepareWorkspaceBundle(
          ws,
          { issueId, sessionId, branch, head: second },
          dir,
          file,
          wrapper,
        );
      });
      expect(result).toMatchObject({ head: second, created: true, generation: expect.any(String) });
      await expect(ws.statusWithGeneration(issueId)).resolves.toMatchObject({
        head: second,
        sessionId,
        generation: result.generation,
        prepareComplete: true,
      });
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        "The runner could not retire previous checkout checkpoint refs.",
      );
    } finally {
      warn.mockRestore();
    }
  },
);

it("reserves checkout capacity after writing the destination pack for a new seed and an update", async () => {
  const { ws, repo: fixtureRepo, branch, first, second } = await makeFixture();
  const root = path.resolve(fixtureRepo, "../../..");
  const source = path.join(root, "origin");
  const issueId = "iss_updatePackBudget";
  const repo = await ws.ensureRepo(issueId, "sha1");
  git(source, "push", "--quiet", repo, `${first}:refs/heads/main`);
  git(source, "branch", branch, second);
  const seed = path.join(root, "seed.bundle");
  git(source, "update-ref", "refs/cow/seed", second);
  git(source, "bundle", "create", seed, "refs/cow/seed");
  const sessionId = "ses_packBudget";
  const seededIssue = "iss_seedPackBudget";
  const generation = (await ws.prepareBranch({ issueId, sessionId, branch, start: first }))
    .generation;
  failedCleanup.disk = 32n * 1024n * 1024n + 1n;
  try {
    await expect(
      privateBundle(root, async (dir, file) => {
        await writeFile(file, await readFile(seed));
        return prepareWorkspaceBundle(
          ws,
          { issueId: seededIssue, sessionId, branch, head: second },
          dir,
          file,
          "git",
        );
      }),
    ).rejects.toMatchObject({ error: { code: "limit" } });
    expect(git(ws.repoPath(seededIssue), "cat-file", "-t", second)).toBe("commit");
    expect(await ws.statusWithGeneration(seededIssue)).toMatchObject({
      worktreeMissing: true,
      sessionId,
      prepareComplete: false,
    });

    expect(() => git(repo, "cat-file", "-t", second)).toThrow();
    git(source, "bundle", "create", seed, branch, `^${first}`);
    await expect(
      privateBundle(root, async (dir, file) => {
        await writeFile(file, await readFile(seed));
        return workspaceBundle(
          ws,
          { issueId, sessionId, generation, branch, base: first, head: second },
          dir,
          file,
          "import",
          "git",
        );
      }),
    ).rejects.toMatchObject({ error: { code: "limit" } });
    expect(git(repo, "cat-file", "-t", second)).toBe("commit");
    expect(await ws.status(issueId, true)).toMatchObject({ head: first, clean: true });
  } finally {
    failedCleanup.disk = 0n;
  }
});

it("reserves checkpoint pack writes on the shared volume before destination bytes", async () => {
  const { ws, repo, branch, first, second } = await makeFixture();
  const root = path.resolve(repo, "../../..");
  const source = path.join(root, "origin");
  const issueId = "iss_checkpointReserve";
  const dest = await ws.ensureRepo(issueId, "sha1");
  git(source, "push", "--quiet", dest, `${first}:refs/heads/main`);
  const sessionId = "ses_checkpointReserve";
  const { generation } = await ws.prepareBranch({ issueId, sessionId, branch, start: first });
  const reference = checkpointAlias(sessionId, 0);
  git(source, "update-ref", reference, second);
  const archive = path.join(root, "reservation-fixture.bundle");
  git(source, "bundle", "create", archive, reference);
  const bytes = await readFile(archive);
  const beginUnpack = vi.fn(async () => undefined);
  const importIt = () =>
    privateBundle(root, async (dir, file) => {
      await writeFile(file, bytes);
      return importWorkspaceCheckpoint(
        ws,
        { issueId, sessionId, generation, head: second, reference, slot: 0 },
        dir,
        file,
        "git",
        { beginUnpack },
      );
    });
  const available = 2n * 1024n * 1024n;
  failedCleanup.disk = 32n * 1024n * 1024n + available;
  let release: (() => void) | undefined;
  try {
    release = await reserveCheckoutVolume(root, available);
    await expect(importIt()).rejects.toMatchObject({ error: { code: "limit" } });
    expect(beginUnpack).toHaveBeenCalledOnce(); // Quarantine only, not destination.
    expect(() => git(dest, "cat-file", "-t", second)).toThrow();
    expect(() => git(dest, "rev-parse", "--verify", reference)).toThrow();
    release();
    await expect(importIt()).resolves.toBeUndefined();
    expect(beginUnpack).toHaveBeenCalledTimes(3); // Retry unpacked both verified locations.
    expect(git(dest, "rev-parse", reference)).toBe(second);
    expect(await ws.status(issueId, true)).toMatchObject({ head: first, clean: true });
    (await reserveCheckoutVolume(root, available))(); // Released once CAS settled.
  } finally {
    release?.();
    failedCleanup.disk = 0n;
  }
});

it("requires the current generation and exact bounded session slot before a checkpoint alias import", async () => {
  const { ws, repo, issueId, branch, first, second } = await makeFixture();
  const { root } = await temp();
  const sessionId = "ses_checkpoint";
  const { generation } = await ws.prepareBranch({ issueId, sessionId, branch, start: first });
  const alias = checkpointAlias(sessionId, 0);
  const other = checkpointAlias(sessionId, 1);
  const original = "refs/cow/unpushed/ses_original";
  git(repo, "update-ref", original, second);
  git(repo, "update-ref", alias, second);
  const file = path.join(root, "fixture.bundle");
  git(repo, "bundle", "create", file, alias);
  git(repo, "update-ref", "-d", alias);
  const input = { issueId, sessionId, generation, head: second, reference: alias, slot: 0 };
  for (const wrong of [
    { ...input, reference: original },
    { ...input, reference: other },
    { ...input, reference: checkpointAlias("ses_foreign", 0) },
    { ...input, slot: 32 },
  ]) {
    await expect(importWorkspaceCheckpoint(ws, wrong, root, file, "git")).rejects.toMatchObject({
      error: { code: "invalid_input" },
    });
  }
  await expect(
    importWorkspaceCheckpoint(ws, { ...input, head: first }, root, file, "git"),
  ).rejects.toMatchObject({
    error: { code: "conflict" },
  });
  const operations: string[] = [];
  const beginUnpack = async () => {
    operations.push("begin");
    return "intent";
  };
  const settleUnpack = async (intent: string | undefined) => {
    expect(intent).toBe("intent");
    operations.push("settle");
  };
  await expect(
    importWorkspaceCheckpoint(ws, input, root, file, "git", {
      beginUnpack,
      settleUnpack,
    }),
  ).resolves.toBeUndefined();
  expect(operations).toEqual(["begin", "settle", "begin", "settle"]);
  expect(git(repo, "rev-parse", alias)).toBe(second);
  expect(git(repo, "rev-parse", original)).toBe(second);
  expect(await ws.remove(issueId, generation, sessionId)).toBe("checked");
});

it("inspects only an exact scoped checkpoint and applies it only on explicit clean fast-forward", async () => {
  const { ws, repo, issueId, branch, first, second } = await makeFixture();
  const sessionId = "ses_applyCheckpoint";
  const { generation } = await ws.prepareBranch({ issueId, sessionId, branch, start: first });
  const reference = checkpointAlias(sessionId, 0);
  git(repo, "update-ref", reference, second);
  const input = {
    issueId,
    sessionId,
    generation,
    branch,
    base: first,
    head: second,
    reference,
    slot: 0,
  };
  const tracker = new ProcessTracker();
  vi.spyOn(tracker, "canConfirmRuntimeAbsence").mockReturnValue(true);
  vi.spyOn(tracker, "requireIdleWorkspaceForCancellation").mockResolvedValue(undefined);
  const token = "fixture-checkpoint-full-token";
  const readToken = "fixture-checkpoint-read-token";
  const server = createServer(createRunnerHandler({ workspaces: ws, tracker, token, readToken }));
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing fixture listener");
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const client = new RunnerClient({ baseUrl, token });
    const rawRead = await fetch(`${baseUrl}/v1/workspaces/checkpoint-apply`, {
      method: "POST",
      headers: { authorization: `Bearer ${readToken}`, "content-type": "application/json" },
      body: JSON.stringify(input),
    });
    expect(rawRead.status).toBe(403);
    await expect(client.inspectWorkspaceCheckpoint(input)).resolves.toMatchObject({
      base: first,
      head: second,
      summary: expect.any(String),
    });
    const work = ws.worktreePath(issueId);
    expect(git(work, "rev-parse", "HEAD")).toBe(first);
    for (const wrong of [
      { ...input, reference: checkpointAlias("ses_foreign", 0) },
      { ...input, generation: randomUUID() },
      { ...input, head: "b".repeat(second.length) },
      { ...input, reference: checkpointAlias(sessionId, 1) },
    ]) {
      await expect(client.applyWorkspaceCheckpoint(wrong)).rejects.toBeInstanceOf(RunnerError);
      expect(git(work, "rev-parse", "HEAD")).toBe(first);
    }
    const tree = git(repo, "rev-parse", `${second}^{tree}`);
    const divergent = git(
      repo,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit-tree",
      tree,
      "-m",
      "Unrelated fixture",
    );
    const other = checkpointAlias(sessionId, 1);
    git(repo, "update-ref", other, divergent);
    await expect(
      client.applyWorkspaceCheckpoint({
        ...input,
        slot: 1,
        reference: other,
        head: divergent,
      }),
    ).rejects.toMatchObject({ error: { code: "conflict" } });
    expect(git(work, "rev-parse", "HEAD")).toBe(first);
    const equalRef = checkpointAlias(sessionId, 2);
    git(repo, "update-ref", equalRef, first);
    const equalCheckpoint = { ...input, head: first, reference: equalRef, slot: 2 };
    await expect(client.inspectWorkspaceCheckpoint(equalCheckpoint)).resolves.toEqual({
      base: first,
      head: first,
      summary: "",
    });
    await expect(client.applyWorkspaceCheckpoint(equalCheckpoint)).resolves.toEqual({
      head: first,
    });
    const sameBundle = { issueId, sessionId, generation, branch, base: first, head: first };
    await expect(client.exportBundle(sameBundle)).rejects.toMatchObject({
      error: { code: "invalid_input" },
    });
    await expect(client.importBundle(sameBundle, Buffer.from("fixture"))).rejects.toMatchObject({
      error: { code: "invalid_input" },
    });
    const untracked = path.join(work, "untracked-fixture.txt");
    await writeFile(untracked, "dirty fixture");
    await expect(client.inspectWorkspaceCheckpoint(equalCheckpoint)).rejects.toMatchObject({
      error: { code: "conflict" },
    });
    await expect(client.applyWorkspaceCheckpoint(equalCheckpoint)).rejects.toMatchObject({
      error: { code: "conflict" },
    });
    await expect(client.applyWorkspaceCheckpoint(input)).rejects.toMatchObject({
      error: { code: "conflict" },
    });
    expect(await readFile(untracked, "utf8")).toBe("dirty fixture");
    await rm(untracked);
    await expect(client.applyWorkspaceCheckpoint(input)).resolves.toEqual({ head: second });
    await expect(client.applyWorkspaceCheckpoint(input)).resolves.toEqual({ head: second });
    await expect(ws.status(issueId, true)).resolves.toMatchObject({ head: second, clean: true });
    await expect(client.inspectWorkspaceCheckpoint(equalCheckpoint)).rejects.toMatchObject({
      error: { code: "conflict" },
    });
    expect(git(repo, "rev-parse", reference)).toBe(second);
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }
});

it("reports and removes ignored outputs only in scoped discard", async () => {
  const { ws, issueId, branch, first } = await makeFixture();
  await ws.prepareBranch({ issueId, sessionId: "ses_scope", branch, start: first });
  const worktree = ws.worktreePath(issueId);
  await mkdir(path.join(worktree, "ignored"));
  await writeFile(path.join(worktree, "ignored", "generated"), "fixture");
  const nested = path.join(worktree, "ignored", "nested");
  await mkdir(nested);
  git(nested, "init", "-q");
  await writeFile(path.join(nested, "ordinary.txt"), "nested fixture");
  expect((await ws.status(issueId)).clean).toBe(true);
  expect((await ws.statusWithGeneration(issueId, true)).clean).toBe(false);
  expect(await ws.discardChanges(issueId)).toEqual([]);
  expect(await ws.discardChanges(issueId, true)).toContain("ignored/generated");
  expect((await ws.statusWithGeneration(issueId, true)).clean).toBe(true);
  await expect(readdir(nested)).rejects.toMatchObject({ code: "ENOENT" });
});

it("discards a scoped worktree with an unmerged index and rechecks the clean result", async () => {
  const { ws, issueId, branch, first, second } = await makeFixture();
  await ws.prepareBranch({ issueId, sessionId: "ses_unmerged", branch, start: first });
  const worktree = ws.worktreePath(issueId);
  const file = git(worktree, "diff", "--name-only", first, second).split("\n")[0];
  if (!file) throw new Error("Expected a changed fixture file");
  // Use ordinary conflicting index stages; no host operation or remote data.
  const oldBlob = git(worktree, "rev-parse", `${first}:${file}`);
  const newBlob = git(worktree, "rev-parse", `${second}:${file}`);
  git(worktree, "update-index", "--force-remove", "--", file);
  const { execFileSync } = await import("node:child_process");
  execFileSync("git", ["update-index", "--index-info"], {
    cwd: worktree,
    input: `100644 ${oldBlob} 2\t${file}\n100644 ${newBlob} 3\t${file}\n`,
  });
  expect((await ws.status(issueId)).changed).toContainEqual({ path: file, kind: "conflicted" });
  expect(await ws.discardChanges(issueId, true)).toContain(file);
  expect(await ws.status(issueId, true)).toMatchObject({ head: first, clean: true });
});

it("does not classify an absent worktree as absence of a previously completed preparation", async () => {
  const { ws, issueId, branch, first } = await makeFixture();
  const sessionId = "ses_scoped";
  const prepared = await ws.prepareBranch({ issueId, sessionId, branch, start: first });
  await rm(ws.worktreePath(issueId), { recursive: true, force: true });
  await expect(ws.statusWithGeneration(issueId)).resolves.toEqual({
    worktreeMissing: true,
    incomplete: true,
    prepareComplete: true,
    sessionId,
    generation: prepared.generation,
  });
  const scope = { issueId, sessionId, generation: prepared.generation };
  expect(await ws.preparationState(scope)).toBe("present");
  expect(await ws.preparationState({ issueId, sessionId })).toBe("present");
  expect(await ws.remove(issueId, prepared.generation, sessionId)).toBe("checked");
  expect(await ws.preparationState(scope)).toBe("absent");
});

it("classifies Git's precise invalid v3 filter diagnostic as invalid input", async () => {
  const { ws, issueId, branch, repo, first, second } = await makeFixture();
  const sessionId = "ses_fixture";
  const { generation } = await ws.prepareBranch({ issueId, sessionId, branch, start: first });
  const root = path.resolve(repo, "../../..");
  await expect(
    privateBundle(root, async (dir, file) => {
      await writeFile(
        file,
        `# v3 git bundle\n@object-format=sha1\n@filter=fixture-invalid\n${second} refs/heads/${branch}\n\n`,
      );
      return workspaceBundle(
        ws,
        { issueId, sessionId, generation, branch, base: first, head: second },
        dir,
        file,
        "import",
      );
    }),
  ).rejects.toMatchObject({
    error: { code: "invalid_input", message: "The Git bundle is invalid." },
  });
  expect(await ws.status(issueId, true)).toMatchObject({ head: first, clean: true });
});

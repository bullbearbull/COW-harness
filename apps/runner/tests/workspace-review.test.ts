import { once } from "node:events";
import { lstat, mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { RunnerClient } from "../src/client.js";
import { ProcessTracker } from "../src/processes.js";
import { createRunnerHandler } from "../src/server.js";
import { Workspaces } from "../src/workspaces.js";
import { temp } from "./fixture.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, open: vi.fn(fs.open) };
});
const realOpen = vi.mocked(open).getMockImplementation() ?? open;
const issueId = "iss_ReviewWorkspace";
const sessionId = "ses_ReviewWorkspace";

afterEach(() => vi.mocked(open).mockReset());

async function withRunner(
  root: string,
  callback: (ws: Workspaces, client: RunnerClient) => Promise<void>,
) {
  const ws = new Workspaces({ root });
  const token = "fixture-runner-token-which-is-not-real";
  const server = createServer(
    createRunnerHandler({ workspaces: ws, tracker: new ProcessTracker(), token }),
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("Expected TCP listener.");
    await callback(ws, new RunnerClient({ token, baseUrl: `http://127.0.0.1:${address.port}` }));
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error !== undefined) reject(error);
        else resolve();
      });
    });
  }
}

it("refuses repos/ensure after a pending issue directory disappeared until exact recovery", async () => {
  const { root } = await temp();
  await withRunner(root, async (ws, client) => {
    const generation = await ws.beginBundlePreparation(issueId, sessionId);
    const directory = path.dirname(ws.repoPath(issueId));
    // Retain the old inode so the external replacement cannot reuse it.
    const removed = path.join(root, "old-issue");
    await rename(directory, removed);
    await expect(client.ensureRepo(issueId, "sha1")).rejects.toMatchObject({
      error: { code: "conflict" },
    });
    await expect(lstat(directory)).rejects.toMatchObject({ code: "ENOENT" });

    await mkdir(directory);
    const unrelated = path.join(directory, "replacement.txt");
    await writeFile(unrelated, "not the preparation's directory");
    await expect(client.ensureRepo(issueId, "sha1")).rejects.toMatchObject({
      error: { code: "conflict" },
    });
    await expect(ws.recoverRemovedPreparation({ issueId, sessionId, generation })).resolves.toBe(
      false,
    );
    await expect(readFile(unrelated, "utf8")).resolves.toBe("not the preparation's directory");
    await expect(lstat(ws.repoPath(issueId))).rejects.toMatchObject({ code: "ENOENT" });

    await rm(directory, { recursive: true });
    await expect(
      ws.recoverRemovedPreparation({ issueId, sessionId: "ses_OtherWorkspace", generation }),
    ).rejects.toMatchObject({
      error: { code: "conflict" },
    });
    await expect(ws.recoverRemovedPreparation({ issueId, sessionId, generation })).resolves.toBe(
      true,
    );
    await expect(client.ensureRepo(issueId, "sha1")).resolves.toMatchObject({
      path: ws.repoPath(issueId),
    });
  });
});

it("syncs the new generation directory's parent before either seal acknowledgement", async () => {
  const { root } = await temp();
  const ws = new Workspaces({ root });
  const stateDir = path.join(root, ".runner-generations");
  const synced: unknown[] = [];
  let release = () => {};
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.mocked(open).mockImplementation(async (...args) => {
    const fd = await realOpen(...args);
    if (args[0] === root || args[0] === stateDir) {
      const sync = fd.sync.bind(fd);
      vi.spyOn(fd, "sync").mockImplementation(async () => {
        synced.push(args[0]);
        if (args[0] === root) await blocked;
        await sync();
      });
    }
    return fd;
  });
  let firstAcknowledged = false;
  let retryAcknowledged = false;
  const first = ws.sealPreparation(issueId, sessionId).then(() => {
    firstAcknowledged = true;
  });
  let retry: Promise<void> | undefined;
  try {
    await vi.waitFor(() => expect(synced).toEqual([stateDir, root]));
    // The seal file is visible but the parent sync is still blocked; its
    // existence alone must not let an idempotent repeat acknowledge it.
    await expect(ws.isUnstartedPreparationSealed(issueId, sessionId)).resolves.toBe(true);
    retry = ws.sealPreparation(issueId, sessionId).then(() => {
      retryAcknowledged = true;
    });
    await vi.waitFor(() => expect(synced).toEqual([stateDir, root, stateDir, root]));
    expect(firstAcknowledged).toBe(false);
    expect(retryAcknowledged).toBe(false);
  } finally {
    release();
    await Promise.all([first, retry]);
  }
});

it("retries the parent sync if a visible seal was not acknowledged after an fsync failure", async () => {
  const { root } = await temp();
  const ws = new Workspaces({ root });
  let attempts = 0;
  vi.mocked(open).mockImplementation(async (...args) => {
    const fd = await realOpen(...args);
    if (args[0] === root) {
      const sync = fd.sync.bind(fd);
      vi.spyOn(fd, "sync").mockImplementation(async () => {
        if (++attempts === 1) throw new Error("Synthetic runner root fsync failure.");
        await sync();
      });
    }
    return fd;
  });
  await expect(ws.sealPreparation(issueId, sessionId)).rejects.toMatchObject({
    error: { code: "upstream" },
  });
  await expect(ws.isUnstartedPreparationSealed(issueId, sessionId)).resolves.toBe(true);
  await expect(ws.sealPreparation(issueId, sessionId)).resolves.toBeUndefined();
  expect(attempts).toBe(2);
});

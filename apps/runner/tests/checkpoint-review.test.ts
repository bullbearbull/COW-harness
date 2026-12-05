import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import {
  checkpointAlias,
  importWorkspaceCheckpoint,
  privateBundle,
  reserveCheckoutVolume,
  useWorkspaceCheckpoint,
} from "../src/bundles.js";
import { ProcessTracker } from "../src/processes.js";
import { git, makeFixture } from "./fixture.js";

const volume = vi.hoisted(() => ({ free: 0n }));
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return {
    ...actual,
    statfs: ((...args: Parameters<typeof actual.statfs>) =>
      volume.free === 0n
        ? actual.statfs(...args)
        : Promise.resolve({ bavail: volume.free, bsize: 1n })) as typeof actual.statfs,
  };
});

it.runIf(process.platform === "linux")(
  "holds checkpoint disk bytes on the shared volume until the destination group is absent",
  async () => {
    const { ws, issueId, repo, branch, first, second } = await makeFixture();
    const root = path.resolve(repo, "../../..");
    const origin = path.join(root, "origin");
    const otherRepo = await ws.ensureRepo("iss_otherCheckout", "sha1");
    const sessionId = "ses_checkpointFence";
    const { generation } = await ws.prepareBranch({ issueId, sessionId, branch, start: first });
    const reference = checkpointAlias(sessionId, 0);
    git(origin, "update-ref", reference, second);
    const archive = path.join(root, "checkpoint-fence.bundle");
    git(origin, "bundle", "create", archive, reference);
    const bytes = await readFile(archive);
    const wrapper = path.join(root, "git-checkpoint-destination-fixture");
    await writeFile(
      wrapper,
      `#!/bin/sh
case " $* " in
  *" bundle unbundle "*)
    if [ "$PWD" = "${repo}" ]; then
      touch objects/pack/tmp_pack_fed123
      kill -TERM $$
    fi
    ;;
esac
exec git "$@"
`,
      { mode: 0o700 },
    );
    const work = ws.worktreePath(issueId);
    const tracker = new ProcessTracker();
    let inDestination = false;
    let destinationPid: number | undefined;
    let groupPresent = true;
    let privateDir: string | undefined;
    const realKill = process.kill.bind(process);
    const kill = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (pid < 0 && signal === 0 && inDestination) {
        destinationPid ??= -pid;
        if (pid === -destinationPid) {
          if (groupPresent) return true;
          throw Object.assign(new Error("Fixture group absent"), { code: "ESRCH" });
        }
      }
      return realKill(pid, signal);
    });
    const available = 2n * 1024n * 1024n;
    volume.free = 32n * 1024n * 1024n + available;
    try {
      (await reserveCheckoutVolume(otherRepo, available))();
      await expect(
        privateBundle(root, async (dir, file) => {
          privateDir = dir;
          await writeFile(file, bytes);
          let unpack = 0;
          return importWorkspaceCheckpoint(
            ws,
            { issueId, sessionId, generation, head: second, reference, slot: 0 },
            dir,
            file,
            wrapper,
            {
              stopTimeoutMs: 80,
              beginUnpack: async () => {
                inDestination = ++unpack === 2;
                return undefined;
              },
              fenceUnverifiedGroup: (pid, intent, cleanup) =>
                tracker.fenceUnverifiedBundleGroup(work, sessionId, pid, intent, cleanup),
            },
          );
        }),
      ).rejects.toMatchObject({
        error: { code: "upstream", message: expect.stringContaining("unknown") },
      });
      expect(destinationPid).toBeDefined();
      expect(git(repo, "for-each-ref", "--format=%(objectname)", reference)).toBe("");
      const unfinished = path.join(repo, "objects/pack/tmp_pack_fed123");
      await expect(readFile(unfinished)).resolves.toEqual(Buffer.alloc(0));
      await expect(reserveCheckoutVolume(otherRepo, available)).rejects.toMatchObject({
        error: { code: "limit" },
      });
      (await reserveCheckoutVolume(otherRepo, available - 256n * 1024n))();
      await expect(tracker.requireReconciledWorkspace(work)).rejects.toMatchObject({
        error: { code: "absence_unverified" },
      });
      await expect(reserveCheckoutVolume(otherRepo, available)).rejects.toMatchObject({
        error: { code: "limit" },
      });
      groupPresent = false;
      await tracker.requireReconciledWorkspace(work);
      await expect(readFile(unfinished)).rejects.toMatchObject({ code: "ENOENT" });
      if (privateDir === undefined) throw new Error("Missing bundle fixture directory.");
      await expect(readFile(path.join(privateDir, "transfer.bundle"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      (await reserveCheckoutVolume(otherRepo, available))();
    } finally {
      groupPresent = false;
      await tracker.requireReconciledWorkspace(work).catch(() => undefined);
      volume.free = 0n;
      kill.mockRestore();
    }
  },
);

it("inspects a different verified checkpoint after apply changes the checkout head", async () => {
  const { ws, issueId, repo, branch, first, second } = await makeFixture();
  const root = path.resolve(repo, "../../..");
  const sessionId = "ses_checkpointInspect";
  const { generation } = await ws.prepareBranch({ issueId, sessionId, branch, start: first });
  const scope = { issueId, sessionId, generation, branch, base: first };
  const firstReference = checkpointAlias(sessionId, 0);
  const nextReference = checkpointAlias(sessionId, 1);
  git(repo, "update-ref", firstReference, second);
  const tree = git(repo, "rev-parse", `${second}^{tree}`);
  const sibling = git(
    repo,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit-tree",
    tree,
    "-p",
    first,
    "-m",
    "Sibling checkpoint",
  );
  git(repo, "update-ref", nextReference, sibling);
  await expect(
    useWorkspaceCheckpoint(
      ws,
      { ...scope, head: second, reference: firstReference, slot: 0 },
      root,
      "git",
      "apply",
    ),
  ).resolves.toEqual({ head: second });
  const next = { ...scope, head: sibling, reference: nextReference, slot: 1 };
  await expect(useWorkspaceCheckpoint(ws, next, root, "git", "inspect")).resolves.toMatchObject({
    base: first,
    head: sibling,
    summary: expect.stringContaining("tracked.txt"),
  });
  await expect(useWorkspaceCheckpoint(ws, next, root, "git", "apply")).rejects.toMatchObject({
    error: { code: "conflict" },
  });
  await expect(ws.status(issueId, true)).resolves.toMatchObject({ head: second, clean: true });
});

import { describe, expect, it, vi } from "vitest";
import { RunnerError } from "../src/errors.js";
import { requireCompatibilityCleanup } from "../src/server.js";

const issue = "iss_fixture";
const path = "/synthetic/worktree";
const session = "ses_Fixture";
const generation = "fixture-generation";

function proofs(owner: { sessionId: string; generation: string } | null) {
  const workspaces = { compatibilityCleanupOwner: vi.fn(async () => owner) };
  const tracker = {
    requirePreparationTermination: vi.fn(async () => {}),
    requireStoppedWorkspaceGroups: vi.fn(async () => {}),
  };
  return {
    workspaces,
    tracker,
    check: () => requireCompatibilityCleanup(workspaces, tracker, issue, path),
  };
}

describe("compatibility cleanup scope authorization", () => {
  it("requires exact owner termination evidence before allowing cleanup", async () => {
    const f = proofs({ sessionId: session, generation });
    await expect(f.check()).resolves.toBeUndefined();
    expect(f.workspaces.compatibilityCleanupOwner).toHaveBeenCalledExactlyOnceWith(issue);
    expect(f.tracker.requirePreparationTermination).toHaveBeenCalledExactlyOnceWith(
      session,
      path,
      generation,
    );
    expect(f.tracker.requireStoppedWorkspaceGroups).toHaveBeenCalledExactlyOnceWith(path);
  });

  it.each(["conflict", "absence_unverified"] as const)(
    "denies an owned workspace without a verified termination receipt (%s)",
    async (code) => {
      const f = proofs({ sessionId: session, generation });
      f.tracker.requirePreparationTermination.mockRejectedValueOnce(
        new RunnerError(code, "The fixture termination could not be confirmed."),
      );
      await expect(f.check()).rejects.toMatchObject({ error: { code } });
      expect(f.tracker.requirePreparationTermination).toHaveBeenCalledExactlyOnceWith(
        session,
        path,
        generation,
      );
      expect(f.tracker.requireStoppedWorkspaceGroups).not.toHaveBeenCalled();
    },
  );

  it("uses a stopped-workspace proof only for a verified ownerless legacy workspace", async () => {
    const f = proofs(null);
    f.tracker.requireStoppedWorkspaceGroups.mockRejectedValueOnce(
      new RunnerError("conflict", "The fixture groups are not confirmed stopped."),
    );
    await expect(f.check()).rejects.toMatchObject({ error: { code: "conflict" } });
    await expect(f.check()).resolves.toBeUndefined();
    expect(f.tracker.requirePreparationTermination).not.toHaveBeenCalled();
    expect(f.tracker.requireStoppedWorkspaceGroups).toHaveBeenCalledTimes(2);
    expect(f.tracker.requireStoppedWorkspaceGroups).toHaveBeenLastCalledWith(path);
  });

  it("never falls back to legacy when lookup cannot verify the generation", async () => {
    const f = proofs(null);
    f.workspaces.compatibilityCleanupOwner.mockRejectedValueOnce(
      new RunnerError("conflict", "The fixture generation could not be verified."),
    );
    await expect(f.check()).rejects.toMatchObject({ error: { code: "conflict" } });
    expect(f.tracker.requirePreparationTermination).not.toHaveBeenCalled();
    expect(f.tracker.requireStoppedWorkspaceGroups).not.toHaveBeenCalled();
  });
});

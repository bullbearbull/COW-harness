import { expect, it } from "vitest";
import { openThread, scriptedModel, setup } from "./helpers.js";

it("records mutable issue IDs as references and preserves distinct sanitized turn snapshots", async () => {
  const { model } = scriptedModel([{ text: "Opened" }, { text: "First" }, { text: "Second" }]);
  const s = setup({
    models: { coordinator: { model: scriptedModel([]).model }, orchestrator: { model } },
  });
  try {
    const { thread } = await openThread(s);
    const meta = {
      actor: { kind: "human" as const, id: s.ownerId },
      trust: "principal" as const,
      threadId: thread.id,
    };
    const original = "Historical fixture title";
    const updated = "Current fixture title";
    const fakeSecret = `ghp_${"x".repeat(36)}`;
    const issue = s.engine.board.createIssue(
      { projectId: s.projectId, threadId: thread.id, title: `${original} ${fakeSecret}` },
      meta,
    );
    await s.engine.idle();
    const before = s.engine.postThreadMessage(thread.id, s.ownerId, "Read the board once.");
    await s.engine.idle();
    s.engine.board.updateIssue(issue.id, { title: updated }, meta);
    await s.engine.idle();
    const after = s.engine.postThreadMessage(thread.id, s.ownerId, "Read the board again.");
    await s.engine.idle();

    const turns = s.engine.log.list({ types: ["model.turn"], threadId: thread.id });
    const snapshotFor = (trigger: string) => {
      const turn = turns.find(({ line }) => line.causedBy === trigger)?.line;
      expect(turn?.payload).toMatchObject({ refs: { trigger, issues: [issue.id] } });
      expect(JSON.stringify(turn?.payload)).not.toMatch(
        /Historical fixture title|Current fixture title/,
      );
      const sha = turn?.payload.inputSha;
      if (typeof sha !== "string") throw new Error("Expected fixture snapshot");
      return JSON.stringify(s.engine.log.getModelTurnInput(sha));
    };
    expect(s.engine.board.getIssue(issue.id)?.title).toBe(updated);
    expect(snapshotFor(before.id)).toContain(`${original} <SECRET>`);
    expect(snapshotFor(before.id)).not.toContain(fakeSecret);
    expect(snapshotFor(before.id)).not.toContain(updated);
    expect(snapshotFor(after.id)).toContain(updated);
    expect(snapshotFor(after.id)).not.toContain(original);
  } finally {
    await s.engine.close();
  }
});

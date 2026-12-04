import { expect, it } from "vitest";
import { ProcessTracker, runCommand } from "../src/index.js";
import { temp } from "./fixture.js";

async function context() {
  const { work, home } = await temp();
  return { worktree: work, home, sessionId: "ses_commands", tracker: new ProcessTracker() };
}

it("runs exactly allowlisted argv and captures exit information", async () => {
  const ctx = await context();
  expect(
    await runCommand(
      ctx,
      { allow: [{ program: "node", argsPrefix: ["-e"] }] },
      {
        argv: ["node", "-e", "console.log('output'); console.error('errors'); process.exit(4)"],
      },
    ),
  ).toMatchObject({
    exitCode: 4,
    signal: null,
    stdout: "output\n",
    stderr: "errors\n",
    timedOut: false,
  });
  for (const argv of [["unknown"], ["node", "--version"], ["./node"]]) {
    await expect(
      runCommand(ctx, { allow: [{ program: "node", argsPrefix: ["-e"] }] }, { argv }),
    ).rejects.toMatchObject({ error: { code: "forbidden" } });
  }
  await expect(
    runCommand(ctx, { allow: [{ program: "git" }] }, { argv: ["git", "--version"] }),
  ).rejects.toMatchObject({ error: { code: "forbidden", message: "Use the git tools for git." } });
});

it("does not pass inherited environment variables or let extras overwrite the session marker", async () => {
  const ctx = await context();
  const old = process.env.COW_TEST_SECRET;
  process.env.COW_TEST_SECRET = "isolated fixture value";
  try {
    const run = await runCommand(
      ctx,
      {
        allow: [{ program: "node" }],
        env: { COW_SESSION: "override", SUPPLIED: "available" },
      },
      {
        argv: [
          "node",
          "-e",
          "process.stdout.write(JSON.stringify([process.env.COW_TEST_SECRET, process.env.COW_SESSION, process.env.SUPPLIED]))",
        ],
      },
    );
    expect(JSON.parse(run.stdout)).toEqual([null, ctx.sessionId, "available"]);
  } finally {
    if (old === undefined) delete process.env.COW_TEST_SECRET;
    else process.env.COW_TEST_SECRET = old;
  }
});

it("confines cwd and bounds stdout/stderr tails separately", async () => {
  const ctx = await context();
  const options = { allow: [{ program: "node" }], maxOutputBytes: 4 };
  await expect(
    runCommand(ctx, options, { argv: ["node", "--version"], cwd: ".." }),
  ).rejects.toMatchObject({
    error: { code: "forbidden" },
  });
  expect(
    await runCommand(ctx, options, {
      argv: ["node", "-e", "process.stdout.write('123456'); process.stderr.write('789')"],
    }),
  ).toMatchObject({ stdout: "3456", stdoutTruncated: true, stderr: "789", stderrTruncated: false });
});

it("returns a timed-out result rather than throwing", async () => {
  const ctx = await context();
  const run = await runCommand(
    ctx,
    { allow: [{ program: "node" }] },
    {
      argv: ["node", "-e", "setInterval(() => {}, 1000)"],
      timeoutMs: 100,
    },
  );
  expect(run).toMatchObject({ timedOut: true, exitCode: null });
  expect((await ctx.tracker.stopAll(ctx.sessionId, ctx.worktree)).stopped).toBe(0);
});

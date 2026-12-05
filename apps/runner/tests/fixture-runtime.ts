import { readFile, readlink, stat } from "node:fs/promises";
import { vi } from "vitest";
import { currentStat, type LinuxProcess, ProcessTracker } from "../src/processes.js";
import { TrackedProcessJournal } from "../src/tracked-processes.js";

// These HTTP/journal fixtures do not own the host process table. Inspect
// only processes started by the fixture; the stop test still uses a real
// child, identity sampling, and signal delivery across real HTTP requests.
export function fixtureRuntime() {
  const children = new Map<number, string>();
  const readIdentity = async (pid: number) => {
    const original = children.get(pid);
    if (original === undefined) throw new Error("Unexpected process in fixture scope.");
    const current = currentStat(pid);
    if (current === undefined) await stat(`/proc/${pid}/stat`);
    return current?.start === original ? current : undefined;
  };
  return (root: string) => {
    const tracker = new ProcessTracker(
      {
        async table() {
          const table = new Map<number, LinuxProcess>();
          for (const [pid, start] of children) {
            const current = currentStat(pid);
            if (current?.start === start) table.set(pid, current);
          }
          return table;
        },
        readIdentity,
        async readEnvironment(pid) {
          if (!(await readIdentity(pid))) throw new Error("Fixture process identity changed.");
          return readFile(`/proc/${pid}/environ`, "utf8");
        },
        async readCwd(pid) {
          if (!(await readIdentity(pid))) throw new Error("Fixture process identity changed.");
          const cwd = `/proc/${pid}/cwd`;
          return { directory: await readlink(cwd), identity: await stat(cwd, { bigint: true }) };
        },
        async readUid(pid) {
          if (!(await readIdentity(pid))) throw new Error("Fixture process identity changed.");
          return process.geteuid?.() ?? 0;
        },
      },
      undefined,
      new TrackedProcessJournal(root),
    );
    const track = tracker.track.bind(tracker);
    vi.spyOn(tracker, "track").mockImplementation((...args) => {
      const pid = args[1];
      const child = currentStat(pid);
      if (child === undefined || child.ppid !== process.pid)
        throw new Error("Expected the fixture's own child process.");
      children.set(pid, child.start);
      return track(...args);
    });
    return tracker;
  };
}

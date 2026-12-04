import type { EventLogLine, MessageEnvelope } from "@cow-harness/protocol";
import type { SetupStatus } from "../src/api/setup";

export const PROJECT = "prj_01JF3Q2A4B5C6D7E8F9G0H1J2K";
export const THREAD = "thr_01JF3Q2A4B5C6D7E8F9G0H1J2K";
export const CARD = "dec_01JF3Q2A4B5C6D7E8F9G0H1J2K";
const ACTOR = "act_01JF3Q2A4B5C6D7E8F9G0H1J2K";
export const TS = "2026-01-01T00:00:00Z";

export function eventId(n: number) {
  return `evt_01JF3Q2A4B5C6D7E8F9G0H1J2${n}`;
}

export function chatEvent(n: number, text: string): EventLogLine {
  const id = eventId(n);
  const actor = { kind: "coordinator", id: ACTOR } as const;
  return {
    id,
    ts: TS,
    project: PROJECT,
    thread: null,
    type: "message.chat.message",
    schema: 2,
    actor,
    trust: "relay",
    payload: {
      id,
      ts: TS,
      projectId: PROJECT,
      from: actor,
      to: { kind: "human", id: ACTOR },
      trust: "relay",
      kind: "chat.message",
      body: { text },
    } satisfies MessageEnvelope,
  };
}

export function streamEntry(line: EventLogLine): string {
  return `id: ${line.id}\nevent: ${line.type}\ndata: ${JSON.stringify(line)}\n\n`;
}

export const COMPLETE_SETUP: SetupStatus = {
  steps: { owner: true, repository: true, providers: true, assignments: true },
  nextStep: null,
  owner: { displayName: "Workspace owner" },
  repository: { repo: "org/demo", baseBranch: "main" },
  repositoryDeferred: false,
  workerRoleConfigured: true,
  workerAssignmentReady: true,
  providers: [{ envName: "DEMO_KEY", present: true }],
};

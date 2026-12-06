import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ApiClient } from "../src/api/client";
import type { AssignmentRow, CatalogModel } from "../src/api/models";
import { SetupGate } from "../src/components/Setup";
import { COMPLETE_SETUP, PROJECT } from "./fixtures";

const status = {
  ...COMPLETE_SETUP,
  steps: { ...COMPLETE_SETUP.steps, assignments: false },
  nextStep: "assignments",
};
const model = (name: string): CatalogModel => ({
  name,
  effort: false,
  provider: "fixture",
  modelId: name,
});
const row: AssignmentRow = {
  target: "coordinator",
  model: "Current model",
  effort: null,
  effortSupported: false,
  registered: true,
  changedBy: null,
  changedAt: null,
};
const retry = "다시 시도";

afterEach(cleanup);

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fail(code: number, message: string): Response {
  return Response.json({ error: { message } }, { status: code });
}

function fixture(models: () => Response | Promise<Response>, assignments: () => Response) {
  const readModels = vi.fn(models);
  const readAssignments = vi.fn(assignments);
  const fetchImpl: typeof fetch = async (input) => {
    switch (String(input)) {
      case `/api/setup/status?projectId=${PROJECT}`:
        return Response.json(status);
      case `/api/projects/${PROJECT}/models`:
        return readModels();
      case `/api/projects/${PROJECT}/model-assignments`:
        return readAssignments();
      default:
        throw new Error("Unexpected request in fixture");
    }
  };
  const api = new ApiClient({ baseUrl: "", token: "fixture", projectId: PROJECT }, fetchImpl);
  render(
    <SetupGate api={api} onDisconnect={() => {}}>
      {() => null}
    </SetupGate>,
  );
  return { readModels, readAssignments };
}

it("retries both reads in the assignment step and renders the refreshed editor", async () => {
  let requests = 0;
  const f = fixture(
    () =>
      ++requests === 1
        ? fail(503, "Model catalog temporarily unavailable")
        : Response.json({ models: [model("Current model")] }),
    () => Response.json({ assignments: [row] }),
  );
  expect((await screen.findByRole("alert")).textContent).toBe(
    "Model catalog temporarily unavailable",
  );
  expect(screen.getByRole("heading", { name: "Role assignments" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: retry }));
  expect(await screen.findByRole("heading", { name: "Assignments" })).toBeTruthy();
  expect(f.readModels).toHaveBeenCalledTimes(2);
  expect(f.readAssignments).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByRole("button", { name: retry })).toBeNull();
});

it("ignores a model response from the failed attempt while its retry is pending", async () => {
  const stale = deferred<Response>();
  const fresh = deferred<Response>();
  let modelReads = 0;
  let assignmentReads = 0;
  fixture(
    () => (++modelReads === 1 ? stale.promise : fresh.promise),
    () =>
      ++assignmentReads === 1
        ? fail(429, "Assignment read throttled")
        : Response.json({ assignments: [row] }),
  );
  fireEvent.click(await screen.findByRole("button", { name: retry }));
  expect(screen.getByText("Loading assignments…")).toBeTruthy();
  await act(async () => {
    stale.resolve(Response.json({ models: [model("Obsolete model")] }));
  });
  expect(screen.getByText("Loading assignments…")).toBeTruthy();
  expect(screen.queryByRole("heading", { name: "Assignments" })).toBeNull();
  await act(async () => {
    fresh.resolve(Response.json({ models: [model("Current model"), model("Fresh model")] }));
  });
  expect(screen.getByRole("option", { name: "Fresh model" })).toBeTruthy();
  expect(screen.queryByRole("option", { name: "Obsolete model" })).toBeNull();
});

it.each([401, 403])("does not offer retry for permanent refusal %i", async (code) => {
  const f = fixture(
    () => fail(code, "Assignment access refused"),
    () => Response.json({ assignments: [row] }),
  );
  expect((await screen.findByRole("alert")).textContent).toBe("Assignment access refused");
  expect(screen.queryByRole("button", { name: retry })).toBeNull();
  expect(f.readModels).toHaveBeenCalledTimes(1);
  expect(f.readAssignments).toHaveBeenCalledTimes(1);
});

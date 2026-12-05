import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { ConnectForm } from "../src/components/ConnectForm";

const one = { id: "project-1", key: "ONE", name: "A Project" };
const two = { id: "project-2", key: "TWO", name: "Another Project" };

afterEach(cleanup);

it("loads a project's summary only on request and autofills the sole option", async () => {
  const user = userEvent.setup();
  const connect = vi.fn();
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ projects: [one] }));
  render(<ConnectForm onConnect={connect} fetchImpl={fetchImpl} />);

  await user.type(screen.getByLabelText("API token"), "fake-token");
  expect(fetchImpl).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Find projects" }));
  expect(await screen.findByRole("option", { name: "A Project (ONE)" })).toBeTruthy();
  expect(screen.getByLabelText<HTMLInputElement>("Project ID").value).toBe(one.id);
  const [url, request] = fetchImpl.mock.calls[0] ?? [];
  expect(url).toBe("/api/projects");
  expect(new Headers(request?.headers).get("authorization")).toBe("Bearer fake-token");
  expect(request).toMatchObject({ method: "GET", cache: "no-store" });
  expect(connect).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Connect" }));
  expect(connect).toHaveBeenCalledWith({ baseUrl: "", token: "fake-token", projectId: one.id });
});

it("allows choosing from multiple projects and clears the discovered selection when credentials change", async () => {
  const user = userEvent.setup();
  const fetchImpl = vi
    .fn<typeof fetch>()
    .mockResolvedValue(Response.json({ projects: [one, two] }));
  render(<ConnectForm onConnect={vi.fn()} fetchImpl={fetchImpl} />);
  const token = screen.getByLabelText("API token");
  const id = screen.getByLabelText<HTMLInputElement>("Project ID");

  await user.type(token, "fake-token");
  await user.click(screen.getByRole("button", { name: "Find projects" }));
  const select = await screen.findByLabelText("Available projects");
  expect(id.value).toBe("");
  await user.selectOptions(select, two.id);
  expect(id.value).toBe(two.id);
  await user.type(token, "-changed");
  expect(screen.queryByLabelText("Available projects")).toBeNull();
  expect(id.value).toBe("");
});

it("allows manual entry when project discovery is unsupported", async () => {
  const user = userEvent.setup();
  const connect = vi.fn();
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 404 }));
  render(<ConnectForm onConnect={connect} fetchImpl={fetchImpl} />);

  await user.type(screen.getByLabelText("API token"), "fake-token");
  await user.click(screen.getByRole("button", { name: "Find projects" }));
  expect((await screen.findByRole("status")).textContent).toMatch(/manually/);
  await user.type(screen.getByLabelText("Project ID"), "manual-id");
  await user.click(screen.getByRole("button", { name: "Connect" }));
  expect(connect).toHaveBeenCalledWith({
    baseUrl: "",
    token: "fake-token",
    projectId: "manual-id",
  });
});

it("aborts an outstanding lookup and ignores a late result when its connection changes", async () => {
  const user = userEvent.setup();
  let complete: (response: Response) => void = () => {};
  const result = new Promise<Response>((resolve) => {
    complete = resolve;
  });
  const fetchImpl = vi.fn<typeof fetch>().mockReturnValue(result);
  render(<ConnectForm onConnect={vi.fn()} fetchImpl={fetchImpl} />);
  const token = screen.getByLabelText("API token");

  await user.type(token, "fake-token");
  await user.click(screen.getByRole("button", { name: "Find projects" }));
  await user.type(token, "-changed");
  expect(fetchImpl.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  const json = vi.fn(async () => ({ projects: [one] }));
  const response = Response.json({ projects: [one] });
  response.json = json;
  complete(response);
  await waitFor(() => expect(json).toHaveBeenCalledOnce());
  expect(screen.queryByLabelText("Available projects")).toBeNull();
  expect(screen.getByLabelText<HTMLInputElement>("Project ID").value).toBe("");
});

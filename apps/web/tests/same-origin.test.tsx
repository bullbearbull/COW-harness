// @vitest-environment-options {"url":"http://workspace.example.test/"}
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { PROJECT } from "./fixtures";

const HTTPS_REQUIRED = "Use HTTPS for a remote API address. HTTP is allowed only for loopback.";

beforeEach(() => sessionStorage.clear());
afterEach(cleanup);

it("rejects a blank API address on a non-loopback HTTP page before connecting", async () => {
  expect(window.location.origin).toBe("http://workspace.example.test");
  const fetchImpl = vi.fn<typeof fetch>();
  const user = userEvent.setup();
  render(<App fetchImpl={fetchImpl} />);

  await user.type(screen.getByLabelText("API token"), "example");
  await user.type(screen.getByLabelText("Project ID"), PROJECT);
  await user.click(screen.getByRole("button", { name: "Connect" }));

  expect((await screen.findByRole("alert")).textContent).toBe(HTTPS_REQUIRED);
  expect(fetchImpl).not.toHaveBeenCalled();
  expect(sessionStorage.getItem("cow.connection")).toBeNull();
});

it("shows the transport warning instead of restoring a blank API address on this page", () => {
  expect(window.location.origin).toBe("http://workspace.example.test");
  sessionStorage.setItem(
    "cow.connection",
    JSON.stringify({ baseUrl: "", token: "example", projectId: PROJECT }),
  );
  const fetchImpl = vi.fn<typeof fetch>();
  render(<App fetchImpl={fetchImpl} />);

  expect(screen.getByRole("alert").textContent).toBe(HTTPS_REQUIRED);
  expect(screen.getByRole("button", { name: "Connect" })).toBeTruthy();
  expect(fetchImpl).not.toHaveBeenCalled();
});

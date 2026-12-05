import { expect, it } from "vitest";
import { normalizeApiAddress } from "../src/api/address";

it.each([
  ["", ""],
  ["https://api.example.test/service/", "https://api.example.test/service"],
  ["http://localhost:8787/", "http://localhost:8787"],
  ["http://127.0.0.1", "http://127.0.0.1"],
  ["http://127.1.2.3", "http://127.1.2.3"],
  ["http://[::1]:8787", "http://[::1]:8787"],
])("accepts secure or development address %s", (address, expected) => {
  const origin = address === "" ? "https://workspace.example.test" : new URL(address).origin;
  expect(normalizeApiAddress(address, origin)).toBe(expected);
});

it.each(["http://api.example.test", "http://localhost.example.test", "http://192.168.1.2"])(
  "rejects a non-loopback HTTP address %s",
  (address) => {
    expect(() => normalizeApiAddress(address, address)).toThrow(
      "Use HTTPS for a remote API address.",
    );
  },
);

it.each([
  ["https://api.example.test", "https://workspace.example.test"],
  ["https://workspace.example.test:8443", "https://workspace.example.test"],
  ["http://localhost:8787", "http://localhost:5173"],
  ["https://localhost:5173", "http://localhost:5173"],
])("rejects API address %s from a different page origin %s", (address, origin) => {
  expect(() => normalizeApiAddress(address, origin)).toThrow(
    "This page only supports an API address with the same origin.",
  );
});

it.each([
  "https://workspace.example.test",
  "http://localhost:3000",
  "http://127.0.0.1:3000",
  "http://[::1]:3000",
])("keeps same-origin API requests relative on a permitted page origin %s", (origin) => {
  expect(normalizeApiAddress("", origin)).toBe("");
});

it("rejects a same-origin address on an insecure remote page", () => {
  expect(() => normalizeApiAddress("", "http://workspace.example.test")).toThrow(
    "Use HTTPS for a remote API address.",
  );
});

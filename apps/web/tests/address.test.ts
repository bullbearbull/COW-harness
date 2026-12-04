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
  expect(normalizeApiAddress(address)).toBe(expected);
});

it.each(["http://api.example.test", "http://localhost.example.test", "http://192.168.1.2"])(
  "rejects a non-loopback HTTP address %s",
  (address) => {
    expect(() => normalizeApiAddress(address)).toThrow("Use HTTPS for a remote API address.");
  },
);

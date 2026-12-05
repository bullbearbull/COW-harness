/** Match the page origin before any credentials are sent, as required by the bundled CSP. */
export function normalizeApiAddress(value: string, pageOrigin?: string): string {
  const address = value.trim();
  const defaultAddress = address === "";
  const origin = pageOrigin ?? window.location.origin;
  const invalid = "Enter an HTTPS API address without credentials, query, or fragment.";
  let url: URL;
  try {
    url = new URL(defaultAddress ? origin : address);
  } catch {
    throw new Error(invalid);
  }
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error(invalid);
  }
  if (url.origin !== origin) {
    throw new Error("This page only supports an API address with the same origin.");
  }
  const hostname = url.hostname;
  const loopback =
    hostname === "localhost" ||
    hostname === "localhost." ||
    hostname === "[::1]" ||
    /^127(?:\.\d{1,3}){3}$/.test(hostname);
  if (url.protocol === "http:" && !loopback) {
    throw new Error("Use HTTPS for a remote API address. HTTP is allowed only for loopback.");
  }
  if (defaultAddress) return "";
  return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
}

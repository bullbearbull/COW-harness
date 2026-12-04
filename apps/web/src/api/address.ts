/** An explicit remote API address must use HTTPS before any credentials are sent. */
export function normalizeApiAddress(value: string): string {
  const address = value.trim();
  if (address === "") return "";
  const invalid = "Enter an HTTPS API address without credentials, query, or fragment.";
  let url: URL;
  try {
    url = new URL(address);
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
  const hostname = url.hostname;
  const loopback =
    hostname === "localhost" ||
    hostname === "localhost." ||
    hostname === "[::1]" ||
    /^127(?:\.\d{1,3}){3}$/.test(hostname);
  if (url.protocol === "http:" && !loopback) {
    throw new Error("Use HTTPS for a remote API address. HTTP is allowed only for loopback.");
  }
  return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
}

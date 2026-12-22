export function unixPath(value: string) {
  if (
    !/^\/(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+$/.test(value) ||
    value.split("/").some((segment) => segment === "." || segment === "..")
  )
    throw new Error("absolute Unix socket path required");
  return { socketPath: value };
}
export function productionOptions(arch: string, enginePath = "/run/cow-engine.sock") {
  return {
    listen: unixPath("/run/cow-sandbox/launcher.sock"),
    engine: unixPath(enginePath),
    stateDir: "/var/lib/cow-sandbox",
    arch: arch === "x64" ? "amd64" : arch,
  };
}

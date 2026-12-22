export const archiveBytes = 256 * 1024 * 1024;
export const marker = "dev.cow-harness.sandbox-engine=dedicated";
export const imageLabel = "dev.cow-harness.sandbox-image";
export const imageTag = "cow-harness-sandbox:local";
export const installLabel = "dev.cow-harness.sandbox-install";
export const jobLabel = "dev.cow-harness.sandbox-job";
export const journalLimit = 4096;
export const activeLimit = 2;
export const connectionLimit = 32;
const env = ["PATH=/usr/local/bin:/usr/bin:/bin", "HOME=/tmp", "LANG=C.UTF-8", "CI=1"];
export function payload(
  image: string,
  argv: string[],
  cwd: string,
  name: string,
  labels: Record<string, string>,
) {
  return {
    Image: image,
    Entrypoint: ["/usr/bin/env"],
    Cmd: ["-i", ...env, ...argv],
    User: "1000:1000",
    WorkingDir: `/workspace/${cwd}`,
    Labels: labels,
    Env: env,
    Tty: false,
    OpenStdin: false,
    HostConfig: {
      NetworkMode: "none",
      IpcMode: "private",
      CgroupnsMode: "private",
      ShmSize: 64 * 1024 * 1024,
      ReadonlyRootfs: true,
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges"],
      Privileged: false,
      Init: true,
      AutoRemove: false,
      RestartPolicy: { Name: "no" },
      PidsLimit: 96,
      Memory: 536870912,
      MemorySwap: 536870912,
      NanoCpus: 1000000000,
      Ulimits: [{ Name: "fsize", Soft: archiveBytes, Hard: archiveBytes }],
      Tmpfs: { "/tmp": "rw,nosuid,nodev,noexec,size=33554432" },
      LogConfig: { Type: "json-file", Config: { "max-size": "1m", "max-file": "2" } },
      Mounts: [{ Type: "volume", Source: name, Target: "/workspace" }],
    },
  };
}

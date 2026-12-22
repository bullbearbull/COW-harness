import { writeSync } from "node:fs";
import { launch } from "./launcher.ts";
import { productionOptions } from "./production.ts";

process.umask(0o077);
const launcher = await launch(productionOptions(process.arch));
let stopping = false;
function shutdown() {
  if (stopping) return;
  stopping = true;
  function unconfirmed() {
    writeSync(2, "Launcher shutdown: termination unconfirmed; recovery required\n");
    process.exit(1);
  }
  const deadline = setTimeout(unconfirmed, 25_000);
  void launcher.shutdown().then((confirmed) => {
    clearTimeout(deadline);
    if (!confirmed) unconfirmed();
    process.exit(0);
  }, unconfirmed);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

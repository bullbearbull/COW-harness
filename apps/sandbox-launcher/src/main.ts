import { launch } from "./launcher.ts";
import { productionOptions } from "./production.ts";

process.umask(0o077);
await launch(productionOptions(process.arch));

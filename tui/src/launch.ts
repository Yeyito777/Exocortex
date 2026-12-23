/** TUI entry point (bin/exocortex): the compiled copy of these sources when there is one (bundle.ts). */
import { existsSync } from "node:fs";
import { buildBundleLater, bundlePath } from "./bundle";

const bundle = bundlePath();
if (existsSync(bundle)) await import(bundle);
else {
  await import("./start");
  buildBundleLater(bundle);
}

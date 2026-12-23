/** TUI entry point (bin/exocortex): the compiled copy of these sources when there is one (bundle.ts). */
import { buildBundleLater, bundlePath, loadBundle } from "./bundle";

const bundle = bundlePath();
if (!await loadBundle(bundle)) {
  await import("./start");
  buildBundleLater(bundle);
}

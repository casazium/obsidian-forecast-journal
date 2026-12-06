// Bundles the tests (with a tiny Obsidian shim) and runs them in Node.
import esbuild from "esbuild";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.join(here, ".out", "journal.test.mjs");
await esbuild.build({
  entryPoints: [path.join(here, "journal.test.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  outfile: out,
  alias: { obsidian: path.join(here, "obsidian-shim.ts") },
  logLevel: "warning",
});
execFileSync(process.execPath, [out], { stdio: "inherit" });

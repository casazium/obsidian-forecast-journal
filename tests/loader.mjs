// Node module hooks for the tests: compile each .ts file on its own with esbuild (keeping the module
// graph, so coverage maps line for line onto the sources), resolve extensionless imports, and point
// `obsidian` at the shim. Synchronous, so they work with both module.registerHooks and module.register.
import { transformSync } from "esbuild";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const shim = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), "obsidian-shim.ts")).href;

export function resolve(specifier, context, next) {
  if (specifier === "obsidian") return { url: shim, shortCircuit: true };
  if ((specifier.startsWith(".") || specifier.startsWith("/")) && context.parentURL?.startsWith("file:") && !path.extname(specifier)) {
    const base = fileURLToPath(new URL(specifier, context.parentURL));
    for (const ext of [".ts", "/index.ts"]) {
      if (existsSync(base + ext)) return { url: pathToFileURL(base + ext).href, shortCircuit: true };
    }
  }
  return next(specifier, context);
}

export function load(url, context, next) {
  if (!url.startsWith("file:") || !url.endsWith(".ts")) return next(url, context);
  const file = fileURLToPath(url);
  const { code } = transformSync(readFileSync(file, "utf8"), {
    loader: "ts", format: "esm", target: "es2022", sourcemap: "inline", sourcefile: file,
  });
  return { format: "module", source: code, shortCircuit: true };
}

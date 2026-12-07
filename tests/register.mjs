// Loaded with `node --import`: installs the hooks in tests/loader.mjs.
import * as mod from "node:module";
import { resolve, load } from "./loader.mjs";

if (typeof mod.registerHooks === "function") mod.registerHooks({ resolve, load }); // Node ≥ 22.15
else mod.register("./loader.mjs", import.meta.url);

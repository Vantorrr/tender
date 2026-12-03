import { register } from "node:module";
import { pathToFileURL } from "node:url";

register("./lsr-alias-hooks.mjs", pathToFileURL("./scripts/"));

import path from "node:path";
import { createRequire } from "node:module";
import { enableMainCompileCache } from "./compileCache.ts";
import { installStdioErrorGuards } from "./stdioErrors.ts";

installStdioErrorGuards();
enableMainCompileCache();

// Loaded after enabling the V8 compile cache so main.cjs benefits on cold start.
const runtimeRequire = createRequire(__filename);
runtimeRequire(path.join(__dirname, "main.cjs"));

import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export default function setup() {
  // macOS tmpdir is /var/folders, a symlink to /private/var/folders. Library paths
  // are stored as real paths, so the suite has to start from the real path.
  const runDir = realpathSync(mkdtempSync(join(tmpdir(), "aurral-test-run-")));
  process.env.TMPDIR = runDir;
  process.once("exit", () => rmSync(runDir, { recursive: true, force: true }));
}

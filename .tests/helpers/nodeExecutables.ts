import type { ExecFileOptions, SpawnOptions } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { vi } from "vite-plus/test";

// Windows cannot launch the Node shebang scripts that stand in for downloaded executables.
vi.mock("node:child_process", async (importOriginal) => {
  const child = await importOriginal<typeof import("node:child_process")>();
  if (process.platform !== "win32") return child;
  const run = promisify(child.execFile);
  function fixture(file: string, args: string[]) {
    const script =
      file === "yt-dlp" ? path.join(process.env.PATH?.split(path.delimiter)[0] ?? "", file) : file;
    return ["-e", readFileSync(script, "utf8"), script, ...args];
  }

  return {
    ...child,
    spawn(file: string, args: string[], options: SpawnOptions) {
      if (file === "yt-dlp") return child.spawn(process.execPath, fixture(file, args), options);
      if (["fake-slskd.mjs", "slskd.exe"].includes(path.basename(file))) {
        return child.spawn(
          process.execPath,
          ["--input-type=module", ...fixture(file, args)],
          options,
        );
      }
      return child.spawn(file, args, options);
    },
    execFile: Object.assign(child.execFile.bind(null), {
      [promisify.custom](file: string, args: string[], options: ExecFileOptions) {
        if (["yt-dlp", "yt-dlp.exe"].includes(path.basename(file))) {
          return run(process.execPath, fixture(file, args), options);
        }
        return run(file, args, options);
      },
    }),
  };
});

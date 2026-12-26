import { spawnSync } from "node:child_process";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildImage } from "./image.js";

// Runs the replayer's CLI in a container next to PostgreSQL. A replay makes
// about seven database round trips per message, and each is several times slower
// from Windows or macOS, where it has to cross into Docker's virtual machine.

const compose = [
  "compose",
  "-f",
  fileURLToPath(new URL("../../../deploy/compose/compose.yaml", import.meta.url)),
];
const [path, ...options] = process.argv.slice(2);

const mount: string[] = [];
const args = [...options];
if (path !== undefined) {
  if (path.startsWith("-")) args.unshift(path);
  else {
    const file = path.startsWith("file:") ? fileURLToPath(path) : resolve(path);
    mount.push("--volume", `${dirname(file)}:/recordings:ro`);
    args.unshift(`/recordings/${basename(file)}`);
  }
}

try {
  await buildImage();
} catch (error) {
  console.error((error as Error).message);
  process.exit(3);
}

const run = spawnSync(
  "docker",
  [...compose, "--progress", "quiet", "run", "--rm", "--no-TTY", ...mount, "replayer", ...args],
  { stdio: ["ignore", "inherit", "inherit"] },
);
process.exitCode = run.status ?? 3;

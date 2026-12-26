import { spawnSync } from "node:child_process";
import { readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const BASE_IMAGE = "node:24-alpine";
const IMAGE = "rewind";

/**
 * Builds the image that all Rewind containers use, from the compiled code.
 * Doing this before every use means that old code is never replayed.
 */
export async function buildImage(): Promise<void> {
  await bundleServices();
  // With the base image stored locally, later builds are faster and work offline.
  if (spawnSync("docker", ["image", "inspect", BASE_IMAGE], { stdio: "ignore" }).status !== 0)
    spawnSync("docker", ["pull", "--quiet", BASE_IMAGE], {
      stdio: ["ignore", "ignore", "inherit"],
    });
  const args = ["build", "--quiet", "--tag", IMAGE, "--file", "deploy/images/rewind.Dockerfile", "."];
  const { status, stderr } = spawnSync("docker", args, {
    cwd: root,
    stdio: ["ignore", "ignore", "pipe"],
  });
  if (status !== 0) throw new Error(`Could not build the ${IMAGE} image\n${stderr}`);
}

/**
 * Puts each service and its packages into a few files, for replays. Every
 * replay starts the service again, and loading hundreds of small files was
 * more than half of that time.
 */
async function bundleServices(): Promise<void> {
  const { build } = await import("rolldown");
  const services = await readdir(`${root}services`);
  await Promise.all(
    services.map((name) =>
      build({
        input: `${root}services/${name}/dist/index.js`,
        platform: "node",
        // Kafka is not used in replays, and pg-native is optional.
        external: ["@platformatic/kafka", "pg-native"],
        output: { dir: `${root}services/${name}/dist/replay`, format: "esm", cleanDir: true },
        logLevel: "warn",
      }),
    ),
  );
}

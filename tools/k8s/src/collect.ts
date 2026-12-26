import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { APP_NAMESPACE, kubectl, root, SANDBOX_NAMESPACE } from "./cluster.js";
import { passwordsInCluster } from "./secrets.js";

// Saves what helps to understand a failed run. The workflow uploads it, and the
// repository is public. So files that contain a password are removed, and if the
// passwords cannot be read, nothing is kept.

const directory = `${root}.rewind/k8s/failure`;
await mkdir(directory, { recursive: true });
try {
  const passwords = await passwordsInCluster();
  await Promise.all([APP_NAMESPACE, SANDBOX_NAMESPACE, "keda"].map(collect));
  await save("nodes", ["describe", "nodes"]);
  for (const file of await readdir(directory)) {
    const content = await readFile(`${directory}/${file}`);
    if (!passwords.some((password) => content.includes(password))) continue;
    console.error(`${file} contains a password and is left out`);
    await rm(`${directory}/${file}`);
  }
  console.log(`Saved: ${(await readdir(directory)).join(", ")}`);
} catch (error) {
  await rm(directory, { recursive: true, force: true });
  throw error;
}

async function collect(namespace: string): Promise<void> {
  await Promise.all([
    save(`${namespace}-events`, ["get", "events", "-n", namespace, "--sort-by=.lastTimestamp"]),
    save(`${namespace}-pods`, ["get", "pods,jobs", "-n", namespace, "-o", "wide"]),
    save(`${namespace}-describe`, ["describe", "pods,jobs", "-n", namespace]),
  ]);
  if (namespace === SANDBOX_NAMESPACE)
    await save("scaled-job", ["describe", "scaledjob", "-n", namespace]);
  const pods = await kubectl(["get", "pods", "-n", namespace, "-o", "name"]);
  for (const pod of pods.split("\n").filter(Boolean)) {
    const name = `${namespace}-${pod.replace("pod/", "")}`;
    const logs = ["logs", pod, "-n", namespace, "--all-containers", "--prefix", "--timestamps"];
    await save(`${name}-log`, logs);
    await save(`${name}-log-before-restart`, [...logs, "--previous"]);
  }
}

async function save(name: string, args: string[]): Promise<void> {
  const text = await kubectl(args, { allowFailure: true });
  if (text) await writeFile(`${directory}/${name}.txt`, text);
}

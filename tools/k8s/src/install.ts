import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { buildImage } from "@rewind/replayer";
import {
  APP_NAMESPACE,
  assertEnoughMemory,
  assertInstalled,
  CLUSTER,
  clusterExists,
  ensureKubeconfig,
  helm,
  kubectl,
  KUBECONFIG,
  root,
  run,
  SANDBOX_NAMESPACE,
  WEB_PORT,
} from "./cluster.js";
import {
  createPasswords,
  hideInWorkflowLog,
  passwordsInCluster,
  prerequisites,
} from "./secrets.js";

// KEDA 2.21 is tested with Kubernetes 1.34 to 1.36, so this is not kind's default.
const NODE_IMAGE =
  "kindest/node:v1.36.4@sha256:099e049362a1526b2db71494e1947aae99bd16290d7c895f2b7ea312e3cbfaed";
const NODE_PORT = 30080;
// "core" leaves out the admission webhooks.
const KEDA = {
  url: "https://github.com/kedacore/keda/releases/download/v2.21.2/keda-2.21.2-core.yaml",
  sha256: "b012c7786cf7800800de03aacd4b76615ca8c3bd08e12ba7d0f52040982ae57c",
};
const CHART = "deploy/helm/rewind";
const work = dirname(KUBECONFIG);
const { log } = console;

/**
 * Starts what is not there yet. `helmArgs` are extra settings for the chart.
 * `prepare` runs once the namespaces exist.
 */
export async function up(
  helmArgs: readonly string[] = [],
  prepare: () => Promise<void> = async () => {},
): Promise<void> {
  assertEnoughMemory();
  assertInstalled("docker", "kind", "kubectl", "helm");
  await mkdir(work, { recursive: true });

  const [tag] = await Promise.all([timed("image built", buildTaggedImage), createCluster()]);
  await Promise.all([
    timed("image loaded", () =>
      run("kind", ["load", "docker-image", `rewind:${tag}`, "--name", CLUSTER]),
    ),
    timed("KEDA ready", installKeda),
    ensureSecrets().then(prepare),
  ]);
  await timed("chart installed", () =>
    installChart(["--set", `image.tag=${tag}`, "--set", `api.nodePort=${NODE_PORT}`, ...helmArgs]),
  );
  await untilAnswering(`http://localhost:${WEB_PORT}/healthz`);
  log(`Rewind is running at http://localhost:${WEB_PORT}`);
}

/** Changes settings of the installed chart, such as the number of workers. */
export async function configure(settings: Record<string, string | number>): Promise<void> {
  const args = Object.entries(settings).flatMap(([name, value]) => ["--set", `${name}=${value}`]);
  await installChart(["--reuse-values", ...args]);
}

/** Installs the same image under a new name, as the next deployment would. */
export async function deployAgain(): Promise<void> {
  await run("docker", ["tag", "rewind", "rewind:again"]);
  await run("kind", ["load", "docker-image", "rewind:again", "--name", CLUSTER]);
  await configure({ "image.tag": "again" });
}

/** Removes the release, its data, KEDA and the cluster. */
export async function down(): Promise<void> {
  assertInstalled("kind");
  if (!(await clusterExists())) return log("There is no cluster");
  assertInstalled("kubectl", "helm");
  await ensureKubeconfig();
  await removeRewind();
  await timed("cluster removed", () => run("kind", ["delete", "cluster", "--name", CLUSTER]));
  await rm(KUBECONFIG, { force: true });
}

/** Installs KEDA, new passwords and the chart in the cluster that is in use. */
export async function installRewind(helmArgs: readonly string[]): Promise<void> {
  await mkdir(work, { recursive: true });
  await Promise.all([timed("KEDA ready", installKeda), ensureSecrets()]);
  await timed("chart installed", () => installChart(helmArgs));
}

/** Leaves nothing of Rewind in the cluster that is in use. */
export async function removeRewind(): Promise<void> {
  await timed("chart removed", () =>
    helm(["uninstall", "rewind", "-n", APP_NAMESPACE, "--wait", "--ignore-not-found"]),
  );
  // With them go the Secrets and the volumes.
  await timed("namespaces removed", () =>
    kubectl(["delete", "namespace", SANDBOX_NAMESPACE, APP_NAMESPACE, "--ignore-not-found"]),
  );
  await timed("KEDA removed", async () =>
    kubectl(["delete", "--ignore-not-found", "-f", "-"], { input: await kedaManifest() }),
  );
}

async function createCluster(): Promise<void> {
  if (await clusterExists()) return ensureKubeconfig();
  const config = {
    kind: "Cluster",
    apiVersion: "kind.x-k8s.io/v1alpha4",
    nodes: [
      {
        role: "control-plane",
        image: NODE_IMAGE,
        extraPortMappings: [
          { containerPort: NODE_PORT, hostPort: WEB_PORT, listenAddress: "127.0.0.1" },
        ],
      },
    ],
  };
  await timed("cluster created", () =>
    run(
      "kind",
      ["create", "cluster", "--name", CLUSTER, "--kubeconfig", KUBECONFIG, "--wait", "120s", "--config", "-"],
      { input: JSON.stringify(config) },
    ),
  );
}

/** The tag names the contents, so that Kubernetes replaces pods with old code. */
async function buildTaggedImage(): Promise<string> {
  await buildImage();
  const id = await run("docker", ["image", "inspect", "rewind", "--format", "{{.Id}}"]);
  // The letter keeps Helm from reading a tag of digits as a number.
  const tag = `i${id.trim().replace("sha256:", "").slice(0, 11)}`;
  await run("docker", ["tag", "rewind", `rewind:${tag}`]);
  return tag;
}

async function kedaManifest(): Promise<string> {
  const file = `${work}/keda-${KEDA.sha256.slice(0, 12)}.yaml`;
  const known = (text: string) => createHash("sha256").update(text).digest("hex") === KEDA.sha256;
  const saved = await readFile(file, "utf8").catch(() => "");
  if (known(saved)) return saved;
  const response = await fetch(KEDA.url);
  const text = await response.text();
  if (!response.ok || !known(text)) throw new Error(`${KEDA.url} is not the expected file`);
  await writeFile(file, text);
  return text;
}

async function installKeda(): Promise<void> {
  // Server-side, because the definitions are too long for a client-side apply.
  await kubectl(["apply", "--server-side", "-f", "-"], { input: await kedaManifest() });
  await kubectl(["rollout", "status", "deployment", "-n", "keda", "--timeout", "180s"]);
}

/** Keeps the passwords of a cluster that has them, since its databases do too. */
async function ensureSecrets(): Promise<void> {
  const existing = await passwordsInCluster().catch(() => []);
  if (existing.length > 0) return hideInWorkflowLog(existing);
  const passwords = createPasswords();
  hideInWorkflowLog(Object.values(passwords));
  const items = prerequisites(passwords);
  // Through standard input, so that they are in no command line and no file.
  // "create" and not "apply", which would copy them into an annotation.
  const [namespaces, secrets] = [items.slice(0, 2), items.slice(2)];
  await kubectl(["apply", "-f", "-"], { input: listOf(namespaces) });
  await kubectl(["create", "-f", "-"], { input: listOf(secrets) });
}

const listOf = (items: object[]) => JSON.stringify({ apiVersion: "v1", kind: "List", items });

async function installChart(args: readonly string[]): Promise<void> {
  await helm([
    "upgrade", "rewind", CHART, "--install", "-n", APP_NAMESPACE, "--wait", "--timeout", "6m", ...args,
  ]);
}

/** Asks once a second. */
export async function untilAnswering(url: string, seconds = 60): Promise<void> {
  for (let tries = 0; tries < seconds; tries++) {
    const signal = AbortSignal.timeout(5_000);
    if (await fetch(url, { signal }).then(({ ok }) => ok, () => false)) return;
    await sleep(1000);
  }
  throw new Error(`${url} does not answer`);
}

export async function timed<T>(what: string, work: () => Promise<T>): Promise<T> {
  const start = performance.now();
  const result = await work();
  log(`  ${what} (${Math.round((performance.now() - start) / 1000)} s)`);
  return result;
}

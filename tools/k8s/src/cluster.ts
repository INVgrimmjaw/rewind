import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { totalmem } from "node:os";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

export const root = fileURLToPath(new URL("../../../", import.meta.url));
export const CLUSTER = "rewind";
/** The only context that anything here may use, except the two commands for Google Cloud. */
export const CONTEXT = `kind-${CLUSTER}`;
/** Not the user's own configuration, so no other cluster can be reached by mistake. */
export const KUBECONFIG = `${root}.rewind/k8s/kubeconfig`;
/** What every call below uses. Only `useGoogleCluster` changes it. */
let target = { context: CONTEXT, kubeconfig: KUBECONFIG };
export const APP_NAMESPACE = "rewind";
export const SANDBOX_NAMESPACE = "rewind-sandbox";
export const WEB_PORT = 8081;

const NEEDED_GB = 7;

export function assertEnoughMemory(bytes = totalmem()): void {
  const gigabytes = bytes / 1024 ** 3;
  if (gigabytes < NEEDED_GB)
    throw new Error(
      `A cluster needs ${NEEDED_GB} GB of memory, and this computer has ${gigabytes.toFixed(1)} GB. ` +
        "Use the Kubernetes workflow in GitHub Actions instead",
    );
}

/** Every call to a cluster is built here, so that none can reach another one. */
export function clusterArgs(tool: "kubectl" | "helm", args: readonly string[]): string[] {
  const own = /^--?(context|kube-context|kubeconfig|cluster|server|s|kube-apiserver)(=|$)/;
  // What follows "--" is run inside a container.
  const end = args.indexOf("--");
  const wrong = (end < 0 ? args : args.slice(0, end)).find((arg) => own.test(arg));
  if (wrong) throw new Error(`Only ${target.context} may be used, so ${wrong} is not allowed`);
  const context = tool === "kubectl" ? "--context" : "--kube-context";
  return [context, target.context, "--kubeconfig", target.kubeconfig, ...args];
}

/** The name that gcloud gives to the context of a cluster. */
export const googleContext = (project: string, zone: string) => `gke_${project}_${zone}_${CLUSTER}`;

/**
 * Makes everything here use the cluster on Google Cloud from now on. It has a
 * configuration file of its own too, which holds no password: gcloud signs in.
 */
export async function useGoogleCluster(project: string, zone: string): Promise<void> {
  const kubeconfig = `${root}.rewind/gke/kubeconfig`;
  await mkdir(dirname(kubeconfig), { recursive: true });
  await run(
    "gcloud",
    [
      ...["container", "clusters", "get-credentials", CLUSTER],
      ...["--project", project, "--location", zone, "--dns-endpoint"],
    ],
    { env: { KUBECONFIG: kubeconfig } },
  );
  target = { context: googleContext(project, zone), kubeconfig };
}

export interface RunOptions {
  /** Passed through standard input, for what must not appear in a command line. */
  input?: string;
  /** Return the output of a command that failed, instead of throwing. */
  allowFailure?: boolean;
  /** Added to this process's own environment. */
  env?: Record<string, string>;
}

export async function kubectl(args: readonly string[], options?: RunOptions): Promise<string> {
  return run("kubectl", clusterArgs("kubectl", args), options);
}

export async function helm(args: readonly string[], options?: RunOptions): Promise<string> {
  return run("helm", clusterArgs("helm", args), options);
}

/** A kubectl command that keeps running, such as a watch. */
export function startKubectl(args: readonly string[]) {
  return spawn("kubectl", clusterArgs("kubectl", args), { stdio: ["ignore", "pipe", "ignore"] });
}

/** Runs a program and returns what it printed. */
export function run(
  program: string,
  args: readonly string[],
  { input, allowFailure, env }: RunOptions = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, {
      cwd: root,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...env },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0 || allowFailure) return resolve(stdout);
      const command = [program, ...args.slice(0, 8)].join(" ");
      reject(new Error(`${command} ... failed with code ${code}\n${stderr || stdout}`));
    });
    child.stdin.on("error", () => {}); // It ended before it read everything.
    child.stdin.end(input);
  });
}

export async function clusterExists(): Promise<boolean> {
  return (await run("kind", ["get", "clusters"])).split(/\s+/).includes(CLUSTER);
}

export function assertInstalled(...programs: string[]): void {
  for (const program of programs)
    if (spawnSync(program, ["--help"], { stdio: "ignore" }).error)
      throw new Error(`${program} is not installed`);
}

/** For a new terminal, where the cluster exists but its configuration was removed. */
export async function ensureKubeconfig(): Promise<void> {
  if (!existsSync(KUBECONFIG))
    await run("kind", ["export", "kubeconfig", "--name", CLUSTER, "--kubeconfig", KUBECONFIG]);
}

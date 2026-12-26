import { createHash, randomBytes } from "node:crypto";
import { APP_NAMESPACE, kubectl, SANDBOX_NAMESPACE } from "./cluster.js";

const NAMES = ["postgres", "rabbitmq", "redis", "queueMonitor", "replayDatabase", "shop"] as const;
export type Passwords = Record<(typeof NAMES)[number], string>;

/** Only hexadecimal digits, so that they can be part of an address. */
export function createPasswords(): Passwords {
  return Object.fromEntries(
    NAMES.map((name) => [name, randomBytes(24).toString("hex")]),
  ) as Passwords;
}

/** The namespaces and Secrets that the chart needs. See its values.yaml. */
export function prerequisites(passwords: Passwords): object[] {
  const namespace = (name: string) => ({
    apiVersion: "v1",
    kind: "Namespace",
    metadata: {
      name,
      // Kubernetes then refuses pods that run as root, instead of trusting the chart.
      labels: {
        "pod-security.kubernetes.io/enforce": "restricted",
        "pod-security.kubernetes.io/enforce-version": "latest",
      },
    },
  });
  const secret = (namespace: string, name: string, stringData: Record<string, string>) => ({
    apiVersion: "v1",
    kind: "Secret",
    metadata: { name, namespace },
    type: "Opaque",
    stringData,
  });
  const user = (name: string, password: string, tags: string[]) => ({
    name,
    password_hash: hashForRabbitmq(password),
    hashing_algorithm: "rabbit_password_hashing_sha256",
    tags,
  });
  const permission = (user: string, all: string) => ({
    user,
    vhost: "/",
    configure: all,
    write: all,
    read: all,
  });
  const definitions = {
    vhosts: [{ name: "/" }],
    users: [
      user("rewind", passwords.rabbitmq, []),
      // For KEDA. It sees how long queues are, and can do nothing with them.
      user("queue-monitor", passwords.queueMonitor, ["monitoring"]),
    ],
    permissions: [permission("rewind", ".*"), permission("queue-monitor", "^$")],
  };
  const monitorUrl = `http://queue-monitor:${passwords.queueMonitor}@rabbitmq.${APP_NAMESPACE}.svc.cluster.local:15672/`;

  return [
    namespace(APP_NAMESPACE),
    namespace(SANDBOX_NAMESPACE),
    ...[APP_NAMESPACE, SANDBOX_NAMESPACE].flatMap((to) => [
      secret(to, "rewind-rabbitmq", { password: passwords.rabbitmq }),
      secret(to, "rewind-redis", { password: passwords.redis }),
    ]),
    secret(APP_NAMESPACE, "rewind-postgres", { password: passwords.postgres }),
    secret(APP_NAMESPACE, "rewind-shop", { password: passwords.shop }),
    secret(APP_NAMESPACE, "rewind-definitions", {
      "definitions.json": JSON.stringify(definitions),
    }),
    secret(APP_NAMESPACE, "rewind-redis-config", {
      "redis.conf": `save ""\nappendonly no\ndir /data\nrequirepass ${passwords.redis}\n`,
    }),
    secret(SANDBOX_NAMESPACE, "rewind-replay-database", { password: passwords.replayDatabase }),
    secret(SANDBOX_NAMESPACE, "rewind-queue-monitor", { host: monitorUrl }),
  ];
}

/** RabbitMQ's format: a salt of 4 bytes, then the hash of salt and password. */
export function hashForRabbitmq(password: string, salt = randomBytes(4)): string {
  const hash = createHash("sha256").update(salt).update(password).digest();
  return Buffer.concat([salt, hash]).toString("base64");
}

/** Every password in the cluster. Throws if they cannot be read. */
export async function passwordsInCluster(): Promise<string[]> {
  const found = new Set<string>();
  for (const namespace of [APP_NAMESPACE, SANDBOX_NAMESPACE]) {
    const list = JSON.parse(await kubectl(["get", "secrets", "-n", namespace, "-o", "json"])) as {
      items: { type: string; data?: Record<string, string> }[];
    };
    for (const { type, data = {} } of list.items) {
      if (type !== "Opaque") continue; // Helm's own record of the release.
      const { password, host } = data;
      if (password) found.add(Buffer.from(password, "base64").toString());
      if (host) found.add(new URL(Buffer.from(host, "base64").toString()).password);
    }
  }
  if (found.size === 0) throw new Error("There are no passwords in the cluster");
  return [...found];
}

/** Makes GitHub replace the passwords with *** in the log of a workflow. */
export function hideInWorkflowLog(passwords: Iterable<string>): void {
  if (process.env.GITHUB_ACTIONS !== "true") return;
  for (const password of passwords) console.log(`::add-mask::${password}`);
}

/** The password in one Secret. */
export async function passwordOf(namespace: string, name: string): Promise<string> {
  const { data } = JSON.parse(
    await kubectl(["get", "secret", name, "-n", namespace, "-o", "json"]),
  ) as { data: Record<string, string> };
  const { password, host } = data;
  if (password) return Buffer.from(password, "base64").toString();
  return new URL(Buffer.from(host!, "base64").toString()).password;
}

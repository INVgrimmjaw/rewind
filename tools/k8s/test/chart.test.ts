import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { chartSettings } from "../src/gke.js";
import { createPasswords, prerequisites } from "../src/secrets.js";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const chart = `${root}deploy/helm/rewind`;

interface Container {
  name: string;
  image: string;
  restartPolicy?: string;
  env?: { name: string; value?: string; valueFrom?: { secretKeyRef: { name: string } } }[];
  securityContext: Record<string, unknown>;
  resources: { limits: Record<string, string>; requests: Record<string, string> };
  startupProbe?: object;
  livenessProbe?: object;
  volumeMounts?: { name: string }[];
}
interface PodSpec {
  automountServiceAccountToken: boolean;
  enableServiceLinks: boolean;
  restartPolicy?: string;
  hostNetwork?: boolean;
  securityContext: Record<string, unknown>;
  containers: Container[];
  initContainers?: Container[];
  volumes?: { name: string; secret?: { secretName: string }; hostPath?: object }[];
}
interface Resource {
  kind: string;
  metadata: { name: string; namespace?: string };
  spec: any;
}

const render = (...settings: string[]) => renderWith(settings.flatMap((s) => ["--set", s]));

function renderWith(settings: string[]): Resource[] {
  const args = ["template", "rewind", chart, "-n", "rewind", ...settings];
  const text = execFileSync("helm", args, { cwd: root, encoding: "utf8", maxBuffer: 1 << 26 });
  return parseAllDocuments(text).map((document) => document.toJS() as Resource).filter(Boolean);
}

function podsOf(resources: Resource[]) {
  return resources.flatMap(({ kind, metadata, spec }) => {
    const template = kind === "ScaledJob" ? spec.jobTargetRef.template : spec?.template;
    if (!template) return [];
    const namespace = metadata.namespace ?? "rewind";
    return [{ name: metadata.name, namespace, pod: template.spec as PodSpec }];
  });
}

/** As "npm run gke:deploy" installs it. */
const google = (host = "") =>
  renderWith(
    chartSettings(
      {
        project: "my-project",
        zone: "europe-west1-b",
        repository: "europe-west1-docker.pkg.dev/my-project/rewind/rewind",
        bucket: "my-project-recordings",
        address: "203.0.113.7",
        addressName: "rewind",
        host,
      },
      "1234567890123456789012345678901234567890",
    ),
  );

const standard = render();
const withDemo = render("demo.enabled=true");
const onGoogle = google();
const pods = podsOf(withDemo);
const containers = pods.flatMap(({ name, pod }) =>
  [...(pod.initContainers ?? []), ...pod.containers].map(
    (container) => [`${name}/${container.name}`, container, pod] as const,
  ),
);
const worker = pods.find(({ name }) => name === "worker")!.pod;
const secretsOf = ({ env = [] }: Container) =>
  env.flatMap(({ valueFrom }) => (valueFrom ? [valueFrom.secretKeyRef.name] : []));

describe("every pod", () => {
  it.each(pods.map(({ name, pod }) => [name, pod] as const))("%s is restricted", (_, pod) => {
    expect(pod.securityContext).toMatchObject({
      runAsNonRoot: true,
      seccompProfile: { type: "RuntimeDefault" },
    });
    expect(pod.securityContext.runAsUser).toBeGreaterThan(0);
    expect(pod.automountServiceAccountToken).toBe(false);
    expect(pod.enableServiceLinks).toBe(false);
    expect(pod.hostNetwork).toBeUndefined();
    expect(pod.volumes?.some((volume) => volume.hostPath)).not.toBe(true);
  });

  it.each(containers)("%s is restricted and limited", (_, container) => {
    expect(container.securityContext).toMatchObject({
      allowPrivilegeEscalation: false,
      readOnlyRootFilesystem: true,
      capabilities: { drop: ["ALL"] },
    });
    expect(container.securityContext.runAsUser).not.toBe(0);
    expect(container.resources.limits).toEqual({
      cpu: expect.stringMatching(/^\d+m?$/),
      memory: expect.stringMatching(/^\d+Mi$/),
    });
    expect(container.resources.requests.memory).toBe(container.resources.limits.memory);
  });

  it("has probes, except what waits, runs once, or is the demo's own services", () => {
    const without = containers.filter(([, c]) => !c.livenessProbe || !c.startupProbe);
    expect(without.map(([name]) => name).sort()).toEqual([
      "api/wait",
      "coordinator/wait",
      "shop-inventory/inventory",
      "shop-orders-once-latest/orders",
      "shop-orders-once-latest/wait",
      "shop-orders/orders",
      "shop-payments/payments",
    ]);
  });
});

describe("secrets", () => {
  const created = prerequisites(createPasswords()) as {
    kind: string;
    metadata: { name: string; namespace: string };
  }[];
  const available = (namespace: string) =>
    created
      .filter(({ kind, metadata }) => kind === "Secret" && metadata.namespace === namespace)
      .map(({ metadata }) => metadata.name);

  it("contains no password itself", () => {
    expect(withDemo.filter(({ kind }) => kind === "Secret")).toEqual([]);
    for (const [, { env = [] }] of containers)
      for (const { name, value } of env)
        if (/PASS|AUTH/.test(name)) expect(value).toBeUndefined();
  });

  it("uses only Secrets that k8s:up creates, in their namespace", () => {
    for (const { namespace, pod } of pods) {
      const all = [...(pod.initContainers ?? []), ...pod.containers].flatMap(secretsOf);
      const mounted = (pod.volumes ?? []).flatMap(({ secret }) => (secret ? [secret.secretName] : []));
      for (const name of [...all, ...mounted]) expect(available(namespace)).toContain(name);
    }
  });

  it("keeps the main database out of the sandbox namespace", () => {
    expect(available("rewind-sandbox")).not.toContain("rewind-postgres");
    expect(JSON.stringify(worker)).not.toMatch(/rewind-postgres|postgres\.rewind/);
  });

  it("gives the service under test nothing at all", () => {
    const service = worker.initContainers!.find(({ name }) => name === "service")!;
    expect(service.env).toBeUndefined();
    expect(service).not.toHaveProperty("envFrom");
    expect(service.volumeMounts).toEqual([{ name: "service-tmp", mountPath: "/tmp" }]);
    const shared = worker.containers[0]!.volumeMounts!.map(({ name }) => name);
    expect(shared).not.toContain("service-tmp");
    expect(worker.volumes!.every((volume) => "emptyDir" in volume)).toBe(true);
    expect(worker).not.toHaveProperty("shareProcessNamespace");
  });
});

describe("workers", () => {
  const { spec } = standard.find(({ kind }) => kind === "ScaledJob")!;

  it("start from zero, up to the limit, and are replaced only by KEDA", () => {
    expect(spec).toMatchObject({ minReplicaCount: 0, maxReplicaCount: 2 });
    expect(spec.jobTargetRef).toMatchObject({
      parallelism: 1,
      backoffLimit: 0,
      podReplacementPolicy: "Failed",
      ttlSecondsAfterFinished: 600,
    });
    expect(worker.restartPolicy).toBe("Never");
    const limited = render("workers.max=1").find(({ kind }) => kind === "ScaledJob")!;
    expect(limited.spec.maxReplicaCount).toBe(1);
  });

  it("are counted by jobs that wait and jobs that run", () => {
    expect(spec.triggers).toHaveLength(1);
    expect(spec.triggers[0]).toMatchObject({
      type: "rabbitmq",
      metadata: { protocol: "http", mode: "QueueLength", value: "1", queueName: "rewind.jobs" },
    });
    expect(spec.triggers[0].metadata).not.toHaveProperty("excludeUnacknowledged");
  });

  it("have the service and the database as sidecars", () => {
    const sidecars = worker.initContainers!.map(({ name, restartPolicy }) => [name, restartPolicy]);
    expect(sidecars).toEqual([
      ["postgres", "Always"],
      ["service", "Always"],
    ]);
  });
});

describe("the network", () => {
  it("lets sandboxes reach only RabbitMQ, Redis, recordings and DNS", () => {
    const policies = standard.filter(({ kind }) => kind === "NetworkPolicy");
    expect(policies).toHaveLength(1);
    const { metadata, spec } = policies[0]!;
    expect(metadata.namespace).toBe("rewind-sandbox");
    expect(spec.podSelector).toEqual({});
    expect(spec.policyTypes).toEqual(["Ingress", "Egress"]);
    expect(spec).not.toHaveProperty("ingress");
    const allowed = spec.egress.map(({ to, ports }: any) => {
      expect(to).toHaveLength(1);
      const labels = to[0].podSelector.matchLabels;
      const namespace = to[0].namespaceSelector.matchLabels["kubernetes.io/metadata.name"];
      const name = labels["app.kubernetes.io/name"] ?? labels["k8s-app"];
      return `${namespace}/${name}:${ports.map((p: any) => p.port)}`;
    });
    expect(allowed.sort()).toEqual([
      "kube-system/kube-dns:53,53",
      "rewind/rabbitmq:5672",
      "rewind/recordings:8080",
      "rewind/redis:6379",
    ]);
  });

  it("opens no port on the node unless asked", () => {
    const types = (resources: Resource[]) =>
      resources.filter(({ kind }) => kind === "Service").map(({ spec }) => spec.type ?? "ClusterIP");
    expect(new Set(types(withDemo))).toEqual(new Set(["ClusterIP"]));
    expect(types(render("api.nodePort=30080")).filter((type) => type === "NodePort")).toHaveLength(1);
  });
});

describe("on Google Cloud", () => {
  const cloudPods = podsOf(onGoogle);
  const all = cloudPods.flatMap(({ name, pod }) =>
    [...(pod.initContainers ?? []), ...pod.containers].map((c) => [`${name}/${c.name}`, c] as const),
  );
  const valueOf = (container: string, variable: string) =>
    all.find(([name]) => name === container)![1].env!.find(({ name }) => name === variable)?.value;
  const accountOf = (pod: string) =>
    (cloudPods.find(({ name }) => name.startsWith(pod))!.pod as { serviceAccountName?: string })
      .serviceAccountName;
  const find = (resources: Resource[], kind: string) =>
    resources.find((resource) => resource.kind === kind) as any;

  it("keeps every pod as restricted as in kind", () => {
    for (const { pod } of cloudPods) {
      expect(pod.securityContext.runAsNonRoot).toBe(true);
      expect(pod.automountServiceAccountToken).toBe(false);
    }
    for (const [, container] of all)
      expect(container.securityContext).toMatchObject({
        allowPrivilegeEscalation: false,
        readOnlyRootFilesystem: true,
      });
  });

  it("uses the published image, whatever its tag looks like", () => {
    const own = all.filter(([, { image }]) => image.includes("/rewind/rewind"));
    expect(own.length).toBeGreaterThan(5);
    for (const [, container] of own)
      expect(container).toMatchObject({
        image: "europe-west1-docker.pkg.dev/my-project/rewind/rewind:1234567890123456789012345678901234567890",
        imagePullPolicy: "IfNotPresent",
      });
  });

  it("gives access to the bucket to the recordings server and the recorder only", () => {
    expect(accountOf("recordings")).toBe("recordings");
    expect(accountOf("shop-orders-once")).toBe("recorder");
    const others = cloudPods.filter(({ name }) => !/^(recordings|shop-orders-once)/.test(name));
    for (const { pod } of others) expect(pod).not.toHaveProperty("serviceAccountName");
    expect(valueOf("recordings/recordings", "RECORDINGS_BUCKET")).toBe("my-project-recordings");
    expect(valueOf("recordings/recordings", "STORAGE_URL")).toBe("https://storage.googleapis.com");
    // Everything else reads through the recordings server.
    expect(valueOf("api/api", "STORAGE_URL")).toContain("http://recordings.rewind.");
    expect(valueOf("worker/replayer", "STORAGE_URL")).toContain("http://recordings.rewind.");
    expect(onGoogle.filter(({ kind }) => kind === "PersistentVolumeClaim")).toEqual([]);
  });

  it("lets sandboxes reach no more than in kind", () => {
    expect(find(onGoogle, "NetworkPolicy").spec).toEqual(find(standard, "NetworkPolicy").spec);
  });

  it("puts sandboxes, and nothing else, on the spot machines", () => {
    for (const { name, pod } of cloudPods) {
      const { nodeSelector, tolerations } = pod as { nodeSelector?: object; tolerations?: object[] };
      if (name !== "worker") expect([nodeSelector, tolerations]).toEqual([undefined, undefined]);
      else {
        expect(nodeSelector).toEqual({ "rewind/sandbox": "true" });
        expect(tolerations).toEqual([
          { key: "rewind/sandbox", operator: "Equal", value: "true", effect: "NoSchedule" },
        ]);
      }
    }
    expect(all.find(([name]) => name === "worker/replayer")![1].resources.requests.cpu).toBe("900m");
  });

  it("limits what visitors can use, and answers under its own address only", () => {
    expect(valueOf("api/api", "MAX_UNFINISHED_SESSIONS")).toBe("5");
    expect(valueOf("api/api", "MAX_SESSIONS_PER_HOUR")).toBe("60");
    expect(valueOf("api/api", "MAX_WATCHERS")).toBe("100");
    expect(valueOf("api/api", "ALLOWED_HOSTS")).toBe("203.0.113.7");
  });

  it("has one public address, that of the web app", () => {
    const services = onGoogle.filter(({ kind }) => kind === "Service");
    for (const { spec } of services) expect(spec.type ?? "ClusterIP").toBe("ClusterIP");
    const ingresses = onGoogle.filter(({ kind }) => kind === "Ingress") as any[];
    expect(ingresses).toHaveLength(1);
    expect(ingresses[0].spec).toEqual({
      defaultBackend: { service: { name: "api", port: { name: "http" } } },
    });
    const annotations = ingresses[0].metadata.annotations;
    expect(annotations["kubernetes.io/ingress.global-static-ip-name"]).toBe("rewind");
    // Live progress would otherwise be cut off after 30 seconds.
    expect(find(onGoogle, "BackendConfig").spec.timeoutSec).toBe(3600);
  });

  it("uses HTTPS only, once there is a domain", () => {
    expect(find(onGoogle, "ManagedCertificate")).toBeUndefined();
    const withDomain = google("rewind.example.com");
    expect(find(withDomain, "ManagedCertificate").spec.domains).toEqual(["rewind.example.com"]);
    expect(find(withDomain, "FrontendConfig").spec.redirectToHttps.enabled).toBe(true);
    const annotations = find(withDomain, "Ingress").metadata.annotations;
    expect(annotations["networking.gke.io/managed-certificates"]).toBe("api");
  });

  it("needs nothing of Google in kind", () => {
    const kinds = new Set([...standard, ...withDemo].map(({ kind }) => kind));
    for (const kind of ["Ingress", "BackendConfig", "ManagedCertificate", "ServiceAccount"])
      expect(kinds).not.toContain(kind);
  });
});

it("runs the shop's orders in a new Job for every image, because a Job cannot be changed", () => {
  const jobOf = (tag: string) =>
    render("demo.enabled=true", `image.tag=${tag}`).find(({ kind }) => kind === "Job")!.metadata.name;
  expect(jobOf("i0123456789a")).toBe("shop-orders-once-i0123456789a");
  expect(jobOf("i0123456789b")).not.toBe(jobOf("i0123456789a"));
});

it("leaves out Kafka and the demo shop by default", () => {
  expect(JSON.stringify(standard)).not.toMatch(/kafka|shop/i);
  expect(withDemo.map(({ metadata }) => metadata.name)).toContain("kafka");
});

it("pins every image", () => {
  for (const [, { image }] of containers) expect(image).toMatch(/^[\w./-]+:[\w.-]+$/);
});

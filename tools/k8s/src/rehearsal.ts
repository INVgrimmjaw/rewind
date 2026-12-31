import { APP_NAMESPACE, kubectl } from "./cluster.js";

// The settings for Google Cloud, in a kind cluster. What only Google has is left
// out: the load balancer, the spot machines, and signing in to the real bucket.

const STORAGE = { name: "fake-gcs", image: "fsouza/fake-gcs-server:1.56.1", port: 4443 };
const BUCKET = "rehearsal";

export const rehearsalSettings = [
  ...["-f", "deploy/helm/rewind/values-gke.yaml"],
  ...Object.entries({
    "image.pullPolicy": "Never",
    "ingress.enabled": "false",
    "workers.max": "2",
    "workers.cpuRequest": "20m",
    "workers.nodeSelector": "null",
    "workers.tolerations": "null",
    "storage.bucket": BUCKET,
    "storage.endpoint": `http://${STORAGE.name}:${STORAGE.port}`,
  }).flatMap(([name, value]) => ["--set", `${name}=${value}`]),
];

/** A stand-in for Cloud Storage with one empty bucket. Its files are in memory. */
export async function startFakeStorage(): Promise<void> {
  const labels = { "app.kubernetes.io/name": STORAGE.name };
  const metadata = { name: STORAGE.name, namespace: APP_NAMESPACE, labels };
  const pod = {
    apiVersion: "v1",
    kind: "Pod",
    metadata,
    spec: {
      automountServiceAccountToken: false,
      // The server would take FAKE_GCS_PORT, which Kubernetes sets, for its own setting.
      enableServiceLinks: false,
      securityContext: {
        ...{ runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000 },
        seccompProfile: { type: "RuntimeDefault" },
      },
      containers: [
        {
          name: STORAGE.name,
          image: STORAGE.image,
          args: [
            ...["-scheme", "http", "-port", String(STORAGE.port)],
            // Every directory in /data is a bucket.
            ...["-backend", "memory", "-data", "/data"],
          ],
          ports: [{ containerPort: STORAGE.port }],
          readinessProbe: { tcpSocket: { port: STORAGE.port }, periodSeconds: 1 },
          volumeMounts: [{ name: "bucket", mountPath: `/data/${BUCKET}` }],
          resources: { limits: { cpu: "500m", memory: "128Mi" } },
          securityContext: {
            allowPrivilegeEscalation: false,
            readOnlyRootFilesystem: true,
            capabilities: { drop: ["ALL"] },
          },
        },
      ],
      volumes: [{ name: "bucket", emptyDir: {} }],
    },
  };
  const service = {
    apiVersion: "v1",
    kind: "Service",
    metadata,
    spec: { selector: labels, ports: [{ port: STORAGE.port }] },
  };
  const input = JSON.stringify({ apiVersion: "v1", kind: "List", items: [pod, service] });
  await kubectl(["apply", "-f", "-"], { input });
  await kubectl(["wait", "pod", STORAGE.name, "-n", APP_NAMESPACE, "--for=condition=Ready", "--timeout=120s"]);
}

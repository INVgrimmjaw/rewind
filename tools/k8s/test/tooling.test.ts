import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { assertEnoughMemory, clusterArgs, KUBECONFIG } from "../src/cluster.js";
import { chartSettings, googleCloudFrom, publicUrl } from "../src/gke.js";
import { createPasswords, hashForRabbitmq, prerequisites } from "../src/secrets.js";

describe("the only cluster that is used", () => {
  it("is named in every call", () => {
    expect(clusterArgs("kubectl", ["get", "pods"])).toEqual([
      "--context", "kind-rewind", "--kubeconfig", KUBECONFIG, "get", "pods",
    ]);
    expect(clusterArgs("helm", ["list"]).slice(0, 2)).toEqual(["--kube-context", "kind-rewind"]);
  });

  it.each(["--context=prod", "--context", "--kube-context", "--kubeconfig=x", "-s", "--server=x"])(
    "cannot be changed with %s",
    (argument) => {
      expect(() => clusterArgs("kubectl", ["get", "pods", argument])).toThrow("not allowed");
    },
  );

  it("leaves alone what runs inside a container", () => {
    expect(() => clusterArgs("kubectl", ["exec", "a", "--", "x", "-s"])).not.toThrow();
  });

  it("is reached through these functions only", async () => {
    const source = fileURLToPath(new URL("../src/", import.meta.url));
    for (const file of await readdir(source)) {
      if (file === "cluster.ts") continue;
      const text = await readFile(source + file, "utf8");
      expect(text, file).not.toMatch(/child_process|run\(\s*"(kubectl|helm)"/);
    }
  });
});

describe("Google Cloud", () => {
  const variables = {
    GCP_PROJECT: "p",
    GCP_ZONE: "z",
    GCP_IMAGE_REPOSITORY: "r/i",
    GCP_RECORDINGS_BUCKET: "b",
    GCP_ADDRESS: "203.0.113.7",
    GCP_ADDRESS_NAME: "rewind",
  };

  it("is used by the two commands for it only", async () => {
    const source = fileURLToPath(new URL("../src/", import.meta.url));
    const users = [];
    for (const file of await readdir(source))
      if ((await readFile(source + file, "utf8")).includes("useGoogleCluster(")) users.push(file);
    expect(users.sort()).toEqual(["cluster.ts", "gke-deploy.ts", "gke-remove.ts"]);
  });

  it("says which settings are missing, but not that the domain is", () => {
    expect(() => googleCloudFrom({ ...variables, GCP_ZONE: "", GCP_ADDRESS: undefined })).toThrow(
      "Set GCP_ZONE, GCP_ADDRESS.",
    );
    expect(googleCloudFrom(variables)).toMatchObject({ project: "p", host: "" });
  });

  it("opens the app by its domain if there is one", () => {
    const allowed = (host: string) =>
      chartSettings(googleCloudFrom({ ...variables, GCP_HOST: host }), "t").find((s) =>
        s.startsWith("api.allowedHosts"),
      );
    expect(publicUrl(googleCloudFrom(variables))).toBe("http://203.0.113.7");
    expect(allowed("")).toBe("api.allowedHosts=203.0.113.7");
    expect(publicUrl(googleCloudFrom({ ...variables, GCP_HOST: "a.example" }))).toBe("https://a.example");
    expect(allowed("a.example")).toBe("api.allowedHosts=a.example");
  });
});

it("does not start a cluster on a small computer", () => {
  expect(() => assertEnoughMemory(6 * 1024 ** 3)).toThrow("needs 7 GB");
  expect(() => assertEnoughMemory(8 * 1024 ** 3)).not.toThrow();
});

describe("passwords", () => {
  it("are new for every cluster, and safe in an address", () => {
    const all = [...Object.values(createPasswords()), ...Object.values(createPasswords())];
    expect(new Set(all).size).toBe(12);
    for (const password of all) expect(password).toMatch(/^[0-9a-f]{48}$/);
  });

  it("are given to RabbitMQ in its own format", () => {
    const salt = Buffer.from("908dc60a", "hex");
    // The example in RabbitMQ's documentation.
    expect(hashForRabbitmq("test12", salt)).toBe("kI3GCqW5JLMJa4iX1lo7X4D6XbYqlLgxIs30+P6tENUV2POR");
    expect(createHash("sha256").update(salt).update("test12").digest("hex")).toMatch(/^a5b924b3/);
  });

  it("give KEDA a user that cannot read messages", () => {
    const definitions = (prerequisites(createPasswords()) as any[]).find(
      ({ metadata }) => metadata.name === "rewind-definitions",
    ).stringData["definitions.json"];
    const { users, permissions } = JSON.parse(definitions);
    expect(users.find((u: any) => u.name === "queue-monitor").tags).toEqual(["monitoring"]);
    expect(permissions.find((p: any) => p.user === "queue-monitor")).toMatchObject({
      configure: "^$", write: "^$", read: "^$",
    });
  });

  it("come with namespaces that refuse containers running as root", () => {
    const namespaces = (prerequisites(createPasswords()) as any[]).filter((r) => r.kind === "Namespace");
    expect(namespaces.map((n) => n.metadata.name)).toEqual(["rewind", "rewind-sandbox"]);
    for (const { metadata } of namespaces)
      expect(metadata.labels["pod-security.kubernetes.io/enforce"]).toBe("restricted");
  });
});

/** What deploy/terraform created. Its output "github_variables" lists the values. */
export interface GoogleCloud {
  project: string;
  zone: string;
  /** Where the image is, without a tag. */
  repository: string;
  bucket: string;
  /** The reserved public address, and its name. */
  address: string;
  addressName: string;
  /** Empty without a domain. The demo is then opened by its address, over HTTP. */
  host: string;
}

const VARIABLES = {
  project: "GCP_PROJECT",
  zone: "GCP_ZONE",
  repository: "GCP_IMAGE_REPOSITORY",
  bucket: "GCP_RECORDINGS_BUCKET",
  address: "GCP_ADDRESS",
  addressName: "GCP_ADDRESS_NAME",
  host: "GCP_HOST",
} as const;

export function googleCloudFrom(env: NodeJS.ProcessEnv): GoogleCloud {
  const entries = Object.entries(VARIABLES).map(([key, name]) => [key, env[name] ?? ""] as const);
  const missing = entries.filter(([key, value]) => value === "" && key !== "host");
  if (missing.length > 0) {
    const names = missing.map(([key]) => VARIABLES[key as keyof GoogleCloud]).join(", ");
    throw new Error(`Set ${names}. docs/deploying.md says where the values come from`);
  }
  return Object.fromEntries(entries) as unknown as GoogleCloud;
}

export const publicUrl = ({ host, address }: GoogleCloud) =>
  host ? `https://${host}` : `http://${address}`;

/** The chart's settings on Google Cloud. */
export function chartSettings(cloud: GoogleCloud, tag: string): string[] {
  const settings = {
    "image.repository": cloud.repository,
    "image.tag": tag,
    "storage.bucket": cloud.bucket,
    "ingress.addressName": cloud.addressName,
    "ingress.host": cloud.host,
    "api.allowedHosts": cloud.host || cloud.address,
  };
  return [
    ...["-f", "deploy/helm/rewind/values-gke.yaml"],
    // Text even if it looks like a number, such as a commit of digits only.
    ...Object.entries(settings).flatMap(([name, value]) => ["--set-string", `${name}=${value}`]),
  ];
}

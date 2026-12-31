import { setTimeout as sleep } from "node:timers/promises";
import { APP_NAMESPACE, assertInstalled, kubectl, useGoogleCluster } from "./cluster.js";
import { googleCloudFrom } from "./gke.js";
import { removeRewind, timed } from "./install.js";

// Removes Rewind from the cluster on Google Cloud. Run this before "terraform
// destroy": the cluster made a load balancer and disks that Terraform does not
// know, and they would stay and cost money.
const { project, zone } = googleCloudFrom(process.env);
assertInstalled("gcloud", "kubectl", "helm");
await useGoogleCluster(project, zone);
// Waits until the load balancer is gone, which Kubernetes only then calls deleted.
await removeRewind();
await timed("disks removed", async () => {
  for (let tries = 0; ; tries++) {
    const { items } = JSON.parse(await kubectl(["get", "persistentvolumes", "-o", "json"])) as {
      items: { spec: { claimRef?: { namespace: string } } }[];
    };
    if (!items.some(({ spec }) => spec.claimRef?.namespace === APP_NAMESPACE)) return;
    if (tries === 60) throw new Error("A disk is still there. Look at: kubectl get persistentvolumes");
    await sleep(5_000);
  }
});
console.log("Rewind is gone. Now run: terraform destroy");

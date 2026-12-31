import { assertInstalled, useGoogleCluster } from "./cluster.js";
import { chartSettings, googleCloudFrom, publicUrl } from "./gke.js";
import { installRewind, timed, untilAnswering } from "./install.js";

// Installs Rewind on the cluster from deploy/terraform, or updates it. The image
// must have been published with this tag.
const [tag] = process.argv.slice(2);
if (!tag) throw new Error("Give the tag of the image");
const cloud = googleCloudFrom(process.env);
assertInstalled("gcloud", "kubectl", "helm");
await useGoogleCluster(cloud.project, cloud.zone);
await installRewind(chartSettings(cloud, tag));
// Google needs a few minutes to set up a new load balancer. By its address, since
// a certificate for a domain can take up to an hour more.
await timed("reachable from the internet", () =>
  untilAnswering(cloud.host ? publicUrl(cloud) : `http://${cloud.address}/healthz`, 20 * 60).catch(
    (error) => {
      if (!cloud.host) throw error;
      console.log("  the certificate is not ready yet. That can take up to an hour");
    },
  ),
);
console.log(`Rewind is at ${publicUrl(cloud)}`);

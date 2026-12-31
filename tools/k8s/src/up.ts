import { up } from "./install.js";
import { rehearsalSettings, startFakeStorage } from "./rehearsal.js";

// Arguments go to Helm, for example: npm run k8s:up -- --set demo.enabled=true
// "--like-google-cloud" rehearses the deployment to Google Cloud instead.
const args = process.argv.slice(2);
if (args[0] === "--like-google-cloud") await up([...rehearsalSettings, ...args.slice(1)], startFakeStorage);
else await up(args);

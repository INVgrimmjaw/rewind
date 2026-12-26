import { up } from "./install.js";

// Arguments go to Helm, for example: npm run k8s:up -- --set demo.enabled=true
await up(process.argv.slice(2));

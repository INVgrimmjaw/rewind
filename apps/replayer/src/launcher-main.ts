import { once } from "node:events";
import { createLauncher } from "./launcher.js";

// The process of a sandbox's "service" container. Nothing outside the pod can
// reach it.
const server = createLauncher();
server.listen(Number(process.env.PORT ?? 7070), "127.0.0.1");
await once(server, "listening");
console.log("launcher ready");
process.once("SIGTERM", () => process.exit(0));

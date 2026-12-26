import { writeFile } from "node:fs/promises";

const FILE = "/tmp/ready";
const REFRESH_MS = 5_000;

/**
 * For health checks of processes that no one connects to. The file is refreshed
 * as long as the event loop runs, so an old one means that the process hangs.
 */
export async function reportReady(): Promise<void> {
  await writeFile(FILE, "");
  setInterval(() => writeFile(FILE, "").catch(console.error), REFRESH_MS).unref();
}

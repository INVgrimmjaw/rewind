import { createHash } from "node:crypto";
import { glob, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../", import.meta.url));

/**
 * Identifies the code that decides a verdict: the services, the packages they
 * use, the replayer and its invariants, and the installed dependencies.
 */
export async function buildHash(): Promise<string> {
  const files: string[] = [];
  const patterns = ["{services,packages}/*/dist/**/*.js", "apps/replayer/dist/**/*.js"];
  for await (const file of glob(patterns, { cwd: root })) files.push(file);
  const hash = createHash("sha256");
  for (const file of ["package-lock.json", ...files.sort()]) {
    const content = await readFile(`${root}/${file}`);
    hash.update(`${file} ${content.length}\n`).update(content);
  }
  return hash.digest("hex");
}

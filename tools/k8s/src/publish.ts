import { buildImage } from "@rewind/replayer";
import { run } from "./cluster.js";

// Builds the image and pushes it, for example:
//   npm run image:publish -- europe-west1-docker.pkg.dev/my-project/rewind/rewind 1a2b3c
const [repository, tag] = process.argv.slice(2);
if (!repository || !tag) throw new Error("Give the repository and the tag");
if (!/^[a-z0-9.:/_-]+$/.test(repository) || !/^\w[\w.-]{0,127}$/.test(tag))
  throw new Error("The repository or the tag is not valid");
const name = `${repository}:${tag}`;
await buildImage();
await run("docker", ["tag", "rewind", name]);
await run("docker", ["push", "--quiet", name]);
const digest = await run("docker", [
  ...["image", "inspect", name, "--format", "{{join .RepoDigests \"\\n\"}}"],
]);
const published = digest.split("\n").find((line) => line.startsWith(`${repository}@`));
if (!published) throw new Error(`${name} was pushed, but has no digest`);
console.log(`Published ${name}\n${published.trim()}`);

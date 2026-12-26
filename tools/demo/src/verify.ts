import { runDemo } from "./run.js";
import { freePorts } from "./stack.js";

// The milestone 2 check: the same seed, 10 times with the duplicate payment
// and 10 times without, each from empty containers. Separate Compose projects
// let a few runs share the machine without sharing any state.
const RUNS = 10;
// More than two at once saturates Docker Desktop's port forwarding on Windows.
const PARALLEL = 2;
const plan = { seed: 42, orders: 100 };

const jobs = [true, false].flatMap((duplicate) =>
  Array.from({ length: RUNS }, (_, i) => ({ duplicate, run: i + 1 })),
);
const passed = { true: 0, false: 0 };
const started = performance.now();

async function worker(id: number): Promise<void> {
  for (let job = jobs.shift(); job; job = jobs.shift()) {
    const label = `duplicate ${job.duplicate ? "on " : "off"} run ${String(job.run).padStart(2)}`;
    try {
      const { negative, problems } = await runDemo(
        { ...plan, duplicate: job.duplicate },
        { project: `rewind-verify-${id}`, ...(await freePorts()) },
      );
      if (problems.length === 0) passed[`${job.duplicate}`]++;
      console.log(
        `${label}: ${problems.length === 0 ? "PASS" : "FAIL"}  negative stock ${JSON.stringify(negative)}`,
        ...problems,
      );
    } catch (error) {
      console.log(`${label}: FAIL `, error);
    }
  }
}

await Promise.all(Array.from({ length: PARALLEL }, (_, i) => worker(i + 1)));

console.log(`\nDuplicate on:  ${passed.true}/${RUNS} went negative for the expected SKU only`);
console.log(`Duplicate off: ${passed.false}/${RUNS} never went negative`);
console.log(`Took ${Math.round((performance.now() - started) / 1000)} s`);
process.exitCode = passed.true === RUNS && passed.false === RUNS ? 0 : 1;

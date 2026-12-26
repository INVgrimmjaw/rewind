import { describe, expect, it } from "vitest";
import { WorkerWatch } from "../src/inspect.js";

const event = (type: string, name: string, phase: string) => ({
  type,
  object: { metadata: { name }, status: { phase } },
});

describe("counting workers", () => {
  it("counts pods from their creation until they have ended", () => {
    const watch = new WorkerWatch();
    watch.handle(event("ADDED", "a", "Pending"));
    watch.handle(event("MODIFIED", "a", "Running"));
    watch.handle(event("ADDED", "b", "Pending"));
    expect(watch.active).toEqual(["a", "b"]);
    watch.handle(event("MODIFIED", "a", "Succeeded"));
    watch.handle(event("DELETED", "b", "Running"));
    watch.handle(event("ADDED", "old", "Failed"));
    expect(watch.active).toEqual([]);
  });

  it("remembers the most at one time, since it was last asked", () => {
    const watch = new WorkerWatch();
    for (const name of ["a", "b", "c"]) watch.handle(event("ADDED", name, "Pending"));
    watch.handle(event("DELETED", "a", "Running"));
    expect(watch.takeMost()).toBe(3);
    expect(watch.takeMost()).toBe(2);
  });
});

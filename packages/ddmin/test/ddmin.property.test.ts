import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { ddmin, type TestFn, type Verdict } from "../src/index.js";

type Judge = (candidate: readonly number[]) => Verdict;
type Scenario = { size: number; judge: Judge };

const range = (length: number) => Array.from({ length }, (_, i) => i);

/** Small deterministic hash, used to vary verdicts and finishing order. */
const hash = (values: readonly number[], seed: number) =>
  values.reduce((h, v) => Math.imul(h ^ (v + 1), 0x01000193) >>> 0, seed >>> 0);

const size = fc.integer({ min: 1, max: 40 });

/** Fails when every needed item is present: exactly one minimal answer. */
const conjunction = size.chain((size) =>
  fc
    .subarray(range(size), { minLength: 1 })
    .map((needed) => ({ size, needed })),
);

/** Fails when any one of several needed sets is present: several answers. */
const alternatives: fc.Arbitrary<Scenario> = size.chain((size) =>
  fc
    .array(fc.subarray(range(size), { minLength: 1 }), { minLength: 1, maxLength: 4 })
    .map((causes) => ({
      size,
      judge: (candidate: readonly number[]) =>
        causes.some((cause) => cause.every((item) => candidate.includes(item)))
          ? "FAIL"
          : "PASS",
    })),
);

/** Non-monotonic: verdicts are arbitrary except for the two preconditions. */
const arbitrary: fc.Arbitrary<Scenario> = fc
  .tuple(size, fc.nat(), fc.integer({ min: 2, max: 12 }))
  .map(([size, seed, rarity]) => ({
    size,
    judge: (candidate: readonly number[]) => {
      if (candidate.length === size) return "FAIL";
      if (candidate.length === 0) return "PASS";
      const h = (hash(candidate, seed) >>> 8) % rarity;
      return h === 0 ? "FAIL" : h === 1 ? "UNRESOLVED" : "PASS";
    },
  }));

const scenario = fc.oneof(alternatives, arbitrary);
const run = ({ size, judge }: Scenario) =>
  ddmin(range(size), async (candidate) => judge(candidate));

describe("ddmin properties", () => {
  it("the result always fails", () =>
    fc.assert(
      fc.asyncProperty(scenario, async (s) => {
        expect(s.judge(await run(s))).toBe("FAIL");
      }),
    ));

  it("the result is 1-minimal", () =>
    fc.assert(
      fc.asyncProperty(scenario, async (s) => {
        const result = await run(s);
        for (const i of result.keys()) {
          expect(s.judge(result.toSpliced(i, 1))).not.toBe("FAIL");
        }
      }),
    ));

  it("candidates and result keep the original order", () =>
    fc.assert(
      fc.asyncProperty(scenario, async ({ size, judge }) => {
        // Items are 0..size-1, so original order means strictly increasing.
        const expectOrdered = (list: readonly number[]) =>
          expect(list.every((v, i) => i === 0 || list[i - 1]! < v)).toBe(true);
        const result = await ddmin(range(size), async (candidate) => {
          expectOrdered(candidate);
          return judge(candidate);
        });
        expectOrdered(result);
      }),
    ));

  it("finds the exact answer when there is only one", () =>
    fc.assert(
      fc.asyncProperty(conjunction, async ({ size, needed }) => {
        const judge: Judge = (candidate) =>
          needed.every((item) => candidate.includes(item)) ? "FAIL" : "PASS";
        expect(await run({ size, judge })).toEqual(needed);
      }),
    ));

  it("takes the same path whatever order tests finish in", () =>
    fc.assert(
      fc.asyncProperty(scenario, fc.nat(), async ({ size, judge }, seed) => {
        const trace = async (delay: (candidate: readonly number[]) => number) => {
          const tested: string[] = [];
          const test: TestFn<number> = async (candidate) => {
            tested.push(candidate.join());
            for (let i = delay(candidate); i > 0; i--) await Promise.resolve();
            return judge(candidate);
          };
          const result = await ddmin(range(size), test);
          return { tested, result };
        };
        const immediate = await trace(() => 0);
        const shuffled = await trace((candidate) => hash(candidate, seed) % 20);
        expect(shuffled).toEqual(immediate);
      }),
    ));
});

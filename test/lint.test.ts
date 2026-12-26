import { ESLint } from "eslint";
import { describe, expect, it } from "vitest";

const eslint = new ESLint();
const lint = async (code: string, filePath = "services/orders/src/example.ts") =>
  (await eslint.lintText(code, { filePath }))[0]?.messages ?? [];

describe("ESLint rule for service handlers", () => {
  it.each([
    "Date.now();",
    "new Date();",
    "Date();",
    "const { now } = Date;",
    "Math.random();",
    "crypto.randomUUID();",
    'import { randomUUID } from "node:crypto";',
    "// eslint-disable-next-line\nDate.now();",
  ])("bans %s", async (code) => {
    const messages = await lint(code);
    expect(messages.map((m) => m.message).join()).toMatch(/Use ctx\.(now|id)\(\)/);
  });

  it("allows ctx.now() and ctx.id(), in TypeScript", async () => {
    expect(await lint("const at: Date = ctx.now();\nconst id: string = ctx.id();")).toEqual([]);
  });
});

import { execFile } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { Engine } from "@rewind/coordinator";
import { LocalStorage, readRecording } from "@rewind/recordings";
import { buildImage } from "@rewind/replayer";
import { chromium, type Page } from "playwright-core";
import { findFreePorts } from "./stack.js";

// The milestone 5 check: can a new user find the bug without the terminal? It
// starts Rewind with no data, then uses the web app in a real browser. It only
// does what a person can do. It never calls the API.

const small = { id: "sample-small", total: 86, seqs: [7, 15, 35, 36] };
const large = { id: "sample-large", total: 5088, seqs: [365, 2316, 4244, 4245] };
const MINUTE = 60_000;
const phone = { width: 360, height: 740 };
const desktop = { width: 1280, height: 860 };

const { values } = parseArgs({ options: { browser: { type: "string", default: "msedge" } } });
const root = fileURLToPath(new URL("../../../", import.meta.url));
const work = `${root}.rewind/web-verify`;
const recordingsDirectory = `${work}/recordings`;
const run = promisify(execFile);
const { log } = console;
const failures: string[] = [];
const started = performance.now();

const [rabbitmqPort, redisPort, postgresPort, webPort] = await findFreePorts(4);
const engine = new Engine({
  project: "rewind-verify-web",
  rabbitmqPort: rabbitmqPort!,
  redisPort: redisPort!,
  postgresPort: postgresPort!,
  webPort: webPort!,
  recordingsDirectory,
});

await rm(work, { recursive: true, force: true });
await mkdir(recordingsDirectory, { recursive: true });
await buildImage();
const browser = await chromium.launch({ channel: values.browser });
try {
  // The same steps as "npm run rewind:up", with containers of its own.
  await engine.down({ volumes: true });
  await engine.addSamples();
  await engine.up(4);
  log(`Rewind is ready after ${seconds()} s`);

  const context = await browser.newContext({ viewport: desktop });
  context.setDefaultTimeout(20_000);
  const page = await context.newPage();
  /** Script errors, and files that the content security policy blocks. */
  const problems: string[] = [];
  let expectErrors = false;
  page.on("pageerror", (error) => problems.push(String(error)));
  page.on("console", (message) => {
    if (message.type() === "error" && !expectErrors) problems.push(message.text());
  });

  await findSmall(page);
  await watchReloadAndCancel(page);
  await findLarge(page);
  await useKeyboardOnPhone(page);
  expectErrors = true; // The browser logs every answer that is an error.
  await openWhatIsMissing(page);
  check("the browser reported no errors", problems.length === 0, problems.join("; "));
} catch (error) {
  failures.push(`stopped by an error: ${error}`);
  log(error);
} finally {
  await browser.close();
  await engine.down({ volumes: true });
}
log(`\n${failures.length === 0 ? "PASS" : `FAIL:\n  ${failures.join("\n  ")}`}`);
log(`Took ${seconds()} s. Screenshots are in .rewind/web-verify`);
process.exitCode = failures.length === 0 ? 0 : 1;

async function findSmall(page: Page): Promise<void> {
  log("\nA new user finds the bug");
  await page.goto(engine.urls.web);
  await page.getByRole("link", { name: small.id }).waitFor();
  check("both samples are listed", (await page.locator(".recordings li").count()) === 2);
  check(
    "nothing is known about them yet",
    (await page.getByText("Not checked yet").count()) === 2,
  );
  await picture(page, "1-recordings");

  await page.getByRole("link", { name: small.id }).click();
  await page.locator(".messages li").first().waitFor();
  await page.getByRole("button", { name: /Delivered before/ }).click();
  await page.locator(".messages li").nth(1).waitFor({ state: "detached" });
  const duplicates = await seqsIn(page, ".messages li");
  check("the timeline marks the duplicate", String(duplicates) === "36", String(duplicates));
  await page.getByRole("button", { name: /Delivered before/ }).click();
  await page.getByLabel("Order or SKU").fill("order-0003");
  await page.getByText("1–3 of 3 messages").waitFor();
  const related = await seqsIn(page, ".messages li");
  check("messages can be found by order", String(related) === "15,35,36", String(related));
  await page.getByLabel("Order or SKU").fill("");
  await page.locator(".messages li").nth(40).waitFor();
  await picture(page, "2-timeline");

  await findCause(page, small, 5);
  await picture(page, "3-result");

  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("link", { name: "Download 4 messages" }).click(),
  ]);
  const file = `${work}/${download.suggestedFilename()}`;
  await download.saveAs(file);
  const messages = await readRecording(new LocalStorage("."), new URL(`file:///${file}`).href);
  const seqs = messages.map(({ seq }) => seq);
  check("the download has these messages", String(seqs) === String(small.seqs), String(seqs));
  const replayer = `${root}apps/replayer/dist/in-container.js`;
  const { code, stdout } = await run(process.execPath, [replayer, file], { cwd: root }).then(
    (done) => ({ code: 0, stdout: done.stdout }),
    (error) => ({ code: error.code as number, stdout: String(error.stdout) }),
  );
  check(
    "replaying the download breaks the rule again",
    code === 1 && stdout.includes("At seq 36:"),
    `exit code ${code}, ${stdout.trim().split("\n").at(1)}`,
  );

  await page.getByRole("link", { name: "Rewind" }).click();
  await page.getByText("onHand of SKU-0002 is -1").waitFor();
  check("the list now shows what is broken", true);
}

async function watchReloadAndCancel(page: Page): Promise<void> {
  log("\nA long search can be watched, reloaded and cancelled");
  await page.getByRole("link", { name: large.id }).click();
  await page.getByText("Options").click();
  await page.getByLabel(/Search all messages/).check();
  await page.getByRole("button", { name: "Find the cause" }).click();
  const left = async () => {
    const title = await page.getByRole("heading", { level: 1 }).textContent();
    const match = title?.match(/^([\d,]+) of 5,088 messages could/);
    return match ? Number(match[1]!.replace(",", "")) : undefined;
  };
  await until(async () => (await left()) === large.total, 5);
  await page.waitForTimeout(1_000); // For the drawing.
  const lit = await colouredPixels(page);

  // Several steps, so that this is more than one lucky picture.
  const seen = [large.total];
  await until(async () => {
    const now = await left();
    if (now !== undefined && now !== seen.at(-1)) seen.push(now);
    return seen.length >= 4;
  }, 10);
  await page.waitForTimeout(1_000);
  const fewer = await colouredPixels(page);
  check(
    "fewer and fewer messages are left",
    seen.every((n, index) => index === 0 || n < seen[index - 1]!),
    seen.join(" > "),
  );
  check("the others fade in the picture", fewer < lit * 0.8, `${lit} > ${fewer} coloured pixels`);
  check("replays are counted", (await figure(page, "Replays run")) > 0);
  await picture(page, "4-live-search");

  const before = seen.at(-1)!;
  await page.reload();
  await until(async () => (await left()) !== undefined, 1);
  const after = (await left())!;
  check("a reload continues where the search is", after <= before, `${before} > ${after}`);

  await page.getByRole("button", { name: "Cancel search" }).click();
  await page.getByRole("heading", { name: "The search was cancelled" }).waitFor();
  check("it can be cancelled", true);
  await page.getByRole("link", { name: "Search again" }).click();
}

async function findLarge(page: Page): Promise<void> {
  log("\nA recording of 5,088 messages");
  await page.locator(".messages li").first().waitFor();
  await picture(page, "5-large-timeline");
  await findCause(page, large, 15);
  await picture(page, "6-large-result");
}

async function useKeyboardOnPhone(page: Page): Promise<void> {
  log("\nOn a phone, with only the keyboard");
  await page.setViewportSize(phone);
  await page.goto(engine.urls.web);
  await page.getByRole("link", { name: small.id }).waitFor();
  await fits(page, "recordings");
  await tabTo(page, small.id);
  await page.keyboard.press("Enter");
  await page.locator(".messages li").first().waitFor();
  await fits(page, "timeline");
  await picture(page, "7-phone-timeline");
  await tabTo(page, "Find the cause");
  await page.keyboard.press("Enter");
  await resultOf(page, small, 5);
  await fits(page, "result");
  await picture(page, "8-phone-result");
  await page.emulateMedia({ colorScheme: "dark" });
  await picture(page, "9-phone-dark");
  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize(desktop);
}

async function openWhatIsMissing(page: Page): Promise<void> {
  log("\nAddresses that lead nowhere");
  for (const [path, message] of [
    ["/recordings/nope", "There is no such recording"],
    ["/sessions/nope", "There is no such session"],
    ["/nope", "There is nothing at this address"],
  ] as const) {
    await page.goto(engine.urls.web + path);
    await page.getByText(message).waitFor();
    check(`${path} says so`, true);
  }
}

type Expected = typeof small;

async function findCause(page: Page, expected: Expected, minutes: number): Promise<void> {
  await page.getByRole("button", { name: "Find the cause" }).click();
  await resultOf(page, expected, minutes);
}

async function resultOf(page: Page, { seqs, total }: Expected, minutes: number): Promise<void> {
  const from = performance.now();
  const ended = page.getByRole("link", { name: /^(Download|Search again)/ });
  await ended.waitFor({ timeout: minutes * MINUTE });
  const title = await page.getByRole("heading", { level: 1 }).textContent();
  const wanted = `${seqs.length} of ${total.toLocaleString("en")} messages are enough to break it`;
  check(
    "the search finds the cause",
    title === wanted,
    `"${title}", after ${Math.round((performance.now() - from) / 1000)} s`,
  );
  const found = await seqsIn(page, ".cause li");
  check("it is the known one", String(found) === String(seqs), `messages ${found.join(", ")}`);
  const stock = await page.locator(".cause dl div:first-child dd").allTextContents();
  check("the stock after each is shown", stock.join(" ") === "1 1 0 −1", stock.join(" "));
}

async function seqsIn(page: Page, selector: string): Promise<number[]> {
  const rows = await page.locator(selector).all();
  return Promise.all(rows.map(async (row) => Number(await row.getAttribute("data-seq"))));
}

async function figure(page: Page, name: string): Promise<number> {
  const text = await page.locator(".numbers div", { hasText: name }).locator("dd").textContent();
  return Number(text!.replace(",", ""));
}

/** What the picture shows, not what the page knows. Faded dots are grey. */
function colouredPixels(page: Page): Promise<number> {
  return page.locator("canvas").evaluate((element) => {
    const canvas = element as unknown as {
      width: number;
      height: number;
      getContext(type: "2d"): {
        getImageData(x: number, y: number, w: number, h: number): { data: Uint8ClampedArray };
      };
    };
    const { data } = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height);
    let coloured = 0;
    for (let i = 0; i < data.length; i += 4) {
      const [r, g, b] = [data[i]!, data[i + 1]!, data[i + 2]!];
      if (Math.max(r, g, b) - Math.min(r, g, b) > 60) coloured++;
    }
    return coloured;
  });
}

async function tabTo(page: Page, name: string): Promise<void> {
  for (let presses = 0; presses < 40; presses++) {
    await page.keyboard.press("Tab");
    if ((await page.locator(":focus").textContent())?.trim() === name) return;
  }
  throw new Error(`"${name}" cannot be reached with the Tab key`);
}

async function fits(page: Page, screen: string): Promise<void> {
  const width = await page.locator("html").evaluate((html) => html.scrollWidth);
  check(`the ${screen} screen fits`, width <= phone.width, `${width} of ${phone.width} px`);
}

async function picture(page: Page, name: string): Promise<void> {
  await page.waitForTimeout(900); // Until the marks have faded.
  await page.screenshot({ path: `${work}/${name}.png`, fullPage: name.includes("result") });
}

async function until(done: () => Promise<boolean>, minutes: number): Promise<void> {
  const end = performance.now() + minutes * MINUTE;
  while (!(await done())) {
    if (performance.now() > end) throw new Error(`Nothing happened for ${minutes} minutes`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

function check(what: string, ok: boolean, detail = ""): void {
  log(`  ${ok ? "ok  " : "FAIL"} ${what}${detail && `: ${detail}`}`);
  if (!ok) failures.push(what);
}

function seconds(): number {
  return Math.round((performance.now() - started) / 1000);
}

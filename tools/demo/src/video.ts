import { execFile } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { Engine } from "@rewind/coordinator";
import { buildImage } from "@rewind/replayer";
import { chromium, type Locator, type Page } from "playwright-core";
import { findFreePorts } from "./stack.js";

// Records the demo video. It starts Rewind with its samples, finds the bug in a
// real browser, and turns what the browser showed into .rewind/video/demo.mp4.
// It needs ffmpeg. Nothing is staged: the search really runs, and the part that is
// shown faster says so.

const SPEED = 5;
const MINUTE = 60_000;
const SIZE = { width: 1280, height: 720 };

const { values } = parseArgs({ options: { browser: { type: "string", default: "msedge" } } });
const work = fileURLToPath(new URL("../../../.rewind/video", import.meta.url));
const run = promisify(execFile);
const { log } = console;

/** What the browser showed, and from when. */
const frames: { file: string; at: number }[] = [];
const writing: Promise<void>[] = [];
/** The part that is shown faster. */
const fast = { from: Infinity, to: Infinity };

const [rabbitmqPort, redisPort, postgresPort, webPort] = await findFreePorts(4);
const engine = new Engine({
  project: "rewind-video",
  rabbitmqPort: rabbitmqPort!,
  redisPort: redisPort!,
  postgresPort: postgresPort!,
  webPort: webPort!,
  recordingsDirectory: `${work}/recordings`,
});

await rm(work, { recursive: true, force: true });
await mkdir(`${work}/recordings`, { recursive: true });
await mkdir(`${work}/frames`);
await buildImage();
const browser = await chromium.launch({ channel: values.browser });
try {
  await engine.down({ volumes: true });
  await engine.addSamples();
  await engine.up(3);
  // The captions have styles of their own, which the web app's policy forbids.
  const page = await browser.newPage({ viewport: SIZE, bypassCSP: true, colorScheme: "light" });
  page.setDefaultTimeout(20_000);
  await page.goto(engine.urls.web);
  await page.getByRole("link", { name: "sample-large" }).waitFor();
  await page.screencast.start({ size: SIZE, quality: 95, onFrame: keep });
  await page.screencast.showActions({ duration: 700, style: { title: "display: none" } });
  await tell(page);
  await page.screencast.stop();
  await Promise.all(writing);
} finally {
  await browser.close();
  await engine.down({ volumes: true });
}
await makeVideo();

async function tell(page: Page): Promise<void> {
  await card(page, "Rewind", "Finds the exact messages that caused a bug in a system of microservices", 5);
  await caption(page, "Rewind records every message that a service receives.", 4);
  await page.getByRole("link", { name: "sample-large" }).click();
  await page.locator(".messages li").first().waitFor();
  await caption(page, "These are 5,088 messages. Somewhere among them, the stock of a product fell below zero.", 5);
  const reading = caption(page, "Which messages caused that?", 4);
  await scroll(page, 900, 2.5);
  await reading;
  await scroll(page, -900, 0.6);

  await page.getByText("Options").click();
  await page.getByLabel(/Search all messages/).check();
  await caption(page, "Rewind replays them in isolated copies of the service, each time without some of them.", 5);
  await page.getByRole("button", { name: "Find the cause" }).click();
  await page.getByRole("button", { name: "Cancel search" }).waitFor();
  await page.mouse.move(SIZE.width - 1, SIZE.height - 1);
  const searching = await show(page, `Messages that are not needed for the bug fade away. Shown ${SPEED} times faster.`);
  fast.from = Date.now();
  await page.getByRole("link", { name: /^Download/ }).waitFor({ timeout: 15 * MINUTE });
  fast.to = Date.now();
  await searching.dispose();

  await caption(page, "4 of them are enough to break it.", 4);
  const steps = page.locator(".cause li");
  await steps.first().evaluate((step) => step.scrollIntoView({ block: "start", behavior: "smooth" }));
  await page.waitForTimeout(700);
  const story = [
    "One item comes into stock.",
    "An order reserves it.",
    "The order is paid, and the item leaves the stock.",
    "The same payment is delivered again. Now the stock is −1.",
  ];
  for (const [index, text] of story.entries()) await point(page, steps.nth(index), text, index === 3 ? 5 : 3);
  await caption(page, "Without any one of the four, the bug does not happen.", 4);
  await page.evaluate("scrollTo({ top: 0, behavior: 'smooth' })");
  await page.waitForTimeout(700);
  await point(page, page.getByRole("link", { name: /^Download/ }), "They can be downloaded, and replayed as a test.", 4);
  await card(page, "Rewind", "Runs with Docker Compose or on Kubernetes. The README explains how.", 4);
}

function keep({ data, timestamp }: { data: Buffer; timestamp: number }): void {
  const file = `frames/${String(frames.length).padStart(6, "0")}.jpg`;
  frames.push({ file, at: timestamp });
  writing.push(writeFile(`${work}/${file}`, data));
}

function show(page: Page, text: string) {
  return page.screencast.showOverlay(
    `<div style="position: fixed; left: 0; right: 0; bottom: 28px; display: flex; justify-content: center">
      <p style="margin: 0; max-width: 1000px; padding: 14px 26px; border-radius: 8px; background: #ffd84d;
        color: #101214; font: 640 27px/1.3 'Archivo Variable', sans-serif; text-align: center;
        box-shadow: 0 4px 24px rgb(0 0 0 / 35%)">${text}</p>
    </div>`,
  );
}

async function caption(page: Page, text: string, seconds: number): Promise<void> {
  const overlay = await show(page, text);
  await page.waitForTimeout(seconds * 1000);
  await overlay.dispose();
}

/** A caption about one part of the page. */
async function point(page: Page, target: Locator, text: string, seconds: number): Promise<void> {
  const outline = (style: string) =>
    target.evaluate((element, value) => element.setAttribute("style", value), style);
  await outline("outline: 5px solid #ffd84d; outline-offset: 6px");
  await caption(page, text, seconds);
  await outline("");
}

/** A title that covers the page. */
async function card(page: Page, title: string, text: string, seconds: number): Promise<void> {
  const overlay = await page.screencast.showOverlay(
    `<div style="position: fixed; inset: 0; display: flex; flex-direction: column; justify-content: center;
      gap: 20px; padding: 0 110px; background: #101214; color: #f1f2f3; font-family: 'Archivo Variable', sans-serif">
      <p style="margin: 0; font-size: 92px; font-weight: 760; line-height: 1">${title}</p>
      <p style="margin: 0; max-width: 900px; font-size: 34px; line-height: 1.35">${text}</p>
    </div>`,
  );
  await page.waitForTimeout(seconds * 1000);
  await overlay.dispose();
}

async function scroll(page: Page, distance: number, seconds: number): Promise<void> {
  const steps = Math.round(seconds * 30);
  for (let step = 0; step < steps; step++) {
    await page.mouse.wheel(0, distance / steps);
    await page.waitForTimeout(1000 / 30);
  }
}

async function makeVideo(): Promise<void> {
  const seconds = (from: number, to: number) => {
    const quick = Math.max(0, Math.min(to, fast.to) - Math.max(from, fast.from));
    return (to - from - quick + quick / SPEED) / 1000;
  };
  const first = frames[0]!.at;
  const last = frames.at(-1)!;
  // ffmpeg needs the last picture twice to show it for a time.
  const list = frames.flatMap(({ file, at }, index) => [
    `file ${file}`,
    `duration ${seconds(at, frames[index + 1]?.at ?? at + 1000).toFixed(4)}`,
  ]);
  await writeFile(`${work}/frames.txt`, [...list, `file ${last.file}`, ""].join("\n"));
  const ffmpeg = (...args: string[]) =>
    run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], { cwd: work });
  await ffmpeg(
    ...["-f", "concat", "-i", "frames.txt", "-vf", "fps=30,format=yuv420p"],
    ...["-c:v", "libx264", "-crf", "21", "-preset", "slow", "-movflags", "+faststart", "demo.mp4"],
  );
  const searching = seconds(first, fast.from);
  const searched = seconds(fast.from, fast.to);
  // For the README: the search in about 8 seconds, then the result.
  const quicker = Math.max(1, searched / 8);
  await ffmpeg(
    ...["-ss", String(searching), "-t", String(searched + 2 * quicker), "-i", "demo.mp4"],
    "-vf",
    `setpts=PTS/${quicker},fps=8,scale=800:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=64[p];[b][p]paletteuse=dither=none`,
    "demo.gif",
  );
  log(`${frames.length} pictures. The search took ${((fast.to - fast.from) / 1000).toFixed(1)} s`);
  log(`The video takes ${seconds(first, last.at).toFixed(0)} s, with the search from ${searching.toFixed(1)} s to ${(searching + searched).toFixed(1)} s`);
}

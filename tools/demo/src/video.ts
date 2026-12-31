import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Engine } from "@rewind/coordinator";
import { buildImage } from "@rewind/replayer";
import { chromium, type Locator, type Page } from "playwright-core";
import { findFreePorts } from "./stack.js";

// Records the demo video. It starts Rewind with its samples, finds the bug in a
// real browser, and turns what the browser showed into .rewind/video/demo.mp4.
// It needs ffmpeg. Nothing is staged: the search really runs, and the part that is
// shown faster says so.

const SPEED = 5;
const FPS = 30;
const MINUTE = 60_000;
const SIZE = { width: 1280, height: 720 };

const { values } = parseArgs({ options: { browser: { type: "string", default: "msedge" } } });
const work = fileURLToPath(new URL("../../../.rewind/video", import.meta.url));
const { log } = console;

/** What the browser showed, and from when. */
const frames: { file: string; at: number }[] = [];
const writing: Promise<void>[] = [];
/** When the title was first shown. The video starts there. */
let begin = 0;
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
  await scroll(page, 900, 3);
  await reading;
  await scroll(page, 0, 0.6);

  await page.getByText("Options").click();
  await page.getByLabel(/Search all messages/).check();
  await caption(page, "Rewind replays them in isolated copies of the service, each time without some of them.", 5);
  await page.getByRole("button", { name: "Find the cause" }).click();
  await page.getByRole("button", { name: "Cancel search" }).waitFor();
  await page.mouse.move(SIZE.width - 1, SIZE.height - 1);
  await scroll(page, 190, 0.5); // To see both the number and the messages.
  const searching = await show(page, `Messages that are not needed for the bug fade away. Shown ${SPEED} times faster.`);
  fast.from = Date.now();
  await page.getByRole("link", { name: /^Download/ }).waitFor({ timeout: 15 * MINUTE });
  fast.to = Date.now();
  await searching.dispose();
  await scroll(page, 0, 0.5);

  await caption(page, "4 of them are enough to break it.", 4);
  const steps = page.locator(".cause li");
  await scroll(page, 290, 0.7);
  const story = [
    "One item comes into stock.",
    "An order reserves it.",
    "The order is paid, and the item leaves the stock.",
    "The same payment is delivered again. Now the stock is −1.",
  ];
  for (const [index, text] of story.entries()) await point(page, steps.nth(index), text, index === 3 ? 5 : 3);
  await caption(page, "Without any one of the four, the bug does not happen.", 4);
  await scroll(page, 0, 0.7);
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
  begin ||= Date.now() + 200;
  await page.waitForTimeout(seconds * 1000);
  await overlay.dispose();
}

/** Not with the mouse wheel, because the drawn pointer makes every step wait. */
async function scroll(page: Page, top: number, seconds: number): Promise<void> {
  // Text, because this project has no types for the browser's functions.
  await page.evaluate(`new Promise((resolve) => {
    const from = scrollY;
    const started = performance.now();
    const step = () => {
      const part = Math.min(1, (performance.now() - started) / ${seconds * 1000});
      scrollTo(0, from + (${top} - from) * part * part * (3 - 2 * part));
      if (part < 1) requestAnimationFrame(step);
      else resolve();
    };
    step();
  })`);
}

async function makeVideo(): Promise<void> {
  frames.sort((a, b) => a.at - b.at);
  /** Where a moment is in the video, in seconds. */
  const position = (at: number) => {
    const quick = Math.max(0, Math.min(at, fast.to) - fast.from);
    return (at - begin - quick + quick / SPEED) / 1000;
  };
  const length = position(frames.at(-1)!.at);
  await ffmpeg(
    pictures(position, length),
    ...["-f", "image2pipe", "-c:v", "mjpeg", "-framerate", String(FPS), "-i", "-", "-vf", "format=yuv420p"],
    ...["-c:v", "libx264", "-crf", "21", "-preset", "slow", "-movflags", "+faststart", "demo.mp4"],
  );
  // For the README: the search in about 8 seconds, then the result.
  const [from, to] = [position(fast.from), position(fast.to)];
  const quicker = Math.max(1, (to - from) / 8);
  await ffmpeg(
    [],
    ...["-ss", String(from), "-t", String(to - from + 2 * quicker), "-i", "demo.mp4", "-vf"],
    `setpts=PTS/${quicker},fps=8,scale=800:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=64[p];[b][p]paletteuse=dither=none`,
    "demo.gif",
  );
  log(`${frames.length} pictures. The search took ${((fast.to - fast.from) / 1000).toFixed(1)} s`);
  log(`The video takes ${length.toFixed(0)} s, with the search from ${from.toFixed(1)} s to ${to.toFixed(1)} s`);
}

/** The browser sends a picture when something changed. A video needs a steady number. */
async function* pictures(position: (at: number) => number, length: number): AsyncGenerator<Buffer> {
  let index = -1;
  let picture = Buffer.alloc(0);
  for (let tick = 0; tick < length * FPS; tick++) {
    const before = index;
    while (index + 1 < frames.length && position(frames[index + 1]!.at) <= tick / FPS) index++;
    if (index !== before) picture = await readFile(`${work}/${frames[index]!.file}`);
    yield picture;
  }
}

async function ffmpeg(input: AsyncIterable<Buffer> | Iterable<Buffer>, ...args: string[]): Promise<void> {
  const child = spawn("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], {
    cwd: work,
    stdio: ["pipe", "inherit", "inherit"],
  });
  const ended = once(child, "close");
  // If ffmpeg stops early, its exit code says more than the broken pipe.
  await pipeline(input, child.stdin).catch(() => {});
  const [code] = await ended;
  if (code !== 0) throw new Error(`ffmpeg failed with code ${code}`);
}

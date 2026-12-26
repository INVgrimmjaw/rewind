import { chromium, type Browser, type Page } from "playwright-core";
import { root, WEB_PORT } from "./cluster.js";

const MINUTE = 60_000;

export const small = { id: "sample-small", total: 86, seqs: [7, 15, 35, 36], minutes: 8 };
export const large = { id: "sample-large", total: 5088, seqs: [365, 2316, 4244, 4245], minutes: 12 };
export type Sample = typeof small;

export interface Shown {
  title: string;
  seqs: number[];
  /** The stock after each message. */
  stock: string;
}

/** The web app in a real browser. It does only what a person can do. */
export class WebApp {
  readonly #browser: Browser;
  readonly page: Page;

  private constructor(browser: Browser, page: Page) {
    this.#browser = browser;
    this.page = page;
  }

  static async open(channel: string): Promise<WebApp> {
    const browser = await chromium.launch({ channel });
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    page.setDefaultTimeout(30_000);
    return new WebApp(browser, page);
  }

  async listed(): Promise<string[]> {
    await this.page.goto(`http://localhost:${WEB_PORT}`);
    await this.page.locator(".recordings li a").first().waitFor();
    return this.page.locator(".recordings li a").allTextContents();
  }

  /** Presses "Find the cause" and returns the ID of the search. */
  async startSearch(
    { id }: Pick<Sample, "id">,
    { everything = false, reuse = true } = {},
  ): Promise<string> {
    const { page } = this;
    await page.goto(`http://localhost:${WEB_PORT}`);
    await page.getByRole("link", { name: id }).click();
    await page.locator(".messages li").first().waitFor();
    await page.getByText("Options").click();
    await page.getByLabel(/Search all messages/).setChecked(everything);
    await page.getByLabel(/Reuse the results/).setChecked(reuse);
    await page.getByRole("button", { name: "Find the cause" }).click();
    await page.waitForURL(/\/sessions\//);
    return decodeURIComponent(new URL(page.url()).pathname.split("/").at(-1)!);
  }

  /** Waits for the search that is open to end, and reads the screen. */
  async result({ minutes }: Pick<Sample, "minutes">): Promise<Shown> {
    const { page } = this;
    const ended = page.getByRole("link", { name: /^(Download|Search again)/ });
    await ended.waitFor({ timeout: minutes * MINUTE });
    const rows = await page.locator(".cause li").all();
    return {
      title: (await page.getByRole("heading", { level: 1 }).textContent()) ?? "",
      seqs: await Promise.all(rows.map(async (row) => Number(await row.getAttribute("data-seq")))),
      stock: (await page.locator(".cause dl div:first-child dd").allTextContents()).join(" "),
    };
  }

  async cancel(): Promise<void> {
    await this.page.getByRole("button", { name: "Cancel search" }).click();
    await this.page
      .getByRole("heading", { name: "The search was cancelled" })
      .waitFor({ timeout: 2 * MINUTE });
  }

  async picture(name: string): Promise<void> {
    await this.page.screenshot({ path: `${root}.rewind/k8s/failure/${name}.png` });
  }

  async close(): Promise<void> {
    await this.#browser.close();
  }
}

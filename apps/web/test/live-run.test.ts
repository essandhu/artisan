import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import { chromium, type Browser, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

// The whole screen in a real browser, on a real server.

const require = createRequire(import.meta.url);
const web = fileURLToPath(new URL("..", import.meta.url));
const next = require.resolve("next/dist/bin/next");
const env = { ...process.env, NODE_ENV: "production" as const, NEXT_TELEMETRY_DISABLED: "1" };

let server: ChildProcess | undefined;
let browser: Browser | undefined;
let address: string;

beforeAll(async () => {
  const build = spawnSync(process.execPath, [next, "build"], { cwd: web, env, encoding: "utf8" });
  if (build.status !== 0) throw new Error(`The build failed:\n${build.stdout}${build.stderr}`);

  // Port 0 lets the system pick a free one, which the server then prints.
  const started = spawn(process.execPath, [next, "start", "-p", "0", "-H", "127.0.0.1"], {
    cwd: web,
    env,
    stdio: ["ignore", "pipe", "inherit"],
  });
  server = started;
  address = await new Promise<string>((resolve, reject) => {
    let output = "";
    started.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      const found = /http:\/\/127\.0\.0\.1:\d+/.exec(output);
      if (found && output.includes("Ready")) resolve(found[0]);
    });
    started.on("exit", () => {
      reject(new Error(`The server stopped:\n${output}`));
    });
  });
  browser = await chromium.launch();
}, 180_000);

afterAll(async () => {
  await browser?.close();
  server?.kill();
});

/** Each test gets its own page, so that they can run at the same time. */
const it = test.extend<{ page: Page }>({
  page: async ({ task }, provide) => {
    if (!browser) throw new Error("The browser did not start");
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    page.setDefaultTimeout(20_000);
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text());
    });
    await provide(page);
    await page.close();
    expect(errors, `errors in the browser during "${task.name}"`).toEqual([]);
  },
});

const open = (page: Page, name: string, speed: number) =>
  page.goto(`${address}/recordings/${name}?speed=${String(speed)}`);
const headline = (page: Page, name: string | RegExp) =>
  page.getByRole("heading", { level: 1, name }).waitFor();
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

const problemsForAccessibility = async (page: Page) => {
  await page.evaluate(await readFile(require.resolve("axe-core/axe.min.js"), "utf8"));
  return page.evaluate(async () => {
    const { axe } = window as unknown as { axe: typeof import("axe-core") };
    const { violations } = await axe.run();
    return violations.map(({ id, nodes }) => `${id}: ${nodes.map((n) => n.html).join(" ")}`);
  });
};

/** Presses Tab until the wanted element has the focus, as someone without a mouse would. */
const tabTo = async (page: Page, name: string) => {
  for (let i = 0; i < 40; i += 1) {
    await page.keyboard.press("Tab");
    const focused = await page.evaluate(() => document.activeElement?.textContent.trim());
    if (focused === name) return;
  }
  throw new Error(`Tab never reached ${name}`);
};
const focusedText = (page: Page) => page.evaluate(() => document.activeElement?.textContent);

describe.concurrent("a recorded run", { timeout: 60_000 }, () => {
  it("can be followed from the list to its pull request", async ({ page }) => {
    await page.goto(address);
    await page.getByRole("link", { name: "Add CSV export to the orders page" }).click();
    await headline(page, "Writing the brief");

    await open(page, "succeeds", 40);
    await page.getByRole("listitem").getByText("Create src/orders/toCsv.test.ts").waitFor();
    await headline(page, "Pull request #12 is open");
    const review = page.getByRole("link", { name: "Review on GitHub" });
    expect(await review.getAttribute("href")).toBe("https://github.com/acme/sample-app/pull/12");
    expect(await page.getByRole("tabpanel", { name: "Changes 3" }).innerText()).toContain(
      "toCsv.test.ts",
    );
    await page.getByRole("tab", { name: "Checks" }).click();
    expect(await page.getByRole("tabpanel", { name: "Checks" }).innerText()).toContain("Passed");
    expect(await button(page, "Stop").count()).toBe(0);
  });

  it("can be messaged, paused, resumed and stopped with a mouse", async ({ page }) => {
    // Browsers leave this out on a plain http address, such as another device on the network.
    await page.addInitScript(() => {
      Reflect.deleteProperty(Crypto.prototype, "randomUUID");
    });
    await open(page, "overBudget", 5);
    await headline(page, "Building");
    await page.getByLabel("Message the agent").fill("Use the built-in Intl API.");
    await button(page, "Send").click();
    await page
      .getByRole("listitem")
      .filter({ hasText: "Use the built-in Intl API." })
      .last()
      .waitFor();
    await page.getByText("Not read yet").waitFor({ state: "detached" });

    await button(page, "Pause").click();
    await headline(page, "Paused");
    await button(page, "Continue").click();
    await headline(page, "Building");

    await button(page, "Stop").click();
    await button(page, "Keep going").click();
    expect(await page.getByRole("dialog").count()).toBe(0);
    await button(page, "Stop").click();
    await button(page, "Stop run").click();
    await headline(page, "Stopped");
    expect(await page.getByLabel("Message the agent").count()).toBe(0);
  });

  it("keeps a half-written message while no agent can get it", async ({ page }) => {
    await open(page, "fails", 10);
    await headline(page, "Building");
    const message = page.getByRole("textbox");
    await message.fill("Also clear the count");
    await headline(page, "Checking the work");
    await message.press("End");
    await message.pressSequentially(" on reset.");
    await message.press("Enter");
    await headline(page, "Fixing a failed check");
    expect(await message.inputValue()).toBe("Also clear the count on reset.");
    expect((await page.getByRole("alert").allInnerTexts()).join("")).toBe("");
    await message.press("Enter");
    await page.getByRole("listitem").getByText("Also clear the count on reset.").waitFor();
  });

  it("changes one limit with a keyboard, and never loses the focus", async ({ page }) => {
    await open(page, "succeeds", 10);
    // The last sandbox is in use here, which must not stop anyone from raising the budget.
    await headline(page, "Checking the work");
    await button(page, "Usage").press("Enter");
    await tabTo(page, "Change limits");
    await page.keyboard.press("Enter");
    const usage = page.getByRole("dialog", { name: "Usage for this run" });
    await usage.locator("input:focus").waitFor();
    await page.keyboard.press("ControlOrMeta+A");
    await page.keyboard.type("$2");
    await page.keyboard.press("Enter");
    await usage.getByText("of $2.00").waitFor();
    await usage.locator("button:focus", { hasText: "Change limits" }).waitFor();
    await page.keyboard.press("Escape");
    expect(await usage.count()).toBe(0);
    expect(await focusedText(page)).toBe("Usage");

    await button(page, "Play again").press("Enter");
    await page.locator("h1:focus", { hasText: "Writing the brief" }).waitFor();
  });

  it("closes a panel without losing the click or moving the page", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 500 });
    await open(page, "succeeds", 40);
    await headline(page, "Pull request #12 is open");
    await button(page, "Usage").click();
    await page.mouse.wheel(0, 300);
    await page.waitForFunction(() => scrollY >= 200);
    const entry = page.getByRole("button", { name: /^Brief writer/ });
    // A plain mouse click, because Playwright's own would scroll and try again.
    const box = await entry.boundingBox();
    if (!box) throw new Error("The entry is not on the page");
    const before = await page.evaluate(() => scrollY);
    await page.mouse.click(box.x + 20, box.y + 10);
    expect(await page.evaluate(() => scrollY)).toBe(before);
    expect(await entry.getAttribute("aria-expanded")).toBe("true");
    expect(await page.getByRole("dialog").count()).toBe(0);
  });

  it("moves the focus to the headline when the run removes a control", async ({ page }) => {
    await open(page, "succeeds", 10);
    await button(page, "Pause").focus();
    // The run waits for approval so briefly here that only the focus is sure to be seen.
    await page.locator("h1:focus").waitFor();

    await headline(page, "Checking the work");
    await page.getByRole("textbox").focus();
    await headline(page, "Pull request #12 is open");
    await page.locator("h1:focus").waitFor();
  });

  it("keeps the focus in a panel when the run removes a form from it", async ({ page }) => {
    await open(page, "succeeds", 10);
    await headline(page, "Checking the work");
    await button(page, "Usage").click();
    await button(page, "Change limits").click();
    await headline(page, "Pull request #12 is open");
    await page.locator("[role=dialog]:focus").waitFor();
    await page.keyboard.press("Escape");
    expect(await page.getByRole("dialog").count()).toBe(0);
    expect(await focusedText(page)).toBe("Usage");
  });

  it("follows a run without starting over at each change", async ({ page }) => {
    // Playing sets one timer, so a new one would mean that the page subscribed again.
    await page.addInitScript(() => {
      const start = window.setInterval.bind(window);
      const counted = window as unknown as { timers: number };
      counted.timers = 0;
      window.setInterval = ((run: () => void, ms?: number) => {
        if (ms === 100) counted.timers += 1;
        return start(run, ms);
      }) as typeof window.setInterval;
    });
    await open(page, "succeeds", 40);
    await headline(page, "Pull request #12 is open");
    expect(await page.evaluate(() => (window as unknown as { timers: number }).timers)).toBe(1);
  });

  it("can be followed and stopped with only a keyboard", async ({ page }) => {
    await open(page, "overBudget", 5);
    await headline(page, "Building");

    await tabTo(page, "Stop");
    await page.keyboard.press("Enter");
    await page.getByRole("dialog", { name: "Stop this run?" }).waitFor();
    await page.keyboard.press("Escape");
    expect(await focusedText(page)).toBe("Stop");

    await tabTo(page, "Changes 0").catch(() => tabTo(page, "Changes 1"));
    await page.keyboard.press("ArrowRight");
    expect(await focusedText(page)).toBe("Checks");
    await page.getByRole("tabpanel", { name: "Checks" }).waitFor();

    await tabTo(page, "Stop");
    await page.keyboard.press("Enter");
    await tabTo(page, "Stop run");
    await page.keyboard.press("Enter");
    await headline(page, /Stopping|Stopped/);
    await headline(page, "Stopped");
    // The button is gone, so the focus moved to what replaced it.
    expect(await focusedText(page)).toBe("Stopped");
    expect(await page.getByRole("status").innerText()).toBe("Stopped");
  });

  it("asks for a bigger budget, and explains why a recording cannot use it", async ({ page }) => {
    await open(page, "overBudget", 40);
    await headline(page, "Paused at its budget");
    const budget = page.getByLabel("New budget");
    await budget.fill("$0.10");
    await button(page, "Continue").click();
    await page.getByText("Enter a budget of at least").waitFor();
    await budget.fill("$1");
    await button(page, "Continue").click();
    await page.getByText("The recording ends here").waitFor();

    await button(page, "Play again").click();
    await headline(page, "Writing the brief");
    expect(await page.getByText("The recording ends here").count()).toBe(0);
  });

  it("keeps what was spent behind a button", async ({ page }) => {
    await open(page, "overBudget", 40);
    await headline(page, "Paused at its budget");
    expect(await page.getByText("Working time").count()).toBe(0);
    await button(page, "Usage").click();
    const usage = page.getByRole("dialog", { name: "Usage for this run" });
    expect(await usage.innerText()).toContain("of $0.20");
  });

  it.for(["dark", "light"])("has no known accessibility problem in %s", async (theme, { page }) => {
    await page.context().addCookies([{ name: "theme", value: theme, url: address }]);
    await open(page, "succeeds", 5);
    await headline(page, "Building");
    await button(page, "Usage").click();
    expect(await problemsForAccessibility(page)).toEqual([]);
    await open(page, "fails", 40);
    await headline(page, "The agent stopped early");
    expect(await problemsForAccessibility(page)).toEqual([]);
  });

  it("fits a phone", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await open(page, "overBudget", 20);
    await headline(page, "Building");
    await button(page, "Stop").click();
    const panel = await page.getByRole("dialog").boundingBox();
    expect(panel?.x).toBeGreaterThanOrEqual(0);
    await open(page, "fails", 40);
    await headline(page, "The agent stopped early");
    const { scrollWidth, clientWidth } = await page.evaluate(() => document.documentElement);
    expect(scrollWidth).toBe(clientWidth);

    await open(page, "succeeds", 40);
    await headline(page, "Pull request #12 is open");
    const chart = page.getByRole("img", { name: /^Timeline/ });
    const hidden = await chart.evaluate((el) => el.scrollWidth - el.clientWidth - el.scrollLeft);
    expect(hidden).toBeLessThan(2);
  });
});

import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";

import { chromium, type Browser, type Page } from "playwright";
import { afterAll, beforeAll, expect, type TestAPI } from "vitest";

import { env, next, web } from "./build-app.ts";

// The web app on a real server, and a real browser to look at it with. Both end with the test file.

const require = createRequire(import.meta.url);

/** Live runs come through this, so that a test can cut the connection. */
export const wire = startWire();

let server: ChildProcess | undefined;
export let browser: Browser | undefined;
export let address: string;

beforeAll(async () => {
  // Port 0 lets the system pick a free one, which the server then prints.
  server = spawn(process.execPath, [next, "start", "-p", "0", "-H", "127.0.0.1"], {
    cwd: web,
    env: { ...env, ARTISAN_API_PORT: String(await wire.port) },
    stdio: ["ignore", "pipe", "inherit"],
  });
  [address = ""] = await printed(server, /http:\/\/127\.0\.0\.1:\d+(?=[^]*Ready)/);
  browser = await chromium.launch();
}, 180_000);

afterAll(async () => {
  await browser?.close();
  server?.kill();
});

/** Waits until a program prints something. */
export function printed({ stdout }: ChildProcess, wanted: RegExp): Promise<RegExpExecArray> {
  return new Promise((resolve, reject) => {
    let output = "";
    stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      const found = wanted.exec(output);
      if (found) resolve(found);
    });
    stdout?.on("close", () => {
      reject(new Error(`The program stopped:\n${output}`));
    });
  });
}

/** Passes connections on to the control plane, until it is cut. */
function startWire() {
  const open = new Set<Socket>();
  let target: number | null = null;
  const server = createServer((socket) => {
    if (target === null) {
      socket.destroy();
      return;
    }
    const onward = connect(target, "127.0.0.1");
    for (const [from, to] of [
      [socket, onward],
      [onward, socket],
    ] as const) {
      open.add(from);
      from.on("error", () => undefined);
      from.on("close", () => {
        open.delete(from);
        to.destroy();
      });
      from.pipe(to);
    }
  });
  server.listen(0, "127.0.0.1");
  return {
    port: once(server, "listening").then(() => (server.address() as AddressInfo).port),
    connect(port: number) {
      target = port;
    },
    cut() {
      target = null;
      for (const socket of open) socket.destroy();
    },
    close() {
      this.cut();
      server.close();
    },
  };
}

/** Each test gets its own page, so that they can run at the same time. */
export const withPage = (test: TestAPI) =>
  test.extend<{ page: Page }>({
    page: async ({ task }, provide) => {
      if (!browser) throw new Error("The browser did not start");
      const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
      page.setDefaultTimeout(20_000);
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("console", (message) => {
        // The app in a preview has errors of its own, such as when its sandbox ends before its frame.
        const isOurs = !/^http:\/\/[0-9a-f]{32}\.localhost:/.test(message.location().url);
        if (message.type() === "error" && isOurs) errors.push(message.text());
      });
      await provide(page);
      await page.close();
      expect(errors, `errors in the browser during "${task.name}"`).toEqual([]);
    },
  });

export const open = (page: Page, name: string, speed: number) =>
  page.goto(`${address}/recordings/${name}?speed=${String(speed)}`);
export const headline = (page: Page, name: string | RegExp) =>
  page.getByRole("heading", { level: 1, name }).waitFor();
export const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

export const problemsForAccessibility = async (page: Page) => {
  await page.evaluate(await readFile(require.resolve("axe-core/axe.min.js"), "utf8"));
  return page.evaluate(async () => {
    const { axe } = window as unknown as { axe: typeof import("axe-core") };
    const { violations } = await axe.run();
    return violations.map(({ id, nodes }) => `${id}: ${nodes.map((n) => n.html).join(" ")}`);
  });
};

/** How wide all of the page is, which is more than the window if it has to be scrolled sideways. */
export const widthOf = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth);

/** Presses Tab until the wanted element has the focus, as someone without a mouse would. */
export const tabTo = async (page: Page, name: string) => {
  for (let i = 0; i < 40; i += 1) {
    await page.keyboard.press("Tab");
    const focused = await page.evaluate(() => document.activeElement?.textContent.trim());
    if (focused === name) return;
  }
  throw new Error(`Tab never reached ${name}`);
};
export const focusedText = (page: Page) => page.evaluate(() => document.activeElement?.textContent);

/** The page that the agent is changing, once it shows. */
export const appIn = async (page: Page) => {
  const frame = page.frameLocator("iframe[title='App preview']");
  await frame.getByRole("heading", { name: "Orders" }).waitFor();
  const found = page.frames().find((other) => other !== page.mainFrame());
  if (!found) throw new Error("There is no frame");
  return { frame, app: found };
};

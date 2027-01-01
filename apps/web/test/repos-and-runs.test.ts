import { randomUUID } from "node:crypto";

import type { RepoSettings } from "@artisan/core";
import type { Page } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";

import { useDatabase } from "../../../packages/db/test/test-database.ts";
import {
  startApi,
  startControlPlane,
  type Api,
  type ControlPlane,
} from "../../control-plane/src/index.ts";
import { useRuns } from "../../control-plane/test/runs.ts";
import { SETUP, TIMING } from "../../control-plane/test/setup.ts";
import { endless, World } from "../../control-plane/test/world.ts";
import {
  address,
  browser,
  button,
  focusedText,
  headline,
  problemsForAccessibility,
  tabTo,
  widthOf,
  wire,
  withPage,
} from "./browser.ts";

// Repos with their settings, and the list of runs, in a real browser and on a real control plane.

const it = withPage(test);

const SETTINGS: RepoSettings = {
  defaultBranch: "main",
  checkCommand: "pnpm check",
  preview: { command: "pnpm dev", port: 3000 },
  allowedHosts: ["registry.npmjs.org"],
  lookups: { sites: ["react.dev", "nextjs.org"], isWholeWeb: false, perAttempt: 10 },
};
const MONTH = 50_000_000;
const userId = "erick";

describe("repos and runs", { timeout: 60_000 }, () => {
  const database = useDatabase();
  const world = new World();
  const runs = useRuns(database.pool, () => plane);
  let plane: ControlPlane;
  let api: Api;

  beforeAll(async () => {
    plane = await startControlPlane({
      ...SETUP,
      databaseUrl: database.url,
      runner: world,
      sandboxes: world.sandboxes,
      code: world.code,
      integrator: world.integrator,
      briefWriter: world.briefWriter,
      issues: world.issues,
      timing: TIMING,
    });
    api = await startApi({ plane, userId, port: 0, origins: [address] });
  });
  const limitMonth = (microUsd: number) =>
    plane.changeMonthLimit(randomUUID(), { userId, microUsd });
  beforeEach(async () => {
    wire.connect(Number(new URL(api.url).port));
    await limitMonth(MONTH);
  });
  afterEach(async () => {
    // First, because an open page would report that the control plane is gone.
    for (const context of browser?.contexts() ?? []) await context.close();
  });
  afterAll(async () => {
    wire.cut();
    await api.close();
    await plane.shutdown();
  });

  /** For a test in which the browser reports refusals or lost connections, as it should. */
  const openPage = async () => {
    const page = await browser?.newPage({ viewport: { width: 1440, height: 1000 } });
    if (!page) throw new Error("The browser did not start");
    page.setDefaultTimeout(20_000);
    return page;
  };
  const addRepo = (settings: Partial<RepoSettings> = {}) => {
    const name = `r${randomUUID().slice(0, 8)}`;
    const repo = { owner: "acme", name, settings: { ...SETTINGS, ...settings } };
    return plane.addRepo(randomUUID(), repo);
  };
  const change = async (id: string, settings: Partial<RepoSettings>) => {
    const { version, settings: now } = await plane.readRepo(id);
    const next = { ...now, ...settings };
    await plane.changeRepo(randomUUID(), { repoId: id, version, settings: next });
  };
  const openRepo = async (page: Page, id: string) => {
    await page.goto(`${address}/repos/${id}`);
    await field(page, "Command that checks the work").waitFor();
  };
  const field = (page: Page, name: string) => page.getByRole("textbox", { name, exact: true });
  const web = (page: Page, name: string) => page.getByRole("radio", { name });
  const link = (page: Page, name: string) => page.getByRole("link", { name, exact: true });
  const pages = (page: Page, name: string) =>
    page.getByRole("navigation", { name: "Pages" }).getByRole("link", { name, exact: true });
  const alert = (page: Page, text: string) =>
    page.getByRole("alert").filter({ hasText: text }).waitFor();
  const status = (page: Page, text: string) =>
    page.getByRole("status").filter({ hasText: text }).waitFor();
  const loseAnswer = (page: Page, path: string) =>
    page.route(path, async (route) => {
      if (route.request().method() === "GET") return route.fallback();
      await route.fetch();
      await route.abort();
      await page.unroute(path);
    });
  const focusedLabel = (page: Page) =>
    page.evaluate(() => {
      const { activeElement } = document;
      return activeElement instanceof HTMLInputElement ||
        activeElement instanceof HTMLTextAreaElement
        ? activeElement.labels?.[0]?.textContent
        : activeElement?.textContent;
    });

  it("adds a repo and changes every setting with a mouse", async ({ page }) => {
    await page.goto(address);
    await pages(page, "Repos").click();
    await headline(page, "Repos");
    await link(page, "Add a repo").click();
    await headline(page, "Add a repo");
    await field(page, "Repo on GitHub").fill("https://github.com/acme/Reading.list");
    await field(page, "Command that checks the work").fill("pnpm check");
    expect(await problemsForAccessibility(page)).toEqual([]);
    await button(page, "Add this repo").click();

    await headline(page, "Repo settings");
    const id = "acme/Reading.list";
    await expect.poll(() => page.url()).toBe(`${address}/repos/${id}`);
    await field(page, "Command that checks the work").waitFor();
    expect(await plane.readRepo(id)).toMatchObject({
      ...{ owner: "acme", name: "Reading.list" },
      settings: {
        ...{ defaultBranch: "main", checkCommand: "pnpm check", preview: null, allowedHosts: [] },
        lookups: { sites: [], isWholeWeb: false, perAttempt: 0 },
      },
    });

    await field(page, "Command that checks the work").fill("make check");
    await field(page, "Command that starts the app").fill("make dev");
    await field(page, "Port of the app").fill("4000");
    await field(page, "Hosts that agents may reach").fill("registry.npmjs.org\npypi.org");
    await field(page, "Main branch").fill("release/2");
    expect(await field(page, "Most questions for each agent").count()).toBe(0);
    await web(page, "Only the sites I list").click();
    await page.getByText("One lookup can go past the spending limit").waitFor();
    await field(page, "Sites").fill("https://react.dev/\nnextjs.org");
    await field(page, "Most questions for each agent").fill("7");
    await status(page, "Your changes are not saved yet.");
    await button(page, "Save settings").click();
    await status(page, "Saved.");
    expect(await problemsForAccessibility(page)).toEqual([]);
    const settings: RepoSettings = {
      ...{ defaultBranch: "release/2", checkCommand: "make check" },
      preview: { command: "make dev", port: 4000 },
      allowedHosts: ["registry.npmjs.org", "pypi.org"],
      lookups: { sites: ["react.dev", "nextjs.org"], isWholeWeb: false, perAttempt: 7 },
    };
    expect((await plane.readRepo(id)).settings).toEqual(settings);
    expect(await field(page, "Sites").inputValue()).toBe("react.dev\nnextjs.org");

    await web(page, "The whole web").click();
    await button(page, "Save settings").click();
    await status(page, "Saved.");
    await web(page, "Nothing").click();
    await field(page, "Command that starts the app").fill("");
    await button(page, "Save settings").click();
    await status(page, "Saved.");
    expect((await plane.readRepo(id)).settings).toMatchObject({
      preview: null,
      lookups: { ...settings.lookups, perAttempt: 0 },
    });

    await link(page, "New run in this repo").click();
    await headline(page, "What should be built?");
    const repo = page.getByLabel("Repo", { exact: true });
    await expect.poll(() => repo.inputValue()).toBe(id);
    await page.getByText("Off for this repo").waitFor();
  });

  it("changes settings with only a keyboard, and keeps the focus in place", async ({ page }) => {
    const id = await addRepo();
    await page.goto(`${address}/repos`);
    const row = page.getByRole("listitem").filter({ hasText: id });
    await row.getByText("Web search on 2 sites").waitFor();
    await tabTo(page, id);
    await page.keyboard.press("Enter");
    await field(page, "Command that checks the work").waitFor();
    await field(page, "Port of the app").focus();
    await page.keyboard.press("ControlOrMeta+A");
    await page.keyboard.type("4321");
    await page.keyboard.press("Enter");
    await status(page, "Saved.");
    expect(await focusedLabel(page)).toBe("Port of the app");

    await page.getByRole("radio", { name: "Only the sites I list" }).focus();
    await page.keyboard.press("ArrowDown");
    expect(await page.getByRole("radio", { name: "The whole web" }).isChecked()).toBe(true);
    await tabTo(page, "Undo changes");
    await page.keyboard.press("Enter");
    expect(await page.getByRole("radio", { name: "Only the sites I list" }).isChecked()).toBe(true);
    // The button is gone, and the focus is not.
    expect(await focusedText(page)).toBe("Save settings");
    expect((await plane.readRepo(id)).settings).toEqual({
      ...SETTINGS,
      preview: { command: "pnpm dev", port: 4321 },
    });
  });

  test("says what is wrong in which field, and saves no secret", async () => {
    const page = await openPage();
    const id = await addRepo();
    const before = await plane.readRepo(id);
    await openRepo(page, id);
    await field(page, "Port of the app").fill("99999");
    await field(page, "Sites").fill("react.dev/learn");
    await button(page, "Save settings").click();
    await page.getByText("“react.dev/learn” can’t be used.").waitFor();
    await expect.poll(() => focusedLabel(page)).toBe("Port of the app");
    const port = field(page, "Port of the app");
    const described = (await port.getAttribute("aria-describedby")) ?? "";
    expect(await page.locator(`[id="${described.split(" ")[0] ?? ""}"]`).textContent()).toBe(
      "Enter the port that the app listens on, such as 3000.",
    );
    expect(await problemsForAccessibility(page)).toEqual([]);

    await port.fill("3000");
    await field(page, "Sites").fill("react.dev");
    await field(page, "Command that checks the work").fill("API_TOKEN=abcd1234efgh5678 make");
    await button(page, "Save settings").click();
    await alert(page, "These settings seem to hold a secret");
    expect(await plane.readRepo(id)).toEqual(before);

    await page.goto(`${address}/repos/new`);
    await button(page, "Add this repo").click();
    await page.getByText("Enter the repo’s owner and name, such as acme/website.").waitFor();
    await expect.poll(() => focusedLabel(page)).toBe("Repo on GitHub");
    await field(page, "Repo on GitHub").fill(id.toUpperCase());
    await field(page, "Command that checks the work").fill("PASSWORD=hunter2hunter2 make");
    await button(page, "Add this repo").click();
    await alert(page, "These settings seem to hold a secret");
    await field(page, "Command that checks the work").fill("make");
    await button(page, "Add this repo").click();
    await alert(page, "This repo is here already.");
  });

  test("undoes nobody’s change, and keeps the words of the one who was late", async () => {
    const page = await openPage();
    const id = await addRepo();
    await openRepo(page, id);
    await field(page, "Command that checks the work").fill("make mine");
    await web(page, "The whole web").click();
    await change(id, { checkCommand: "make theirs", defaultBranch: "next" });
    await button(page, "Save settings").click();
    await alert(page, "These settings were changed in the meantime");
    await page.getByText("It now says: make theirs").waitFor();
    expect(await field(page, "Command that checks the work").inputValue()).toBe("make mine");
    expect(await field(page, "Main branch").inputValue()).toBe("next");
    expect(await page.getByRole("radio", { name: "The whole web" }).isChecked()).toBe(true);
    expect((await plane.readRepo(id)).settings.checkCommand).toBe("make theirs");

    await button(page, "Save settings").click();
    await status(page, "Saved.");
    expect(await page.getByText("It now says").count()).toBe(0);
    expect((await plane.readRepo(id)).settings).toEqual({
      ...{ ...SETTINGS, checkCommand: "make mine", defaultBranch: "next" },
      lookups: { ...SETTINGS.lookups, isWholeWeb: true },
    });
  });

  test("adds and saves once, though the first answers are lost", async () => {
    const page = await openPage();
    await page.goto(`${address}/repos/new`);
    const name = `acme/lost-${randomUUID().slice(0, 8)}`;
    await field(page, "Repo on GitHub").fill(name);
    await field(page, "Command that checks the work").fill("make");
    await loseAnswer(page, "**:*/repos");
    await button(page, "Add this repo").click();
    await alert(page, "That didn’t go through.");
    await button(page, "Add this repo").click();
    await headline(page, "Repo settings");

    await field(page, "Command that checks the work").fill("make check");
    await loseAnswer(page, "**:*/repos/*");
    await button(page, "Save settings").click();
    await alert(page, "That didn’t go through.");
    await button(page, "Save settings").click();
    await status(page, "Saved.");
    expect(await plane.readRepo(name)).toMatchObject({
      ...{ version: 2, settings: { checkCommand: "make check" } },
    });
  });

  it("keeps what was saved when an older read arrives late", async ({ page }) => {
    const id = await addRepo();
    await openRepo(page, id);
    const asked = Promise.withResolvers<undefined>();
    const released = Promise.withResolvers<undefined>();
    await page.route(
      "**:*/repos/*",
      async (route) => {
        const response = await route.fetch();
        asked.resolve(undefined);
        await released.promise;
        await route.fulfill({ response });
      },
      { times: 1 },
    );
    // The page reads again when someone comes back to its tab.
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await asked.promise;
    const check = field(page, "Command that checks the work");
    await check.fill("make");
    await button(page, "Save settings").click();
    await status(page, "Saved.");
    const arrived = page.waitForEvent("requestfinished");
    released.resolve(undefined);
    await arrived;
    await field(page, "Main branch").fill("next");
    await button(page, "Save settings").click();
    await expect.poll(async () => (await plane.readRepo(id)).version).toBe(3);
    await status(page, "Saved.");
    expect(await check.inputValue()).toBe("make");
  });

  it("lets nobody type into settings that are being saved", async ({ page }) => {
    const id = await addRepo();
    await openRepo(page, id);
    let answer: () => void = () => undefined;
    const isHeld = new Promise<void>((resolve) => {
      answer = resolve;
    });
    await page.route("**:*/repos/*", async (route) => {
      if (route.request().method() === "POST") await isHeld;
      await route.fallback();
    });
    const check = field(page, "Command that checks the work");
    await check.fill("make");
    await button(page, "Save settings").click();
    await button(page, "Saving").waitFor();
    await check.focus();
    await page.keyboard.type(" more");
    await web(page, "Nothing").click();
    answer();
    await status(page, "Saved.");
    expect(await check.inputValue()).toBe("make");
    expect((await plane.readRepo(id)).settings).toEqual({ ...SETTINGS, checkCommand: "make" });
  });

  it("keeps what is typed while someone looks at another page", async ({ page }) => {
    const id = await addRepo();
    await page.goto(address);
    await page.getByLabel("Describe it").fill("Add a search box");
    await page.getByLabel("Repo", { exact: true }).selectOption(id);
    await page.getByLabel("Budget").fill("$3");
    const file = { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("Blue") };
    await page.locator("input[type=file]").setInputFiles(file);
    await page.getByText("Text file, 4 bytes").waitFor();
    await button(page, "Add an issue").click();
    await field(page, `Number or address of an issue in ${id}`).fill("41");

    await link(page, "Change for this repo").click();
    await field(page, "Command that checks the work").fill("make");
    await pages(page, "Repos").click();
    await link(page, "Add a repo").click();
    await field(page, "Repo on GitHub").fill("acme/half");
    await pages(page, "Recorded runs").click();
    await headline(page, "Recorded runs");

    await pages(page, "New run").click();
    const text = page.getByLabel("Describe it");
    await expect.poll(() => text.inputValue()).toBe("Add a search box");
    expect(await page.getByLabel("Repo", { exact: true }).inputValue()).toBe(id);
    expect(await page.getByLabel("Budget").inputValue()).toBe("$3");
    await page.getByText("Text file, 4 bytes").waitFor();
    expect(await field(page, `Number or address of an issue in ${id}`).inputValue()).toBe("41");

    await pages(page, "Repos").click();
    await link(page, id).click();
    await status(page, "Your changes are not saved yet.");
    expect(await field(page, "Command that checks the work").inputValue()).toBe("make");
    await pages(page, "Repos").click();
    await link(page, "Add a repo").click();
    expect(await field(page, "Repo on GitHub").inputValue()).toBe("acme/half");
  });

  it("keeps the repo that was shown, though another one comes first by now", async ({ page }) => {
    await addRepo();
    await page.goto(address);
    await page.getByLabel("Describe it").fill("For the repo on screen");
    const repo = page.getByLabel("Repo", { exact: true });
    const shown = await repo.inputValue();
    const first = { owner: "aaa", name: `t${randomUUID().slice(0, 8)}`, settings: SETTINGS };
    await plane.addRepo(randomUUID(), first);
    await pages(page, "Repos").click();
    await link(page, `aaa/${first.name}`).waitFor();
    await pages(page, "New run").click();
    await expect.poll(() => page.getByLabel("Describe it").inputValue()).not.toBe("");
    expect(await repo.inputValue()).toBe(shown);
  });

  test("says what failed while someone was on another page, and nothing that is old", async () => {
    const page = await openPage();
    const id = await addRepo();
    await page.goto(address);
    await page.getByLabel("Repo", { exact: true }).selectOption(id);
    await page.getByLabel("Describe it").fill("Fails from afar");
    let answer: () => void = () => undefined;
    const isHeld = new Promise<void>((resolve) => {
      answer = resolve;
    });
    await page.route("**:*/runs", async (route) => {
      if (route.request().method() === "GET") return route.fallback();
      await isHeld;
      await route.abort();
    });
    await button(page, "Write the brief").click();
    await button(page, "Starting").waitFor();
    await link(page, "Change for this repo").click();
    await field(page, "Command that checks the work").fill("PASSWORD=hunter2hunter2 make");
    await button(page, "Save settings").click();
    await alert(page, "These settings seem to hold a secret");
    const isFailed = page.waitForEvent("requestfailed");
    answer();
    await isFailed;
    await pages(page, "New run").click();
    await alert(page, "That didn’t go through.");
    await link(page, "Change for this repo").click();
    await status(page, "Your changes are not saved yet.");
    expect(await page.getByText("seem to hold a secret").count()).toBe(0);
    await pages(page, "New run").click();
    await button(page, "Write the brief").waitFor();
    expect(await page.getByText("That didn’t go through.").count()).toBe(0);
  });

  it("keeps the focus of someone who was faster than the page's scripts", async ({ page }) => {
    let load: () => void = () => undefined;
    const isHeld = new Promise<void>((resolve) => {
      load = resolve;
    });
    await page.route("**/*.js", async (route) => {
      await isHeld;
      await route.fallback();
    });
    await page.goto(`${address}/recordings/succeeds?speed=10`, { waitUntil: "commit" });
    await button(page, "Pause").focus();
    load();
    // The button goes away when the brief is ready.
    await page.locator("h1:focus").waitFor();
  });

  it("leaves someone where they are when their run starts meanwhile", async ({ page }) => {
    const id = await addRepo();
    await page.goto(address);
    await page.getByLabel("Describe it").fill("Started from afar");
    await page.getByLabel("Repo", { exact: true }).selectOption(id);
    let answer: () => void = () => undefined;
    const isHeld = new Promise<void>((resolve) => {
      answer = resolve;
    });
    await page.route("**:*/runs", async (route) => {
      if (route.request().method() === "POST") await isHeld;
      await route.fallback();
    });
    await button(page, "Write the brief").click();
    await button(page, "Starting").waitFor();
    await pages(page, "Repos").click();
    await headline(page, "Repos");
    const isAnswered = page.waitForResponse(
      (response) => response.url().endsWith("/runs") && response.request().method() === "POST",
    );
    answer();
    await isAnswered;
    await pages(page, "Runs").click();
    await link(page, "Started from afar").waitFor();
    await pages(page, "New run").click();
    await expect.poll(() => page.getByLabel("Describe it").inputValue()).toBe("");
    await button(page, "Write the brief").waitFor();
  });

  it("lists the runs, and keeps the list up to date", async ({ page }) => {
    const runId = randomUUID();
    await runs.draft(runId);
    world.script(runId, { attempts: [endless()], speed: "normal" });
    await page.goto(`${address}/runs`);
    const row = page.getByRole("listitem").filter({ hasText: `acme/${runId}` });
    await row.getByText("Waiting for approval").waitFor();
    await runs.approve(runId);
    await row.getByText("Building").waitFor();
    expect(await problemsForAccessibility(page)).toEqual([]);

    await row.getByRole("link").click();
    await headline(page, "Building");
    await link(page, `${runId} settings`).click();
    await headline(page, "Repo settings");
    await page.goBack();
    await headline(page, "Building");
    await pages(page, "Runs").click();
    await headline(page, "Runs");
    await runs.stop(runId);
    await row.getByText("Stopped").waitFor();
  });

  it("shows older runs when asked, and keeps the focus", async ({ page }) => {
    await runs.draft("older");
    // Copies of one run, each a little older, because 60 real ones would take long.
    await database.pool.query(
      `insert into run select (jsonb_populate_record(run, jsonb_build_object(
         'id', gen_random_uuid(), 'status', 'stopped', 'latest_brief_version', null, 'created_at', timestamptz '2020-01-01' + n * interval '1 minute'))).*
       from run, generate_series(1, 60) n where run.id = 'older'`,
    );
    await database.pool.query(
      `insert into event select (jsonb_populate_record(event, jsonb_build_object(
         'run_id', run.id))).*
       from event, run where event.run_id = 'older' and event.seq = 1 and run.created_at < '2021-01-01'`,
    );
    await page.goto(`${address}/runs`);
    const items = page.getByRole("listitem").filter({ hasText: "started" });
    await expect.poll(() => items.count()).toBe(50);
    await button(page, "Show older runs").focus();
    await page.keyboard.press("Enter");
    await expect.poll(() => items.count()).toBeGreaterThan(60);
    expect(await button(page, "Show older runs").count()).toBe(0);
    expect(await focusedText(page)).toBe("Runs");
  });

  it("shows what the month may cost, and changes its limit", async ({ page }) => {
    await page.goto(`${address}/runs`);
    const limit = field(page, "Monthly limit for all runs");
    await expect.poll(() => limit.inputValue()).toBe("$50.00");
    await limit.fill("nothing");
    await button(page, "Save limit").click();
    await alert(page, "Enter the limit as an amount above zero, such as $50.");
    expect(await focusedLabel(page)).toBe("Monthly limit for all runs");
    await limit.fill("60");
    await page.keyboard.press("Enter");
    await status(page, "Saved.");
    await expect.poll(() => limit.inputValue()).toBe("$60.00");
    await page.getByText("of $60.00 is spent").waitFor();
    expect((await plane.readMonth()).limitMicroUsd).toBe(60_000_000);
    // A change from elsewhere shows too, as long as nobody is typing here.
    await limitMonth(70_000_000);
    await expect.poll(() => limit.inputValue(), { timeout: 15_000 }).toBe("$70.00");
  });

  test("shows the limit in force when someone else changed it after a lost answer", async () => {
    const page = await openPage();
    await page.goto(`${address}/runs`);
    const limit = field(page, "Monthly limit for all runs");
    await limit.fill("60");
    await loseAnswer(page, "**:*/month-limit");
    await button(page, "Save limit").click();
    await alert(page, "That didn’t go through.");
    await limitMonth(70_000_000);
    await button(page, "Save limit").click();
    await status(page, "Someone else has changed the limit since. It is $70.00 now.");
    await expect.poll(() => limit.inputValue()).toBe("$70.00");
    expect((await plane.readMonth()).limitMicroUsd).toBe(70_000_000);
  });

  it("goes on after the monthly limit is raised where the run waits", async ({ page }) => {
    const runId = randomUUID();
    await runs.draft(runId);
    world.script(runId, { attempts: [endless()], speed: "normal" });
    await limitMonth(10_000);
    await runs.approve(runId);
    await runs.untilStatus(runId, "paused");
    await page.goto(`${address}/runs`);
    await page
      .getByRole("listitem")
      .filter({ hasText: `acme/${runId}` })
      .getByText("Paused at the monthly limit")
      .waitFor();

    await page.goto(`${address}/runs/${runId}`);
    await headline(page, "Paused at the monthly limit");
    const limit = field(page, "New monthly limit");
    await limit.waitFor();
    expect(await problemsForAccessibility(page)).toEqual([]);
    await limit.fill("$0.01");
    await page.keyboard.press("Enter");
    await alert(page, "Enter a monthly limit of at least");
    await limit.fill("$80");
    await button(page, "Continue").click();
    await headline(page, "Building");
    expect((await plane.readMonth()).limitMicroUsd).toBe(80_000_000);
    await runs.stop(runId);
  });

  test("raises the monthly limit again when someone lowered it before the run went on", async () => {
    const page = await openPage();
    const runId = randomUUID();
    await runs.draft(runId);
    world.script(runId, { attempts: [endless()], speed: "normal" });
    await limitMonth(10_000);
    await runs.approve(runId);
    await runs.untilStatus(runId, "paused");
    await page.goto(`${address}/runs/${runId}`);
    const limit = field(page, "New monthly limit");
    await limit.fill("$80");
    await page.route("**:*/runs/*/resume", (route) => route.abort(), { times: 1 });
    await button(page, "Continue").click();
    await alert(page, "That didn’t go through.");
    expect((await plane.readMonth()).limitMicroUsd).toBe(80_000_000);

    await limitMonth(10_000);
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await limit.fill("$80");
    await button(page, "Continue").click();
    await headline(page, "Building");
    expect((await plane.readMonth()).limitMicroUsd).toBe(80_000_000);
    await runs.stop(runId);
  });

  it("starts the app of an open run once its repo says how", async ({ page }) => {
    const runId = randomUUID();
    await runs.draft(runId);
    world.script(runId, { attempts: [endless()], speed: "normal" });
    await runs.approve(runId);
    await page.goto(`${address}/runs/${runId}`);
    await page.getByRole("tab", { name: "Preview" }).click();
    await page.getByText("There’s no preview").waitFor();
    await change(runId, { preview: { command: "pnpm dev", port: 3000 } });
    await page.getByText("Starting the app").waitFor();
    await runs.stop(runId);
  });

  it("shows when the keyboard is on the repo of a run", async ({ page }) => {
    const runId = randomUUID();
    await runs.draft(runId);
    await page.goto(`${address}/runs/${runId}`);
    const link = page.getByRole("banner").getByRole("link", { name: runId });
    await link.waitFor();
    const before = await link.screenshot();
    await page.getByRole("link", { name: "Artisan", exact: true }).focus();
    await page.keyboard.press("Tab");
    expect(await link.evaluate((el) => el === document.activeElement)).toBe(true);
    expect((await link.screenshot()).equals(before)).toBe(false);
  });

  it("needs no new limit once the month has room again", async ({ page }) => {
    const runId = randomUUID();
    await runs.draft(runId);
    world.script(runId, { attempts: [endless()], speed: "normal" });
    await limitMonth(10_000);
    await runs.approve(runId);
    await page.goto(`${address}/runs/${runId}`);
    await field(page, "New monthly limit").focus();
    await limitMonth(MONTH);
    await page.getByRole("heading", { name: "The monthly limit has room again" }).waitFor();
    expect(await focusedText(page)).toBe("The monthly limit has room again");
    await button(page, "Continue").click();
    await headline(page, "Building");
    await runs.stop(runId);
  });

  it("leads from a run that cannot start to where the limit is raised", async () => {
    const page = await openPage();
    await addRepo();
    await limitMonth(10_000);
    await page.goto(address);
    await page.getByLabel("Describe it").fill("Too late this month");
    await button(page, "Write the brief").click();
    await alert(page, "Raise the monthly limit to create a run.");
    await link(page, "Raise it on the page with all runs").click();
    await field(page, "Monthly limit for all runs").fill("$50");
    await page.keyboard.press("Enter");
    await status(page, "Saved.");
    await pages(page, "New run").click();
    await expect
      .poll(() => page.getByLabel("Describe it").inputValue())
      .toBe("Too late this month");
    // It is true no more.
    expect(await page.getByText("Raise the monthly limit").count()).toBe(0);
  });

  it("says when a message is too long, and cuts nothing off", async ({ page }) => {
    const runId = randomUUID();
    await runs.draft(runId);
    world.script(runId, { attempts: [endless()], speed: "normal" });
    await runs.approve(runId);
    await page.goto(`${address}/runs/${runId}`);
    await headline(page, "Building");
    const message = page.getByLabel("Message the agent");
    await message.fill("x".repeat(20_001));
    await page.keyboard.press("Enter");
    await alert(page, "The message has 20,001 characters. It can have up to 20,000.");
    expect(await message.inputValue()).toHaveLength(20_001);
    expect(await problemsForAccessibility(page)).toEqual([]);
    await page.keyboard.press("End");
    await page.keyboard.press("Backspace");
    expect(await page.getByText("The message has").count()).toBe(0);
    await page.keyboard.press("Enter");
    await expect.poll(() => message.inputValue()).toBe("");
    await runs.stop(runId);
  });

  test("waits for the control plane, and says when there is no such repo", async () => {
    const page = await openPage();
    const id = await addRepo();
    wire.cut();
    for (const path of ["/repos", "/runs", `/repos/${id}`]) {
      await page.goto(`${address}${path}`);
      await page.getByText("Can’t reach the control plane.").waitFor();
    }
    wire.connect(Number(new URL(api.url).port));
    await field(page, "Command that checks the work").waitFor();
    await page.goto(`${address}/repos/acme/none`);
    await headline(page, "There’s no repo here");
    await link(page, "Add a repo").waitFor();
  });

  it.for([
    { theme: "dark", width: 390 },
    { theme: "light", width: 320 },
  ])("fits a phone of $width pixels in $theme", async ({ theme, width }, { page }) => {
    const id = await addRepo();
    await page.setViewportSize({ width, height: 844 });
    await page.context().addCookies([{ name: "theme", value: theme, url: address }]);
    for (const [path, name] of [
      ["/repos", "Repos"],
      ["/repos/new", "Add a repo"],
      [`/repos/${id}`, "Repo settings"],
      ["/runs", "Runs"],
    ] as const) {
      await page.goto(`${address}${path}`);
      await headline(page, name);
      if (path === "/runs") await field(page, "Monthly limit for all runs").waitFor();
      else if (path !== "/repos") await field(page, "Main branch").waitFor();
      else await link(page, id).waitFor();
      expect(await widthOf(page), path).toBe(width);
      expect(await problemsForAccessibility(page)).toEqual([]);
      for (const other of ["New run", "Runs", "Repos", "Recorded runs"]) {
        expect(await pages(page, other).isVisible()).toBe(true);
      }
    }
  });
});

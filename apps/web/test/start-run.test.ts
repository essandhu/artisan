import { randomUUID } from "node:crypto";

import { type Browser, type Page } from "playwright";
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

// From an idea to an approved brief, in a real browser and on a real control plane.

const it = withPage(test);

/** A picture that a browser can show. */
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

describe("starting a run", { timeout: 60_000 }, () => {
  const database = useDatabase();
  const world = new World();
  const runs = useRuns(database.pool, () => plane);
  let plane: ControlPlane;
  let api: Api;

  beforeAll(async () => {
    await database.pool.query(
      `insert into repo
         (id, owner, name, default_branch, check_command, lookup_sites, lookups_per_attempt)
       values ('books', 'acme', 'books', 'main', 'pnpm check', '{react.dev,nextjs.org}', 10)`,
    );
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
    api = await startApi({ plane, userId: "erick", port: 0, origins: [address] });
  });
  const connect = () => {
    wire.connect(Number(new URL(api.url).port));
  };
  beforeEach(connect);
  afterEach(async () => {
    // First, because an open page would report that the control plane is gone.
    for (const context of browser?.contexts() ?? []) await context.close();
  });
  afterAll(async () => {
    wire.cut();
    await api.close();
    await plane.shutdown();
  });

  const problem = (page: Page, text: string) =>
    page.getByRole("alert").filter({ hasText: text }).waitFor();
  const field = (page: Page, name: string) => page.getByRole("textbox", { name });
  const runIdOf = (page: Page) => new URL(page.url()).pathname.split("/").at(-1) ?? "";
  const items = (page: Page, list: string) =>
    page.getByRole("region", { name: list, exact: true }).getByRole("listitem");
  /** Waits until the runs' page is there, and gives its run an agent that never finishes. */
  const untilBrief = async (page: Page) => {
    await headline(page, "Waiting for approval");
    await page.getByRole("region", { name: "Goal" }).waitFor();
    const runId = runIdOf(page);
    world.script(runId, { attempts: [endless()], speed: "normal" });
    return runId;
  };
  const openBrief = async (page: Page, text: string) => {
    const runId = randomUUID();
    await runs.create(runId, text);
    await page.goto(`${address}/runs/${runId}`);
    await untilBrief(page);
    return runId;
  };

  const ASKED = "Add a search box. Please add no packages.";
  const source = (text: string, source: string, quote = "") => ({ text, source, quote });
  /** One item for each way that an item can be marked. */
  const scriptSearch = (text: string) => {
    world.scriptDraft(text, {
      send: () =>
        Promise.resolve({
          outcome: "drafted",
          cost: { microUsd: 1000 },
          draft: {
            title: "Add search to the book list",
            goal: source("People can find a book.", "s4", "let me search"),
            constraints: [source("Add no packages.", "s1", "Please add no packages.")],
            criteria: [
              source("The box is above the list.", "s2", "Search goes here"),
              source("An empty box shows every book.", ""),
            ],
            references: [source("screen.png shows the place.", "s2")],
            questions: [source("Should it still be there after a reload?", "")],
          },
        }),
    });
  };
  const comment = "https://github.com/acme/books/issues/41#issuecomment-1";
  world.issuesAt.set(41, () => [
    {
      ...{ trust: "outside", content: { type: "text", text: "Search the list" } },
      source: {
        ...{ kind: "github-issue", label: "Issue #41 by mira" },
        url: "https://github.com/acme/books/issues/41",
      },
    },
    {
      ...{ trust: "outside", content: { type: "text", text: "Yes, let me search by title" } },
      source: { kind: "github-issue", label: "Comment on issue #41 by jonas", url: comment },
    },
  ]);

  it("goes from an idea to an approved brief with a mouse", async ({ page }) => {
    scriptSearch(ASKED);
    await page.goto(address);
    await page.getByLabel("Describe it").fill(ASKED);
    await page.getByLabel("Repo").selectOption("acme/books");
    await page.getByText("Only the 2 sites listed for this repo").waitFor();
    await page.getByText("one lookup can go past the spending limit").waitFor();

    expect(await page.getByText("Check images and PDFs").count()).toBe(0);
    const chooser = page.waitForEvent("filechooser");
    await button(page, "Add images or files").click();
    await (
      await chooser
    ).setFiles([
      { name: "screen.png", mimeType: "image/png", buffer: PNG },
      { name: "notes.md", mimeType: "text/markdown", buffer: Buffer.from("Keep it small") },
    ]);
    await page.getByText("Image, 70 bytes").waitFor();
    await page.getByText("Text file, 13 bytes").waitFor();
    const warning = await page.getByText("Check images and PDFs").locator("..").innerText();
    expect(warning).toContain("can’t find them in an image or a PDF");
    await button(page, "Remove notes.md").click();
    expect(await page.getByText("notes.md").count()).toBe(0);

    await button(page, "Add an issue").click();
    await field(page, "Number or address").fill("https://github.com/acme/books/issues/41");
    await button(page, "Add").click();
    await page.getByText("From acme/books, with its comments").waitFor();
    await page.getByLabel("Budget").fill("$2");
    expect(await problemsForAccessibility(page)).toEqual([]);
    await button(page, "Write the brief").click();

    const runId = await untilBrief(page);
    expect(await page.locator("main p").first().innerText()).toBe("Add search to the book list");
    const goal = await page.getByRole("region", { name: "Goal" }).innerText();
    expect(goal).toContain("Comment on issue #41 by jonas “let me search”");
    const from = page.getByRole("link", { name: "Comment on issue #41 by jonas" });
    expect(await from.getAttribute("href")).toBe(comment);
    expect(await items(page, "Constraints").innerText()).toContain(
      "What you typed “Please add no packages.”",
    );
    const checks = await items(page, "Done when").allInnerTexts();
    expect(checks[0]).toContain("screen.png, not checked. Claude reads there: “Search goes here”");
    expect(checks[1]).toContain("Suggested by Claude.");
    expect(await items(page, "References").innerText()).toContain("look at it yourself");

    // What it was drafted from is beside it.
    const activity = page.getByRole("region", { name: "Activity" });
    await activity.getByText(ASKED).waitFor();
    await activity.getByText("with 1 comment").waitFor();
    const picture = activity.getByRole("img", { name: "screen.png, as you gave it" });
    await expect
      .poll(() => picture.evaluate((image: HTMLImageElement) => image.naturalWidth))
      .toBe(1);
    expect(await problemsForAccessibility(page)).toEqual([]);

    await button(page, "Edit: People can find a book.").click();
    await field(page, "Goal").fill("People can find a book by its title.");
    await button(page, "Save").click();
    await page.getByText("Written by you.").waitFor();
    await button(page, "Answer: Should it still be there after a reload?").click();
    await field(page, "Your answer to").fill("No.");
    await button(page, "Save").click();
    await items(page, "Constraints").getByText("after a reload? No.").waitFor();
    expect(await items(page, "Open questions").count()).toBe(0);
    await button(page, "Edit: screen.png shows the place.").click();
    await button(page, "Remove").click();
    await expect.poll(() => items(page, "References").count()).toBe(0);
    await button(page, "Add a check").click();
    await field(page, "Done when").fill("Capital letters do not matter.");
    await button(page, "Save").click();
    await items(page, "Done when").getByText("Capital letters do not matter.").waitFor();

    expect(await page.getByLabel("Budget").inputValue()).toBe("$2.00");
    await page.getByLabel("Minutes").fill("30");
    await button(page, "Approve and start").click();
    await headline(page, "Building");
    const approved = (await runs.events(runId)).find(({ type }) => type === "run.approved");
    expect(approved?.payload).toEqual({
      briefVersion: 5,
      limits: { microUsd: 2_000_000, minutes: 30, sandboxes: 8 },
    });
    expect((await plane.readBrief(runId)).brief).toMatchObject({
      goal: { text: "People can find a book by its title." },
      references: [],
      questions: [],
    });

    // The approved brief can still be read, but not changed.
    await page.getByRole("tab", { name: "Brief" }).click();
    await page.getByText("Capital letters do not matter.").waitFor();
    expect(await page.getByRole("button", { name: /^Edit/ }).count()).toBe(0);
    await page.getByRole("link", { name: "New run" }).click();
    await headline(page, "What should be built?");
    await runs.stop(runId);
  });

  it("goes the same way with only a keyboard, and keeps the focus in place", async ({ page }) => {
    const asked = "Sort the list by author";
    world.scriptDraft(asked, {
      send: () =>
        Promise.resolve({
          outcome: "drafted",
          cost: { microUsd: 0 },
          draft: {
            title: "Sort",
            goal: source("Sorted by author.", "s1", asked),
            ...{ constraints: [], criteria: [], references: [] },
            questions: [source("Upwards?", "")],
          },
        }),
    });
    const focused = () => page.evaluate(() => document.activeElement?.ariaLabel);
    await page.goto(address);
    await button(page, "Add images or files").waitFor();
    for (let i = 0; i < 10; i += 1) {
      await page.keyboard.press("Tab");
      if (await page.evaluate(() => document.activeElement?.tagName === "TEXTAREA")) break;
    }
    await page.keyboard.type(asked);
    await tabTo(page, "Add an issue");
    await page.keyboard.press("Enter");
    await page.keyboard.type("41");
    await page.keyboard.press("Escape");
    expect(await focusedText(page)).toBe("Add an issue");
    await page.keyboard.press("Enter");
    await page.keyboard.type("#7");
    await page.keyboard.press("Enter");
    expect(await focusedText(page)).toBe("Add an issue");
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Shift+Tab");
    expect(await focused()).toBe("Remove Issue #7");
    await page.keyboard.press("Enter");
    await page.locator("h2:focus", { hasText: "Images, files and issues" }).waitFor();
    await tabTo(page, "Write the brief");
    await page.keyboard.press("Enter");

    const runId = await untilBrief(page);
    await tabTo(page, "Edit");
    expect(await focused()).toBe("Edit: the title");
    await page.keyboard.press("Enter");
    await page.keyboard.type(" the list");
    await page.keyboard.press("Enter");
    await page.getByRole("status").filter({ hasText: "Saved." }).waitFor({ state: "attached" });
    expect(await focused()).toBe("Edit: the title");
    expect((await plane.readBrief(runId)).brief.title).toBe("Sort the list");

    await tabTo(page, "Edit");
    await page.keyboard.press("Enter");
    await page.keyboard.type(" No, not this.");
    await page.keyboard.press("Escape");
    await page.locator("[aria-label='Edit: Sorted by author.']:focus").waitFor();

    await tabTo(page, "Answer");
    await page.keyboard.press("Enter");
    await page.keyboard.type("Yes.");
    await page.keyboard.press("Enter");
    await page.locator("h2:focus", { hasText: "Open questions" }).waitFor();
    await items(page, "Constraints").getByText("Upwards? Yes.").waitFor();

    await tabTo(page, "Add a reference");
    await page.keyboard.press("Enter");
    await page.keyboard.type("The old page.");
    await page.keyboard.press("Enter");
    await page.locator("button:focus", { hasText: "Add a reference" }).waitFor();

    await page.keyboard.press("ControlOrMeta+Home");
    await page.locator("h1").evaluate((heading) => {
      heading.focus();
    });
    await tabTo(page, "Approve and start");
    await page.keyboard.press("Enter");
    await headline(page, "Building");
    await runs.stop(runId);
  });

  it("says what is wrong with what was added or typed", async ({ page }) => {
    await page.goto(address);
    await page.getByLabel("Repo").selectOption("acme/app");
    await page.getByText("Off for this repo").waitFor();
    await button(page, "Write the brief").click();
    await problem(page, "Describe what should be built");
    await page.locator("textarea:focus").waitFor();

    const files = page.locator("input[type=file]");
    const mimeType = "application/octet-stream";
    await files.setInputFiles({ name: "big.pdf", mimeType, buffer: Buffer.alloc(5_000_001) });
    await page.getByText("An image or a file can have up to 5 MB.").waitFor();
    await button(page, "Write the brief").click();
    await problem(page, "Remove the files that could not be added");
    await button(page, "Remove big.pdf").click();

    await button(page, "Add an issue").click();
    await field(page, "Number or address").fill("https://github.com/acme/books/issues/41");
    await field(page, "Number or address").press("Enter");
    await problem(page, "That issue is in acme/books.");
    await field(page, "Number or address").fill("41");
    await button(page, "Write the brief").click();
    await problem(page, "Add the issue first");
    await field(page, "Number or address").press("Enter");
    await page.getByText("From acme/app, with its comments").waitFor();

    // An issue belongs to its repo, and the same number means another one elsewhere.
    await page.getByLabel("Repo").selectOption("acme/books");
    await page.getByText("This issue is in acme/app, and the run is for acme/books.").waitFor();
    await button(page, "Write the brief").click();
    await problem(page, "Remove the issues of other repos");
    await button(page, "Add an issue").click();
    await field(page, "Number or address").fill("41");
    await field(page, "Number or address").press("Enter");
    await page.getByText("From acme/books, with its comments").waitFor();
    await button(page, "Remove Issue #41 of acme/app").click();
    await page.getByText("This issue is in").waitFor({ state: "detached" });

    await page.getByLabel("Budget").fill("lots");
    await button(page, "Write the brief").click();
    await problem(page, "Enter the budget as an amount");
    await page.getByLabel("Budget").fill("$1");
    await page.getByLabel("Working time").fill("0");
    await button(page, "Write the brief").click();
    await problem(page, "Enter the minutes as a whole number");
    expect(await problemsForAccessibility(page)).toEqual([]);
  });

  it("approves no brief while a change to it is open", async ({ page }) => {
    const runId = await openBrief(page, "Hold back");
    await button(page, "Edit: the title").click();
    await field(page, "Title").fill("Hold back more");
    await button(page, "Approve and start").click();
    await problem(page, "Save or cancel your change to the brief first.");
    expect(await runs.status(runId)).toBe("awaiting_approval");
    // Neither another change nor a look at another tab loses the words.
    await button(page, "Add a check").click();
    await problem(page, "Save or cancel this first.");
    await page.locator("textarea:focus").waitFor();
    expect(await field(page, "Title").inputValue()).toBe("Hold back more");
    await page.getByRole("tab", { name: "Checks" }).click();
    await page.getByRole("tab", { name: "Brief" }).click();
    expect(await field(page, "Title").inputValue()).toBe("Hold back more");
    await button(page, "Cancel").click();
    await button(page, "Approve and start").click();
    await headline(page, "Building");
    await runs.stop(runId);
  });

  // Chromium reports refused and lost requests in the console, so these have pages of their own.
  const openPage = async () => {
    const page = await (browser as Browser).newPage();
    page.setDefaultTimeout(20_000);
    return page;
  };

  test("undoes nobody’s change, and keeps the words of the one who was late", async () => {
    const page = await openPage();
    const runId = await openBrief(page, "Two people");
    await button(page, "Edit: the title").click();
    await field(page, "Title").fill("Mine");
    const { version, brief } = await plane.readBrief(runId);
    await plane.editBrief(randomUUID(), {
      ...{ runId, userId: "other", briefVersion: version, title: brief.title, goal: "Theirs" },
      ...{ constraints: [], criteria: [], references: [], questions: [] },
    });
    await page.getByRole("region", { name: "Goal" }).getByText("Theirs").waitFor();
    await button(page, "Save").click();
    await problem(page, "The brief was changed in the meantime");
    expect(await field(page, "Title").inputValue()).toBe("Mine");
    await button(page, "Save").click();
    await button(page, "Edit: the title").waitFor();
    expect((await plane.readBrief(runId)).brief).toMatchObject({
      ...{ title: "Mine", goal: { text: "Theirs" } },
    });
  });

  /** What someone else does to the brief of a run, while this person looks at it. */
  const changeElsewhere = async (
    runId: string,
    change: { title?: string; questions?: { text: string }[] },
  ) => {
    const { version, brief } = await plane.readBrief(runId);
    await plane.editBrief(randomUUID(), {
      ...{ runId, userId: "other", briefVersion: version },
      ...{ title: brief.title, goal: brief.goal.text },
      ...{ constraints: [], criteria: [], references: [], questions: [] },
      ...change,
    });
  };

  test("shows what someone else made of the same words, before they are replaced", async () => {
    const page = await openPage();
    const runId = await openBrief(page, "The same words");
    await button(page, "Edit: the title").click();
    await field(page, "Title").fill("Mine");
    await changeElsewhere(runId, { title: "Theirs" });
    await page.getByText("It was changed in the meantime, and now says “Theirs”").waitFor();
    await button(page, "Save").click();
    await problem(page, "The brief was changed in the meantime");
    expect(await page.getByText("now says “Theirs”").count()).toBe(1);
    expect(await problemsForAccessibility(page)).toEqual([]);
    await button(page, "Save").click();
    await button(page, "Edit: the title").waitFor();
    expect((await plane.readBrief(runId)).brief.title).toBe("Mine");
  });

  test("keeps the question of an answer, though someone else removes it meanwhile", async () => {
    const page = await openPage();
    const runId = await openBrief(page, "Answer me");
    await changeElsewhere(runId, { questions: [{ text: "On a phone too?" }] });
    await button(page, "Answer: On a phone too?").click();
    await field(page, "Your answer to").fill("No.");
    await changeElsewhere(runId, {});
    await page.getByText("It was removed in the meantime.").waitFor();
    await field(page, "Your answer to “On a phone too?”").waitFor();
    await button(page, "Save").click();
    await problem(page, "The brief was changed in the meantime");
    await button(page, "Save").click();
    await items(page, "Constraints").getByText("On a phone too? No.").waitFor();
  });

  test("leaves a new question alone when the one that was answered is gone", async () => {
    const page = await openPage();
    const runId = await openBrief(page, "Another question");
    await changeElsewhere(runId, { questions: [{ text: "On a phone?" }] });
    await button(page, "Answer: On a phone?").click();
    await field(page, "Your answer to").fill("No.");
    await changeElsewhere(runId, {});
    await changeElsewhere(runId, { questions: [{ text: "In which language?" }] });
    await items(page, "Open questions").getByText("In which language?").waitFor();
    await page.getByText("It was removed in the meantime.").waitFor();
    await button(page, "Save").click();
    await problem(page, "The brief was changed in the meantime");
    await button(page, "Save").click();
    await items(page, "Constraints").getByText("On a phone? No.").waitFor();
    expect((await plane.readBrief(runId)).brief.questions).toMatchObject([
      { text: "In which language?" },
    ]);
  });

  test("lets nobody type into a change that is being saved", async () => {
    const page = await openPage();
    const runId = await openBrief(page, "Slow save");
    let answer = (): void => undefined;
    const isHeld = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const isAsked = page.waitForRequest("**/brief");
    await page.route("**/brief", async (route) => {
      if (route.request().method() === "GET") return route.fallback();
      await isHeld;
      await route.abort();
    });
    await button(page, "Edit: the title").click();
    await field(page, "Title").fill("Mine");
    await field(page, "Title").press("Enter");
    await isAsked;
    await button(page, "Saving").waitFor();
    await page.keyboard.type(" and more");
    await page.keyboard.press("Escape");
    for (const name of ["Cancel", "Add a check"]) {
      expect(await button(page, name).getAttribute("aria-disabled")).toBe("true");
      await button(page, name).click({ force: true });
    }
    // It is still being saved after a look at another tab.
    await page.getByRole("tab", { name: "Checks" }).click();
    await page.getByRole("tab", { name: "Brief" }).click();
    await button(page, "Saving").waitFor();
    answer();
    await problem(page, "That didn’t go through.");
    expect(await field(page, "Title").inputValue()).toBe("Mine");
    await field(page, "Title").fill("Mine and more");
    await page.unrouteAll();
    await button(page, "Save").click();
    await button(page, "Edit: the title").waitFor();
    expect((await plane.readBrief(runId)).brief.title).toBe("Mine and more");
  });

  /** Keeps back what is saved to the brief until `go` is called. */
  const holdSaves = async (page: Page) => {
    let go = (): void => undefined;
    const isHeld = new Promise<void>((resolve) => {
      go = resolve;
    });
    await page.route("**/brief", async (route) => {
      if (route.request().method() !== "GET") await isHeld;
      await route.continue();
    });
    return () => {
      go();
    };
  };

  test("leaves the focus with someone who has moved on, and the form open until it is saved", async () => {
    const page = await openPage();
    const runId = await openBrief(page, "Moved on");
    await changeElsewhere(runId, { questions: [{ text: "On a phone too?" }] });
    const go = await holdSaves(page);
    await button(page, "Edit: On a phone too?").click();
    await button(page, "Remove").click();
    await button(page, "Saving").waitFor();
    // Its words are as they were, but there is still something under way.
    await field(page, "Open questions").press("Enter");
    await button(page, "Saving").click();
    await field(page, "Open questions").waitFor();
    await button(page, "Approve and start").click();
    await problem(page, "Save or cancel your change to the brief first.");

    await page.getByLabel("Budget").fill("");
    go();
    await page.keyboard.type("$1");
    await expect.poll(() => items(page, "Open questions").count()).toBe(0);
    await field(page, "Open questions").waitFor({ state: "detached" });
    await page.keyboard.type("2");
    expect(await page.getByLabel("Budget").inputValue()).toBe("$12");
  });

  it("keeps the words when Escape only closes the suggestions of an input method", async ({
    page,
  }) => {
    const escape = (name: string) =>
      field(page, name).dispatchEvent("keydown", { key: "Escape", isComposing: true });
    await page.goto(address);
    await button(page, "Add an issue").click();
    await field(page, "Number or address").fill("41");
    await escape("Number or address");
    expect(await field(page, "Number or address").inputValue()).toBe("41");

    await openBrief(page, "Composed");
    await button(page, "Edit: the title").click();
    await field(page, "Title").fill("本の検索");
    await escape("Title");
    expect(await field(page, "Title").inputValue()).toBe("本の検索");
  });

  test("keeps an open change to read and copy after the run was approved elsewhere", async () => {
    const page = await openPage();
    const runId = await openBrief(page, "Approved elsewhere");
    await button(page, "Add a check").click();
    await field(page, "Done when").fill("Mine");
    await plane.approveRun(randomUUID(), {
      ...{ runId, userId: "other", briefVersion: 1 },
      limits: { microUsd: 1_000_000, minutes: 60, sandboxes: 8 },
    });
    await headline(page, "Building");
    await problem(page, "The brief can’t be changed any more, so this can’t be saved.");
    const mine = field(page, "Done when");
    expect(await mine.inputValue()).toBe("Mine");
    expect(await mine.evaluate((area: HTMLTextAreaElement) => area.readOnly)).toBe(true);
    await page.locator("textarea:focus").waitFor();
    expect(await problemsForAccessibility(page)).toEqual([]);
    await page.keyboard.press("Escape");
    await mine.waitFor({ state: "detached" });
    await page.locator("h1:focus, h2:focus").waitFor();
    await runs.stop(runId);
  });

  test("says when words are too long, and cuts nothing off", async () => {
    const page = await openPage();
    await page.goto(address);
    await page.getByLabel("Describe it").fill("x".repeat(20_001));
    await button(page, "Write the brief").click();
    await problem(page, "The description has 20,001 characters. It can have up to 20,000.");
    await page.locator("textarea:focus").waitFor();
    const runId = await openBrief(page, "Too long");
    await button(page, "Edit: the title").click();
    await field(page, "Title").fill("x".repeat(201));
    await button(page, "Save").click();
    await problem(page, "This has 201 characters. It can have up to 200.");
    expect((await field(page, "Title").inputValue()).length).toBe(201);
    expect((await plane.readBrief(runId)).version).toBe(1);
  });

  test("makes one run and one change, though the first answers are lost", async () => {
    const page = await openPage();
    await page.goto(address);
    await page.getByLabel("Describe it").fill("Only once");
    const loseAnswer = (path: string) =>
      page.route(
        path,
        async (route) => {
          await route.fetch();
          await route.abort();
        },
        { times: 1 },
      );
    await loseAnswer("**/runs");
    await button(page, "Write the brief").click();
    await problem(page, "That didn’t go through.");
    await button(page, "Write the brief").click();
    const runId = await untilBrief(page);
    const { rows } = await database.pool.query(
      `select run_id from event where type = 'run.created' and payload::text like '%Only once%'`,
    );
    expect(rows).toHaveLength(1);

    await button(page, "Add a check").click();
    await field(page, "Done when").fill("It is there.");
    await loseAnswer("**/brief");
    await button(page, "Save").click();
    await problem(page, "That didn’t go through.");
    await button(page, "Save").click();
    await button(page, "Add a check").waitFor();
    expect((await plane.readBrief(runId)).brief.criteria).toHaveLength(1);
  });

  test("says why a file is refused, and tries again after a lost connection", async () => {
    const page = await openPage();
    await page.goto(address);
    const files = page.locator("input[type=file]");
    const buffer = Buffer.from([0, 1, 2, 255]);
    await files.setInputFiles({ name: "app.exe", mimeType: "image/png", buffer });
    await page.getByText("This file is none of them").waitFor();
    expect(await button(page, "Try again: app.exe").count()).toBe(0);
    wire.cut();
    await files.setInputFiles({ name: "a.png", mimeType: "image/png", buffer: PNG });
    await page.getByText("It could not be uploaded.").waitFor();
    connect();
    await button(page, "Try again: a.png").click();
    await page.getByText("Image, 70 bytes").waitFor();
  });

  test("waits for the control plane, and leads to the recorded runs meanwhile", async () => {
    wire.cut();
    const page = await openPage();
    await page.goto(address);
    await page.getByText("Can’t reach the control plane.").waitFor();
    await page.getByRole("link", { name: "Recorded runs" }).click();
    await headline(page, "Recorded runs");
    await page.getByRole("link", { name: "New run" }).click();
    await page.getByText("Can’t reach the control plane.").waitFor();
    connect();
    await page.getByLabel("Describe it").waitFor();
  });

  it.for([
    { theme: "dark", width: 390 },
    { theme: "light", width: 320 },
  ])("fits a phone of $width pixels in $theme", async ({ theme, width }, { page }) => {
    scriptSearch(`Phone ${String(width)}`);
    await page.setViewportSize({ width, height: 844 });
    await page.context().addCookies([{ name: "theme", value: theme, url: address }]);
    await page.goto(address);
    const files = page.locator("input[type=file]");
    const name = `${"a-long-name-without-a-space".repeat(4)}.png`;
    await files.setInputFiles({ name, mimeType: "image/png", buffer: PNG });
    await page.getByText("Image, 70 bytes").waitFor();
    await button(page, "Add an issue").click();
    expect(await widthOf(page)).toBe(width);
    expect(await problemsForAccessibility(page)).toEqual([]);

    await openBrief(page, `Phone ${String(width)}`);
    await button(page, "Answer: Should it still be there after a reload?").click();
    await field(page, "Your answer to").waitFor();
    expect(await widthOf(page)).toBe(width);
    expect(await problemsForAccessibility(page)).toEqual([]);

    await page.goto(`${address}/recordings`);
    expect(await widthOf(page)).toBe(width);
    expect(await problemsForAccessibility(page)).toEqual([]);
  });

  test("has a way on from an address that leads nowhere", async () => {
    const page = await openPage();
    await page.goto(`${address}/nowhere`);
    await headline(page, "There’s nothing here");
    await page.getByRole("link", { name: "New run" }).click();
    await headline(page, "What should be built?");
    await page.goto(`${address}/runs/${randomUUID()}`);
    await headline(page, "There’s no run here");
    await page.getByRole("link", { name: "Recorded runs" }).click();
    await headline(page, "Recorded runs");
  });
});

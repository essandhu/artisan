# 13. Build the live view on one run source, and show a design before the build

**Choice:**
- `apps/web` is a Next.js app. The live view gets a run through `RunSource`, which gives the events so far and takes commands. A player for recordings is the first source, and the API will be the second.
- What the screen shows is worked out from the run's events in one function, `buildRunView`, with the state taken from `applyRunEvent`.
- The player does what a person asks by adding events that the real log would accept. It ends the agent before it records a pause or stop, as the workflow does.
- The agent's own words are optional, because they are not run events. Live runs get them from task 7b.
- Spending is shown behind a button, and comes forward only when a limit stops the run.
- Styles are plain CSS modules with a few small components, dark by default. There is no component library.
- One test file builds the app, starts it and uses it in Chromium, by mouse and by keyboard. It is part of `pnpm check`, and also looks for accessibility problems with axe.
- Comments on the app preview move from stage 5 to stage 1, right after the preview (task 14b).
- Choosing among clickable mockups before the build moves from the "later" list to first after stage 1. This replaces that part of [decision 3](0003-flexible-input.md).

**Why:** With one source interface, the view could be built and tested before the API, and connecting it changes no part of the screen. The user compared three versions of the design. A chat beside a preview was clear but less liked than an open page with a chart, and a version that led with money felt discouraging. Seeing and adjusting the result is the part they missed most, so commenting and choosing a design come sooner.

**Rejected:**
- Playing recordings through a fake server: it needs the API first, and the browser would test the server instead of the view.
- A recording that ignores pause and stop: the controls are what this view adds, so they must work.
- Separate component tests in a simulated browser: they cannot show that focus, layout or a real build works.
- Mockups inside stage 1: they need a working agent, the brief and the preview.

**Revisit when:** The screen needs many more kinds of controls, or a run has several agents at once (stage 4), because the chart gives each kind of work only one row.

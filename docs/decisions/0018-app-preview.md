# 18. Show the app through a gate of its own, and run it only while someone looks

**Choice:**
- A repo's settings can hold a preview command, such as `pnpm dev`, and the port where the app then listens. A repo without them has no preview.
- The app runs in the sandbox of the agent at work. It starts when the live view first asks for it (`POST /runs/{id}/preview`), and only after the code is there. If it ends, it is started again for as long as someone asks. The idempotency keys count up, and a mark that each start prints first tells a new command from one that ended before a restart. When the command or the port changes in the settings, the old app is ended and then the new one starts, with an address of its own. Without a command, the app is only ended. The mark names the settings too, so that this also works after a restart.
- Updating the page is left to the app's own development server. The gate passes WebSockets and open streams on, so the page changes as it would on a developer's machine.
- Browsers reach the app through a gate in the control plane, and not at the address that the sandbox provider gives. Each agent's app gets a name that nobody can guess, such as `http://3f…9a.localhost:4000/`. It works until the sandbox is gone.
- To a browser that name is another site than the web app. The frame is sandboxed too: no pop-ups, no downloads, and no way to move the page around it.
- The gate adds a content security policy to every answer, so that the page connects only to its own app. It refuses service workers, which could leave the policy out. It takes away the app's own rule against being framed.
- The policy has no rule for WebRTC, for connecting ahead of time or for looking up names. So the gate also sends `Connection-Allowlist: (response-origin); redirects=allow`, which covers all of them. Without the last part, browsers block every redirect, such as the one after signing in. The gate itself refuses a redirect that leaves the app. The answers that the gate writes itself carry rules that allow nothing, because a page can show one in a frame of its own and act from there. A browser without it shows no preview.
- For about five seconds after a click in the page, browsers let it take the keyboard focus from the web app. So once someone goes from the page to a control of the web app, a clear cover lies over the page for six seconds. A person who goes back clicks on the cover, or uses the Tab key. If the page gets the focus in any other way, it took it, and the web app loads it again and gives the focus back. A page that leaves the focus alone keeps its state.
- The gate shares the API's port and tells the two apart by name. So the web app can let its frames go only to `*.localhost` on that one port. On any other, a page could load itself again from the provider's own address, which adds no policy. The web app also refuses to be shown in a frame itself.
- A run opens on Changes, and moves to the Preview tab once there is something to show, unless the person has picked a tab. On a phone, the preview then comes before the activity.
- Nothing about a preview is recorded, because no state of a run follows from it.

**Why:** An agent wrote the page, and it runs in the browser of someone who can approve and stop runs. Cookies do not tell ports apart, so another port on the same host would share the web app's session. Without a network, a sandbox cannot send code away, but a page in a browser could, so the policy matters as much as the frame. Starting the app only for someone who looks saves memory and time in every other run.

**Tried:** With Vite 8 and React in a Docker sandbox, an edit showed in Chromium in about a quarter of a second, and the page kept its state.

With Chromium 159 and a normal profile, a page with only the policy looked up every name in its `preconnect` and `dns-prefetch` tags, in links that the pointer was over, and in its WebRTC servers. With the allowlist it looked up none, also from frames with `srcdoc`, `blob:` and `data:` addresses. Playwright's usual private windows ignore those tags, so they say nothing about this.

**Limits:**
- There is a preview only while an agent works. During the checks, a pause and after the end there is no sandbox to run it in.
- The app has to be able to start from the code as it is loaded, so its dependencies must be in the image.
- A page gets nothing from other servers, such as fonts or scripts from a public address.
- Browsers give the page no cookies, because it is a frame from another site. An app that needs them, such as for signing in, does not work in the preview. Local storage works, and starts empty for each agent.
- The preview needs Chromium 152 or later, which Chrome and Edge are built on. Other browsers show a message in its place.
- The first click on the app within six seconds of using the web app only leads back into it, and does nothing in the app. The same goes for scrolling until then. On a touch screen, this can happen after every use of the web app, because touches in the frame cannot be seen.
- A key that is pressed in the few milliseconds before a page that took the focus is reset can be lost.
- The app shares the sandbox's memory and ports with the agent. If the agent starts the same app, one of the two may not get its port.
- The gate passes requests on over plain HTTP, which is what the Docker provider needs. A hosted provider with addresses of its own needs more (task 16).
- Chromium finds `*.localhost` by itself. Other browsers have not been tried.

**Rejected:**
- The provider's address in the frame: it is on the same host as the API, any website could look for its port, and nothing could add the policy.
- A port of its own for the gate: the web app would have to be told it as well.
- A frame without an origin: scripts from development servers do not load in one.
- Starting the app in the run's workflow: it would run for nobody, and its failure would have to mean something for the run.
- Hiding the frame while someone types: a page with `display: none` keeps the focus and gets every key.
- Handing the focus back and leaving the page as it is: the page takes it again at once, and about a third of the letters were lost.
- Keeping the sandbox after the agent is done, to go on showing the app: it would hold up the checks or take memory for hours. It can be added once people miss it.

**Revisit when:** Something is hosted, which needs a real domain for previews, or people want to try the app after the agent is done.

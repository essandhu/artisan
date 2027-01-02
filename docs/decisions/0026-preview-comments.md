# 26. Pick an element through a script in the app's page, and pass what the page says on as data

**Choice:**
- A person presses Comment above the preview, points at an element, picks it and writes what should change. Each comment goes to the agent at once, as a message like any other. The event `steer.sent` has a version 2 for it, which adds the element.
- While a person picks, a clear layer of the web app lies over the app. It takes the clicks and the keys, so the app does nothing and its page gets no chance to take the focus. It stays until the comment is sent or given up.
- The preview gate adds a small script of ours to the end of each page that a browser opens. The layer asks it what is at a point, and it answers with the element's place, type, text and file. Only whole pages get the script, and not what a page asks for itself.
- The script is never told what the person writes, because the page can read everything that the script can.
- The web app used to ignore everything from the page. Now it listens while a person picks, and only to that frame, for an answer in a fixed form to its last question. The person sees what was picked before they send it.
- The file, its line and the component come from what React's development mode keeps about each element. The stack of its creation gives the place in the compiled code, the compiled file names its source, and its source map gives the line. An element that a library renders leads to the app's own component that uses the library.
- A file counts only if it is in the repo's folder. Nobody checks that it is there or that it is the right one.
- The agent gets the person's words first. Then comes one line of JSON with the element, which is described as data and not as instructions. Nothing in it can start a new line.

**Why:** An agent wrote the page, so everything that it says about itself can be wrong, or an instruction in disguise. The worst that it can do this way is to name another element or file, which the person can see. Reading what React keeps needs no change to the app, while a build plugin would have to be added to each repo.

**Tried:** With React 19 and Vite 8 in Chromium 159, a comment on a button reached a fake agent with the right component, file and line. The app's own click did not happen, and its page never got the comment. On January 2, 2027, Claude Sonnet 5.6 was given one in the sample app, and put the new control where it asked ([results](../results/stage-1.md)).

**Limits:**
- Only development builds of React 19 name the file, and only Vite has been tried. Other apps send the element's type, its text and the address of its page, and the agent has to find it.
- An app whose own content security policy refuses scripts from its own address cannot be commented on. The preview then says that the page is not answering.
- A file that changed since the element was rendered can give a line that is slightly off.
- The mark does not follow an element that moves while the comment is being written.
- What is inside a frame of the app's own cannot be picked, only the frame.
- On a touch screen, the app cannot be scrolled while picking.
- There is no screenshot of the element.

**Rejected:**
- Letting the page take the click: it would also press the app's own buttons, and let the page take the focus.
- A build plugin that marks each element with its file: every repo would have to add it.
- Collecting several comments before sending them: the user chose to send each at once. It can be added later.

**Revisit when:** People use it with other frameworks, or a comment needs a picture to be understood.

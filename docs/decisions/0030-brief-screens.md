# 30. Show the brief on the run's own page, and change one item at a time

**Choice:**
- The brief has no page of its own. It is the first tab of the live view, and the one that shows until an agent starts on the work. So a run has one address from its first draft to its pull request, and the same layout.
- The first page of the web app starts a run. Recorded runs moved to `/recordings`. Every page has the same header with links to both, also those that say that something is missing.
- A person changes one item at a time, and each change saves the next version of the brief. A change names the version that it began from. If someone else was faster, it is refused, the words stay in the form, and saving again puts them on the newest version. The form also says what the item says by now, or that it is gone, because it stands in the item's place. Nothing else can be changed while a change is being saved, or while words are not saved yet. If the brief is approved or the run is stopped elsewhere, the words stay on the page to read and copy.
- No id of an item is given out twice, so that an open change cannot hit an item that replaced its own. New ids are made from the number of the version.
- Words that are too long are refused with their length, because a browser would cut them without a word.
- An answer to an open question becomes a constraint, together with its question, because "No" alone says nothing to an agent. It is the question as the person read it, also if someone else changed or removed it meanwhile.
- A brief can be approved only once it is on the page, and not while a change to it is open.
- What a person gave is shown from the run's first event. Names and links come from the sources of the brief. Only the originals are fetched, from `GET /runs/{id}/uploads/{upload}`.
- Originals are untrusted. Images are shown, and everything else is only downloaded. The answer forbids scripts and guessing at the kind, and another website cannot show one inside itself.
- The agreed look is the live view. New screens use its layout, styles and parts, and each is tested with a mouse, with a keyboard, with axe, in dark and light, and down to 320 pixels wide.

**Why:** A person who approves a brief has to compare it with what they gave, and then wants to see what becomes of it. One page does both, and there is no moment at which it is replaced by another.

**Rejected:**
- A page for the brief that leads to the run after approval: two layouts to learn, and two addresses for one run.
- One form for the whole brief with one Save button: a lost page would lose every change, and two people would collide on all of it.
- Opening PDFs in the browser: its reader does not work in an answer that forbids scripts.
- Settings for web search in each run: they belong to the repo ([decision 27](0027-web-reader.md)), so the start page only shows them. The screen that changes them came with [decision 31](0031-repo-settings.md).

**Revisit when:** two people often edit one brief at the same time, or plans from stage 4 have to be approved together with it.

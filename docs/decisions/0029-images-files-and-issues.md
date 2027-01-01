# 29. Keep what a run was given, take its kind from its content, and mark what nobody could check

**Choice:**
- An image or a file is uploaded before its run is created, with `POST /uploads?name=`. The `Idempotency-Key` is its id. The answer is the input to create a run with. Creating the run copies the upload to the run's artifacts in the same transaction, so several runs can start from one upload. Uploads are deleted after a day.
- The harness finds out the kind from the first bytes, and ignores what the browser says. It takes PNG, JPEG, WebP and GIF images, PDFs, and anything else that is plain text in UTF-8. Each can have up to 5 MB, and all of a run's together 20 MB.
- A GitHub issue must be from the run's own repo. Its title and text are one source, and each comment is another. Pictures in it are left out. It is fetched when the brief is drafted, by `GitHubIssues` behind `InputSource`, and then kept with the run. So the agent gets what the brief was drafted from, even if the issue has changed since.
- Everything that the person did not type in Artisan is `outside`, also an issue or a file that they wrote.
- `unchecked` is a new mark for where an item of a brief is from. The model says that the item is from an image or a PDF, and the harness cannot read those to check.
- The model gets images and PDFs themselves, each right after the JSON line that names it. An agent gets them as files in `/tmp/artisan-inputs`, outside the repo, under names that the harness makes up. The agent image has `poppler-utils`, which the Agent SDK needs to open a PDF of more than ten pages. Its task names the files in the same quoted lines as the other sources.
- The GitHub App needs read access to issues for a private repo. Each read uses a token with only that. If the app does not have it, the harness asks with the token that it uses for downloads, which is enough for a public repo.

**Why:** The one thing that protects a run from a hidden instruction is that a person reads the brief, so the brief must never claim more than was checked. Keeping the inputs with the run means that a restart, another draft and the agent all work from the same thing.

**Limits:**
- Known kinds of secret are removed from text files, names and issues. In an image or a PDF nothing can find them, and they go to the model and into the sandbox. The screen for uploads has to say so (task 12c).
- A brief can name at most 200 sources. An issue with more than 100 comments, or with more than a million characters in all, pauses the run.
- Text that an issue hides in an HTML comment goes to the model as well. The mark then quotes it, which is how a person gets to see it.
- A damaged or locked PDF is noticed only when the API refuses to count it. That costs nothing, and pauses the run.
- Uploads are in the database, and go through memory whole. That fits one person on one machine.

**Rejected:**
- Sending files inside the request that creates a run: a retry would send them all again, and a browser could not show the progress of each.
- Reading the text out of PDFs to check quotes: it needs a parser for untrusted files inside the harness, and would still miss scanned pages.
- One source for an issue with all its comments: text in one comment could then pass for another person's.
- Word and other Office files: they would need a converter. A person can save one as a PDF.
- Refusing a text file that holds a secret: removing it is what happens to typed text too.

**Revisit when:** `pnpm try:brief` shows that drafts from images or PDFs are poor, or the harness is hosted and needs object storage.

# 23. Keep a bare copy of each repo in the harness, and make commits from plain files

**Choice:**
- `GitCode` in `apps/control-plane/src/code` implements `CodeTransfer`. The harness downloads the repo, and a sandbox never contacts GitHub, so it needs neither a route there nor a token.
- The harness's copy is bare: it holds git's data and no checked-out files. Submodules are not fetched. Hooks, filters, credential helpers and automatic clean-up are off, and git gets only a few of the harness's environment variables. Nothing from a repo is installed, built or run outside a sandbox.
- To load code, the harness sends a git bundle, and git inside the sandbox unpacks it. The image therefore needs git, and `node` where commands find it.
- To save work, git inside the sandbox lists the files that differ from the loaded commit, in a git folder made for this. So it does not matter whether the agent committed, or what it did to the repo's own git folder. Ignored files stay out, unless the repo already held them. Line endings that the agent did not change stay as they are.
- The harness treats that answer as untrusted names and content. It never runs git on a folder from a sandbox, never takes a git folder out of one, and never writes them out as files. It builds one commit for each attempt, under Artisan's name.
- Refused are paths that are absolute, contain `..`, or name a `.git` folder in any spelling that a system might accept. So are new or changed links that lead out of the repo, and changes to a submodule. In a link, `..` may stand only at the start, because after another name it could climb from wherever another link leads. The harness also follows each link through all the others, because a new one can go through one that the repo already had. How long names and links may be is limited, because the harness does nothing else while it checks them.
- A download uses a token that can only read. It goes in a request header, which git gets through its environment. It is never in an address, a saved setting or a command's arguments, and git does not follow redirects. `holdSecrets` removes it from logs.
- A download may take 10 minutes and bring 200 MB. None starts once a copy, with the saved work of its runs, is over 2 GB. It arrives in a separate folder, so one that is cut off leaves nothing. An attempt may change 5,000 files with 50 MB in them.
- Each repo has its own copy. One is deleted, within about 10 minutes, once no unfinished run needs it. A paused run keeps it, because that may be the only place with its work. So does one whose repo the harness cannot tell. A copy appears and disappears all at once, so a crash leaves no half of one.
- The commit that a sandbox was given, and the one saved from it, are named in the copy. So a retry gives the same answer, also after a restart.

**Why:** The harness holds the keys, so a repo's code must not run there, and git trusts the settings in a folder that it works on. In a trial, `git fast-import` accepted a file called `.git/config` and one called `a/../b`, so the harness has to check names itself.

**Limits:**
- Git has no setting for the size of a download. The harness measures the folder ten times a second and then ends git, so it can go a little over.
- A repo that uses Git LFS gets the small placeholder files, because LFS works through a filter.
- An attempt that goes over a limit, or leaves a file that is refused, cannot be saved at all.
- An agent that adds, fills in or removes a submodule's folder makes its attempt impossible to save.
- A repo with history that git's own checks refuse cannot be downloaded.
- A security bug in git itself could still reach the harness, so git has to be kept up to date.
- Only one harness may use a folder of copies.

**Rejected:**
- Taking the agent's own commits out: they can name any author, and may leave out what the agent forgot to commit.
- Letting the sandbox download the repo: it would need a token next to an agent that is not trusted.
- Saving through GitHub's API: work would leave the harness before its checks have passed.

**Revisit when:** A repo is too large to copy whole, needs LFS or submodules, or the harness runs on more than one machine.

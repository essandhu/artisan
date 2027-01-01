# 31. Save all settings of a repo at once, and keep what is typed in memory

**Choice:**
- A repo's id is its full name, such as `acme/website`, because people see it in a run. GitHub does not tell capital letters from small ones, so two repos cannot differ only in those.
- All settings of a repo are saved together, and count up a version. A change names the version that it began from, and is refused if there is a newer one. The form then takes over what someone else changed, keeps this person's words, and says what the setting says by now where both changed the same one. Saving again puts it all on the newest version.
- New settings apply to what starts from then on, also in a run that is at work. A run does not keep a copy of them. Only the main branch cannot change while a run is building or checking, or is paused with work that it saved, because that work started from there, and its pull request would hold other changes too. A paused run without saved work takes the code anew when it goes on, so a wrong branch can be corrected for it.
- Settings that seem to hold a secret are refused as a whole, and so is the name of a repo. A host that the egress proxy adds a key for cannot be listed as a host that agents may reach.
- The listed hosts are for agents and the preview. A check cannot reach them, because it runs code that an agent wrote. The field says so.
- Turning web search off keeps the list of sites, for when it is turned on again.
- What someone typed on the start page, in a repo's settings or for a new repo stays in the memory of the page, also while they look at other pages. Reloading the page or closing it loses it. Something that is being sent goes on meanwhile, and does not take them away from where they are by then.
- The list of runs is read again every five seconds while someone can see it. Only the page of a run streams.
- The monthly limit can be changed above the list of runs, and where a run is paused at it. There, the new limit must leave enough for that run to go on.

**Why:** The check command and the preview command often change together, so saving one without the other could break a run that starts in between. Stored drafts could hold a secret that was typed by mistake, which memory forgets.

**Rejected:**
- Saving each setting on its own, as the items of a brief are: half of a change would already apply.
- Removing a secret and saving the rest: the command would then fail in a run, with no clear reason.
- Keeping drafts in the browser's storage: text with secrets would stay on the disk, and files do not fit.
- A stream for the list of runs: a browser opens only six connections to one address, and the pages of runs need them.
- Keeping the main branch with each run: runs rarely outlive such a change, and every part that handles code would need the branch handed to it.
- Asking GitHub whether a repo exists when it is added: the control plane has no GitHub App of its own to ask with yet.

**Revisit when:** people of a team change settings often, a main branch often has to change while runs wait, checks have to download packages, a run has to be repeated with the settings that it had, or the control plane can reach GitHub.

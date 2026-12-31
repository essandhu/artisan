# 20. Reach the Claude API with short-lived tokens where possible

**Choice:**

| Where the harness runs | How it signs in to the Claude API |
| --- | --- |
| Someone's own computer | [Sign-in with the `ant` CLI](https://platform.claude.com/docs/en/manage-claude/authentication#sign-in-with-the-cli), or an API key if that is not possible |
| Hosted, in Kubernetes or in CI | [Workload Identity Federation](https://platform.claude.com/docs/en/manage-claude/workload-identity-federation), which stores no secret |

- None of this changes what a sandbox gets. A token stays in the harness as a key does, and the egress proxy adds it ([decision 16](0016-egress-proxy.md)).
- `ant auth print-credentials --access-token` gives the token, and renews it first when needed. The proxy has to ask for it again during a run, because it does not last.
- A token goes in the `Authorization` header, as `Bearer <token>`. The API does not take one in `x-api-key`.
- Each new token is given to `holdSecrets` before it is first used, so that it is removed from logs and stored text like any key. Earlier ones stay on that list.
- Artisan uses a Claude workspace of its own, with a spending limit there too. A leak or a bug can then cost only so much, even if the harness counts wrong.
- An API key that is used instead is kept in the system's keychain or a secrets manager, and gets an expiry date.

**Why:** A token that is stolen stops working soon, and nobody has to remember to replace it. Keeping the real credential out of the sandbox matters more, and is already done.

**In use:** The proxy asks the `ant` CLI for the token before every request, so nothing has to know how long one lasts. It uses the `ant` profile `artisan`, or the one named in `ARTISAN_CLAUDE_PROFILE`. The harness does not read `ANTHROPIC_PROFILE`, because Claude Code would then use that sign-in as well. If `ANTHROPIC_API_KEY` is set, that is used instead.

**Not built yet:** Federation waits until Artisan is hosted, because until then there is nothing to connect it to.

**Rejected:**
- Only API keys: simpler, but one that leaks works until someone notices.
- CLI sign-in on a server: Anthropic means it for a person's own computer, and it acts as that person.

**Revisit when:** Artisan is hosted, or uses another company's models.

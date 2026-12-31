# 7. Run TypeScript source directly, with one set of checks

**Choice:**
- Packages export their `.ts` source, and Node runs it by stripping the types. There is no build step. Relative imports include the `.ts` extension, and TypeScript syntax that needs compiling, such as `enum`, is not allowed. ESLint refuses relative imports that end in `.js`, because the type checker accepts them and Node does not.
- One TypeScript config, one ESLint config and one Vitest config at the root cover every package. A package cannot be left out of the checks by forgetting a script.
- ESLint with typescript-eslint's strict type-aware rules, and Prettier for formatting.
- TypeScript stays on 6.0 for now, because typescript-eslint does not support 7 yet.
- CI uses the Node version in `.nvmrc`. Node 22.18 is the oldest supported, because it is the first that strips types without a flag.
- Vitest runs only files in a `test/` folder that end in `.test.ts`. ESLint refuses a test in any other file, so none is skipped silently.
- Tests that need Postgres use the real one from Docker Compose, locally and in CI. They fail when it is not running, and are never skipped.

**Why:** Fewer moving parts. Tests, the control plane and the type checker all read the same files, so nothing can run against a stale build.

**Rejected:**
- Compiling each package to `dist`: it adds a build order and stale output, and nothing here is published.
- Biome: faster and a single tool, but its React, Next.js and type-aware rules are less mature.
- An in-memory Postgres for tests: later work relies on real transactions and locking.

**Revisit when:** typescript-eslint supports TypeScript 7, a package needs publishing, or the checks become slow. The web app will need its own TypeScript config, which `pnpm typecheck` must then also run.

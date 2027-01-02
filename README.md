# Artisan

Artisan is a cloud harness that turns a brief into a pull request by running coding agents in isolated sandboxes. It opens that pull request only after running the checks itself.

A planning agent decides how to divide the work, and the harness checks that choice, enforces limits and records the result. People watch, steer and approve through a visual interface.

**Status:** design finished, stage 1 in progress. Runs can be started, approved and followed in the browser, with a fake agent or with Claude. The first real runs have [turned an issue into a pull request](docs/results/stage-1.md). "Artisan" is a working title.

- [Design](docs/design.md)
- [Stage 1 plan](docs/plans/stage-1.md)
- [Results of stage 1](docs/results/stage-1.md)
- [Decisions](docs/decisions/README.md)

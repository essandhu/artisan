# 14. Run each Docker sandbox without a network, and watch its commands from inside as root

**Choice:**
- `DockerSandboxProvider` in `packages/sandbox` makes one container for each sandbox, through the `docker` command line. All state is in Docker, so a restarted server finds the same sandboxes and commands.
- A container has no network. What a spec lists is reached through the egress proxy ([decision 16](0016-egress-proxy.md)).
- Commands run as user 1000, without root's powers and with no way to gain them. The image must hold every tool they need, because they cannot install system packages.
- A small Node program does each call's work inside the container, so an image needs Node 18 or later. It is sent with each call, so it always matches the provider.
- For each command it leaves a supervisor running as root. That keeps the output, the time limit and the exit code in a folder only root can open. A command cannot change its own result, and the result is still there after the harness restarts.
- Root runs only a Node that user 1000 could not have replaced, wherever the image's `PATH` leads first. An image without one is refused. The container's first program is `/bin/sleep`, by its full path. An image's `LD_PRELOAD` and `LD_LIBRARY_PATH` are left out, so a command that needs them must be given them.
- An image that declares a volume is refused, because Docker leaves volumes out of a snapshot.
- Reading and writing files, and previews, use the rights of user 1000, but in a process that still belongs to root. Otherwise a command could answer in its place.
- A sandbox may have 4,096 processes and threads. When fewer than 256 are left, supervisors end its commands with code 137, because nothing that could end them would start any more. Linux can also limit a user's processes, but it counts them across all sandboxes, so one could make another's check fail.
- A command ends when its program does. Whatever it left running is then killed, as it is after a kill or a timeout. Something that has to keep running, such as an app to preview, needs a command of its own.
- When memory runs out, the system ends a command before anything else, and spares the sandbox's own processes. In a test without this, it also ended the container's first process once, and the sandbox was lost. Docker needs extra rights on its host to spare them, which rootless Docker and Claude Code's cloud sessions lack. There the sandbox works, but can still be lost in this way, or a command recorded as killed without its exit code.
- Sparing a process does not give it memory. Until an ended command has returned its own, calls to the system can fail in a helper or supervisor too. They wait up to two seconds for memory. A reader takes a supervisor to be gone only when the system says that nobody listens on its socket, and not when a connection fails or ends.
- A command whose output could not all be kept is recorded as killed, whatever its exit code, so that it cannot pass for a whole result. Code 137 is still kept, because it says that memory may have run out.
- A container's name comes from the idempotency key, so Docker itself refuses a second one. On a busy machine it does so before it shows the first one, so a create waits up to 10 seconds for that one to appear.
- A container ends itself when its time is up, even if the harness is not running. The provider also checks the time, because the container's timer stands still while the machine sleeps. Each new sandbox removes any whose time has passed.
- A snapshot is a Docker image. Commands and their output are on a volume, which it leaves out.
- A preview is an address on this machine that the provider passes through to the port. It lasts an hour at most, or until the harness or the sandbox ends.
- Three gaps in the fake sandbox are closed, and the shared suite tests them for every provider. Each part of a path is looked up, and `writeFiles` refuses a path that does not plainly name a file. A command's or fake sandbox's limit over 24 days counts as 24 days. A variable exists only if it was given.
- The Docker tests run after all the others, because they keep the processor busy and other tests measure time.

**Why:** Docker can run a command in a container, but it does not keep the output for a reader that comes back. Something inside has to, and code written by an agent must not be able to change what it kept.

**Limits:**
- Disk space is not limited. Neither is a command's output, which is kept until the sandbox is gone. If the disk is full, a command that prints more is killed.
- A process that leaves its command's session, and whose parent has ended, survives that command. It ends with the sandbox.
- Each call, and each running command, has a Node process of about 45 MB in the sandbox, most of it shared between them.
- A key is remembered only while its sandbox exists. A create that arrives after that makes a new sandbox, which ends when its time is up.
- Nothing deletes snapshots yet. `docker image prune --all --filter label=artisan.sandbox` removes those that no sandbox uses.
- An image without a user 1000 gets one named `artisan`.

**Rejected:**
- Docker's HTTP interface: it saves a process for each call, but the harness would have to find the right Docker itself, which the command line already does.
- A container for each command, whose output and exit code Docker would keep: commands would share only chosen folders, and could not see each other's processes.
- A supervisor written in shell: it cannot keep two streams in one exact order.
- Running commands as root in the container: they could rewrite their own results.

**Revisit when:** A repo needs an image without Node, or snapshots fill the disk.

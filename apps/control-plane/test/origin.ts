import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

/** As it is before any test changes it. */
const ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const AS = ["-c", "user.name=Dana", "-c", "user.email=dana@example.com"];

/** A repo that stands in for one on GitHub, in a folder of its own. */
export async function createOrigin(files: Record<string, string | Buffer>) {
  const root = await mkdtemp(join(tmpdir(), "origin-"));
  const folder = join(root, "app.git");
  const git = async (...args: string[]) => {
    return (
      await promisify(execFile)("git", [...AS, ...args], { cwd: folder, env: ENV })
    ).stdout.trim();
  };
  await mkdir(folder);
  await git("init", "--quiet", "--initial-branch=main");
  const commit = async (changes: Record<string, string | Buffer>, message = "Change") => {
    for (const [path, content] of Object.entries(changes)) {
      await mkdir(dirname(join(folder, path)), { recursive: true });
      await writeFile(join(folder, path), content);
    }
    await git("add", "--all", "--force");
    await git("commit", "--quiet", "--allow-empty", "-m", message);
    return git("rev-parse", "HEAD");
  };
  const first = await commit(files);
  return {
    url: pathToFileURL(folder).href,
    first,
    git,
    commit,
    remove: () => rm(root, { recursive: true, force: true }),
    /** Serves it over HTTP, as GitHub does. `intercept` answers a request itself by returning true. */
    async serve(intercept: (req: IncomingMessage, res: ServerResponse) => boolean = () => false) {
      const server = createServer((req, res) => {
        if (!intercept(req, res)) answer(root, req, res);
      }).listen(0, "127.0.0.1");
      await once(server, "listening");
      const { port } = server.address() as AddressInfo;
      return {
        url: `http://127.0.0.1:${String(port)}/app.git`,
        close: () => {
          server.closeAllConnections();
          server.close();
        },
      };
    },
  };
}

/** Passes a request on to git's own program for this, which speaks CGI. */
function answer(root: string, req: IncomingMessage, res: ServerResponse) {
  const { pathname, search } = new URL(req.url ?? "", "http://localhost");
  const child = spawn("git", ["http-backend"], {
    env: {
      ...ENV,
      GIT_PROJECT_ROOT: root,
      GIT_HTTP_EXPORT_ALL: "1",
      PATH_INFO: pathname,
      QUERY_STRING: search.slice(1),
      REQUEST_METHOD: req.method,
      CONTENT_TYPE: req.headers["content-type"] ?? "",
      HTTP_CONTENT_ENCODING: req.headers["content-encoding"] ?? "",
      GIT_PROTOCOL: String(req.headers["git-protocol"] ?? ""),
    },
  });
  req.pipe(child.stdin.on("error", () => undefined));
  const parts: Buffer[] = [];
  child.stdout.on("data", (part: Buffer) => parts.push(part));
  child.on("close", () => {
    const all = Buffer.concat(parts);
    const end = all.indexOf("\r\n\r\n");
    for (const line of all.subarray(0, end).toString().split("\r\n")) {
      const [name = "", value = ""] = line.split(": ");
      if (name === "Status") res.statusCode = Number.parseInt(value);
      else res.setHeader(name, value);
    }
    res.end(all.subarray(end + 4));
  });
}

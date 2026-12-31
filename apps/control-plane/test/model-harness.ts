import { connect } from "node:http2";
import http from "node:http";
import type { LookupFunction } from "node:net";
import { duplexPair } from "node:stream";

import { modelLedger } from "@artisan/db";
import { anthropicKey, EgressProxy } from "@artisan/sandbox";
import { Pool } from "pg";

import { paidBy } from "./setup.ts";

// Run by model-use.test.ts. Acts as a harness whose sandbox asks the model something, and waits for
// the answer until it is killed.

const [, , databaseUrl, port, runId = "", attemptId = ""] = process.argv;
const lookup: LookupFunction = (_host, { all }, callback) => {
  if (all) callback(null, [{ address: "127.0.0.1", family: 4 }]);
  else callback(null, "127.0.0.1", 4);
};
const proxy = new EgressProxy({
  credentials: { model: anthropicKey("not-real-and-never-sent-anywhere") },
  ledger: modelLedger(new Pool({ connectionString: databaseUrl })),
  // The other end only listens. No encrypted connection is made.
  outside: { lookup, port: Number(port) },
});
const [inside, wire] = duplexPair();
proxy.serve(wire, { ...paidBy(runId, attemptId), allowedHosts: [] });
const session = connect("http://harness", { createConnection: () => inside });
const messages = [{ role: "user", content: "hi" }];
http
  .request({
    createConnection: () => session.request({ ":method": "POST" }, { endStream: false }),
    ...{ method: "POST", path: "/model/v1/messages" },
  })
  .end(JSON.stringify({ model: "claude-haiku-5-5", max_tokens: 1000, messages }));

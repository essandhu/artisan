import { DEFAULT_API_PORT } from "@artisan/core";
import { NextResponse } from "next/server";

/**
 * An app preview is a page that an agent wrote. It must not show this app inside itself, where a
 * person could be led to press a button here. Nor may its frame go anywhere but to previews, which
 * share the API's port: elsewhere on this machine, nothing would keep the page from connecting out.
 *
 * This is not in the settings of Next.js, because they are read when the app is built, and the port
 * is known only when it runs.
 */
export function proxy() {
  const port = Number(process.env.ARTISAN_API_PORT) || DEFAULT_API_PORT;
  const response = NextResponse.next();
  response.headers.set(
    "content-security-policy",
    `frame-ancestors 'none'; frame-src http://*.localhost:${String(port)}`,
  );
  return response;
}

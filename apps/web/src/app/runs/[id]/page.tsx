import { apiAddresses, DEFAULT_API_PORT } from "@artisan/core";
import type { Metadata } from "next";

import { LiveRun } from "../../../run/live-run.tsx";

export const metadata: Metadata = { title: "Live run" };

export default async function RunPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const port = Number(process.env.ARTISAN_API_PORT) || DEFAULT_API_PORT;
  return <LiveRun key={id} runId={id} api={apiAddresses(port)} />;
}

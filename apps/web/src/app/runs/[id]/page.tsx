import type { Metadata } from "next";

import { controlPlane } from "../../../api/address.ts";
import { LiveRun } from "../../../run/live-run.tsx";

export const metadata: Metadata = { title: "Live run" };

export default async function RunPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <LiveRun key={id} runId={id} api={controlPlane()} />;
}

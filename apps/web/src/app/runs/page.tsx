import type { Metadata } from "next";

import { controlPlane } from "../../api/address.ts";
import { RunsPage } from "../../runs/runs-page.tsx";

export const metadata: Metadata = { title: "Runs" };

export default function Page() {
  return <RunsPage api={controlPlane()} />;
}

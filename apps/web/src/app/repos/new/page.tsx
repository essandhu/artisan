import type { Metadata } from "next";

import { controlPlane } from "../../../api/address.ts";
import { NewRepoPage } from "../../../repos/new-repo-page.tsx";

export const metadata: Metadata = { title: "Add a repo" };

export default function Page() {
  return <NewRepoPage api={controlPlane()} />;
}

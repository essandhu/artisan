import type { Metadata } from "next";

import { controlPlane } from "../../api/address.ts";
import { ReposPage } from "../../repos/repos-page.tsx";

export const metadata: Metadata = { title: "Repos" };

export default function Page() {
  return <ReposPage api={controlPlane()} />;
}

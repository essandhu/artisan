import type { Metadata } from "next";

import { controlPlane } from "../api/address.ts";
import { StartPage } from "../start/start-page.tsx";

export const metadata: Metadata = { title: "New run" };

export default function HomePage() {
  return <StartPage api={controlPlane()} />;
}

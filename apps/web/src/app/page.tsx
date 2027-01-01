import { apiAddresses, DEFAULT_API_PORT } from "@artisan/core";
import type { Metadata } from "next";

import { StartPage } from "../start/start-page.tsx";

export const metadata: Metadata = { title: "New run" };

export default function HomePage() {
  const port = Number(process.env.ARTISAN_API_PORT) || DEFAULT_API_PORT;
  return <StartPage api={apiAddresses(port)} />;
}

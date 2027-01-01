import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { controlPlane } from "../../../api/address.ts";
import { RepoPage } from "../../../repos/repo-page.tsx";
import { repoIdOfPath } from "../../../repos/repo-path.ts";

export const metadata: Metadata = { title: "Repo settings" };

export default async function Page({ params }: { params: Promise<{ id: string[] }> }) {
  const id = repoIdOfPath((await params).id);
  if (id === null) notFound();
  return <RepoPage key={id} api={controlPlane()} id={id} />;
}

import { recordings } from "@artisan/runner";
import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { RecordedRun } from "../../../run/recorded-run.tsx";

interface Props {
  params: Promise<{ name: string }>;
  searchParams: Promise<{ speed?: string | string[] }>;
}

const find = (name: string) =>
  Object.hasOwn(recordings, name) ? recordings[name as keyof typeof recordings] : null;

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const recording = find((await params).name);
  return recording ? { title: recording.title } : {};
}

export default async function RecordingPage({ params, searchParams }: Props) {
  const recording = find((await params).name);
  if (!recording) notFound();
  // `?speed=20` plays faster, for tests and for looking at a later moment.
  const speed = Number((await searchParams).speed);
  return <RecordedRun recording={recording} speed={speed >= 1 && speed <= 100 ? speed : 1} />;
}

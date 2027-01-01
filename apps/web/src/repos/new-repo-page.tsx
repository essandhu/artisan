"use client";

import type { ApiAddresses } from "@artisan/core";
import { useRouter } from "next/navigation";
import { useEffect } from "react";

import styles from "../run/run-screen.module.css";
import { SiteHeader } from "../ui/site-header.tsx";
import {
  forgetNewRepo,
  leaveSettings,
  NEW_REPO,
  saveNewRepo,
  type,
  typeName,
  useOpenSettings,
} from "./open-settings.ts";
import { repoPath } from "./repo-path.ts";
import { Field, SettingsForm } from "./settings-form.tsx";

export function NewRepoPage({ api }: { api: ApiAddresses }) {
  const router = useRouter();
  const open = useOpenSettings(NEW_REPO);
  const addedId = open?.addedId ?? null;
  useEffect(() => {
    if (addedId === null) return;
    router.push(repoPath(addedId));
    return forgetNewRepo;
  }, [addedId, router]);
  useEffect(
    () => () => {
      leaveSettings(NEW_REPO);
    },
    [],
  );
  return (
    <>
      <SiteHeader current="/repos" isBelow />
      <main className={styles.main}>
        <div className={styles.hero}>
          <div>
            <p className={styles.title}>Repos</p>
            <h1>Add a repo</h1>
            <p className={styles.detail}>
              Runs can then start in it. You can change all of its settings later.
            </p>
          </div>
        </div>
        {open && (
          <SettingsForm
            open={open}
            onType={(typed) => {
              type(NEW_REPO, typed);
            }}
            save={() => saveNewRepo(api)}
            action="Add this repo"
            first={
              <Field
                label="Repo on GitHub"
                about="Its owner and name, such as acme/website, or its address. Artisan’s GitHub App needs access to it, or a run can’t read its code or open a pull request."
                value={open.name}
                problem={open.nameProblem ?? undefined}
                readOnly={open.isSaving}
                onType={typeName}
              />
            }
          />
        )}
      </main>
    </>
  );
}

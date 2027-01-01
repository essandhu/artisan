"use client";

import type { ApiAddresses } from "@artisan/core";
import Link from "next/link";
import { useEffect, useRef } from "react";

import { useLoaded, WAITING } from "../api/use-loaded.ts";
import styles from "../run/run-screen.module.css";
import { changeDraft } from "../start/start-draft.ts";
import { buttonClass } from "../ui/button.ts";
import { SiteHeader } from "../ui/site-header.tsx";
import { useKeptFocus } from "../ui/use-kept-focus.ts";
import {
  isChanged,
  leaveSettings,
  openSettings,
  saveSettings,
  type,
  undoChanges,
  useOpenSettings,
} from "./open-settings.ts";
import { readRepo } from "./repos-api.ts";
import { SettingsForm } from "./settings-form.tsx";

/** The settings of one repo, which every run in it goes by. */
export function RepoPage({ api, id }: { api: ApiAddresses; id: string }) {
  const { value: found, isUnreachable } = useLoaded(() => readRepo(api, id), { what: id });
  const open = useOpenSettings(id);
  useEffect(() => {
    if (found !== null && found !== "missing") openSettings(found);
  }, [found]);
  useEffect(
    () => () => {
      leaveSettings(id);
    },
    [id],
  );
  const heading = useRef<HTMLHeadingElement>(null);
  useKeptFocus(heading);

  const isMissing = found === "missing";
  const isDirty = open !== null && isChanged(open);
  return (
    <>
      <SiteHeader current="/repos" isBelow />
      <main className={styles.main}>
        <div className={styles.hero}>
          <div>
            <p className={styles.title}>{id}</p>
            <h1 ref={heading} tabIndex={-1}>
              {isMissing ? "There’s no repo here" : "Repo settings"}
            </h1>
            <p className={styles.detail}>
              {isMissing
                ? "The control plane doesn’t know this repo. Check the address, or add the repo."
                : "These apply to every run in this repo."}
            </p>
          </div>
          {open && !isMissing && (
            <div className={styles.controls}>
              <Link
                className={buttonClass("outline")}
                href="/"
                onClick={() => {
                  changeDraft({ repoId: id });
                }}
              >
                New run in this repo
              </Link>
            </div>
          )}
        </div>
        {open && !isMissing ? (
          <SettingsForm
            open={open}
            onType={(typed) => {
              type(id, typed);
            }}
            save={() => saveSettings(api, id)}
            action="Save settings"
          >
            {isDirty && !open.isSaving && (
              <button
                type="button"
                className={buttonClass("outline")}
                onClick={() => {
                  undoChanges(id);
                }}
              >
                Undo changes
              </button>
            )}
            <p role="status" className={styles.quiet}>
              {open.isSaving
                ? ""
                : open.isSaved
                  ? "Saved."
                  : isDirty
                    ? "Your changes are not saved yet."
                    : ""}
            </p>
          </SettingsForm>
        ) : isMissing ? (
          <div className={styles.choices}>
            <Link className={buttonClass("accent")} href="/repos/new">
              Add a repo
            </Link>
          </div>
        ) : (
          <p role="status">{isUnreachable ? WAITING.unreachable : WAITING.connecting}</p>
        )}
      </main>
    </>
  );
}

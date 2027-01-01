"use client";

import {
  useId,
  useRef,
  type InputHTMLAttributes,
  type ReactNode,
  type TextareaHTMLAttributes,
} from "react";

import columns from "../run/run-screen.module.css";
import { LOOKUP_COSTS } from "../run/words.ts";
import rows from "../start/start-form.module.css";
import { buttonClass } from "../ui/button.ts";
import { useKeptFocus } from "../ui/use-kept-focus.ts";
import type { OpenSettings } from "./open-settings.ts";
import styles from "./settings.module.css";
import type { TypedSettings } from "./typed-settings.ts";

const WEB = [
  { value: "nothing", label: "Nothing", about: "Agents work without the web." },
  { value: "listed", label: "Only the sites I list", about: null },
  {
    value: "whole",
    label: "The whole web",
    about: "More pages by strangers, which may hold instructions meant for the agent.",
  },
] as const;

/** Every setting of a repo, both for one that is there and for a new one. */
export function SettingsForm(props: {
  open: OpenSettings;
  onType: (typed: Partial<TypedSettings>) => void;
  /** Says whether every field could be read. */
  save: () => Promise<boolean>;
  action: string;
  /** What the form asks for before the settings. */
  first?: ReactNode;
  /** Beside the button that saves. */
  children?: ReactNode;
}) {
  const { open, onType, save } = props;
  const { typed, problems, notes, isSaving } = open;
  const id = useId();
  const form = useRef<HTMLFormElement>(null);
  const saveButton = useRef<HTMLButtonElement>(null);
  useKeptFocus(saveButton);

  const submit = async () => {
    if (await save()) return;
    // Once the fields say what is wrong.
    requestAnimationFrame(() => {
      form.current?.querySelector<HTMLElement>("[aria-invalid=true]")?.focus();
    });
  };
  const field = (name: keyof TypedSettings) => ({
    value: typed[name],
    problem: problems[name],
    changed: notes[name],
    readOnly: isSaving,
    onType: (value: string) => {
      onType({ [name]: value });
    },
  });

  return (
    <form
      ref={form}
      className={styles.form}
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      {props.first}
      <div className={columns.columns}>
        <section aria-labelledby={`${id}-checks`} className={rows.section}>
          <h2 id={`${id}-checks`}>Checks and preview</h2>
          <Field
            {...field("checkCommand")}
            label="Command that checks the work"
            about="Artisan runs it itself after the agent has finished."
          />
          <Field
            {...field("previewCommand")}
            label="Command that starts the app"
            about="For the preview. Leave it empty for no preview."
          />
          <Field {...field("previewPort")} label="Port of the app" inputMode="numeric" isShort />
          <Field
            {...field("allowedHosts")}
            label="Hosts that agents may reach"
            about="One on each line, such as registry.npmjs.org, where packages come from. The preview can reach them too. The command that checks the work can’t."
            rows={2}
          />
          <Field
            {...field("defaultBranch")}
            label="Main branch"
            about="Work starts from it, and pull requests go to it."
          />
        </section>

        <section aria-labelledby={`${id}-web`} className={rows.section}>
          <h2 id={`${id}-web`}>Web search</h2>
          <fieldset
            className={styles.field}
            aria-describedby={notes.web === undefined ? undefined : `${id}-web-changed`}
          >
            <legend>What agents may look up</legend>
            {WEB.map(({ value, label, about }) => (
              <label key={value} className={styles.radio}>
                <input
                  type="radio"
                  name={`${id}-web`}
                  checked={typed.web === value}
                  onChange={() => {
                    onType({ web: value });
                  }}
                />
                <span>
                  {label}
                  {about !== null && <span>{about}</span>}
                </span>
              </label>
            ))}
            {notes.web !== undefined && (
              <p id={`${id}-web-changed`} className={styles.changed}>
                {notes.web}
              </p>
            )}
          </fieldset>
          {typed.web === "listed" && (
            <Field
              {...field("sites")}
              label="Sites"
              about="One on each line. A site includes everything below it, so list only sites where strangers can’t publish."
              rows={3}
            />
          )}
          {typed.web !== "nothing" && (
            <>
              <Field
                {...field("perAttempt")}
                label="Most questions for each agent"
                about={LOOKUP_COSTS}
                inputMode="numeric"
                isShort
              />
            </>
          )}
        </section>
      </div>
      <div>
        <p role="alert" className={rows.problem}>
          {open.refusal}
        </p>
        <div className={styles.actions}>
          <button
            ref={saveButton}
            type="submit"
            className={buttonClass("accent")}
            aria-disabled={isSaving}
          >
            {isSaving ? "Saving" : props.action}
          </button>
          {props.children}
        </div>
      </div>
    </form>
  );
}

type FieldProps = {
  label: string;
  about?: string;
  value: string;
  /** What is wrong with it. */
  problem?: string | undefined;
  /** What someone else saved here in the meantime. */
  changed?: string | undefined;
  isShort?: boolean;
  /** For more than one line. */
  rows?: number;
  onType: (value: string) => void;
} & Pick<
  InputHTMLAttributes<HTMLInputElement> & TextareaHTMLAttributes<HTMLTextAreaElement>,
  "readOnly" | "inputMode" | "autoFocus"
>;

export function Field(props: FieldProps) {
  const { label, about, value, problem, changed, isShort, rows: lines, onType, ...rest } = props;
  const id = useId();
  const shared = {
    ...rest,
    ...{ id, value, autoComplete: "off", autoCapitalize: "none", spellCheck: false },
    "aria-invalid": problem !== undefined,
    "aria-describedby": [
      problem !== undefined && `${id}-problem`,
      changed !== undefined && `${id}-changed`,
      about !== undefined && `${id}-about`,
    ]
      .filter(Boolean)
      .join(" "),
  };
  return (
    <div className={styles.field}>
      <label htmlFor={id}>{label}</label>
      {lines === undefined ? (
        <input
          {...shared}
          type="text"
          className={isShort ? styles.short : undefined}
          onChange={(event) => {
            onType(event.target.value);
          }}
        />
      ) : (
        <textarea
          {...shared}
          rows={lines}
          onChange={(event) => {
            onType(event.target.value);
          }}
        />
      )}
      {problem !== undefined && (
        <p id={`${id}-problem`} className={styles.problem}>
          {problem}
        </p>
      )}
      {changed !== undefined && (
        <p id={`${id}-changed`} className={styles.changed}>
          {changed}
        </p>
      )}
      {about !== undefined && (
        <p id={`${id}-about`} className={styles.note}>
          {about}
        </p>
      )}
    </div>
  );
}

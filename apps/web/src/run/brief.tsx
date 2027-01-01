"use client";

import { BRIEF_ROOM, type BriefItem, type BriefOrigin, type BriefSource } from "@artisan/core";
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";

import { buttonClass } from "../ui/button.ts";
import styles from "./brief.module.css";
import {
  changeBrief,
  isFull,
  LISTS,
  roomForAnswer,
  type BriefChange,
  type ListName,
} from "./brief-edit.ts";
import results from "./results.module.css";
import { tooLong } from "./words.ts";
import { CommandRefusedError, type BriefVersion } from "./source.ts";
import type { Ask } from "./command-keys.ts";
import type { ShownBrief } from "./use-brief.ts";

/** The one thing in the brief that is being changed. */
export interface OpenEdit {
  at: "title" | "goal" | ListName;
  /** Null for a new item. */
  id: string | null;
  isAnswer: boolean;
  text: string;
  /** What the item said when this was opened. For an answer, it is the question. */
  was: string;
  /** Nothing else can change until this is over, so that no words are typed for nothing. */
  isSaving: boolean;
  /** Why it was not saved. */
  refusal: string | null;
  /** What it started from, so that nobody's newer change is undone. */
  base: BriefVersion;
}

/** The brief, to read, and while it waits for approval also to change. */
export function BriefPanel(props: {
  shown: ShownBrief;
  /** What to say while there is no brief. */
  empty: string;
  canEdit: boolean;
  edit: OpenEdit | null;
  setEdit: (edit: OpenEdit | null) => void;
  /** Rejects if the change was not accepted. */
  send: (ask: Ask) => Promise<void>;
}) {
  const { shown, canEdit, edit, setEdit } = props;
  const { found, problem } = shown;
  const id = useId();
  const isSaving = edit?.isSaving === true;
  const [news, setNews] = useState("");

  /** Where the focus goes once an edit has closed. The first of these that is still there gets it. */
  const [focusNext, setFocusNext] = useState<string[]>([]);
  useEffect(() => {
    focusNext
      .map((name) => document.getElementById(`${id}-${name}`))
      .find((element) => element !== null)
      ?.focus();
  }, [focusNext, id]);

  if (!found) {
    return (
      <p className={results.empty} role={problem === null ? undefined : "alert"}>
        {problem ?? props.empty}
      </p>
    );
  }
  const { brief } = found;
  const sources = new Map(brief.sources.map((source) => [source.id, source]));

  const open = (
    at: OpenEdit["at"],
    item: { id: string | null; text: string },
    isAnswer = false,
  ) => {
    if (isSaving) return;
    if (edit && edit.text !== (edit.isAnswer ? "" : edit.was)) {
      setEdit({ ...edit, refusal: "Save or cancel this first." });
      document.querySelector<HTMLElement>(`#${CSS.escape(`${id}-form`)} textarea`)?.focus();
      return;
    }
    setNews("");
    setEdit({
      ...{ at, id: item.id, isAnswer, text: isAnswer ? "" : item.text, was: item.text },
      ...{ isSaving: false, refusal: null, base: found },
    });
  };
  const close = ({ at, id: itemId, isAnswer }: OpenEdit) => {
    // Saving takes a while, and someone may have gone on to something else.
    const form = document.getElementById(`${id}-form`);
    if (isFocusLost() || form?.contains(document.activeElement)) {
      setFocusNext([
        ...(isAnswer ? [] : [itemId === null ? `add-${at}` : `edit-${itemId}`]),
        `list-${at}`,
      ]);
    }
    setEdit(null);
  };

  const submit = async (change: BriefChange | null, done: string) => {
    if (!edit || isSaving) return;
    if (!change) {
      setEdit({ ...edit, refusal: "Write something first." });
      return;
    }
    setEdit({ ...edit, isSaving: true, refusal: null });
    try {
      await props.send({ type: "edit_brief", edit: changeBrief(edit.base, change) });
      // The next version shows before the form closes. If it cannot be loaded, its event brings it.
      await shown.refresh().catch(() => null);
      close(edit);
      setNews(done);
    } catch (error) {
      const isRefused = error instanceof CommandRefusedError;
      const refusal = isRefused ? error.message : "That didn’t go through. Please try again.";
      // What was refused had no effect, so the same words can go on the newest version.
      const newest = isRefused ? await shown.refresh().catch(() => null) : null;
      setEdit({ ...edit, isSaving: false, refusal, base: newest ?? edit.base });
    }
  };

  /** The form in place of what it changes. */
  const form = (label: string, old?: BriefItem | { id: null; text: string }) => {
    if (!edit) return null;
    const { at, id: itemId, isAnswer, was } = edit;
    const isTitle = at === "title";
    /** What someone else did to the item, which this form hides. */
    const elsewhere = (): string | null => {
      if (isSaving || !canEdit || itemId === null) return null;
      if (!old) {
        return `It was removed in the meantime. ${isAnswer ? "Your answer can still be saved." : "Saving adds it again."}`;
      }
      return old.text === was || old.text === edit.text.trim()
        ? null
        : `It was changed in the meantime, and now says “${old.text}”`;
    };
    const save = () => {
      if (isSaving || !canEdit) return;
      const text = isTitle ? edit.text.replace(/\s+/g, " ").trim() : edit.text.trim();
      if (!isAnswer && old && text === old.text) {
        close(edit);
        return;
      }
      const most = isTitle ? BRIEF_ROOM.title : isAnswer ? roomForAnswer(was) : BRIEF_ROOM.item;
      const refusal = tooLong("This", text, most);
      if (refusal !== null) {
        setEdit({ ...edit, refusal });
        return;
      }
      const change: BriefChange =
        at === "title"
          ? { at, text }
          : at === "goal"
            ? { at, text }
            : isAnswer && itemId !== null
              ? { at: "questions", id: itemId, question: was, answer: text }
              : { at, id: itemId, text };
      void submit(text === "" ? null : change, "Saved.");
    };
    return (
      <EditForm
        id={`${id}-form`}
        label={label}
        text={edit.text}
        isSaving={isSaving}
        isOver={!canEdit}
        problem={
          canEdit || isSaving
            ? edit.refusal
            : "The brief can’t be changed any more, so this can’t be saved. Close it to see what the brief says."
        }
        elsewhere={elsewhere()}
        onChange={(text) => {
          setEdit({ ...edit, text });
        }}
        onSave={save}
        onCancel={() => {
          if (!isSaving) close(edit);
        }}
      >
        {canEdit && itemId !== null && old && !isAnswer && at !== "title" && at !== "goal" && (
          <button
            type="button"
            className={buttonClass("quiet")}
            aria-disabled={isSaving}
            onClick={() => void submit({ at, id: itemId, remove: true }, "Removed.")}
          >
            Remove
          </button>
        )}
      </EditForm>
    );
  };

  const editButton = (at: OpenEdit["at"], item: { id: string; text: string }, name = item.text) =>
    canEdit && (
      <button
        type="button"
        id={`${id}-edit-${item.id}`}
        className={buttonClass("quiet")}
        aria-label={`Edit: ${shorten(name)}`}
        aria-disabled={isSaving}
        onClick={() => {
          open(at, item);
        }}
      >
        Edit
      </button>
    );

  const isOpen = (at: OpenEdit["at"], itemId: string | null) =>
    edit?.at === at && edit.id === itemId;
  const title = { id: "title", text: brief.title };
  const { goal } = brief;

  return (
    <div>
      <p role="status" className="visually-hidden">
        {news}
      </p>
      {problem !== null && <p role="alert">{problem}</p>}
      {isOpen("title", title.id) ? (
        form("Title", { id: null, text: title.text })
      ) : (
        <div className={styles.item}>
          <div>
            <p className={styles.from}>Title</p>
            <p>{title.text}</p>
          </div>
          {editButton("title", title, "the title")}
        </div>
      )}

      <section aria-labelledby={`${id}-list-goal`} className={styles.list}>
        <h2 id={`${id}-list-goal`}>Goal</h2>
        {isOpen("goal", goal.id) ? (
          form("Goal", goal)
        ) : (
          <div className={styles.item}>
            <Words item={goal} sources={sources} />
            {editButton("goal", goal)}
          </div>
        )}
      </section>

      {LISTS.map(({ name, title, add }) => {
        const items = brief[name];
        // Words for an item that someone else has removed are not lost.
        const isHomeless = edit?.at === name && !items.some((item) => item.id === edit.id);
        if (items.length === 0 && !canEdit && !isHomeless) return null;
        return (
          <section key={name} aria-labelledby={`${id}-list-${name}`} className={styles.list}>
            <h2 id={`${id}-list-${name}`} tabIndex={-1}>
              {title}
            </h2>
            <ul>
              {items.map((item) => (
                <li key={item.id}>
                  {isOpen(name, item.id) ? (
                    form(edit?.isAnswer ? answerLabel(edit) : title, item)
                  ) : (
                    <div className={styles.item}>
                      <Words item={item} sources={sources} isQuestion={name === "questions"} />
                      <div className={styles.buttons}>
                        {name === "questions" && canEdit && !isFull(brief, "constraints") && (
                          <button
                            type="button"
                            className={buttonClass("outline")}
                            aria-label={`Answer: ${shorten(item.text)}`}
                            aria-disabled={isSaving}
                            onClick={() => {
                              open(name, item, true);
                            }}
                          >
                            Answer
                          </button>
                        )}
                        {editButton(name, item)}
                      </div>
                    </div>
                  )}
                </li>
              ))}
            </ul>
            {isHomeless
              ? form(edit.isAnswer ? answerLabel(edit) : `${title}, a new one`)
              : canEdit &&
                !isFull(brief, name) && (
                  <button
                    type="button"
                    id={`${id}-add-${name}`}
                    className={`${buttonClass("quiet")} ${styles.add ?? ""}`}
                    aria-disabled={isSaving}
                    onClick={() => {
                      open(name, { id: null, text: "" });
                    }}
                  >
                    {add}
                  </button>
                )}
          </section>
        );
      })}
    </div>
  );
}

const answerLabel = ({ was }: OpenEdit) => `Your answer to “${was}” Both become a constraint.`;

const shorten = (text: string) => (text.length > 80 ? `${text.slice(0, 79)}…` : text);

const isFocusLost = () =>
  document.activeElement === null || document.activeElement === document.body;

function EditForm(props: {
  id: string;
  label: string;
  text: string;
  /** It can only be read and closed. */
  isOver: boolean;
  isSaving: boolean;
  problem: string | null;
  elsewhere: string | null;
  onChange: (text: string) => void;
  onSave: () => void;
  onCancel: () => void;
  children?: ReactNode;
}) {
  const id = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    // The button that opened it is gone. It can also move, while the focus is somewhere else.
    if (!isFocusLost()) return;
    const { current } = field;
    current?.focus();
    current?.setSelectionRange(current.value.length, current.value.length);
  }, []);

  const press = (event: KeyboardEvent) => {
    // These keys also belong to the suggestions of an input method, such as for Japanese.
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      props.onCancel();
    } else if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      props.onSave();
    }
  };

  return (
    <form
      id={props.id}
      className={styles.form}
      onSubmit={(event) => {
        event.preventDefault();
        props.onSave();
      }}
    >
      <label htmlFor={`${id}-text`}>{props.label}</label>
      <textarea
        ref={field}
        id={`${id}-text`}
        rows={2}
        value={props.text}
        readOnly={props.isSaving || props.isOver}
        aria-describedby={`${id}-elsewhere ${id}-problem ${id}-keys`}
        aria-invalid={props.problem !== null}
        onChange={(event) => {
          props.onChange(event.target.value);
        }}
        onKeyDown={press}
      />
      <p id={`${id}-elsewhere`} role="status" className={styles.elsewhere}>
        {props.elsewhere}
      </p>
      <p id={`${id}-problem`} role="alert" className={styles.problem}>
        {props.problem}
      </p>
      <div className={styles.row}>
        {!props.isOver && (
          <button type="submit" className={buttonClass("accent")}>
            {props.isSaving ? "Saving" : "Save"}
          </button>
        )}
        <button
          type="button"
          className={buttonClass("outline")}
          aria-disabled={props.isSaving}
          onClick={props.onCancel}
        >
          {props.isOver ? "Close" : "Cancel"}
        </button>
        {props.children}
        <span id={`${id}-keys`} className={styles.note}>
          {props.isOver ? "Escape closes" : "Enter saves, Escape cancels"}
        </span>
      </div>
    </form>
  );
}

function Words(props: {
  item: BriefItem;
  sources: Map<string, BriefSource>;
  isQuestion?: boolean;
}) {
  const { text, from } = props.item;
  return (
    <div>
      <p className={styles.text}>{text}</p>
      <p className={styles.from} data-from={from.kind}>
        <Origin from={from} sources={props.sources} isQuestion={props.isQuestion === true} />
      </p>
    </div>
  );
}

/** Where an item is from, and how sure that is. The harness decided it, and not the model. */
function Origin(props: {
  from: BriefOrigin;
  sources: Map<string, BriefSource>;
  isQuestion: boolean;
}) {
  const { from } = props;
  switch (from.kind) {
    case "edited":
      return <strong>Written by you.</strong>;
    case "suggested":
      return (
        <>
          <strong>Suggested by Claude.</strong>
          {!props.isQuestion && " It isn’t in the words of anything you gave it."}
        </>
      );
    case "quoted":
      return (
        <>
          <Source source={props.sources.get(from.source)} /> “{from.quote}”
        </>
      );
    case "unchecked":
      return (
        <>
          <Source source={props.sources.get(from.source)} after=", not checked." />
          {from.quote === undefined
            ? " Artisan can’t read it, so look at it yourself."
            : ` Claude reads there: “${from.quote}”`}
        </>
      );
  }
}

function Source({ source, after = "" }: { source: BriefSource | undefined; after?: string }) {
  const label = source?.label ?? "Something you gave it";
  return (
    <strong>
      {source?.url?.startsWith("https://") ? (
        <a href={source.url} target="_blank" rel="noreferrer">
          {label}
        </a>
      ) : (
        label
      )}
      {after}
    </strong>
  );
}

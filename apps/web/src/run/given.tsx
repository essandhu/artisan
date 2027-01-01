import type { BriefSource, RunInput } from "@artisan/core";
import type { ReactNode } from "react";

import styles from "./activity.module.css";
import { formatClock, plural } from "./words.ts";

/** What a person gave the run. The names are known once the brief has been drafted from them. */
export function Given(props: {
  inputs: RunInput[];
  at: number;
  sources: BriefSource[];
  uploadUrl?: ((id: string) => string) | undefined;
}) {
  const { inputs, sources, uploadUrl } = props;
  // The brief counts its sources in the same order, but each comment of an issue is one more.
  const uploads = sources.filter(({ kind }) => kind === "image" || kind === "file");
  const isUpload = ({ kind }: RunInput) => kind === "image" || kind === "file";
  return (
    <ol className={styles.items}>
      {inputs.map((input, i) => (
        <li key={i} className={styles.row}>
          <time dateTime={new Date(props.at).toISOString()}>{formatClock(props.at)}</time>
          {input.kind === "text" ? (
            <div className={styles.message}>
              <strong>You</strong>
              <p>{input.text}</p>
            </div>
          ) : input.kind === "github-issue" ? (
            <Issue input={input} sources={sources} />
          ) : (
            <Upload
              name={uploads[inputs.slice(0, i).filter(isUpload).length]?.label}
              input={input}
              url={uploadUrl?.(input.artifact.id)}
            />
          )}
        </li>
      ))}
    </ol>
  );
}

const Box = ({ name, kind, children }: { name: string; kind: string; children?: ReactNode }) => (
  <div className={styles.lookup}>
    <strong>{name}</strong>
    {kind !== "" && <span>{kind}</span>}
    {children}
  </div>
);

function Issue(props: {
  input: Extract<RunInput, { kind: "github-issue" }>;
  sources: BriefSource[];
}) {
  const { repo, number } = props.input;
  const url = `https://github.com/${repo}/issues/${String(number)}`;
  const comments = props.sources.filter(
    (source) => source.url?.toLowerCase().startsWith(`${url.toLowerCase()}#`) === true,
  ).length;
  return (
    <Box
      name={`Issue #${String(number)}`}
      kind={comments > 0 ? `with ${plural(comments, "comment")}` : ""}
    >
      <p>
        <a href={url} target="_blank" rel="noreferrer">
          Open it on GitHub
        </a>
      </p>
    </Box>
  );
}

const CANNOT_READ = "Compare what the brief says about it yourself, because Artisan can’t read it.";

function Upload(props: {
  name: string | undefined;
  input: Extract<RunInput, { kind: "image" | "file" }>;
  url: string | undefined;
}) {
  const { url } = props;
  const isImage = props.input.kind === "image";
  const isPdf = props.input.artifact.mediaType === "application/pdf";
  const kind = isImage ? "Image" : isPdf ? "PDF" : "Text file";
  const name = props.name ?? kind;
  return (
    <Box name={name} kind={props.name === undefined ? "" : kind}>
      {(isImage || isPdf) && <p className={styles.reason}>{CANNOT_READ}</p>}
      {url !== undefined &&
        (isImage ? (
          // Asked for like this, the control plane can tell that it is this app that shows it.
          <img crossOrigin="anonymous" src={url} alt={`${name}, as you gave it`} />
        ) : (
          <p>
            <a href={url}>Download {name}</a>
          </p>
        ))}
    </Box>
  );
}

import { Icon } from "../ui/icon.tsx";
import styles from "./results.module.css";
import { checksOf, type ChangedFile, type RunView } from "./view.ts";
import { formatDuration } from "./words.ts";

/** Empty until the app preview is built, which is a task of its own. */
export function Preview() {
  return <p className={styles.empty}>There’s no preview for this run.</p>;
}

const CHANGE_WORDS = { added: "Added", modified: "Changed", deleted: "Deleted" };

export function Changes({ files }: { files: ChangedFile[] }) {
  if (files.length === 0) {
    return <p className={styles.empty}>Files the agent changes will be listed here.</p>;
  }
  return (
    <ul>
      {files.map(({ path, change }) => {
        const nameAt = path.lastIndexOf("/") + 1;
        return (
          <li key={path} className={styles.file} data-change={change}>
            <code>
              {path.slice(0, nameAt)}
              <strong>{path.slice(nameAt)}</strong>
            </code>
            <span>{CHANGE_WORDS[change]}</span>
          </li>
        );
      })}
    </ul>
  );
}

const RESULT_WORDS = {
  passed: "Passed",
  failed: "Failed",
  could_not_run: "Didn’t finish",
  running: "Running",
};

export function Checks({ view }: { view: RunView }) {
  const checks = checksOf(view);
  if (checks.length === 0) {
    return (
      <p className={styles.empty}>
        Artisan runs the checks itself, in a clean sandbox, once the agent finishes. The result will
        show here.
      </p>
    );
  }
  return (
    <ul>
      {checks.map((check) => (
        <li key={check.id} className={styles.check} data-result={check.result ?? "running"}>
          {(check.result === "passed" || check.result === "failed") && (
            <Icon name={check.result} size={24} />
          )}
          <div>
            <strong>{RESULT_WORDS[check.result ?? "running"]}</strong> <code>{check.command}</code>
            <p>
              Commit {check.commit.slice(0, 7)}, {formatDuration(check.to - check.from)}
              {check.isSentBack && ". Sent back to the agent."}
            </p>
          </div>
        </li>
      ))}
    </ul>
  );
}

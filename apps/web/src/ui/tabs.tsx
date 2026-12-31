"use client";

import { useId, type KeyboardEvent, type ReactNode } from "react";

import styles from "./tabs.module.css";

export interface Tab {
  id: string;
  label: string;
  content: ReactNode;
}

/** Left and right arrows, Home and End move between the tabs. */
export function Tabs(props: {
  tabs: Tab[];
  selected: string;
  onSelect: (id: string) => void;
  label: string;
  /** Shown beside the tabs. */
  tools?: ReactNode;
}) {
  const { tabs, selected, onSelect, label } = props;
  const id = useId();

  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    const index = tabs.findIndex((tab) => tab.id === selected);
    const to = {
      ArrowRight: (index + 1) % tabs.length,
      ArrowLeft: (index - 1 + tabs.length) % tabs.length,
      Home: 0,
      End: tabs.length - 1,
    }[event.key];
    const next = to === undefined ? undefined : tabs[to];
    if (!next) return;
    event.preventDefault();
    onSelect(next.id);
    document.getElementById(`${id}-tab-${next.id}`)?.focus();
  };

  return (
    <div>
      <div className={styles.bar}>
        <div role="tablist" aria-label={label} className={styles.list} onKeyDown={move}>
          {tabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              id={`${id}-tab-${tab.id}`}
              aria-selected={tab.id === selected}
              aria-controls={`${id}-panel-${tab.id}`}
              tabIndex={tab.id === selected ? 0 : -1}
              onClick={() => {
                onSelect(tab.id);
              }}
            >
              {tab.label}
            </button>
          ))}
        </div>
        {props.tools}
      </div>
      {tabs.map((tab) => (
        <div
          key={tab.id}
          role="tabpanel"
          id={`${id}-panel-${tab.id}`}
          aria-labelledby={`${id}-tab-${tab.id}`}
          tabIndex={0}
          hidden={tab.id !== selected}
        >
          {tab.content}
        </div>
      ))}
    </div>
  );
}

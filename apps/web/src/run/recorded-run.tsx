"use client";

import type { Recording } from "@artisan/runner";
import { useState } from "react";

import { buttonClass } from "../ui/button.ts";
import { Icon } from "../ui/icon.tsx";
import { RecordingPlayer } from "./player.ts";
import { RunScreen } from "./run-screen.tsx";

export function RecordedRun({ recording, speed }: { recording: Recording; speed: number }) {
  const [player] = useState(() => new RecordingPlayer(recording, { speed }));
  // A new number clears what was typed, opened or refused in the last playing.
  const [playing, setPlaying] = useState(1);
  return (
    <RunScreen
      key={playing}
      source={player}
      note="Recorded run"
      takesFocus={playing > 1}
      actions={
        <button
          type="button"
          className={buttonClass("quiet")}
          onClick={() => {
            player.restart();
            setPlaying(playing + 1);
          }}
        >
          <Icon name="replay" />
          <span className="hidden-on-phone">Play again</span>
        </button>
      }
    />
  );
}

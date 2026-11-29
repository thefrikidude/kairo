import React, { useEffect, useState } from "react";
import { ago, workingFor } from "./agent-status-model.js";

/** The current time, refreshed every `intervalMs` while the caller is mounted. */
function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}

// Each label keeps its own clock so a tick re-renders the label, not the whole app.

/** "Working 12s", counting up every second. */
export function Elapsed({ since }: { since: number }): React.JSX.Element {
  return <>{workingFor(since, useNow(1_000))}</>;
}

/** A short age such as "4m", refreshed every half minute. */
export function Ago({ at }: { at: number }): React.JSX.Element {
  return <>{ago(at, useNow(30_000))}</>;
}

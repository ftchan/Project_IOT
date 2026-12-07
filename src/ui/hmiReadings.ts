import { useEffect, useState } from "react";

export const missingReading = "—";
const holdMissingMs = 1000;

export function withoutNegativeZero(text: string) {
  return /^-0(?:\.0+)?$/.test(text) ? text.slice(1) : text;
}

export function useHmiReadout(text: string, live: boolean) {
  const [lastValid, setLastValid] = useState<string>();

  useEffect(() => {
    if (!live) {
      setLastValid(undefined);
      return;
    }
    if (text !== missingReading) {
      setLastValid(text);
      return;
    }
    if (lastValid === undefined) return;
    const timer = window.setTimeout(() => setLastValid(undefined), holdMissingMs);
    return () => window.clearTimeout(timer);
  }, [text, live, lastValid]);

  const held = live && text === missingReading && lastValid !== undefined;
  return { display: held ? lastValid : text, held };
}

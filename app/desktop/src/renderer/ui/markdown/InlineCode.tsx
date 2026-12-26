// Apart from Code.tsx: the first chat draws it, and code blocks with their highlighter load after (firstLoadChunks.ts).
import type { ReactNode } from "react";
import s from "./Code.module.css";

/** Inline machine text inside a sentence. */
export function InlineCode({ children }: { children: ReactNode }) {
  return (
    <code className={s.inline} data-text="code">
      {children}
    </code>
  );
}

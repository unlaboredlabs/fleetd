// A PR's card or page follows the PR: each event that moves it on its way to main has it read again, once a burst ends.
import { useEffect } from "react";
import type { Session } from "../../session";
import { invalidatePr, movesPr } from "./api";

const BURST_MS = 400;

export const useMoves = (session: Session, repo: string, number: number, reload: () => void): void => {
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const off = session.onEvent((event) => {
      if (!movesPr(event, repo, number)) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        invalidatePr(session, repo, number);
        reload();
      }, BURST_MS);
    });
    return () => {
      clearTimeout(timer);
      off();
    };
  }, [session, repo, number, reload]);
};

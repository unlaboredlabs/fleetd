import { FrameTitle } from "../../ui";
import { FactoryTabs } from "./FactoryTabs";
import s from "./FactoryLoading.module.css";

export function FiguresLoading() {
  return (
    <div className={s.skeleton} aria-busy="true" aria-label="Loading the figures">
      <span />
      <span />
      <span />
      <span />
    </div>
  );
}

export function FactoryLoading() {
  return (
    <div className={s.loading}>
      <FrameTitle title="Factory" detail="What came out, and what it cost you">
        <FactoryTabs tab="output" />
      </FrameTitle>
      <FiguresLoading />
    </div>
  );
}

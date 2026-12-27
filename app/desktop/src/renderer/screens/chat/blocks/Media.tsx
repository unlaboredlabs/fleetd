// Checklists, and an image or clip already on the hub (attachment_get, its preview read once the bubble is on screen). In the chat
// an image opens large in the viewer when clicked, and saves or copies from its own button and menu (../picture.tsx); a
// clip plays where it is.
import { memo } from "react";
import { Check, Circle } from "lucide-react";
import type { AttachmentBlock, ChecklistBlock } from "../../../../shared/contracts";
import { PREVIEW_SIDE } from "../../../../shared/transfer";
import { useToolQuery } from "../../../src/data/react";
import { useSeen } from "../../live";
import { cx, Text } from "../../../ui";
import { useBlockProject } from "../actions";
import { imageFit } from "../attachments";
import { useOpenImage } from "../viewing";
import { Picture } from "../picture";
import b from "./blocks.module.css";

export const Checklist = memo(function Checklist({ list }: { list: ChecklistBlock }) {
  const done = list.items.filter((i) => i.done).length;
  return (
    <div className={b.card} data-block="checklist">
      <div className={b.head}>
        <Text size="sm" strong>
          {list.title ?? "Checklist"}
        </Text>
        <Text size="xs" tone="quiet" tabular>{`${String(done)} of ${String(list.items.length)} done`}</Text>
      </div>
      <ul className={b.checklist}>
        {list.items.map((item, i) => (
          <li key={i} className={cx(b.check, item.done && b.checked)}>
            {item.done ? <Check className={b.checkIcon} aria-label="Done" /> : <Circle className={b.checkIcon} aria-label="To do" />}
            <Text size="md" tone={item.done ? "quiet" : "default"}>
              {item.text}
            </Text>
          </li>
        ))}
      </ul>
    </div>
  );
});

/** The box an image block fits in: blocks.module.css .media's widest and .mediaItem's tallest. */
const MEDIA_MAX = { width: 420, height: 320 } as const;

/**
 * An image block's box before its preview comes, when the hub says the picture's size: the size the picture will
 * take, narrowed with the chat and keeping its shape, so nothing below it moves as it comes.
 */
const waitBox = (media: AttachmentBlock) => {
  if (media.width === undefined || media.height === undefined) return undefined;
  const fit = imageFit(media.width, media.height, 1, MEDIA_MAX);
  return { width: fit.width, height: "auto", maxWidth: "100%", aspectRatio: `${String(fit.width)} / ${String(fit.height)}` };
};

export const Media = memo(function Media({ media, clip }: { media: AttachmentBlock; clip: boolean }) {
  const project = useBlockProject();
  const open = useOpenImage();
  const [seen, box] = useSeen();
  // An image shows its preview, which the viewer swaps for the picture itself; a clip comes as itself.
  const got = useToolQuery("attachment_get", { projectRef: project ?? { machineId: "", projectId: "" }, attachmentId: media.attachmentId, ...(clip ? {} : { maxSide: PREVIEW_SIDE.desktop }) }, { enabled: project !== undefined && seen });
  const data = got.data;
  const src = data === undefined ? undefined : `data:${data.mime};base64,${data.dataB64}`;
  const alt = media.caption ?? data?.name ?? "";
  return (
    <figure className={b.media} data-block={clip ? "clip" : "image"}>
      {src === undefined ? (
        <div ref={box} className={b.mediaWait} style={clip ? undefined : waitBox(media)} aria-busy={!got.isError} aria-label={got.isError ? undefined : "Loading the picture"}>
          {got.isError ? (
            <Text size="xs" tone="quiet">
              Couldn’t load this.
            </Text>
          ) : null}
        </div>
      ) : clip && data?.mime.startsWith("video/") === true ? (
        <video className={b.mediaItem} src={src} controls preload="metadata" />
      ) : (
        <Picture project={project} file={{ attachmentId: media.attachmentId, name: data?.name }}>
          {clip || open === undefined ? (
            <img className={b.mediaItem} src={src} alt={alt} />
          ) : (
            <button type="button" className={b.mediaOpen} onClick={() => open(media.attachmentId)} aria-label={alt === "" ? "Open image" : `Open ${alt}`}>
              <img className={b.mediaItem} src={src} alt={alt} />
            </button>
          )}
        </Picture>
      )}
      {media.caption !== undefined ? (
        <figcaption>
          <Text size="xs" tone="quiet">
            {media.caption}
          </Text>
        </figcaption>
      ) : null}
    </figure>
  );
});

// Comments and threads on a change: whole-change threads on the overview, inline threads under diff lines, and
// compact composers for starting a thread or replying. Resolved threads collapse to a single quiet line so long diffs
// with many comments stay easy to scan.
import { Check, CornerDownRight, MessageSquare, RotateCcw } from "lucide-react";
import { useCallback, useRef, useState } from "react";
import type { ChangeThread } from "../../../shared/contracts";
import { isOwn } from "../../../shared/gitHost";
import { Button, Markdown, Text, Textarea, Truncate, cx, toast } from "../../ui";
import { machineCode } from "../chat/format";
import { errorText, useLive, useRefetch } from "../settings/hub";
import { useChangeCall, whoWords } from "./changeCalls";
import { when } from "./words";
import s from "./prs.module.css";

interface ThreadProps {
  readonly repo: string;
  readonly number: number;
  readonly thread: ChangeThread;
  readonly canComment: boolean;
  readonly now: number;
  readonly models?: ReadonlyMap<string, string> | undefined;
  readonly inline?: boolean;
  readonly onJump?: (() => void) | undefined;
}

/** A GitHub issue comment is its own thread id (mapIssueComment), even on a linked change.
 * Local conversations always have a separate thread id. */
export const isResolvableThread = (number: number, thread: ChangeThread): boolean =>
  thread.path !== undefined || (isOwn(number) && thread.id !== thread.comments[0]?.id);

/** One comment thread (either whole-change or inline under a diff line). */
export function ThreadCard({ repo, number, thread, canComment, now, models, inline = false, onJump }: ThreadProps) {
  const live = useLive();
  const call = useChangeCall();
  const refetch = useRefetch();
  const resolved = thread.resolved !== undefined;
  const threadable = isResolvableThread(number, thread);
  const [expanded, setExpanded] = useState(!resolved);
  const [replying, setReplying] = useState(false);
  const [replyText, setReplyText] = useState("");
  const [busy, setBusy] = useState(false);
  const [resolving, setResolving] = useState(false);
  const reqId = useRef<string | undefined>(undefined);

  const count = thread.comments.length;
  const countWord = count === 1 ? "1 comment" : `${String(count)} comments`;

  const toggleResolve = useCallback(() => {
    if (resolving) return;
    setResolving(true);
    const next = !resolved;
    call("pr_thread_resolve", { repo, number, thread: thread.id, resolved: next }).then(
      () => {
        setResolving(false);
        if (next) setExpanded(false);
        refetch(["pr_get", "pr_list"]);
      },
      (e: unknown) => {
        setResolving(false);
        toast({ title: next ? "Couldn’t resolve thread" : "Couldn’t reopen thread", description: errorText(e), tone: "danger" });
      },
    );
  }, [call, refetch, repo, number, thread.id, resolved, resolving]);

  const sendReply = () => {
    const text = replyText.trim();
    if (text === "" || busy) return;
    reqId.current ??= crypto.randomUUID();
    setBusy(true);
    call("pr_comment", { repo, number, text, replyTo: thread.id, clientRequestId: reqId.current }).then(
      () => {
        reqId.current = undefined;
        setBusy(false);
        setReplyText("");
        setReplying(false);
        refetch(["pr_get", "pr_list"]);
      },
      (e: unknown) => {
        setBusy(false);
        toast({ title: "Couldn’t post reply", description: errorText(e), tone: "danger" });
      },
    );
  };

  const place =
    thread.path !== undefined
      ? `${thread.path}${thread.line !== undefined ? `:${String(thread.line)}` : ""}`
      : undefined;

  if (resolved && !expanded) {
    return (
      <div className={cx(s.thread, s.threadCollapsed, inline && s.threadInline)} data-thread={thread.id} data-resolved="">
        <Check className={s.threadResolvedIcon} aria-hidden />
        <span className={s.threadSummary}>
          <Text size="xs" tone="quiet">
            {place !== undefined && !inline ? (
              <>
                <span data-text="code">{place}</span>
                {" · "}
              </>
            ) : null}
            {`Resolved by ${whoWords(thread.resolved?.by, repo, { models })} · ${countWord}`}
          </Text>
        </span>
        <Button variant="quiet" size="sm" onClick={() => setExpanded(true)}>
          Show
        </Button>
      </div>
    );
  }

  return (
    <div className={cx(s.thread, inline && s.threadInline)} data-thread={thread.id} data-resolved={resolved ? "" : undefined}>
      {(!inline && place !== undefined) || thread.outdated === true || resolved ? (
        <div className={s.threadMeta}>
          {!inline && place !== undefined ? (
            <span className={s.threadPlace} data-text="code">
              <Truncate size="xs" tone="quiet" expand="none">
                {place}
              </Truncate>
            </span>
          ) : null}
          {thread.outdated === true ? (
            <Text size="xs" tone="faint">
              Outdated
            </Text>
          ) : null}
          {resolved ? (
            <Text size="xs" tone="faint">
              {`Resolved by ${whoWords(thread.resolved?.by, repo, { models })}`}
            </Text>
          ) : null}
          <span className={s.threadMetaTools}>
            {onJump !== undefined && thread.outdated !== true ? (
              <Button variant="quiet" size="sm" onClick={onJump}>
                View in diff
              </Button>
            ) : null}
            {resolved ? (
              <Button variant="quiet" size="sm" onClick={() => setExpanded(false)}>
                Hide
              </Button>
            ) : null}
          </span>
        </div>
      ) : null}
      <ol className={s.threadComments}>
        {thread.comments.map((c) => (
          <li key={c.id} className={s.threadComment}>
            <div className={s.threadCommentHead}>
              <Text size="sm" strong>
                {whoWords(c.by, repo, { models })}
              </Text>
              <Text size="xs" tone="faint" tabular>
                {when(c.at, now)}
              </Text>
            </div>
            <div className={s.threadCommentBody}>
              <Markdown source={machineCode(c.text)} />
            </div>
          </li>
        ))}
      </ol>
      {canComment && threadable ? (
        <div className={s.threadFooter}>
          {replying ? (
            <div className={s.composer}>
              <Textarea
                aria-label="Reply"
                placeholder="Write a reply…"
                value={replyText}
                minRows={2}
                maxRows={8}
                onChange={(e) => {
                  reqId.current = undefined;
                  setReplyText(e.target.value);
                }}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && live && !busy && replyText.trim() !== "") {
                    e.preventDefault();
                    sendReply();
                  }
                }}
              />
              <div className={s.composerActions}>
                <Button variant="quiet" size="sm" disabled={busy} onClick={() => { setReplying(false); setReplyText(""); }}>
                  Cancel
                </Button>
                <Button variant="primary" size="sm" disabled={!live || busy || replyText.trim() === ""} aria-busy={busy || undefined} onClick={sendReply}>
                  {busy ? "Posting…" : "Reply"}
                </Button>
              </div>
            </div>
          ) : (
            <div className={s.threadFootBar}>
              <Button variant="quiet" size="sm" icon={<CornerDownRight aria-hidden />} disabled={!live} onClick={() => setReplying(true)}>
                Reply
              </Button>
              <Button
                variant="quiet"
                size="sm"
                icon={resolved ? <RotateCcw aria-hidden /> : <Check aria-hidden />}
                disabled={!live || resolving}
                aria-busy={resolving || undefined}
                onClick={toggleResolve}
              >
                {resolved ? "Reopen" : "Resolve"}
              </Button>
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}

/** Inline composer opened right under a diff line to start a new line thread. */
export function InlineComposer({
  repo,
  number,
  headSha,
  path,
  line,
  side,
  onCancel,
  onPosted,
}: {
  repo: string;
  number: number;
  headSha: string | undefined;
  path: string;
  line: number;
  side: "old" | "new";
  onCancel: () => void;
  onPosted: () => void;
}) {
  const live = useLive();
  const call = useChangeCall();
  const refetch = useRefetch();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const reqId = useRef<string | undefined>(undefined);

  const submit = () => {
    const trimmed = text.trim();
    if (trimmed === "" || busy) return;
    reqId.current ??= crypto.randomUUID();
    setBusy(true);
    call("pr_comment", { repo, number, text: trimmed, path, line, side, ...(isOwn(number) && headSha && { headSha }), clientRequestId: reqId.current }).then(
      () => {
        reqId.current = undefined;
        setBusy(false);
        setText("");
        refetch(["pr_get", "pr_list"]);
        onPosted();
      },
      (e: unknown) => {
        setBusy(false);
        toast({ title: "Couldn’t post comment", description: errorText(e), tone: "danger" });
      },
    );
  };

  return (
    <div className={cx(s.thread, s.threadInline, s.inlineComposer)} data-inline-composer="">
      <div className={s.inlineComposerHead}>
        <Text size="xs" tone="quiet" tabular>
          {side === "old" ? `Comment on old line ${String(line)}` : `Comment on line ${String(line)}`}
        </Text>
      </div>
      <div className={s.composer}>
        <Textarea
          autoFocus
          aria-label={`Comment on ${path} line ${String(line)}`}
          placeholder="Leave a comment on this line…"
          value={text}
          minRows={2}
          maxRows={8}
          onChange={(e) => {
            reqId.current = undefined;
            setText(e.target.value);
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape" && !busy) {
              e.preventDefault();
              onCancel();
            } else if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && live && !busy && text.trim() !== "") {
              e.preventDefault();
              submit();
            }
          }}
        />
        <div className={s.composerActions}>
          <Button variant="quiet" size="sm" disabled={busy} onClick={onCancel}>
            Cancel
          </Button>
          <Button variant="primary" size="sm" disabled={!live || busy || text.trim() === ""} aria-busy={busy || undefined} onClick={submit}>
            {busy ? "Posting…" : "Comment"}
          </Button>
        </div>
      </div>
    </div>
  );
}

/** Overview Comments section: whole-change threads, line-thread links, and a general comment composer. */
export function ChangeComments({
  repo,
  number,
  threads,
  canComment,
  now,
  models,
  onJumpToLine,
}: {
  repo: string;
  number: number;
  threads: readonly ChangeThread[];
  canComment: boolean;
  now: number;
  models?: ReadonlyMap<string, string> | undefined;
  onJumpToLine: (path: string, line?: number) => void;
}) {
  const live = useLive();
  const call = useChangeCall();
  const refetch = useRefetch();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const reqId = useRef<string | undefined>(undefined);

  const openThreads = threads.filter((t) => t.resolved === undefined);
  const resolvedThreads = threads.filter((t) => t.resolved !== undefined);
  const ordered = [...openThreads, ...resolvedThreads];

  const post = () => {
    const trimmed = text.trim();
    if (trimmed === "" || busy) return;
    reqId.current ??= crypto.randomUUID();
    setBusy(true);
    call("pr_comment", { repo, number, text: trimmed, clientRequestId: reqId.current }).then(
      () => {
        reqId.current = undefined;
        setBusy(false);
        setText("");
        refetch(["pr_get", "pr_list"]);
      },
      (e: unknown) => {
        setBusy(false);
        toast({ title: "Couldn’t post comment", description: errorText(e), tone: "danger" });
      },
    );
  };

  return (
    <div className={s.threadsBlock}>
      {ordered.length > 0 ? (
        <div className={s.threadsList}>
          {ordered.map((t) => (
            <ThreadCard
              key={t.id}
              repo={repo}
              number={number}
              thread={t}
              canComment={canComment}
              now={now}
              models={models}
              onJump={t.path !== undefined ? () => onJumpToLine(t.path ?? "", t.line) : undefined}
            />
          ))}
        </div>
      ) : null}
      {canComment ? (
        <div className={s.newComment}>
          <Textarea
            aria-label="Add a comment"
            placeholder="Add a comment…"
            value={text}
            minRows={2}
            maxRows={8}
            onChange={(e) => {
              reqId.current = undefined;
              setText(e.target.value);
            }}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && live && !busy && text.trim() !== "") {
                e.preventDefault();
                post();
              }
            }}
          />
          <div className={s.composerActions}>
            <Button variant="primary" size="sm" icon={<MessageSquare aria-hidden />} disabled={!live || busy || text.trim() === ""} aria-busy={busy || undefined} onClick={post}>
              {busy ? "Posting…" : "Comment"}
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

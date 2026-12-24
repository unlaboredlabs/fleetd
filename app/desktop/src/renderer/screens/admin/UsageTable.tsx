// Usage's tables: a name, then figures right-aligned in tabular digits, each column under its own head. Rows past the
// first five fold behind Show all; a row can open onto rows of its own (a kind of work onto its models).
import { Fragment, useState, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { Button, Text, cx } from "../../ui";
import u from "./usage.module.css";

/** Rows a table shows folded: they come largest first, so the top five are the ones that matter. */
export const FOLD_AT = 5;

export interface Head {
  readonly key: string;
  readonly label: string;
  readonly hint: string;
  /** Real money: the column stands apart from the rest. */
  readonly apart?: boolean;
}

export interface TableRow {
  readonly key: string;
  readonly head: ReactNode;
  /** The row's name in words. */
  readonly name: string;
  /** A figure per head. */
  readonly cells: readonly ReactNode[];
  readonly quiet?: boolean;
  /** The rows it opens onto. */
  readonly under?: readonly TableRow[];
  /** What pointing at the row lights in the chart. */
  readonly lights?: string;
}

export function Table({ label, heads, rows, onPoint }: { label: string; heads: readonly Head[]; rows: readonly TableRow[]; onPoint?: ((lights: string | undefined) => void) | undefined }) {
  const [open, setOpen] = useState<readonly string[]>([]);
  const flip = (key: string) => setOpen((o) => (o.includes(key) ? o.filter((x) => x !== key) : [...o, key]));
  return (
    <div className={u.fit}>
      <table className={u.table} aria-label={label}>
        <thead>
          <tr>
            <th scope="col" className={u.nameCol}>
              <span className={u.srOnly}>{label}</span>
            </th>
            {heads.map((h) => (
              <th key={h.key} scope="col" title={h.hint} className={cx(h.apart === true && u.apart)}>
                {h.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody onPointerLeave={onPoint === undefined ? undefined : () => onPoint(undefined)}>
          {rows.map((r) => {
            const on = open.includes(r.key);
            return (
              <Fragment key={r.key}>
                <Row r={r} heads={heads} onPoint={onPoint} open={r.under === undefined ? undefined : on} onOpen={() => flip(r.key)} />
                {on ? r.under?.map((x) => <Row key={x.key} r={x} heads={heads} onPoint={onPoint} inner />) : null}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function Row({ r, heads, onPoint, open, onOpen, inner = false }: { r: TableRow; heads: readonly Head[]; onPoint?: ((lights: string | undefined) => void) | undefined; open?: boolean | undefined; onOpen?: () => void; inner?: boolean }) {
  return (
    <tr className={cx(r.quiet === true && u.quietRow, inner && u.innerRow)} onPointerEnter={onPoint === undefined ? undefined : () => onPoint(r.lights)}>
      <th scope="row" className={u.nameCol}>
        {open === undefined ? (
          r.head
        ) : (
          <button type="button" className={u.opens} aria-expanded={open} onClick={onOpen}>
            {r.head}
            <ChevronRight className={cx(u.chev, open && u.chevOpen)} aria-hidden />
          </button>
        )}
      </th>
      {r.cells.map((c, i) => (
        <td key={heads[i]?.key ?? i} className={cx(heads[i]?.apart === true && u.apart)}>
          {c}
        </td>
      ))}
    </tr>
  );
}

/** Its rows folded to the first five, and the button that shows them all. */
export function useFold<T>(rows: readonly T[]): { shown: readonly T[]; button: ReactNode } {
  const [all, setAll] = useState(false);
  const folds = rows.length > FOLD_AT;
  return {
    shown: folds && !all ? rows.slice(0, FOLD_AT) : rows,
    button: (
      <span className={u.aside}>
        {folds ? (
          <Button size="sm" variant="ghost" aria-expanded={all} onClick={() => setAll((a) => !a)}>
            {all ? "Show fewer" : `Show all ${String(rows.length)}`}
          </Button>
        ) : null}
      </span>
    ),
  };
}

/** A figure over a quieter one: a person's token value over their tokens. */
export function Two({ top, under }: { top: ReactNode; under: ReactNode }) {
  return (
    <span className={u.two}>
      {top}
      <Text size="xs" tone="quiet" tabular>
        {under}
      </Text>
    </span>
  );
}

// A block's data as a table: numbers right-aligned in tabular figures, each column sortable from its header (a button,
// so the keyboard reaches it), scrolling sideways when wider than the report.
import { memo, useMemo, useState } from "react";
import r from "./report.module.css";

export interface TableCell {
  /** What the cell shows. */
  readonly text: string;
  /** What it sorts by: a number sorts as one. */
  readonly sort?: number | string;
}

type Sort = { column: number; down: boolean } | undefined;

const cellOf = (c: TableCell | string): TableCell => (typeof c === "string" ? { text: c } : c);

export const SortTable = memo(function SortTable({
  columns,
  rows,
  sortable = true,
  label,
}: {
  columns: readonly string[];
  rows: readonly (readonly (TableCell | string)[])[];
  sortable?: boolean;
  label?: string;
}) {
  const [sort, setSort] = useState<Sort>();
  const cells = useMemo(() => rows.map((row) => columns.map((_, i) => cellOf(row[i] ?? ""))), [rows, columns]);
  const numeric = useMemo(
    () => columns.map((_, i) => cells.length > 0 && cells.every((row) => typeof row[i]?.sort === "number" || row[i]?.text === "")),
    [columns, cells],
  );
  const shown = useMemo(() => {
    if (sort === undefined) return cells;
    const key = (row: TableCell[]) => {
      const c = row[sort.column];
      return c?.sort ?? c?.text ?? "";
    };
    const out = [...cells];
    out.sort((a, b) => {
      const x = key(a);
      const y = key(b);
      const cmp = typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true });
      return sort.down ? -cmp : cmp;
    });
    return out;
  }, [cells, sort]);
  const press = (column: number) =>
    setSort((s) =>
      s?.column !== column ? { column, down: numeric[column] === true } : s.down === (numeric[column] === true) ? { column, down: !s.down } : undefined,
    );
  return (
    <div className={r.tableScroll}>
      <table className={r.table} aria-label={label}>
        <thead>
          <tr>
            {columns.map((c, i) => {
              const on = sort?.column === i;
              return (
                <th
                  key={i}
                  className={numeric[i] === true ? r.num : undefined}
                  aria-sort={on ? (sort.down ? "descending" : "ascending") : undefined}
                  scope="col"
                >
                  {sortable && c !== "" ? (
                    <button type="button" className={r.sortButton} onClick={() => press(i)}>
                      {c}
                      <span className={r.sortMark} aria-hidden data-on={on ? "" : undefined}>
                        {on && !sort.down ? "↑" : "↓"}
                      </span>
                    </button>
                  ) : (
                    c
                  )}
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {shown.map((row, ri) => (
            <tr key={ri}>
              {row.map((c, ci) => (
                <td key={ci} className={numeric[ci] === true ? r.num : undefined}>
                  {c.text}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
});

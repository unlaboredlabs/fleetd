// The filter bar over all three tabs: range, project, order, machine and role, plus compare with the period before.
// On one piece of work the range is its own, start to finish, so range, project and compare step aside. The machine does
// too, and on one bot: either says already where its time was spent.
import { ChevronDown } from "lucide-react";
import { useState, type ReactNode } from "react";
import { machineLabel } from "../../../shared/providers";
import { useNoOwnMachine } from "../../src/data/react";
import { Button, Dialog, Field, Input, Menu, MenuContent, MenuRadioGroup, MenuRadioItem, MenuSeparator, MenuTrigger, Text } from "../../ui";
import { ROLE_WORD, stampMs, type Names } from "./format";
import { RANGES, RANGE_LABEL, ROLES, fieldWhen, parseWhen, period, type Filters, type Range } from "./filters";
import s from "./Time.module.css";

export interface FilterBarProps {
  readonly filters: Filters;
  readonly order: string | undefined;
  readonly names: Names;
  readonly nowMs: number;
  readonly onFilters: (f: Filters) => void;
  readonly onOrder: (order: string | undefined) => void;
}

const ALL = "*";

/** One filter: a button that says what it is set to and opens its choices; the Factory's filter row has them too. */
export function Chip({ label, disabled, children }: { label: string; disabled?: boolean; children: ReactNode }) {
  return (
    <Menu>
      <MenuTrigger asChild disabled={disabled === true}>
        <Button variant="secondary" disabled={disabled === true} title={label} className={s.chip}>
          {label}
          <ChevronDown aria-hidden className={s.chev} />
        </Button>
      </MenuTrigger>
      <MenuContent className={s.menu}>{children}</MenuContent>
    </Menu>
  );
}

export function FilterBar({ filters: f, order, names, nowMs, onFilters, onOrder }: FilterBarProps) {
  const [custom, setCustom] = useState(false);
  const ours = useNoOwnMachine();
  const projectKey = (p: { machineId: string; projectId: string }) => `${p.machineId}/${p.projectId}`;
  const picked = f.project;
  const projectTitle = picked === undefined ? "All bots" : (names.projects.find((p) => projectKey(p) === projectKey(picked))?.title ?? picked.projectId);
  const orders = [...names.orders.entries()]
    .filter(([, o]) => picked === undefined || projectKey(o.ref) === projectKey(picked))
    .sort((a, b) => Number(b[0].replace(/\D/gu, "")) - Number(a[0].replace(/\D/gu, "")))
    .slice(0, 40);
  const orderTitle = order === undefined ? "All work" : (names.orders.get(order)?.title ?? "This work");
  const machineAside = order !== undefined || picked !== undefined;
  const [since, until] = period(f, nowMs);

  return (
    <div className={s.filters} role="toolbar" aria-label="Filters">
      <Chip label={order !== undefined ? "Start to finish" : RANGE_LABEL[f.range]} disabled={order !== undefined}>
        <MenuRadioGroup
          value={f.range}
          onValueChange={(v) => {
            if (v === "custom") setCustom(true);
            else onFilters({ ...f, range: v as Range });
          }}
        >
          {RANGES.map((r) => (
            <MenuRadioItem key={r} value={r}>
              {r === "custom" ? "Custom…" : RANGE_LABEL[r]}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </Chip>
      <Chip label={projectTitle} disabled={order !== undefined}>
        <MenuRadioGroup
          value={f.project === undefined ? ALL : projectKey(f.project)}
          onValueChange={(v) => {
            const p = names.projects.find((x) => projectKey(x) === v);
            onFilters(p === undefined ? { ...f, project: undefined } : { ...f, project: { machineId: p.machineId, projectId: p.projectId } });
          }}
        >
          <MenuRadioItem value={ALL}>All bots</MenuRadioItem>
          <MenuSeparator />
          {names.projects.map((p) => (
            <MenuRadioItem key={projectKey(p)} value={projectKey(p)}>
              {p.title}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </Chip>
      <Chip label={orderTitle}>
        <MenuRadioGroup value={order ?? ALL} onValueChange={(v) => onOrder(v === ALL ? undefined : v)}>
          <MenuRadioItem value={ALL}>All work (totals)</MenuRadioItem>
          <MenuSeparator />
          {orders.map(([id, o]) => (
            <MenuRadioItem key={id} value={id} hint={o.project}>
              {o.title}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </Chip>
      {/* One picked before the last machine went still shows, to be cleared. */}
      {ours && f.machine === undefined ? null : (
        <Chip label={f.machine === undefined || machineAside ? "All machines" : machineLabel({}, f.machine)} disabled={machineAside}>
          <MenuRadioGroup value={f.machine ?? ALL} onValueChange={(v) => onFilters(v === ALL ? { ...f, machine: undefined } : { ...f, machine: v })}>
            <MenuRadioItem value={ALL}>All machines</MenuRadioItem>
            <MenuSeparator />
            {names.machines.map((m) => (
              <MenuRadioItem key={m} value={m}>
                {machineLabel({}, m)}
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
        </Chip>
      )}
      <Chip label={f.role === undefined ? "All roles" : ROLE_WORD[f.role]}>
        <MenuRadioGroup
          value={f.role ?? ALL}
          onValueChange={(v) => {
            const role = ROLES.find((r) => r === v);
            onFilters(role === undefined ? { ...f, role: undefined } : { ...f, role });
          }}
        >
          <MenuRadioItem value={ALL}>All roles</MenuRadioItem>
          <MenuSeparator />
          {ROLES.map((r) => (
            <MenuRadioItem key={r} value={r}>
              {ROLE_WORD[r]}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </Chip>
      <Button
        variant={f.compare && order === undefined ? "secondary" : "ghost"}
        aria-pressed={f.compare && order === undefined}
        disabled={order !== undefined}
        onClick={() => onFilters({ ...f, compare: !f.compare })}
      >
        {f.compare && order === undefined ? "Comparing with the period before" : "Compare with the period before"}
      </Button>
      <span className={s.grow} />
      {order === undefined ? (
        <Text size="xs" tone="quiet" tabular>
          {stampMs(since)} to {until === undefined ? "now" : stampMs(until)}
        </Text>
      ) : null}
      <CustomRange open={custom} onOpenChange={setCustom} custom={f.custom} nowMs={nowMs} onApply={(c) => onFilters({ ...f, range: "custom", custom: c })} />
    </div>
  );
}

/** The custom range's dialog, in the viewer's local time; the Factory's filter row opens it too. */
export function CustomRange({
  open,
  onOpenChange,
  custom,
  nowMs,
  onApply,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  custom: Filters["custom"];
  nowMs: number;
  onApply: (custom: NonNullable<Filters["custom"]>) => void;
}) {
  const [from, setFrom] = useState(() => fieldWhen(custom?.since ?? nowMs - 7 * 86_400_000));
  const [to, setTo] = useState(() => (custom?.until === undefined ? "" : fieldWhen(custom.until)));
  const [error, setError] = useState<string | undefined>();
  const apply = () => {
    const since = parseWhen(from);
    const until = to.trim() === "" ? undefined : parseWhen(to);
    if (since === undefined || (to.trim() !== "" && until === undefined)) {
      setError("Couldn't read that date. Use 2026-10-12 or 2026-10-12 09:30.");
      return;
    }
    if (until !== undefined && until <= since) {
      setError("The end is before the start.");
      return;
    }
    setError(undefined);
    onApply({ since, ...(until === undefined ? {} : { until }) });
    onOpenChange(false);
  };
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="Custom range"
      description="Your local time: 2026-10-12, or 2026-10-12 09:30."
      footer={
        <>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button variant="primary" onClick={apply}>
            Apply
          </Button>
        </>
      }
    >
      <form
        className={s.customForm}
        onSubmit={(e) => {
          e.preventDefault();
          apply();
        }}
      >
        <Field label="From" error={error}>
          <Input mono value={from} onChange={(e) => setFrom(e.currentTarget.value)} placeholder="2026-10-12 09:00" />
        </Field>
        <Field label="To" description="Empty means now.">
          <Input mono value={to} onChange={(e) => setTo(e.currentTarget.value)} placeholder="now" />
        </Field>
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}

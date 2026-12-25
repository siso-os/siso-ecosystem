// Accessible, effect-free view primitives (React + Tailwind, shadcn/ui token classes). Every value
// is rendered through displayValue(), so pii is masked for tiers without `<entity>:pii`; secret
// fields do not exist in the UI contract at all.
import type { FormEvent, ReactElement } from "react";
import { ENTITIES, FIELDS } from "../types.ts";
import type { EntityName, Tier } from "../types.ts";
import { PII_MASK, displayValue, formFields, get, listColumns, readForm } from "../fields.ts";

const BUTTON = "inline-flex h-9 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground disabled:opacity-60";

const cx = (...parts: readonly string[]): string => parts.filter((p) => p !== "").join(" ");

function Cell(props: { readonly entity: EntityName; readonly field: string; readonly row: unknown; readonly tier: Tier }): ReactElement {
  const text = displayValue(props.entity, props.field, props.row, props.tier);
  if (text !== PII_MASK) return <>{text}</>;
  const name = FIELDS[props.entity][props.field]?.label ?? props.field;
  return (
    <span className="select-none tracking-widest text-muted-foreground" aria-label={`${name} hidden`} title="Hidden for your role">
      {text}
    </span>
  );
}

/** What a list knows: it is still asking, it could not ask, or the rows it got. So an empty list can only mean "there are none". */
export type Rows<T> = readonly T[] | "waiting" | "failed";

export interface ListProps<T> {
  readonly rows: Rows<T>;
  readonly tier: Tier;
  readonly className?: string;
  /** Asks again. With it, a list that failed shows a "Try again" button. */
  readonly onRetry?: () => void;
}
type AnyList = ListProps<unknown> & { readonly entity: EntityName };

const NOTE = "p-6 text-center text-sm text-muted-foreground";

function NoRows(props: AnyList): ReactElement {
  const what = ENTITIES[props.entity].plural.toLowerCase();
  if (props.rows === "waiting") return <p role="status" className={cx(NOTE, props.className ?? "")}>Getting the {what}…</p>;
  if (props.rows !== "failed") return <p className={cx(NOTE, props.className ?? "")}>No {what} yet.</p>;
  return (
    <div role="alert" className={cx(NOTE, props.className ?? "")}>
      <p>We could not get the {what}.</p>
      {props.onRetry === undefined ? null : <button type="button" onClick={props.onRetry} className={cx(BUTTON, "mt-3")}>Try again</button>}
    </div>
  );
}

export function EntityTable(props: AnyList): ReactElement {
  const { entity, rows, tier } = props;
  if (typeof rows === "string" || rows.length === 0) return <NoRows {...props} />;
  const cols = listColumns(entity, tier);
  const pk = ENTITIES[entity].primaryKey;
  return (
    <div className={cx("relative w-full overflow-auto rounded-md border", props.className ?? "")}>
      <table className="w-full caption-bottom text-sm">
        <caption className="sr-only">{ENTITIES[entity].plural}</caption>
        <thead className="[&_tr]:border-b">
          <tr>
            {cols.map((c) => (
              <th key={c} scope="col" className="h-10 px-2 text-left align-middle font-medium text-muted-foreground">
                {FIELDS[entity][c]?.label ?? c}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="[&_tr:last-child]:border-0">
          {rows.map((row, i) => (
            <tr key={String(get(row, pk) ?? i)} className="border-b transition-colors hover:bg-muted/50">
              {cols.map((c) => (
                <td key={c} className="p-2 align-middle">
                  <Cell entity={entity} field={c} row={row} tier={tier} />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function EntityBoard(props: AnyList): ReactElement {
  const { entity, rows, tier } = props;
  if (typeof rows === "string") return <NoRows {...props} />; // no lanes: a lane would say (0)
  const by = ENTITIES[entity].board;
  const known = by === null ? [] : FIELDS[entity][by]?.values ?? [];
  const laneOf = (r: unknown): string => known.find((lane) => by !== null && get(r, by) === lane) ?? "(none)";
  const lanes = rows.some((r) => laneOf(r) === "(none)") ? [...known, "(none)"] : known; // a row in no lane would be nowhere
  const pk = ENTITIES[entity].primaryKey;
  return (
    <div role="group" aria-label={`${ENTITIES[entity].plural} board`} className={cx("grid gap-4 md:grid-cols-3", props.className ?? "")}>
      {lanes.map((lane) => {
        const laneRows = rows.filter((r) => laneOf(r) === lane);
        const headingId = `${entity}-lane-${lane}`;
        return (
          <section key={lane} aria-labelledby={headingId} className="rounded-lg border bg-card p-3 text-card-foreground">
            <h3 id={headingId} className="mb-2 text-sm font-semibold">
              {lane} <span className="text-muted-foreground">({laneRows.length})</span>
            </h3>
            <ul className="space-y-2">
              {laneRows.map((r, i) => (
                <li key={String(get(r, pk) ?? i)} className="rounded-md border bg-background p-2 text-sm">
                  <Cell entity={entity} field={ENTITIES[entity].title} row={r} tier={tier} />
                </li>
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

const INPUT = cx(
  "h-9 w-full rounded-md border border-input bg-transparent px-3 text-sm shadow-sm",
  "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
);

export function EntityForm(props: {
  readonly entity: EntityName;
  readonly tier: Tier;
  readonly mode: "create" | "update";
  readonly errors: { readonly [field: string]: string };
  readonly busy: boolean;
  readonly problem: string;
  readonly onSubmit: (values: Record<string, unknown>) => void;
}): ReactElement {
  const { entity, tier, mode, errors } = props;
  const fields = formFields(entity, tier, mode);
  const submit = (e: FormEvent<HTMLFormElement>): void => {
    e.preventDefault();
    if (props.busy || !e.currentTarget.reportValidity()) return; // "12.50" where whole cents belong is said at the field, never dropped
    props.onSubmit(readForm(entity, fields, new FormData(e.currentTarget)));
  };
  return (
    <form className="grid gap-4" noValidate onSubmit={submit} aria-label={`${mode === "create" ? "New" : "Edit"} ${entity}`}>
      {fields.map((f) => {
        const m = FIELDS[entity][f];
        if (m === undefined) return null;
        const id = `${entity}-${f}`;
        const err = errors[f];
        const describedBy = err === undefined ? undefined : `${id}-error`;
        const integer = m.type === "int" || m.type === "bigint";
        return (
          <div key={f} className="grid gap-1.5">
            <label htmlFor={id} className="text-sm font-medium leading-none">
              {m.label}
              {m.required ? <span aria-hidden="true"> *</span> : null}
            </label>
            {m.type === "enum" ? (
              <select id={id} name={f} required={m.required} aria-invalid={err !== undefined} aria-describedby={describedBy} className={INPUT}>
                {m.nullable ? <option value="">—</option> : null}
                {m.values.map((v) => (
                  <option key={v} value={v}>{v}</option>
                ))}
              </select>
            ) : m.type === "bool" ? (
              <input id={id} name={f} type="checkbox" aria-invalid={err !== undefined} aria-describedby={describedBy} className="h-4 w-4" />
            ) : (
              <input
                id={id}
                name={f}
                type={m.type === "timestamptz" ? "datetime-local" : "text"}
                inputMode={integer ? "numeric" : undefined}
                pattern={integer ? "-?[0-9]*" : undefined}
                maxLength={m.max ?? undefined}
                required={m.required}
                autoComplete={m.tag === "pii" ? "off" : undefined}
                aria-invalid={err !== undefined}
                aria-describedby={describedBy}
                className={INPUT}
              />
            )}
            {m.tag === "minor_money" ? <p className="text-xs text-muted-foreground">Whole minor units (for example cents)</p> : null}
            {err === undefined ? null : (
              <p id={`${id}-error`} role="alert" className="text-sm text-destructive">{err}</p>
            )}
          </div>
        );
      })}
      {props.problem === "" ? null : <p role="alert" className="text-sm text-destructive">{props.problem}</p>}
      <button type="submit" disabled={props.busy} className={BUTTON}>
        {props.busy ? "Saving…" : mode === "create" ? "Create" : "Save"}
      </button>
    </form>
  );
}

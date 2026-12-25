// Built from Bank organs only. Mentions of <table>, #fff and fetch( in comments are ignored.
import { RecordTable, EntityDetailDrawer, formatMinorUnits } from "@siso/ui-bank";
import { useInvoices } from "./edg/invoice.hooks";

/* A hand-rolled <table> would be flagged; rgb(0,0,0) in a comment is not. */
export function InvoicesScreen() {
  const { rows, selected, select } = useInvoices();
  return (
    <main style={{ color: "var(--siso-fg)", background: "var(--siso-bg)" }}>
      <a href="#add">Don't miss the add button</a>
      <p>Visit https://example.invalid/docs for help</p>
      <RecordTable rows={rows} columns={["customer", "amountMinor", "status"]} onSelect={select} />
      <EntityDetailDrawer record={selected} />
      <span>{formatMinorUnits(rows[0]?.amountMinor ?? 0, "USD")}</span>
    </main>
  );
}

import type { Invoice } from "./types";

export function InvoiceList({ rows }: { rows: Invoice[] }) {
  return (
    <table className="w-full">
      <tbody>
        {rows.map((row) => (
          <tr key={row.id}><td>{row.customer}</td></tr>
        ))}
      </tbody>
    </table>
  );
}

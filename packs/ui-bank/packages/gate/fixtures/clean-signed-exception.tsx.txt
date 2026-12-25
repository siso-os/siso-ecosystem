export function RemittanceSlip({ lines }: { lines: Array<{ id: string; label: string }> }) {
  return (
    <article className="print-only">
      {/* ui-bank-exception: gap-7f3a2c UIB-01 print-only remittance slip needs a bare table for the bank's OCR */}
      <table className="slip">
        <tbody>{lines.map((l) => <tr key={l.id}><td>{l.label}</td></tr>)}</tbody>
      </table>
    </article>
  );
}

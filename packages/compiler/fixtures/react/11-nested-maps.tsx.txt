export function Table({ rows, pick }: { rows: { id: string; cells: number[] }[]; pick: number }) {
  return (
    <table>
      <tbody>
        {rows.filter((row) => row.cells.length > 0).map((row) => (
          <tr key={row.id}>
            {row.cells.map((cell, i) => <td key={i} className={i === pick ? 'on' : undefined}>{cell}</td>)}
          </tr>
        ))}
      </tbody>
    </table>
  );
}
const rows = [{ id: 'a', cells: [1, 2] }, { id: 'b', cells: [] }, { id: 'c', cells: [3] }];
export const FIXTURE_ENTRYPOINT = { fn: Table, params: [{ rows, pick: 0 }], sequentialRenders: [{ rows, pick: 0 }, { rows, pick: 1 }, { rows: rows.slice(2), pick: 0 }] };

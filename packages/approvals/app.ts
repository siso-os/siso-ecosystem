/// <reference path="./sql.d.ts" />
import sqlite from './approvals.sqlite.sql';
import postgres from './approvals.pg.sql';
import type { Plug } from '../app/index.ts';
import { createApprovals, digestOf } from './approvals.ts';
export { createApprovals, digestOf, runSync, runAsync, ApprovalError } from './approvals.ts';
export type { Actor, Ask, Json, Row, Steps } from './approvals.ts';

// The release builder embeds the two original SQL scripts in step one.
const approvals: Plug = {
  id: 'approvals', guard: true,
  does: { en: 'A second person must approve protected changes.', vi: 'Thay đổi cần phê duyệt phải được một người khác đồng ý.' },
  tables: [{ number: 1, sqlite, postgres }],
  sockets: { action(event) {
    if (event.phase === 'before') event.approve?.();
  } },
  evidence({ sql }) {
    if (!sql) return [];
    const n = Number(sql("SELECT count(*) AS n FROM approval_state WHERE state='waiting'")[0]?.['n']);
    const rows = sql("SELECT d.actor,d.at,p.kind,p.subject FROM approval_decision d JOIN approval_proposal p ON p.id=d.proposal_id WHERE d.verdict='approve' ORDER BY d.at DESC LIMIT 3");
    return [
      ...(n ? [{ en: `${n} waiting for approval`, vi: `${n} đang chờ phê duyệt` }] : []),
      ...rows.map((row) => {
        const what = String(row['kind']) + ' · ' + String(row['subject']);
        return { actor: String(row['actor']), at: Number(row['at']), en: 'Approved ' + what, vi: 'Đã duyệt ' + what };
      }),
    ];
  },
  check: () => typeof createApprovals === 'function' && digestOf({ scope: 'check', kind: 'test', subject: 'one', body: null }).length === 64,
};
export default approvals;

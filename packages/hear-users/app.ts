import { count, counted, type Plug, type Ports, type Words } from '../app/index.ts';
import { faultsOf } from './hear-users.ts';

const fields = 'PRIMARY KEY, kind text not null, en text not null, vi text not null, at bigint not null);';
export const activityTable = 'CREATE TABLE IF NOT EXISTS foundation_activity (n INTEGER ' + fields;
function remember(p: Ports, kind: 'job' | 'version', line: Words) {
  p.sql?.('INSERT INTO foundation_activity (kind,en,vi,at) VALUES (?,?,?,?)', kind, line.en, line.vi, p.now());
  p.sql?.(
    'DELETE FROM foundation_activity WHERE kind=?'
      + ' AND n <= (SELECT n FROM foundation_activity WHERE kind=? ORDER BY n DESC LIMIT 1 OFFSET 60)',
    kind, kind,
  );
}
function recent(p: Ports, kind: string) {
  return (p.sql?.('SELECT en,vi,at FROM foundation_activity WHERE kind=? ORDER BY n DESC LIMIT 5', kind) ?? [])
    .map(row => ({ en: String(row['en']), vi: String(row['vi']), at: Number(row['at']) }));
}

// The host already receives browser reports. Never take a URL, message or visitor identifier.
const plug: Plug = {
  id: 'hear-users', guard: false,
  does: {
    en: 'You can see failed tasks, version changes and problems reported by visitors or the server.',
    vi: 'Bạn có thể xem tác vụ thất bại, thay đổi phiên bản và lỗi do khách hoặc máy chủ báo.',
  },
  tables: [{ number: 1, sqlite: activityTable, postgres: activityTable.replace('INTEGER', 'bigserial') }],
  sockets: {
    job(event, p) {
      // Only fixed job labels, never failure details or arguments.
      const label = (event as { label?: Words }).label;
      const en = label?.en.slice(0, 100) ?? 'Background task', vi = label?.vi.slice(0, 100) ?? 'Tác vụ nền';
      if (event.outcome === 'failed') remember(p, 'job', { en: en + ' failed', vi: vi + ' thất bại' });
      if (event.outcome === 'quiet') remember(p, 'job', { en: en + ' stopped reporting', vi: vi + ' ngừng báo về' });
      if (event.outcome === 'well') remember(p, 'job', { en: en + ' is working again', vi: vi + ' đã hoạt động trở lại' });
    },
    version({ phase, version }, p) {
      if (!/^v?[0-9]+(?:\.[0-9]+){0,3}$/.test(version) || version.length > 48) return;
      if (phase === 'start') remember(p, 'version', { en: 'Started version ' + version, vi: 'Đã khởi động phiên bản ' + version });
      if (phase === 'worked') remember(p, 'version', { en: 'Version ' + version + ' is working', vi: 'Phiên bản ' + version + ' đang hoạt động' });
      if (phase === 'rollback') remember(p, 'version', {
        en: 'Returned to the previous version after ' + version,
        vi: 'Đã quay lại phiên bản trước sau ' + version,
      });
    },
    trouble(event, ports) {
      const seen = [{ kind: event.source === 'visitor' ? 'crash' : 'logged', words: '' }];
      const faults = faultsOf({ page: '/', seen }, { pages: ['/'] }, ports.now());
      if (faults?.length) count(ports, 'fault-' + event.source);
    },
  },
  evidence: (ports) => [
    ...recent(ports, 'job'), ...recent(ports, 'version'),
    ...counted(ports, 'fault-visitor', { en: 'Visitor reports · {n}', vi: 'Báo lỗi của khách · {n}' }),
    ...counted(ports, 'fault-server', { en: 'Server errors · {n}', vi: 'Lỗi máy chủ · {n}' }),
  ],
  check: () => faultsOf({ page: '/', seen: [] }, { pages: ['/'] }, 0) === null,
};
export default plug;

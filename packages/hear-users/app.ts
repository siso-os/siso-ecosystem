import { count, counted, type Plug } from '../app/index.ts';
import { faultsOf } from './hear-users.ts';

// The host already receives browser reports. Never take a URL, message or visitor identifier.
const plug: Plug = {
  id: 'hear-users', guard: false,
  does: { en: 'You can see when a visitor reports a problem or the server fails.', vi: 'Bạn có thể xem khi khách báo lỗi hoặc máy chủ gặp sự cố.' },
  sockets: {
    trouble(event, ports) {
      const seen = [{ kind: event.source === 'visitor' ? 'crash' : 'logged', words: '' }];
      const faults = faultsOf({ page: '/', seen }, { pages: ['/'] }, ports.now());
      if (faults?.length) count(ports, 'fault-' + event.source);
    },
  },
  evidence: (ports) => [
    ...counted(ports, 'fault-visitor', { en: 'Visitor reports · {n}', vi: 'Báo lỗi của khách · {n}' }),
    ...counted(ports, 'fault-server', { en: 'Server errors · {n}', vi: 'Lỗi máy chủ · {n}' }),
  ],
  check: () => faultsOf({ page: '/', seen: [] }, { pages: ['/'] }, 0) === null,
};
export default plug;

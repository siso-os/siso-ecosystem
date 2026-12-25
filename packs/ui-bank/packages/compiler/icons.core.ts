// One small line icon per kind of screen, for the menu. Drawn from Lucide's paths (ISC, see NOTICE).
import type { OrganId } from "../organs/index.ts";

const PATHS: Readonly<Record<OrganId, string>> = {
  "record-table": '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18M3 15h18M12 3v18"/>',
  "ledger-money-view": '<rect x="2" y="6" width="20" height="12" rx="2"/><circle cx="12" cy="12" r="2"/><path d="M6 12h.01M18 12h.01"/>',
  "entity-detail-drawer":
    '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/>',
  "approval-queue": '<circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/>',
  "kpi-telemetry-strip": '<path d="M22 12h-4l-3 9L9 3l-3 9H2"/>',
  "form-wizard": '<path d="M12 20h9M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
};

export const screenIcon = (organ: OrganId): string => `<svg class="ui-i" viewBox="0 0 24 24" aria-hidden="true" focusable="false">${PATHS[organ]}</svg>`;

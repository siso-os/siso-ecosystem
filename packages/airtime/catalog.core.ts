// Curated GitHub Wi-Fi, SQM, bufferbloat, and network efficiency research catalog (verified 2026-12-14).
// Pure data registry for `siso-air catalog` and Bedrock radar cross-references.

export type ToolCategory =
  | 'sqm-adaptive'
  | 'sqm-static'
  | 'dscp-qos'
  | 'benchmark'
  | 'observability'
  | 'macos-wifi'
  | 'git-efficiency'
  | 'anti-pattern';

export interface ResearchTool {
  readonly repo: string;
  readonly stars: number;
  readonly category: ToolCategory;
  readonly platforms: readonly ('linux' | 'macos' | 'openwrt')[];
  readonly status: 'ported-in-airtime' | 'recommended-cli' | 'router-upgrade' | 'reference' | 'avoid';
  readonly summary: string;
}

export const GITHUB_WIFI_CATALOG: readonly ResearchTool[] = [
  {
    repo: 'lynxthecat/cake-autorate',
    stars: 590,
    category: 'sqm-adaptive',
    platforms: ['linux', 'openwrt'],
    status: 'ported-in-airtime',
    summary: 'Adaptive CAKE rate control via EWMA OWD/RTT reflectors; core state machine ported to governor.core.ts.',
  },
  {
    repo: 'LibreQoE/LibreQoS',
    stars: 732,
    category: 'sqm-adaptive',
    platforms: ['linux'],
    status: 'reference',
    summary: 'ISP-scale Rust + eBPF + CAKE traffic shaper with per-flow RTT tracking (ePPing).',
  },
  {
    repo: 'tohojo/sqm-scripts',
    stars: 291,
    category: 'sqm-static',
    platforms: ['linux', 'openwrt'],
    status: 'ported-in-airtime',
    summary: 'Canonical layer_cake.qos and IFB ingress CAKE recipes; framing/flags integrated in shaper-plan.core.ts.',
  },
  {
    repo: 'hudra0/qosmate',
    stars: 346,
    category: 'dscp-qos',
    platforms: ['openwrt'],
    status: 'router-upgrade',
    summary: 'Modern OpenWrt CAKE/HFSC + nftables DSCP marking for gaming/VoIP/bulk separation.',
  },
  {
    repo: 'jeverley/dscpclassify',
    stars: 64,
    category: 'dscp-qos',
    platforms: ['linux', 'openwrt'],
    status: 'ported-in-airtime',
    summary: 'nftables DSCP/WMM classifier (CS1 bulk vs interactive); cgroupv2 bulk.slice pattern ported.',
  },
  {
    repo: 'openwrt/qosify',
    stars: 58,
    category: 'dscp-qos',
    platforms: ['openwrt'],
    status: 'router-upgrade',
    summary: 'eBPF DSCP packet classifier paired with CAKE diffserv4.',
  },
  {
    repo: 'lynxthecat/cake-dual-ifb',
    stars: 18,
    category: 'sqm-static',
    platforms: ['linux'],
    status: 'reference',
    summary: 'Dual-IFB symmetric CAKE architecture matching single-NIC host shaping.',
  },
  {
    repo: 'tohojo/flent',
    stars: 511,
    category: 'benchmark',
    platforms: ['linux', 'macos'],
    status: 'recommended-cli',
    summary: 'FLExible Network Tester: RRUL multi-flow load + latency plots, gold standard for A/B SQM tests.',
  },
  {
    repo: 'heistp/irtt',
    stars: 238,
    category: 'benchmark',
    platforms: ['linux', 'macos'],
    status: 'recommended-cli',
    summary: 'Isochronous UDP RTT/OWD/jitter probe; ideal reflector between laptop and Mac Mini.',
  },
  {
    repo: 'Zoxc/crusader',
    stars: 187,
    category: 'benchmark',
    platforms: ['linux', 'macos'],
    status: 'recommended-cli',
    summary: 'Rust throughput + concurrent latency-under-load tester with LAN peer mode.',
  },
  {
    repo: 'cloudflare/networkquality-rs',
    stars: 106,
    category: 'benchmark',
    platforms: ['linux', 'macos'],
    status: 'recommended-cli',
    summary: 'Open Apple-RPM responsiveness client for Linux (matches macOS networkQuality).',
  },
  {
    repo: 'bjarneo/velo',
    stars: 69,
    category: 'benchmark',
    platforms: ['linux'],
    status: 'recommended-cli',
    summary: 'Terminal bufferbloat + speedtest dashboard built specifically for Omarchy.',
  },
  {
    repo: 'imsnif/bandwhich',
    stars: 12276,
    category: 'observability',
    platforms: ['linux', 'macos'],
    status: 'recommended-cli',
    summary: 'Per-process and per-remote-host live terminal bandwidth utilization monitor.',
  },
  {
    repo: 'raboof/nethogs',
    stars: 3728,
    category: 'observability',
    platforms: ['linux'],
    status: 'recommended-cli',
    summary: 'Per-process Linux network top for instant bandwidth hog attribution.',
  },
  {
    repo: 'xdp-project/bpf-examples',
    stars: 569,
    category: 'observability',
    platforms: ['linux'],
    status: 'reference',
    summary: 'Includes ePPing for passive zero-probe per-flow TCP RTT telemetry via eBPF.',
  },
  {
    repo: 'jamestut/awdlkiller',
    stars: 177,
    category: 'macos-wifi',
    platforms: ['macos'],
    status: 'ported-in-airtime',
    summary: 'Suppresses macOS awdl0 off-channel AirDrop scans that cause periodic 100ms+ Wi-Fi ping spikes.',
  },
  {
    repo: 'dlukel/MaCake',
    stars: 20,
    category: 'macos-wifi',
    platforms: ['macos'],
    status: 'reference',
    summary: 'Documents XNU dummynet_get dnctl list truncation bug and macOS pf/dummynet shaping constraints.',
  },
  {
    repo: 'mricon/grokmirror',
    stars: 115,
    category: 'git-efficiency',
    platforms: ['linux', 'macos'],
    status: 'ported-in-airtime',
    summary: 'Kernel.org smart shared bare-mirror model ported into git-coalesce.core.ts.',
  },
  {
    repo: 'google/goblet',
    stars: 191,
    category: 'git-efficiency',
    platforms: ['linux', 'macos'],
    status: 'reference',
    summary: 'Git protocol v2 caching proxy for deduplicating repeated repo fetches across runners.',
  },
  {
    repo: 'magnific0/wondershaper',
    stars: 1905,
    category: 'anti-pattern',
    platforms: ['linux'],
    status: 'avoid',
    summary: 'Avoid: legacy HTB/CBQ shaper without CAKE/FQ-CoDel AQM; worsens tail latency.',
  },
];

export function filterCatalog(category?: ToolCategory): readonly ResearchTool[] {
  if (category === undefined) return GITHUB_WIFI_CATALOG;
  return GITHUB_WIFI_CATALOG.filter((item) => item.category === category);
}

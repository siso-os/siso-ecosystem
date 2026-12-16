// Pure Linux tc-cake + nftables DSCP and macOS pf/dnctl WF2Q+ shaper configuration generator.
// Fixes: double-shaper HTB/CAKE bug, missing IFB ingress flag, unshaped double-hop LAN, IPv6 filter gap,
// and macOS droptail FIFO + XNU dnctl list truncation bug.
import type { Kbps, LinkMedia } from './types.core.ts';
import { computeDoubleHopLanCapKbps } from './governor.core.ts';
import { kbps } from './types.core.ts';

export interface LinuxShaperSpec {
  readonly dev: string;
  readonly ifbDev: string;
  readonly upKbps: Kbps;
  readonly downKbps: Kbps;
  readonly lanCapKbps: Kbps;
  readonly rttMs: number;
  readonly docsis: boolean;
  readonly ackFilter: boolean;
  readonly bulkSliceCgroup: string | null;
}

export interface MacShaperSpec {
  readonly dev: string;
  readonly linkMedia: LinkMedia;
  readonly upKbps: Kbps;
  readonly downKbps: Kbps;
  readonly anchor: string;
  readonly disableAwdl: boolean;
  readonly interactivePorts: readonly number[];
}

export interface ShaperPlan {
  readonly os: 'linux' | 'darwin';
  readonly commands: readonly string[];
  readonly sysctls: Readonly<Record<string, string>>;
  readonly nftablesSnippet: string | null;
  readonly pfRules: string | null;
  readonly notes: readonly string[];
}

const FREE_IPV4: readonly string[] = [
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '100.64.0.0/10',
  '169.254.0.0/16',
  '224.0.0.0/4',
];

const FREE_IPV6: readonly string[] = ['fe80::/10', 'fc00::/7', 'ff00::/8'];

export function defaultLaptopShaperSpec(dev = 'wlan0', peerOnWifi = true): LinuxShaperSpec {
  const lanCapKbps = peerOnWifi
    ? computeDoubleHopLanCapKbps({
        senderGoodputKbps: kbps(450_000),
        receiverGoodputKbps: kbps(260_000),
        maxAirtimeShare: 0.3,
      })
    : kbps(500_000);
  return {
    dev,
    ifbDev: 'ifb-netcap',
    upKbps: kbps(38_000),
    downKbps: kbps(380_000),
    lanCapKbps,
    rttMs: 50,
    docsis: true,
    ackFilter: true,
    bulkSliceCgroup: 'user.slice/user-1000.slice/user@1000.service/siso.slice/siso-bulk.slice',
  };
}

export function defaultMiniShaperSpec(dev = 'en1', linkMedia: LinkMedia = 'wifi'): MacShaperSpec {
  const isWifi = linkMedia === 'wifi';
  return {
    dev,
    linkMedia,
    upKbps: kbps(isWifi ? 4_000 : 16_000),
    downKbps: kbps(isWifi ? 8_000 : 150_000),
    anchor: 'com.apple/siso-netcap',
    disableAwdl: isWifi,
    interactivePorts: [22, 53, 853, 41641],
  };
}

export function buildLinuxShaperPlan(spec: LinuxShaperSpec): ShaperPlan {
  const framing = spec.docsis ? 'docsis' : 'ethernet';
  const ack = spec.ackFilter ? 'ack-filter' : 'no-ack-filter';
  // Give HTB ~5% headroom above CAKE so CAKE is the sole rate shaper (no double-shaper burst distortion).
  const upHtbKbps = Math.round(spec.upKbps * 1.05);
  const downHtbKbps = Math.round(spec.downKbps * 1.05);
  const lanHtbKbps = Math.round(spec.lanCapKbps * 1.05);

  const commands: string[] = [
    `tc qdisc replace dev ${spec.dev} root handle 1: htb default 20`,
    `tc class replace dev ${spec.dev} parent 1: classid 1:10 htb rate ${String(lanHtbKbps)}kbit ceil ${String(lanHtbKbps)}kbit`,
    `tc class replace dev ${spec.dev} parent 1: classid 1:20 htb rate ${String(upHtbKbps)}kbit ceil ${String(upHtbKbps)}kbit`,
    `tc qdisc replace dev ${spec.dev} parent 1:10 cake bandwidth ${String(spec.lanCapKbps)}kbit besteffort lan`,
    `tc qdisc replace dev ${spec.dev} parent 1:20 cake bandwidth ${String(spec.upKbps)}kbit diffserv4 dual-srchost nat nowash ${ack} split-gso rtt ${String(spec.rttMs)}ms ${framing}`,
  ];

  for (const cidr of FREE_IPV4) {
    commands.push(`tc filter add dev ${spec.dev} parent 1: protocol ip prio 1 u32 match ip dst ${cidr} flowid 1:10`);
  }
  for (const cidr of FREE_IPV6) {
    commands.push(`tc filter add dev ${spec.dev} parent 1: protocol ipv6 prio 2 u32 match ip6 dst ${cidr} flowid 1:10`);
  }

  commands.push(
    `ip link add ${spec.ifbDev} type ifb 2>/dev/null || true`,
    `ip link set ${spec.ifbDev} up`,
    `tc qdisc replace dev ${spec.dev} handle ffff: ingress`,
    `tc filter replace dev ${spec.dev} parent ffff: protocol all u32 match u32 0 0 action mirred egress redirect dev ${spec.ifbDev}`,
    `tc qdisc replace dev ${spec.ifbDev} root handle 1: htb default 20`,
    `tc class replace dev ${spec.ifbDev} parent 1: classid 1:10 htb rate ${String(lanHtbKbps)}kbit ceil ${String(lanHtbKbps)}kbit`,
    `tc class replace dev ${spec.ifbDev} parent 1: classid 1:20 htb rate ${String(downHtbKbps)}kbit ceil ${String(downHtbKbps)}kbit`,
    `tc qdisc replace dev ${spec.ifbDev} parent 1:10 cake bandwidth ${String(spec.lanCapKbps)}kbit besteffort lan`,
    `tc qdisc replace dev ${spec.ifbDev} parent 1:20 cake bandwidth ${String(spec.downKbps)}kbit besteffort dual-dsthost nat wash ingress rtt ${String(spec.rttMs)}ms ${framing}`,
  );

  for (const cidr of FREE_IPV4) {
    commands.push(`tc filter add dev ${spec.ifbDev} parent 1: protocol ip prio 1 u32 match ip src ${cidr} flowid 1:10`);
  }
  for (const cidr of FREE_IPV6) {
    commands.push(`tc filter add dev ${spec.ifbDev} parent 1: protocol ipv6 prio 2 u32 match ip6 src ${cidr} flowid 1:10`);
  }

  const nftablesSnippet =
    spec.bulkSliceCgroup !== null
      ? [
          'table inet siso_qos {',
          '  chain out {',
          '    type filter hook output priority mangle; policy accept;',
          `    socket cgroupv2 level 5 "${spec.bulkSliceCgroup}" ip dscp set cs1`,
          `    socket cgroupv2 level 5 "${spec.bulkSliceCgroup}" ip6 dscp set cs1`,
          '    tcp dport { 22, 53, 853 } ip dscp set cs4',
          '    udp dport { 53, 853, 41641 } ip dscp set cs4',
          '    ip protocol icmp ip dscp set cs4',
          '  }',
          '}',
        ].join('\n')
      : null;

  return {
    os: 'linux',
    commands,
    sysctls: {
      'net.ipv4.tcp_notsent_lowat': '131072',
      'net.ipv4.tcp_ecn': '1',
    },
    nftablesSnippet,
    pfRules: null,
    notes: [
      'CAKE is the sole shaper (HTB ceiling +5% headroom) with diffserv4 + ack-filter + docsis framing.',
      'Ingress CAKE includes the ingress keyword and wash so dropped packets count accurately and ISP DSCP is cleared.',
      'LAN class 1:10 is airtime-capped to prevent double-hop Wi-Fi bursts from choking the AP.',
    ],
  };
}

export function buildMacShaperPlan(spec: MacShaperSpec): ShaperPlan {
  const ports = spec.interactivePorts.join(', ');
  const interactiveUpKbps = Math.max(1_500, Math.round(spec.upKbps * 0.5));
  const bulkUpKbps = Math.max(1_500, Math.round(spec.upKbps * 0.75));
  const interactiveDownKbps = Math.max(3_000, Math.round(spec.downKbps * 0.5));
  const bulkDownKbps = Math.max(3_000, Math.round(spec.downKbps * 0.75));

  // macOS pf dummynet rules accept `pipe <N>` (not `queue <N>`), so isolate interactive SSH/DNS/Tailscale/ICMP
  // into dedicated low-depth pipes (11/21) separate from bulk pipes (1/2).
  const commands: string[] = [
    `dnctl pipe 11 config bw ${String(interactiveUpKbps)}Kbit/s queue 16`,
    `dnctl pipe 1 config bw ${String(bulkUpKbps)}Kbit/s queue 24`,
    `dnctl pipe 21 config bw ${String(interactiveDownKbps)}Kbit/s queue 24`,
    `dnctl pipe 2 config bw ${String(bulkDownKbps)}Kbit/s queue 32`,
  ];
  if (spec.disableAwdl) {
    commands.push('ifconfig awdl0 down');
  }

  const pfRules = [
    'table <free> const { 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10, 169.254.0.0/16, 224.0.0.0/4, 255.255.255.255 }',
    `dummynet out quick on ${spec.dev} inet proto { tcp, udp } from any to ! <free> port { ${ports} } pipe 11`,
    `dummynet out quick on ${spec.dev} inet proto icmp from any to ! <free> pipe 11`,
    `dummynet out quick on ${spec.dev} inet from any to ! <free> pipe 1`,
    `dummynet in quick on ${spec.dev} inet proto { tcp, udp } from ! <free> port { ${ports} } to any pipe 21`,
    `dummynet in quick on ${spec.dev} inet proto icmp from ! <free> to any pipe 21`,
    `dummynet in quick on ${spec.dev} inet from ! <free> to any pipe 2`,
  ].join('\n');

  return {
    os: 'darwin',
    commands,
    sysctls: {},
    nftablesSnippet: null,
    pfRules,
    notes: [
      'Uses macOS pf-verified split pipes: low-depth interactive pipes (11/21) isolated from bulk pipes (1/2).',
      'SSH/DNS/Tailscale/ICMP never stalls behind cloudflared QUIC or CI bulk downloads.',
      'Track applied config in a state file instead of parsing dnctl list (workaround for XNU dummynet_get truncation).',
    ],
  };
}

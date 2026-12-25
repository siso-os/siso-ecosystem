// Showcase deck styling: every component rule, scoped to .cyto-deck.
import type { Brand, Palette } from '../src/brand.ts'

const vars = (p: Palette, scheme: 'light' | 'dark') =>
  `color-scheme:${scheme};--bg:${p.bg};--surface:${p.surface};--fg:${p.fg};--muted:${p.muted};--accent:${p.accent};--line:${p.line};`

/** All component CSS, scoped to .cyto-deck so a fragment can sit inside any host page. */
export function deckCss(b: Brand): string {
  const L = vars(b.colors.light, 'light'), D = vars(b.colors.dark, 'dark')
  return `.cyto-deck{${L}--r:${b.radius}px;--display:${b.fonts.display};--body:${b.fonts.body};
--s1:4px;--s2:8px;--s3:12px;--s4:16px;--s5:24px;--s6:32px;--s7:48px;--s8:64px;--s9:96px;
--t-1:0.8125rem;--t0:1rem;--t1:1.333rem;--t2:1.777rem;--t3:2.369rem;--t4:clamp(2.369rem,1.6rem + 3.2vw,4.209rem);
background:var(--bg);color:var(--fg);font:400 var(--t0)/1.6 var(--body);font-variant-numeric:lining-nums tabular-nums;
padding:clamp(var(--s5),5vw,var(--s9)) clamp(var(--s4),5vw,var(--s8));-webkit-font-smoothing:antialiased}
.cyto-deck:has(#cyto-t-dark:checked){${D}}
@media (prefers-color-scheme:dark){.cyto-deck:has(#cyto-t-auto:checked){${D}}}
.cyto-deck *{box-sizing:border-box}
.cyto-deck .wrap{max-width:72rem;margin:0 auto;display:grid;gap:var(--s8)}
.cyto-deck .wrap>*,.cyto-deck .live>*,.cyto-deck .charts>*,.cyto-deck .card-grid>*{min-width:0}
.cyto-deck h1,.cyto-deck h2,.cyto-deck h3,.cyto-deck h4{font-family:var(--display);font-weight:600;margin:0;text-wrap:balance}
.cyto-deck p{margin:0;max-width:65ch}
.cyto-deck .masthead{display:grid;gap:var(--s4)}
.cyto-deck .eyebrow{font-size:var(--t-1);letter-spacing:.12em;text-transform:uppercase;color:var(--muted);display:flex;gap:var(--s4);flex-wrap:wrap;\
align-items:center}
.cyto-deck .eyebrow b{color:var(--accent);font-weight:600}
.cyto-deck h1{font-size:var(--t4);line-height:1.05;letter-spacing:-.015em;max-width:18ch}
.cyto-deck .dek{font-size:var(--t1);line-height:1.45;color:var(--muted)}
.cyto-deck .for{font-size:var(--t-1);color:var(--muted)}
.cyto-deck .theme{border:0;margin:0 0 0 auto;padding:0;display:inline-flex;gap:0;font-size:var(--t-1)}
.cyto-deck .theme input{position:absolute;opacity:0;pointer-events:none}
.cyto-deck .theme label{padding:var(--s1) var(--s3);border:1px solid var(--line);cursor:pointer;color:var(--muted);letter-spacing:.04em;text-transform:none}
.cyto-deck .theme label+input+label{border-left:0}
.cyto-deck .theme label:first-of-type{border-radius:var(--r) 0 0 var(--r)}
.cyto-deck .theme label:last-of-type{border-radius:0 var(--r) var(--r) 0}
.cyto-deck .theme input:checked+label{background:var(--fg);color:var(--bg)}
.cyto-deck .theme input:focus-visible+label{outline:2px solid var(--accent);outline-offset:2px}
.cyto-deck .kpis{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));margin:0;border-top:1px solid var(--line);border-bottom:1px solid var(--line)}
.cyto-deck .kpi{padding:var(--s5) var(--s4) var(--s5) 0;display:grid;gap:var(--s2);align-content:start}
.cyto-deck .kpi+.kpi{padding-left:var(--s4);border-left:1px solid var(--line)}
.cyto-deck .kpi dt{font-size:var(--t-1);color:var(--muted);letter-spacing:.02em}
.cyto-deck .kpi dd{margin:0;display:flex;flex-wrap:wrap;align-items:baseline;gap:var(--s1) var(--s2)}
.cyto-deck .kpi-v{font:600 var(--t3)/1 var(--display)}
.cyto-deck .kpi-u{color:var(--muted);font-size:var(--t-1)}
.cyto-deck .kpi small{flex-basis:100%;color:var(--muted);font-size:var(--t-1)}
.cyto-deck .points{display:grid;gap:var(--s6)}
.cyto-deck .section-h{font-size:var(--t2);display:flex;align-items:baseline;gap:var(--s4)}
.cyto-deck .section-h small{font:400 var(--t-1)/1 var(--body);color:var(--muted)}
.cyto-deck .card{container-type:inline-size;background:var(--surface);border:1px solid \
var(--line);border-radius:var(--r);padding:clamp(var(--s5),4vw,var(--s7));animation:cyto-in .6s cubic-bezier(.22,1,.36,1) both}
.cyto-deck .card:nth-child(2){animation-delay:.06s}.cyto-deck .card:nth-child(3){animation-delay:.12s}.cyto-deck .card:nth-child(n+4){animation-delay:.18s}
.cyto-deck .card-grid{display:grid;gap:var(--s5);grid-template-columns:minmax(0,1fr)}
.cyto-deck .card-head{display:flex;align-items:center;gap:var(--s4)}
.cyto-deck .card-n{font:600 var(--t2)/1 var(--display);color:var(--accent)}
.cyto-deck .badge{font-size:var(--t-1);letter-spacing:.08em;text-transform:uppercase;color:var(--muted);border:1px solid \
var(--line);border-radius:999px;padding:2px var(--s3)}
.cyto-deck .card-title{font-size:var(--t2);line-height:1.15;max-width:24ch}
.cyto-deck .stat{display:flex;flex-wrap:wrap;align-items:baseline;gap:var(--s2) var(--s3);font-family:var(--display);max-width:none}
.cyto-deck .stat-before{font-size:var(--t3);color:var(--muted);text-decoration:line-through;text-decoration-thickness:1px}
.cyto-deck .arrow{font-size:var(--t2);color:var(--muted)}
.cyto-deck .stat-after{font-size:clamp(var(--t3),2rem + 3vw,4.5rem);line-height:1;color:var(--fg);font-weight:600}
.cyto-deck .stat-unit{font:400 var(--t0)/1 var(--body);color:var(--muted)}
.cyto-deck .ba,.cyto-deck .chart{margin:0;display:grid;gap:var(--s2)}
.cyto-deck .ba-row,.cyto-deck .rb-row{display:grid;grid-template-columns:7.5rem minmax(0,1fr) 5rem;align-items:center;gap:var(--s3)}
.cyto-deck .ba-name,.cyto-deck .rb-label{font-size:var(--t-1);color:var(--muted)}
.cyto-deck .num{font-size:var(--t-1);text-align:right;font-weight:600}
.cyto-deck svg.bar{width:100%;height:12px;display:block}
.cyto-deck svg .track{fill:color-mix(in srgb,var(--line) 70%,transparent)}
.cyto-deck .before svg .fill{fill:var(--muted)}
.cyto-deck .after svg .fill,.cyto-deck .rb-row.top svg .fill{fill:var(--accent)}
.cyto-deck .rb-row svg .fill{fill:var(--muted)}
.cyto-deck .ba figcaption{font-size:var(--t-1);color:var(--muted);max-width:65ch}
.cyto-deck .ba figcaption strong{color:var(--fg);font-weight:600}
.cyto-deck .why{display:grid;grid-template-columns:minmax(0,1fr);gap:var(--s3)}
.cyto-deck .why section{border-radius:var(--r);padding:var(--s4) var(--s5);display:grid;gap:var(--s2)}
.cyto-deck .why-partner{background:color-mix(in oklch,var(--accent) 7%,var(--surface));border:1px solid color-mix(in oklch,var(--accent) 22%,var(--line))}
.cyto-deck .why-agents{background:color-mix(in srgb,var(--fg) 4%,var(--surface));border:1px solid var(--line)}
.cyto-deck .why h4{font:600 var(--t-1)/1.3 var(--body);letter-spacing:.08em;text-transform:uppercase;color:var(--muted)}
.cyto-deck .src,.cyto-deck .note{font-size:var(--t-1);color:var(--muted)}
.cyto-deck .note{font-style:italic}
@container (min-width:44rem){
.cyto-deck .card-grid{grid-template-columns:minmax(0,5fr) minmax(0,6fr);column-gap:var(--s7);align-items:start}
.cyto-deck .card-head,.cyto-deck .card-title,.cyto-deck .stat,.cyto-deck .card-grid>.ba{grid-column:1}
.cyto-deck .why{grid-column:2;grid-row:1 / span 4}
.cyto-deck .card-grid>.src{grid-column:1 / -1}}
.cyto-deck .charts{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,22rem),1fr));gap:var(--s7)}
.cyto-deck .chart figcaption{display:flex;align-items:baseline;justify-content:space-between;gap:var(--s3);border-bottom:1px solid \
var(--line);padding-bottom:var(--s2)}
.cyto-deck .chart h3{font-size:var(--t1)}
.cyto-deck .unit{font-size:var(--t-1);color:var(--muted);white-space:nowrap}
.cyto-deck .ranked ol{list-style:none;margin:var(--s2) 0 0;padding:0;display:grid;gap:var(--s3)}
.cyto-deck svg.spark{width:100%;height:auto;display:block;margin-top:var(--s3)}
.cyto-deck .spark .line{fill:none;stroke:var(--accent);stroke-width:2;stroke-linejoin:round;stroke-linecap:round}.cyto-deck .spark \
.axis{stroke:var(--line);stroke-width:1}
.cyto-deck .spark .peak{fill:var(--surface);stroke:var(--accent);stroke-width:2}.cyto-deck .spark .last{fill:var(--accent)}
.cyto-deck .spark-ends{display:flex;justify-content:space-between;font-size:var(--t-1);color:var(--muted)}
.cyto-deck .spark-stats{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:var(--s3);margin:var(--s2) 0 0}
.cyto-deck .spark-stats dt{font-size:var(--t-1);color:var(--muted)}.cyto-deck .spark-stats dd{margin:0;font:600 var(--t1)/1.2 var(--display)}.cyto-deck \
.spark-stats small{font:400 var(--t-1)/1 var(--body);color:var(--muted)}
.cyto-deck .live{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,20rem),1fr));gap:var(--s7);align-items:start}
.cyto-deck .phone{margin:0;display:grid;gap:var(--s3);justify-items:start}
.cyto-deck .phone-scroll{max-width:100%;overflow:auto}
.cyto-deck .phone-shell{width:calc(390px + 2 * var(--s3));padding:var(--s3);border:1px solid var(--line);border-radius:calc(var(--r) + \
28px);background:var(--surface)}
.cyto-deck .phone iframe{display:block;width:390px;height:844px;border:1px solid var(--line);border-radius:28px;background:var(--bg)}.cyto-deck .phone \
figcaption{font-size:var(--t-1);color:var(--muted)}
.cyto-deck .checked{display:grid;gap:var(--s3)}
.cyto-deck .checked ul{margin:0;padding-left:1.1em;display:grid;gap:var(--s2);color:var(--muted);max-width:65ch}
.cyto-deck footer{border-top:1px solid var(--line);padding-top:var(--s5);display:grid;gap:var(--s2);font-size:var(--t-1);color:var(--muted)}
.cyto-deck footer ol{margin:0;padding-left:1.4em;display:grid;gap:var(--s1)}
.cyto-deck.compact{padding:var(--s4)}.cyto-deck.compact .wrap{gap:var(--s5)}.cyto-deck.compact h1{font-size:var(--t3)}
@media (max-width:40rem){.cyto-deck .kpis{grid-template-columns:repeat(2,minmax(0,1fr))}.cyto-deck .kpi:nth-child(3){padding-left:0;border-left:0}.cyto-deck \
.kpi:nth-child(n+3){border-top:1px solid var(--line)}
.cyto-deck .ba-row,.cyto-deck .rb-row{grid-template-columns:5.5rem minmax(0,1fr) 4rem}}
@keyframes cyto-in{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}
@media (prefers-reduced-motion:reduce){.cyto-deck .card{animation:none}}`
}

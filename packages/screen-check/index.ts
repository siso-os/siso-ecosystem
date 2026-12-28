// The door: the screen rules and the screenshot approval guard. The commands are `siso screen-rules` and `siso screen-bless`.
export { HIDE_WORDS, isScreenProbe, judgeScreen, newScreenFindings, SCREEN_PROBE, withBackgrounds } from './screen-rules.ts';
export type { ScreenFinding, ScreenProbe, ScreenRule } from './screen-rules.ts';
export { approve, checkApprovals, readApprovals } from './screen-bless.ts';
export type { Approval, Shot } from './screen-bless.ts';

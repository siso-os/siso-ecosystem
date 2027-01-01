// The door of scar-promote: a scar one repo paid for becomes a guard every repo has.
export { PRIMITIVES, UNIVERSAL_CLASSES } from './classes.ts';
export type { Primitive, RuleSpec, UniversalClass } from './classes.ts';
export { guardOf, isProvenProductionScar, scanScarsForPromotion } from './scan.ts';
export type { Bedrock, ScarRating, ScarRow, ScarVerdict } from './scan.ts';
export { checkOssFence, cleanRoomScrub, readDenyList } from './fence.ts';
export type { CleanRoomOptions, CleanRoomResult, FenceFinding, FenceRule, FenceText } from './fence.ts';
export { copiedField, evaluateLessonCorpus, graduateLesson, lessonFromScar } from './lessons.ts';
export type { CorpusEvaluation, CorpusHit, LessonFile } from './lessons.ts';
export { scaffoldAstGrepRule } from './scaffold.ts';
export type { Scaffold, ScaffoldInput } from './scaffold.ts';
export { runScarPromote } from './cli.ts';
export type { PromoteIo } from './cli.ts';

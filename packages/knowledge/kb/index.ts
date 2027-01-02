// The knowledge base's door: the names bin/siso-kb.ts and the tests import. Reach nothing else past it.
export { answerLines, askSure, formatAnswer, loadShelf } from './ask.ts';
export type { AnswerLine, AskResult, Shelf } from './ask.ts';
export { loadCold, loadExternalCorpus, searchResearch } from './cold.ts';
export { loadHot, RADAR } from './hot.ts';
export { formatNext, loadAsked, loadMap, nextUp } from './map.ts';
export type { Asked } from './map.ts';
export { formatOpen, loadOpen, openNear } from './open.ts';
export { propose, resolveEvidence } from './propose.ts';
export type { Proposal, ProposeResult } from './propose.ts';
export { formatQuery, query, terms } from './query.ts';
export type { QueryResult } from './query.ts';
export { head, norm, SECTIONS } from './record.ts';
export type { KbRecord, Section } from './record.ts';
export { formatStatus, status } from './status.ts';
export type { StatusResult } from './status.ts';
export { wantedHere } from './wanted.ts';

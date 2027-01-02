// What the two text rules beside this file give back. Text is held as one character per byte (latin1), so a log that is not UTF-8 keeps its bytes.
/** 0: fine. 1: something was found. 2: the input could not be read, which is never a pass; nothing is printed then. */
export interface Answer { readonly exit: number; readonly out: string }
export const UNREAD: Answer = { exit: 2, out: '' };

// The door of app-checks: ten mistakes any business app can have, each as a check an app plugs its own parts into.
// Each was paid for once. A check answers `held`, `broken` or `cannot-judge`.
export { anotherAccountIsRefused, signedOutStaysOut, strangersCannotLockTheOwnerOut } from './access.ts';
export type { Account, AccountApp, Device, SessionApp, SignInApp } from './access.ts';
export { emptyBackupIsRefused, photoWithItsPlace, PLACE_MARKS, publishedPhotoHasNoPlace } from './data.ts';
export type { BackupApp, PhotoApp } from './data.ts';
export { deadServiceDoesNotHoldTheCaller, frontKeepsItsOwnSecrets } from './front.ts';
export type { FrontApp, FrontWithSecrets } from './front.ts';
export type { Verdict } from './verdict.ts';
export { longWorkIsNotStartedTwice, oneKeyOneWrite, unknownOutcomeIsNotResent } from './writes.ts';
export type { JobApp, OnceApp, Outgoing, SendApp, Sender } from './writes.ts';

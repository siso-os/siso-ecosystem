// The front door of send-wall: the owner's standing consent, and the record of what left and whether it arrived.
export { default as sendWall, grantSendConsent, lateReceipts, revokeSendConsent } from './app.ts';
export type { SendConsent } from './app.ts';

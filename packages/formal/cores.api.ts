// The door to the rules proved in Rattle that no other slice owns. Nothing else of this slice is loaded with them.
export { keptPassHolds } from './cache-invalidation-core/kept-pass.ts'
export type { KeptPass, RestsOn } from './cache-invalidation-core/kept-pass.ts'
export { scarRatchet } from './scar-ratchet-core/ratchet.ts'
export type { ScarChange, ScarVerdict } from './scar-ratchet-core/ratchet.ts'
export { mayGrant } from './secret-egress-core/egress.ts'
export type { Artifact, PublicGrant } from './secret-egress-core/egress.ts'

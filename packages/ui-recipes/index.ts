// Public surface of the compiled UI/Auth/Reactive-sync recipes and 15-Organ UI Bank contract.
export { emitUiRecipe } from "./emit-ui.ts";
export type { UiRecipe } from "./emit-ui.ts";
export { CANONICAL_UI_ORGANS, evaluateOrganPromotion } from "./organ-bank.ts";
export type { OrganPromotionCandidate, OrganPromotionVerdict, UiOrganId } from "./organ-bank.ts";
export {
  PRO_TIER, blockedImport, blockedPackageRoots, checkLibraryLicence, classifyComponent, generateThirdPartyNotices, isAllowedComponent,
  loadLicenceFence, loadPlanetLibraries, loadUiCatalogue, loadUiTaxonomy, parseLicenceFence, parsePlanetLibraries, parseUiCatalogue, parseUiTaxonomy,
  pickForCategory,
} from "./catalogue.ts";
export type {
  ComponentRejection, ComponentVerdict, CuratedComponent, CuratedPick, HubLibrary, LibraryLicenceStatus, LibraryLicenceVerdict, LicenceFence,
  PlanetLibraries, PlanetLibrary, UiCatalogue, UiTaxonomy, UiTaxonomySlot,
} from "./catalogue.ts";
export { AA_TEXT, DnaError, OPS_DNA, contrastRatio, emitDnaCss, validateDna } from "./dna.ts";
export type { ColorRole, Dna, DnaFinding, DnaVerdict, Easing, FontId, Mode, ModeTokens, Oklch, Surface } from "./dna.ts";

import { createCommandLedger } from "./command-ledger.ts";
export { createCommandLedger, canonicalCommandFingerprint } from "./command-ledger.ts";
export type { CommandAttempt, CommandInput, CommandLedger, CommandLedgerOptions, CommandState, IntentIdempotencyKey } from "./command-ledger.ts";
export { httpStatusOf, isAccessRefusal, isReadRefusal, settleAllPreservingRefusal } from "./refusal-guard.ts";

/** Shared across component mounts in this page. Use a separate ledger per request on the server. */
export const commandLedger = createCommandLedger();

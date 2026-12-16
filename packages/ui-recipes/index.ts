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

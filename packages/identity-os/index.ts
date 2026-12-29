// The front door of identity-os: sign-in, offboarding and key rotation, checked without a model or a network call.
export {
  NEW_OTP,
  OTP_POLICY,
  checkClient,
  checkOtpPolicy,
  checkRelyingParty,
  pkceChallenge,
  probeAssertion,
  probeAuthorization,
  probeOtp,
  probeTokenExchange,
  totp,
  tryOtp,
  verifyAssertion,
  verifyAuthorizationRequest,
  verifyAuthorizationResponse,
  verifyTokenRequest,
} from './auth-modern-checks.ts';
export type {
  Assertion,
  CodeGrant,
  IssuedChallenge,
  OAuthClient,
  OtpAnswer,
  OtpPolicy,
  OtpState,
  Params,
  Passkey,
  RelyingParty,
  Signer,
} from './auth-modern-checks.ts';
export { NOBODY_LEFT, probeOffboarding, stepOffboard, verifyOffboarding } from './offboard-contract.ts';
export type { OffboardContract, OffboardEvent, OffboardState, OffboardTarget } from './offboard-contract.ts';
export { checkEnvelopes, checkKeyRing, checkRotation, probeKeyRotation, scanKeyFallbacks } from './key-rotation.ts';
export type { Envelope, KeyRecord, KeyRing, KeyStatus, KeyTarget, LoadedKey, Sealed } from './key-rotation.ts';
export {
  HTTP_METHODS,
  PRINCIPAL_ROLES,
  checkPrincipalRouteMatrix,
  checkSignaturePolicy,
  extractRoutesFromOpenApi,
  verifySignatureTimestamp,
} from './principal-route-matrix.ts';
export type {
  HttpMethod,
  PrincipalMatrixInput,
  PrincipalRole,
  RouteExpectation,
  RouteSpec,
  SignatureBoundaryPolicy,
  SignatureSample,
  SignatureTimestampFormat,
} from './principal-route-matrix.ts';
export type { Finding } from './finding.ts';

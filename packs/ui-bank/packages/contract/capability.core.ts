// Permissions are Bedrock EDG v2 capabilities ("entity:action"), derived from tiers + rules, never role names.

export const ACTIONS = ["list", "get", "create", "update", "delete"] as const;
export type Action = (typeof ACTIONS)[number];

declare const capBrand: unique symbol;
export type Capability = string & { readonly [capBrand]: "Capability" };

const CAPABILITY = /^[a-z][a-z0-9_]{0,31}:(list|get|create|update|delete)$/;

export const isCapability = (v: unknown): v is Capability => typeof v === "string" && CAPABILITY.test(v);

export function parseCapability(v: unknown): Capability {
  if (!isCapability(v)) throw new TypeError(`not a capability ("entity:action", no role names): ${String(v)}`);
  return v;
}

export const isWriteCapability = (c: Capability): boolean => /:(create|update|delete)$/.test(c);

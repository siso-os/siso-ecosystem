// The kernel door: the four canonical primitives (Pin, Receipt, Event, Fact), their branded scalars and strict parsers.
export {
  EVENT_SCHEMA, FACT_SCHEMA, KERNEL_LIMITS, PIN_SCHEMA, RECEIPT_SCHEMA, VERDICTS, factHolds, fromWideEvent, instantMs, kernelDigest,
  parseFact, parseFields, parseIsoInstant, parseKernelEvent, parseKernelId, parseKernelJson, parseKernelReceipt, parsePin, parseSha256Hex,
  receiptSigningPayload,
} from './kernel.ts';
export type { Fact, IsoInstant, KernelEvent, KernelId, KernelReceipt, KernelRecord, Pin, Sha256Hex, Verdict } from './kernel.ts';

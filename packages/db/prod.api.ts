// The production database kit: a client, an outbox and off-machine recovery. The front door (index.ts) is for test and review tools.
export { inTransaction, PgClientError, PgConnection, PgPool, PgServerError, scramSha256 } from './pg-client.ts';
export type {
  PgClientConfig, PgClientErrorCode, PgParam, PgPoolOptions, PgPoolStats, PgQueryable, PgQueryResult, PgRow, PgTls, PgTxClient, PgTxStatus, ScramExchange,
} from './pg-client.ts';
export { ackOutbox, claimOutboxBatch, enqueueOutbox, nackOutbox, outboxTableSql, withTenantTx } from './outbox.ts';
export type { ClaimedBatch, ClaimOptions, NackOptions, NewOutboxEvent, OutboxClaim, OutboxEvent, OutboxTable } from './outbox.ts';
export {
  BACKUP_MANIFEST_SCHEMA, checkRowLossGate, createPitrArchive, isWalName, manifestName, openBackup, parseBackupManifest, PitrError, sealBackup, storeBackup,
  verifyBackupManifest,
} from './wal-pitr.ts';
export type {
  BackupFault, BackupFile, BackupFinding, BackupInput, BackupManifest, BackupVerification, PitrArchive, PitrArchiveOptions, PitrErrorCode, PitrKeys, RowLoss,
  RowLossOptions, RowLossVerdict, VerifyBackupOptions,
} from './wal-pitr.ts';

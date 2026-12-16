// archive: the release artifact format, a deterministic .tar.gz writer and a fail-closed reader (ustar.ts). Its own slice
// because a tar codec is not a deploy decision; packages/deploy packs and unpacks releases through this door.
export { collectDir, packTarGz, readTarGz, TAR_LIMITS, unsafePath, writeEntries } from './ustar.ts'
export type { TarEntry, TarFile, TarLimits } from './ustar.ts'

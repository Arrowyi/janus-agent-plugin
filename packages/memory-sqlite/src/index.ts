export { openMemoryStore } from "./store.ts"
export type { OpenStoreOptions, OpenedMemoryStore } from "./store.ts"
export { resolveStoragePaths } from "./paths.ts"
export type { StoragePaths } from "./paths.ts"
export { runMigrations } from "./migrations.ts"
export type { Migration, MigrationOptions } from "./migrations.ts"
export {
  DEFAULT_MEMORY_NAMESPACE,
  LEGACY_NAMESPACE_PREFIX,
  ConsolidationError,
  consolidateLegacyNamespaces,
  consolidateLegacyOnOpen,
  ensureNamespaceOrigin,
  hasLegacyOcNamespaces,
  mainDatabasePath,
} from "./namespace-consolidation.ts"
export type {
  ConsolidationCounters,
  ConsolidationCounts,
  ConsolidationMode,
  ConsolidationOptions,
  ConsolidationOutcome,
} from "./namespace-consolidation.ts"
export { createOpenAICompatibleEmbeddingProvider } from "./embedding.ts"
export type { EmbeddingProvider, EmbeddingProviderConfig } from "./embedding.ts"
export { loadSqliteDriver } from "./driver.ts"
export type { SqliteDatabase, SqliteStatement, SqliteDatabaseConstructor } from "./driver.ts"

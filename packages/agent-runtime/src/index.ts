/**
 * Public surface of the host-neutral agent-runtime package.
 *
 * Everything exported here must stay free of host coupling; the package
 * isolation test (`src/isolation.test.ts`) enforces the fitness function.
 */
export { DEFAULT_MEMORY_NAMESPACE, resolveMemoryNamespace } from "./namespace.ts"
export { resolveAsset, resolveAssetFromUrl, resolveAssetPath } from "./asset-paths.ts"
export { stripJsonc } from "./jsonc.ts"
export * from "./plugin-config.ts"
export * from "./config-catalog.ts"
export * from "./config-editor.ts"
export { CONFIG_ACTIONS, runConfigAction, type ConfigAction } from "./config-service.ts"
export * from "./role-specs.ts"
export * from "./capability-evaluator.ts"
export * from "./model-identity.ts"
export * from "./prompt-assembly.ts"
export * from "./dispatch-contract.ts"
export * from "./dispatch-errors.ts"
export * from "./dispatch-classifier.ts"
export * from "./dispatch-observer.ts"
export * from "./dispatch-helpers.ts"
export * from "./dispatch-journal.ts"
export * from "./dispatch-journal-ops.ts"
export * from "./dispatch-journal-binding.ts"
export * from "./dispatch-mutex.ts"
export * from "./dispatch-review-report.ts"
export * from "./review-advisory.ts"
export * from "./pending-ask-registry.ts"
export * from "./dispatch-cancel.ts"
export * from "./dispatch-attempt.ts"
export * from "./dispatch-lifecycle.ts"
export * from "./dispatch-guard.ts"
export * from "./dispatch-handlers.ts"
// `dispatch-protocol.ts` re-exports `DISPATCH_PROTOCOLS`/`DispatchProtocol`
// from `dispatch-contract.ts`, so a star export here would be ambiguous; name
// its own public surface explicitly instead.
export {
  PROTOCOL_ROLES,
  LEGAL_PROTOCOL_TUPLES,
  BAKED_PROTOCOL_ROLES,
  ProtocolCardError,
  parseCodePlanReviewSections,
  loadProtocolCard,
  loadBakedProtocolCardsForRole,
  validateProtocolAssets,
  prependProtocolCard,
  composeDispatchTurnPrompt,
  type LoadProtocolCardOptions,
  type ComposeDispatchTurnPromptInput,
} from "./dispatch-protocol.ts"
export * from "./milestone/redlines.ts"
export * from "./milestone/plan-state.ts"
export {
  runSnapshot,
  runVerifyClean,
  runReconcile,
  runBuildPatch,
  runCheckSyncGate,
  runRedlineList,
  runCleanup,
  type VcsMode,
  type SnapshotInput,
  type SnapshotResult,
  type VerifyCleanInput,
  type VerifyCleanResult,
  type ReconcileInput,
  type ReconcileResult,
  type BuildPatchInput,
  type BuildPatchResult,
  type CheckSyncGateInput,
  type CheckSyncGateResult,
  type NonGitSyncGateChecks,
  type CleanupInput,
  type CleanupResult,
} from "./milestone/engine.ts"

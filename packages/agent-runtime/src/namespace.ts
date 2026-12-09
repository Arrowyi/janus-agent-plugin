/**
 * The single global user-memory namespace shared by every client and project.
 *
 * Personal consultation memory is user-scoped, not project-scoped: the same
 * preferences and experiences must be recalled from every repository and every
 * host. `JANUS_NAMESPACE` exists for isolated runs and tests; production always
 * injects an explicit value (`"default"`).
 */
export const DEFAULT_MEMORY_NAMESPACE = "default"

/**
 * Resolve the memory namespace from the environment: a non-empty
 * `JANUS_NAMESPACE` wins, otherwise the global `"default"` namespace.
 */
export function resolveMemoryNamespace(env: NodeJS.ProcessEnv): string {
  const namespace = env.JANUS_NAMESPACE
  if (namespace !== undefined && namespace.length > 0) return namespace
  return DEFAULT_MEMORY_NAMESPACE
}

/**
 * The Grok Build (Cursor desktop) client's plugin config.
 *
 * The schema is STRICT: every key must have a meaning on Grok Build. Keys that
 * only drive OpenCode plugin wiring (the `*_agent` display names,
 * `mode_models`/`tier_models` model routing, `writer_delegate_*`, and
 * `install_commands`) are inert here and are rejected, so a config copied
 * wholesale from OpenCode fails loudly instead of silently doing nothing.
 *
 * Model fields accept ONLY bare native Grok Build ids (`glm-5.3`,
 * `gemini-4-argon`, ...). A provider-slashed OpenCode-style id
 * (`opencode-go/glm-5.3`) fails closed — including when it arrives through
 * `$JANUS_CONFIG`, which bypasses the per-client file but never the schema.
 *
 * The loader reuses the host-neutral config-loader seam
 * (`loadPluginConfig(env, { clientId, schema })`), so the Grok client reads its
 * own `grok-build.jsonc` with this schema.
 */
import { z } from "zod"
import {
  JanusPluginConfigSchema,
  loadPluginConfig,
  type CapabilityEvalContext,
  type JanusPluginConfig,
} from "@janus-agent/agent-runtime"

/** The client id that owns `$XDG_CONFIG_HOME/janus-agent/grok-build.jsonc`. */
export const GROK_BUILD_CLIENT_ID = "grok-build"

/**
 * A bare native Grok Build model id. Provider-slashed OpenCode-style ids fail
 * closed: Grok Build has no provider-routing prefix, so a `/` can only mean a
 * foreign host's id was pasted in.
 */
const nativeModelField = z
  .string()
  .min(1)
  .refine((value) => !value.includes("/"), {
    message:
      "provider-slashed OpenCode-style model ids are rejected; use a bare native Grok Build model id (see GROK_BUILD_MODEL_CATALOG)",
  })

/**
 * The 19 per-role model fields, one per `AGENT_ROLES` entry (1 role = 1 model).
 * Shared block shapes (writer roots, step budget, caps, watermark, memory) are
 * reused from `JanusPluginConfigSchema` so the two schemas cannot drift.
 */
export const GrokBuildConfigSchema = z
  .object({
    $schema: JanusPluginConfigSchema.shape.$schema,
    janus_model: nativeModelField.optional(),
    simple_model: nativeModelField.optional(),
    consultant_model: nativeModelField.optional(),
    architect_model: nativeModelField.optional(),
    tech_lead_model: nativeModelField.optional(),
    code_engineer_junior_model: nativeModelField.optional(),
    code_engineer_senior_model: nativeModelField.optional(),
    solution_reviewer_model: nativeModelField.optional(),
    author_model: nativeModelField.optional(),
    common_explorer_model: nativeModelField.optional(),
    consultant_analyst_model: nativeModelField.optional(),
    consultant_critic_model: nativeModelField.optional(),
    consultant_auditor_model: nativeModelField.optional(),
    code_reviewer_junior_model: nativeModelField.optional(),
    code_reviewer_senior_model: nativeModelField.optional(),
    author_writer_junior_model: nativeModelField.optional(),
    author_writer_senior_model: nativeModelField.optional(),
    author_reviewer_junior_model: nativeModelField.optional(),
    author_reviewer_senior_model: nativeModelField.optional(),
    model_prompts: JanusPluginConfigSchema.shape.model_prompts,
    model_aliases: JanusPluginConfigSchema.shape.model_aliases,
    writer_docs_roots: JanusPluginConfigSchema.shape.writer_docs_roots,
    simple_workspace_dir: JanusPluginConfigSchema.shape.simple_workspace_dir,
    subagent_steps: JanusPluginConfigSchema.shape.subagent_steps,
    team_caps: JanusPluginConfigSchema.shape.team_caps,
    tier_role_caps: JanusPluginConfigSchema.shape.tier_role_caps,
    context_watermark: JanusPluginConfigSchema.shape.context_watermark,
    cost_guard_provider_usd: JanusPluginConfigSchema.shape.cost_guard_provider_usd,
    memory_enabled: JanusPluginConfigSchema.shape.memory_enabled,
    embedding: JanusPluginConfigSchema.shape.embedding,
  })
  .strict()

export type GrokBuildConfig = z.infer<typeof GrokBuildConfigSchema>

/**
 * Load the Grok Build client's config through the host-neutral loader seam:
 * `$JANUS_CONFIG` > `$XDG_CONFIG_HOME/janus-agent/grok-build.jsonc` >
 * `~/.config/janus-agent/grok-build.jsonc`, validated with
 * `GrokBuildConfigSchema`. A missing file yields the schema defaults; an
 * invalid file (including any inert OpenCode-only key or provider-slashed
 * model inherited through `$JANUS_CONFIG`) throws.
 */
export async function loadGrokBuildConfig(env: NodeJS.ProcessEnv): Promise<GrokBuildConfig> {
  return (await loadPluginConfig(env, {
    clientId: GROK_BUILD_CLIENT_ID,
    schema: GrokBuildConfigSchema,
  })) as GrokBuildConfig
}

/**
 * Build the capability-evaluation context for one Grok Build session.
 *
 * `evaluateRoleCapability` reads only `simple_workspace_dir` and
 * `writer_docs_roots` off the config object, and both are part of the Grok
 * schema; everything else is filled from the OpenCode schema's shipped
 * defaults so the host-neutral evaluator sees a complete record.
 */
export function grokCapabilityContext(
  config: GrokBuildConfig,
  env: NodeJS.ProcessEnv,
  directory: string,
  privilegedPaths?: readonly string[],
  hostReadOnlyExceptions?: readonly string[],
): CapabilityEvalContext {
  const pluginConfig: JanusPluginConfig = JanusPluginConfigSchema.parse({
    writer_docs_roots: config.writer_docs_roots,
    ...(config.simple_workspace_dir !== undefined
      ? { simple_workspace_dir: config.simple_workspace_dir }
      : {}),
  })
  return {
    env,
    pluginConfig,
    directory,
    ...(privilegedPaths !== undefined ? { privilegedPaths } : {}),
    ...(hostReadOnlyExceptions !== undefined && hostReadOnlyExceptions.length > 0 ? { hostReadOnlyExceptions } : {}),
  }
}

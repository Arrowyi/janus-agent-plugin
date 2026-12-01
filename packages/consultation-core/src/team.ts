import { z } from "zod"

import { ResearchBudgetSchema } from "./budget.ts"
import {
  ConfidenceSchema,
  EpistemicStatusSchema,
  SourceGradeSchema,
  TierSchema,
  type SourceGrade,
  type Tier,
} from "./enums.ts"
import { DecomposedClaimSchema } from "./research-contracts.ts"
import { GradedSourceSchema, type GradedSource } from "./research-contracts.ts"
import { gradeSource } from "./source-grading.ts"

export const TeamRoleSchema = z.enum([
  "common_explorer",
  "consultant_analyst",
  "consultant_critic",
  "coder_reviewer",
  "consultant_auditor",
])
export type TeamRole = z.infer<typeof TeamRoleSchema>

export const TeamPhaseSchema = z.enum(["explore", "analyze", "critique", "synthesize"])
export type TeamPhase = z.infer<typeof TeamPhaseSchema>

export const TeamCapsSchema = z.object({
  roundCap: z.number().int().positive(),
  explorerCap: z.number().int().positive(),
  criticSearchCap: z.number().int().positive(),
})
export type TeamCaps = z.infer<typeof TeamCapsSchema>

export const DEFAULT_TEAM_CAPS: TeamCaps = {
  roundCap: 3,
  explorerCap: 5,
  criticSearchCap: 5,
}

export interface RoleCaps {
  common_explorer: number
  consultant_analyst: number
  consultant_critic: number
  coder_reviewer: number
  consultant_auditor: number
}

export const TIER_ROLE_CAPS: Record<Tier, RoleCaps> = {
  fast: { common_explorer: 5, consultant_analyst: 0, consultant_critic: 0, coder_reviewer: 0, consultant_auditor: 0 },
  standard: { common_explorer: 5, consultant_analyst: 1, consultant_critic: 1, coder_reviewer: 1, consultant_auditor: 1 },
  deep: { common_explorer: 5, consultant_analyst: 3, consultant_critic: 2, coder_reviewer: 2, consultant_auditor: 2 },
}

export function tierRoleCaps(tier: Tier): RoleCaps {
  return TIER_ROLE_CAPS[tier]
}

// Advisory only. The consultant watches usage and converges when approaching.
export const COST_GUARD_PROVIDER_USD = 10

export const ExplorerClaimReportSchema = z.object({
  claimId: z.string(),
  findings: z.string(),
  sources: z.array(GradedSourceSchema),
  coverage: z
    .object({
      queries: z.array(z.string()).default([]),
      channels: z.array(z.string()).default([]),
      blocked: z.array(z.string()).default([]),
      selectionFrame: z.array(z.string()).default([]),
    })
    .optional(),
  gaps: z.array(z.string()).default([]),
})

export const CandidateAttributeValueSchema = z
  .object({
    value: z.string().min(1),
    sourceIds: z.array(z.string().min(1)).default([]),
  })
  .refine((attr) => attr.value === "unknown" || attr.sourceIds.length > 0, {
    message: "non-unknown candidate attributes must cite at least one sourceId",
    path: ["sourceIds"],
  })

export const CandidateTaxonomyBucketSchema = z.object({
  bucketId: z.string().min(1),
  label: z.string().min(1),
  definingCriteria: z.string().min(1),
  isEmergingOrNiche: z.boolean().default(false),
  provisional: z.boolean().default(false),
  sourceIds: z.array(z.string().min(1)).default([]),
})

export const DiscoveredCandidateSchema = z.object({
  candidateId: z.string().min(1),
  name: z.string().min(1),
  bucketId: z.string().min(1),
  attributes: z.record(z.string(), CandidateAttributeValueSchema).default({}),
  discoveryChannels: z.array(z.string().min(1)).min(1),
  sourceIds: z.array(z.string().min(1)).min(1),
  evidenceSparse: z.boolean().default(false),
  constraintCheck: z
    .object({
      passed: z.boolean(),
      exclusionReason: z.string().optional(),
      sourceIds: z.array(z.string().min(1)).default([]),
    })
    .optional(),
  notes: z.string().optional(),
})

export const ExplorerReportBaseSchema = z.object({
  claims: z.array(ExplorerClaimReportSchema).default([]),
  sources: z.array(GradedSourceSchema).optional(),
  candidateTaxonomy: z.array(CandidateTaxonomyBucketSchema).optional(),
  emergingBucketStatus: z.string().optional(),
  candidatePool: z.array(DiscoveredCandidateSchema).optional(),
})

export const ExplorerReportSchema = ExplorerReportBaseSchema.refine(
  (report) => {
    const taxonomy = report.candidateTaxonomy
    const pool = report.candidatePool

    // (a) The report carries claims, or a full discovery payload, or both.
    const hasDiscovery = (taxonomy ?? []).length > 0 && (pool ?? []).length > 0
    if (report.claims.length === 0 && !hasDiscovery) return false

    // (b) Claims-only reports carry no discovery contract to check.
    if (taxonomy === undefined && pool === undefined) return true

    // (c) Top-level sources own their ids; claim-level sources fill gaps only.
    const sourceMap = new Map<string, GradedSource>()
    for (const source of report.sources ?? []) sourceMap.set(source.id, source)
    for (const claim of report.claims) {
      for (const source of claim.sources) {
        if (!sourceMap.has(source.id)) sourceMap.set(source.id, source)
      }
    }

    // (d) The declared (display) grade may not over-claim the computed grade.
    const gradeRank: Record<SourceGrade, number> = { lead_only: 0, low: 1, medium: 2, high: 3 }
    const underCeiling = (id: string): boolean => {
      const source = sourceMap.get(id)
      return source !== undefined && gradeRank[source.grade] <= gradeRank[gradeSource(source)]
    }
    const referencesCheckOut = (ids: readonly string[]): boolean => ids.every(underCeiling)
    for (const source of report.sources ?? []) {
      if (gradeRank[source.grade] > gradeRank[gradeSource(source)]) return false
    }

    // (e) Taxonomy buckets cite real sources at the required strength.
    for (const bucket of taxonomy ?? []) {
      if (!referencesCheckOut(bucket.sourceIds)) return false
      if (bucket.isEmergingOrNiche) continue
      const grades = bucket.sourceIds.map((id) => sourceMap.get(id)?.grade)
      if (!bucket.provisional) {
        if (!grades.some((g) => g === "high" || g === "medium")) return false
      } else if (!grades.some((g) => g !== undefined && g !== "lead_only")) {
        return false
      }
    }

    // (f) Pool candidates resolve to real buckets and real, graded sources.
    const bucketIds = new Set((taxonomy ?? []).map((bucket) => bucket.bucketId))
    for (const candidate of pool ?? []) {
      if (!bucketIds.has(candidate.bucketId)) return false
      if (!referencesCheckOut(candidate.sourceIds)) return false
      for (const attribute of Object.values(candidate.attributes)) {
        if (!referencesCheckOut(attribute.sourceIds)) return false
      }
      const check = candidate.constraintCheck
      if (check !== undefined) {
        if (!referencesCheckOut(check.sourceIds)) return false
        if (!check.passed) {
          if (check.exclusionReason === undefined || check.exclusionReason.trim().length === 0) return false
          const grades = check.sourceIds.map((id) => sourceMap.get(id)?.grade)
          if (!grades.some((g) => g === "high" || g === "medium")) return false
        }
      }
    }
    return true
  },
  {
    message:
      "explorer report must carry claims or a discovery payload with referentially complete, directionally graded sources",
  },
)
export type ExplorerReport = z.infer<typeof ExplorerReportSchema>

export const AnalysisDraftBaseSchema = z.object({
  claimId: z.string(),
  status: EpistemicStatusSchema,
  finding: z.string(),
  confidence: ConfidenceSchema,
  basis: z.string().optional(),
  synthesisNote: z.string().optional(),
  assumptions: z
    .array(
      z.object({
        assumption: z.string(),
        confidence: ConfidenceSchema,
        ifFalse: z.string(),
        test: z.string(),
      }),
    )
    .default([]),
  outsideView: z
    .object({
      referenceClass: z.string(),
      baseRate: z.string(),
      caseAdjustment: z.string(),
    })
    .nullable()
    .optional(),
  hypotheses: z
    .array(
      z.object({
        hypothesis: z.string(),
        confidence: ConfidenceSchema,
        supports: z.array(z.string()).default([]),
        contradicts: z.array(z.string()).default([]),
        verdict: z.string(),
      }),
    )
    .optional(),
  discriminatingEvidence: z.array(z.string()).optional(),
  whatWouldChange: z.array(z.string()).default([]),
  qualityFlags: z.array(z.string()).default([]),
  gaps: z.array(z.string()).default([]),
})

export const AnalysisDraftSchema = AnalysisDraftBaseSchema.refine(
  (value) =>
    !(value.status === "inferred" || value.status === "unverifiable") ||
    (value.basis !== undefined && value.basis.length > 0),
  {
    message: "inferred/unverifiable analysis must carry a basis",
    path: ["basis"],
  },
)
export type AnalysisDraft = z.infer<typeof AnalysisDraftSchema>

export const ConfidenceAdjustmentSchema = z.enum(["raise", "keep", "lower", "reject"])
export type ConfidenceAdjustment = z.infer<typeof ConfidenceAdjustmentSchema>

export const CodePlanReviewSchema = z.object({
  verdict: z.enum(["pass", "revise", "block"]),
  deviations: z.array(z.string()).default([]),
  missingTasks: z.array(z.string()).default([]),
  untestedInterfaces: z.array(z.string()).default([]),
  correctnessRisks: z.array(z.string()).default([]),
  scopeCreep: z.array(z.string()).default([]),
  residualUncertainty: z.array(z.string()).default([]),
})
export type CodePlanReview = z.infer<typeof CodePlanReviewSchema>

export const CritiqueDraftSchema = z.object({
  round: z.number().int(),
  counterEvidence: z.array(
    z.object({
      claim: z.string(),
      sourceTitle: z.string(),
      sourceUrl: z.string().optional(),
      grade: SourceGradeSchema,
      whatItShows: z.string(),
    }),
  ),
  qualifyingEvidence: z.array(
    z.object({
      claim: z.string(),
      sourceTitle: z.string(),
      sourceUrl: z.string().optional(),
      condition: z.string(),
    }),
  ),
  supersedingEvidence: z.array(
    z.object({
      claim: z.string(),
      sourceTitle: z.string(),
      sourceUrl: z.string().optional(),
      replacesWhat: z.string(),
    }),
  ),
  flaws: z.array(z.string()),
  missingAlternatives: z.array(z.string()),
  provenanceProblems: z.array(z.string()),
  biasChecks: z
    .array(
      z.object({
        type: z.string(),
        finding: z.string(),
        missingCases: z.array(z.string()).default([]),
        denominator: z.string().optional(),
        verdict: z.string(),
      }),
    )
    .default([]),
  riskAssessment: z.string(),
  confidenceAdjustment: ConfidenceAdjustmentSchema,
  whatWouldChangeTheRecommendation: z.array(z.string()),
  resolved: z.boolean(),
  unresolvedGaps: z.array(z.string()).default([]),
  planReview: z
    .array(
      z.object({
        step: z.string(),
        uncertainty: z.string(),
        alternatives: z.array(z.string()).default([]),
        repair: z.string(),
        repaired: z.boolean(),
      }),
    )
    .default([]),
  designReview: z
    .object({
      preMortem: z.array(z.string()).default([]),
      unmetQualityScenarios: z.array(z.string()).default([]),
      reversibilityProblems: z.array(z.string()).default([]),
      missingOptions: z.array(z.string()).default([]),
    })
    .nullable()
    .optional(),
  // CodePlanReviewSchema serves independent structural validation and
  // subfield alignment with the coder-reviewer prompt; CritiqueDraftSchema
  // never parses the reviewer's raw text at runtime.
  codePlanReview: CodePlanReviewSchema.nullable().optional(),
  residualUncertainty: z.string().nullable().optional(),
})
export type CritiqueDraft = z.infer<typeof CritiqueDraftSchema>

export const ConsumerInputRefusalRoleSchema = z.enum([
  "consultant-analyst",
  "consultant-critic",
  "consultant-auditor",
])

export const ConsumerInputRefusalSchema = z
  .object({
    inputContractStatus: z.literal("missing_required_input"),
    role: ConsumerInputRefusalRoleSchema,
    missingInputs: z.array(z.string().min(1)).min(1),
    requiredAction: z.string().min(1),
  })
  .strict()

export type ConsumerInputRefusal = z.infer<typeof ConsumerInputRefusalSchema>

export const ConsultationStateSchema = z.object({
  question: z.string(),
  constraints: z.array(z.string()).default([]),
  tier: TierSchema,
  round: z.number().int().default(0),
  phase: TeamPhaseSchema.default("explore"),
  claims: z.array(DecomposedClaimSchema).min(1),
  evidence: z.array(GradedSourceSchema).default([]),
  analysis: z.array(AnalysisDraftSchema).default([]),
  critiques: z.array(CritiqueDraftSchema).default([]),
  preferencesUsed: z.array(z.string()).default([]),
  budget: ResearchBudgetSchema,
})
export type ConsultationState = z.infer<typeof ConsultationStateSchema>

export interface InitialStateInput {
  question: string
  constraints?: string[]
  tier: Tier
  claims: z.infer<typeof DecomposedClaimSchema>[]
  budget: z.infer<typeof ResearchBudgetSchema>
}

export function initialState(input: InitialStateInput): ConsultationState {
  return {
    question: input.question,
    constraints: input.constraints ?? [],
    tier: input.tier,
    round: 0,
    phase: "explore",
    claims: input.claims,
    evidence: [],
    analysis: [],
    critiques: [],
    preferencesUsed: [],
    budget: input.budget,
  }
}

export function isConverged(critiques: readonly CritiqueDraft[]): boolean {
  if (critiques.length === 0) return false
  const latest = critiques[critiques.length - 1]
  return latest !== undefined && latest.resolved
}

/**
 * Deterministic phase transition for the team loop.
 *
 * explore -> analyze -> critique -> (explore | synthesize). A non-resolved
 * critique starts a new round (explore). The loop terminates with
 * "synthesize" when the latest critique is resolved or the round cap is
 * reached. A consultant that does not settle by the cap must deliver with
 * residual uncertainty annotated.
 */
export function nextAction(state: ConsultationState, caps: TeamCaps = DEFAULT_TEAM_CAPS): TeamPhase {
  if (isConverged(state.critiques)) return "synthesize"
  if (state.round >= caps.roundCap) return "synthesize"
  switch (state.phase) {
    case "explore":
      return "analyze"
    case "analyze":
      return "critique"
    case "critique":
      return "explore"
    case "synthesize":
      return "synthesize"
  }
}

/**
 * Record a critique pass: append it, increment the round, and move the phase
 * to "critique" (the phase the state was in when the critique landed). The
 * next `nextAction` call then resolves explore versus synthesize.
 */
export function withCritique(state: ConsultationState, critique: CritiqueDraft): ConsultationState {
  return {
    ...state,
    critiques: [...state.critiques, critique],
    round: state.round + 1,
    phase: "critique",
  }
}

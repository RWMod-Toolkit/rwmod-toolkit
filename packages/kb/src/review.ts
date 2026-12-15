import {
  ReviewDecisionSchema,
  SCHEMA_VERSION,
  makeStableId,
  type ReviewDecision,
} from "@rwmod/schema";

export function createReviewDecision(input: {
  readonly factId: string;
  readonly decision: ReviewDecision["decision"];
  readonly reviewer: string;
  readonly decidedAt: string;
  readonly rationale: string;
  readonly reviewedInputHash: string;
  readonly selectedEvidenceIds?: readonly string[];
  readonly curatedDescription?: string;
  readonly curatedValueType?: ReviewDecision["curatedValueType"];
}): ReviewDecision {
  return ReviewDecisionSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    decisionId: makeStableId("review", {
      factId: input.factId,
      decision: input.decision,
      reviewer: input.reviewer,
      decidedAt: input.decidedAt,
      reviewedInputHash: input.reviewedInputHash,
      selectedEvidenceIds: [...(input.selectedEvidenceIds ?? [])],
      curatedDescription: input.curatedDescription ?? null,
      curatedValueType: input.curatedValueType ?? null,
    }),
    ...input,
  });
}

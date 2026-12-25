/**
 * Deterministic token usage extraction and NIS cost estimation for Gemini.
 * Used for zero-PII Cloud Logging telemetry and monthly soft-budget tracking.
 */

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  totalTokens: number;
}

export interface UsageMetadataLike {
  promptTokenCount?: number | null;
  candidatesTokenCount?: number | null;
  cachedContentTokenCount?: number | null;
  totalTokenCount?: number | null;
}

export interface ModelPricingUsdPer1M {
  input: number;
  output: number;
  cachedInput: number;
}

export const DEFAULT_USD_TO_NIS_RATE = 3.7;

const FLASH_PRICING: ModelPricingUsdPer1M = {
  input: 0.15,
  output: 0.6,
  cachedInput: 0.0375,
};

const FLASH_38_REGIONAL_PRICING: ModelPricingUsdPer1M = {
  input: 1.5,
  output: 7.5,
  cachedInput: 0.17,
};

const FLASH_35_LITE_REGIONAL_PRICING: ModelPricingUsdPer1M = {
  input: 0.33,
  output: 2.75,
  cachedInput: 0.033,
};

const PRO_PRICING: ModelPricingUsdPer1M = {
  input: 1.25,
  output: 10.0,
  cachedInput: 0.3125,
};

const MODEL_PRICING_USD_PER_1M: Record<string, ModelPricingUsdPer1M> = {
  "gemini-3.8-flash": FLASH_38_REGIONAL_PRICING,
  "gemini-3.5-flash-lite": FLASH_35_LITE_REGIONAL_PRICING,
  "gemini-2.5-flash": FLASH_PRICING,
  "gemini-4-hydrogen": FLASH_38_REGIONAL_PRICING,
  "gemini-2.5-pro": PRO_PRICING,
};

/**
 * Resolves per-1M-token USD pricing for a given Gemini model ID.
 *
 * @param {string} model Model identifier.
 * @return {ModelPricingUsdPer1M} Pricing rates in USD per 1M tokens.
 */
export function getModelPricingUsd(model: string): ModelPricingUsdPer1M {
  const normalized = model.toLowerCase().trim();
  if (MODEL_PRICING_USD_PER_1M[normalized]) {
    return MODEL_PRICING_USD_PER_1M[normalized];
  }
  if (normalized.includes("pro")) {
    return PRO_PRICING;
  }
  return FLASH_PRICING;
}

/**
 * Extracts normalized TokenUsage from a Gemini SDK usageMetadata object.
 *
 * @param {UsageMetadataLike | null | undefined} meta Raw SDK usageMetadata.
 * @return {TokenUsage | undefined} Normalized counts, or undefined if absent.
 */
export function extractTokenUsage(
  meta?: UsageMetadataLike | null
): TokenUsage | undefined {
  if (!meta) return undefined;
  const hasAny =
    typeof meta.promptTokenCount === "number" ||
    typeof meta.candidatesTokenCount === "number" ||
    typeof meta.totalTokenCount === "number";
  if (!hasAny) return undefined;

  const inputTokens = Math.max(0, meta.promptTokenCount ?? 0);
  const outputTokens = Math.max(0, meta.candidatesTokenCount ?? 0);
  const cachedTokens = Math.max(0, meta.cachedContentTokenCount ?? 0);
  const totalTokens = Math.max(
    0,
    meta.totalTokenCount ?? inputTokens + outputTokens
  );

  return {inputTokens, outputTokens, cachedTokens, totalTokens};
}

/**
 * Sums two optional TokenUsage objects across multi-step tool-calling loops.
 *
 * @param {TokenUsage | undefined} acc Accumulated usage so far.
 * @param {TokenUsage | undefined} next Usage from the latest model call.
 * @return {TokenUsage | undefined} Combined usage.
 */
export function mergeTokenUsage(
  acc: TokenUsage | undefined,
  next: TokenUsage | undefined
): TokenUsage | undefined {
  if (!acc) return next;
  if (!next) return acc;
  return {
    inputTokens: acc.inputTokens + next.inputTokens,
    outputTokens: acc.outputTokens + next.outputTokens,
    cachedTokens: acc.cachedTokens + next.cachedTokens,
    totalTokens: acc.totalTokens + next.totalTokens,
  };
}

/**
 * Estimates the cost in NIS for a model call given its token usage.
 *
 * @param {string} model Model identifier.
 * @param {TokenUsage | undefined} usage Normalized token counts.
 * @param {number} [usdToNisRate] Optional USD->NIS conversion rate override.
 * @return {number} Estimated cost in NIS (rounded to 6 decimals).
 */
export function estimateCostNis(
  model: string,
  usage: TokenUsage | undefined,
  usdToNisRate?: number
): number {
  if (!usage) return 0;
  const pricing = getModelPricingUsd(model);
  const envRate = Number(process.env.USD_TO_NIS_RATE);
  const fx =
    typeof usdToNisRate === "number" &&
    Number.isFinite(usdToNisRate) &&
    usdToNisRate > 0 ?
      usdToNisRate :
      Number.isFinite(envRate) && envRate > 0 ?
        envRate :
        DEFAULT_USD_TO_NIS_RATE;

  const billableCached = Math.min(usage.cachedTokens, usage.inputTokens);
  const nonCachedInput = Math.max(0, usage.inputTokens - billableCached);
  // Vertex AI bills thinking/reasoning tokens at the text output rate.
  const thinkingTokens = Math.max(
    0,
    usage.totalTokens - usage.inputTokens - usage.outputTokens
  );
  const billableOutput = usage.outputTokens + thinkingTokens;

  const usd =
    (nonCachedInput / 1_000_000) * pricing.input +
    (billableCached / 1_000_000) * pricing.cachedInput +
    (billableOutput / 1_000_000) * pricing.output;

  return Math.round(usd * fx * 1_000_000) / 1_000_000;
}

/**
 * Builds zero-PII audit log fields for token usage and estimated NIS cost.
 *
 * @param {string} model Model identifier.
 * @param {TokenUsage | undefined} usage Normalized token counts.
 * @return {object} Fields ready to spread into AuditMetadata.
 */
export function buildUsageAuditFields(
  model: string,
  usage: TokenUsage | undefined
): {
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  totalTokens?: number;
  estimatedCostNis?: number;
} {
  if (!usage) return {};
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cachedTokens: usage.cachedTokens,
    totalTokens: usage.totalTokens,
    estimatedCostNis: estimateCostNis(model, usage),
  };
}

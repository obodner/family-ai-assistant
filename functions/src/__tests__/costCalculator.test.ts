import {describe, it, expect, afterEach} from "vitest";
import {
  buildUsageAuditFields,
  estimateCostNis,
  extractTokenUsage,
  getModelPricingUsd,
  mergeTokenUsage,
} from "../utils/costCalculator.js";

describe("costCalculator", () => {
  const originalRate = process.env.USD_TO_NIS_RATE;

  afterEach(() => {
    if (originalRate === undefined) {
      delete process.env.USD_TO_NIS_RATE;
    } else {
      process.env.USD_TO_NIS_RATE = originalRate;
    }
  });

  it("extracts normalized token usage from usageMetadata", () => {
    expect(extractTokenUsage(undefined)).toBeUndefined();
    expect(extractTokenUsage({})).toBeUndefined();
    expect(
      extractTokenUsage({
        promptTokenCount: 1000,
        candidatesTokenCount: 250,
        cachedContentTokenCount: 200,
      })
    ).toEqual({
      inputTokens: 1000,
      outputTokens: 250,
      cachedTokens: 200,
      totalTokens: 1250,
    });
  });

  it("merges token usage across multi-turn tool loops", () => {
    const first = {
      inputTokens: 500,
      outputTokens: 100,
      cachedTokens: 50,
      totalTokens: 600,
    };
    const second = {
      inputTokens: 700,
      outputTokens: 150,
      cachedTokens: 100,
      totalTokens: 850,
    };
    expect(mergeTokenUsage(undefined, first)).toEqual(first);
    expect(mergeTokenUsage(first, undefined)).toEqual(first);
    expect(mergeTokenUsage(first, second)).toEqual({
      inputTokens: 1200,
      outputTokens: 250,
      cachedTokens: 150,
      totalTokens: 1450,
    });
  });

  it("estimates NIS cost accurately for flash and pro models", () => {
    const usage = {
      inputTokens: 1_000_000,
      outputTokens: 500_000,
      cachedTokens: 200_000,
      totalTokens: 1_500_000,
    };
    // Flash: nonCached=0.8M * 0.15 = 0.12; cached=0.2M * 0.0375 = 0.0075;
    // output=0.5M * 0.60 = 0.30 => 0.4275 USD * 3.7 = 1.58175 NIS
    expect(estimateCostNis("gemini-3.8-flash", usage, 3.7)).toBe(1.58175);

    // Pro pricing kicks in for any *pro* model
    const proPricing = getModelPricingUsd("gemini-2.5-pro");
    expect(proPricing.input).toBeGreaterThan(1);
    expect(estimateCostNis("gemini-2.5-pro", usage, 3.7)).toBeGreaterThan(10);
  });

  it("uses USD_TO_NIS_RATE env var when set and builds audit fields", () => {
    process.env.USD_TO_NIS_RATE = "4.0";
    const fields = buildUsageAuditFields("gemini-3.8-flash", {
      inputTokens: 1_000_000,
      outputTokens: 0,
      cachedTokens: 0,
      totalTokens: 1_000_000,
    });
    expect(fields).toEqual({
      inputTokens: 1_000_000,
      outputTokens: 0,
      cachedTokens: 0,
      totalTokens: 1_000_000,
      estimatedCostNis: 0.6,
    });
    expect(buildUsageAuditFields("gemini-3.8-flash", undefined)).toEqual({});
  });
});

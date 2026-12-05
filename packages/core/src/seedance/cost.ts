import type {
  AspectRatio,
  CostEstimateResult,
  EffectiveModelCapabilityProfile,
  MultimodalRefSlot,
  Resolution,
} from '../schemas/index.js';

export interface ModelPricingRate {
  usdPerMillionTokensNoVideo: number;
  usdPerMillionTokensWithVideo: number;
  audioOffMultiplier?: number;
}

export type PricingRateTable = Record<string, ModelPricingRate>;

export const DEFAULT_MODELARK_PRICING: PricingRateTable = {
  'dreamina-seedance-2-5-flash-261115': {
    usdPerMillionTokensNoVideo: 7.0,
    usdPerMillionTokensWithVideo: 4.3,
  },
  'dreamina-seedance-2-5-260628': {
    usdPerMillionTokensNoVideo: 10.6,
    usdPerMillionTokensWithVideo: 6.5,
  },
  'dreamina-seedance-2-0-260128': {
    usdPerMillionTokensNoVideo: 9.0,
    usdPerMillionTokensWithVideo: 6.0,
  },
  'dreamina-seedance-2-0-fast-260128': {
    usdPerMillionTokensNoVideo: 6.0,
    usdPerMillionTokensWithVideo: 4.0,
  },
  'dreamina-seedance-2-0-mini-260615': {
    usdPerMillionTokensNoVideo: 4.5,
    usdPerMillionTokensWithVideo: 3.0,
  },
};

export const DEFAULT_FAL_PRICING: PricingRateTable = {
  'dreamina-seedance-2-5-260628': {
    usdPerMillionTokensNoVideo: 21.4,
    usdPerMillionTokensWithVideo: 21.4,
  },
  'dreamina-seedance-2-0-260128': {
    usdPerMillionTokensNoVideo: 14.0,
    usdPerMillionTokensWithVideo: 14.0,
  },
};

export interface CostEstimateInput {
  resolution: Resolution;
  aspectRatio: AspectRatio;
  outputSeconds: number;
  multimodalRefs?: MultimodalRefSlot[];
  generateAudio?: boolean;
  sourceDims?: { width: number; height: number };
}

export interface DraftCostComparison {
  supported: boolean;
  reason?: string;
  draftTakes: number;
  targetResolution: '720p' | '1080p';
  draftPerTakeTokens: number;
  draftStageTokens: number;
  draftStageUsd: number;
  upgradeStageTokens: number;
  upgradeStageUsd: number;
  totalTwoStageUsd: number;
  directRenderTokens: number;
  directRenderUsd: number;
  savingsUsd: number;
  savingsPercent: number;
}

const RESOLUTION_GRID: Record<
  Exclude<AspectRatio, 'adaptive'>,
  Record<Resolution, { width: number; height: number }>
> = {
  '16:9': {
    '480p': { width: 854, height: 480 },
    '720p': { width: 1280, height: 720 },
    '1080p': { width: 1920, height: 1080 },
    '4k': { width: 3840, height: 2160 },
  },
  '9:16': {
    '480p': { width: 480, height: 854 },
    '720p': { width: 720, height: 1280 },
    '1080p': { width: 1080, height: 1920 },
    '4k': { width: 2160, height: 3840 },
  },
  '21:9': {
    '480p': { width: 1120, height: 480 },
    '720p': { width: 1680, height: 720 },
    '1080p': { width: 2520, height: 1080 },
    '4k': { width: 5040, height: 2160 },
  },
  '9:21': {
    '480p': { width: 480, height: 1120 },
    '720p': { width: 720, height: 1680 },
    '1080p': { width: 1080, height: 2520 },
    '4k': { width: 2160, height: 5040 },
  },
  '4:3': {
    '480p': { width: 640, height: 480 },
    '720p': { width: 960, height: 720 },
    '1080p': { width: 1440, height: 1080 },
    '4k': { width: 2880, height: 2160 },
  },
  '3:4': {
    '480p': { width: 480, height: 640 },
    '720p': { width: 720, height: 960 },
    '1080p': { width: 1080, height: 1440 },
    '4k': { width: 2160, height: 2880 },
  },
  '1:1': {
    '480p': { width: 640, height: 640 },
    '720p': { width: 960, height: 960 },
    '1080p': { width: 1440, height: 1440 },
    '4k': { width: 2880, height: 2880 },
  },
};

export function getResolutionDimensions(
  resolution: Resolution,
  aspectRatio: AspectRatio,
  sourceDims?: { width: number; height: number }
): { width: number; height: number } {
  if (aspectRatio !== 'adaptive') {
    return { ...RESOLUTION_GRID[aspectRatio][resolution] };
  }
  if (sourceDims && sourceDims.width > 0 && sourceDims.height > 0) {
    const shortTarget =
      resolution === '480p'
        ? 480
        : resolution === '720p'
          ? 720
          : resolution === '1080p'
            ? 1080
            : 2160;
    const ar = sourceDims.width / sourceDims.height;
    if (ar >= 1) {
      const height = shortTarget;
      const width = Math.round((height * ar) / 2) * 2;
      return { width, height };
    } else {
      const width = shortTarget;
      const height = Math.round((width / ar) / 2) * 2;
      return { width, height };
    }
  }
  return { ...RESOLUTION_GRID['16:9'][resolution] };
}

/**
 * Exact Seedance token formula:
 * rawTokens = ((inputVideoSeconds + outputSeconds) * width * height * 24) / 1024
 * billedTokens = ceil(rawTokens / 1000) * 1000
 */
export function calculateSeedanceTokens(
  inputVideoSeconds: number,
  outputSeconds: number,
  width: number,
  height: number,
  fps = 24
): { rawTokens: number; billedTokens: number } {
  const rawTokens = ((inputVideoSeconds + outputSeconds) * width * height * fps) / 1024;
  const billedTokens = Math.ceil(rawTokens / 1000) * 1000;
  return { rawTokens, billedTokens };
}

export function estimateShotTokenCost(
  input: CostEstimateInput,
  profile: EffectiveModelCapabilityProfile,
  pricingTable: PricingRateTable = DEFAULT_MODELARK_PRICING
): CostEstimateResult {
  const refs = input.multimodalRefs ?? [];
  const videoRefs = refs.filter((r) => r.apiRole === 'reference_video');
  const hasVideoInput = videoRefs.length > 0;
  const familyMaxVideoSec = profile.mediaLimits.video.maxClipSec; // 15 for 2.0, 30 for 2.5

  let measuredVideoSec = 0;
  let billedVideoSec = 0;
  let unmeasurableVideoSpike = false;
  const notes: string[] = [];

  for (const vref of videoRefs) {
    const meta = vref.mediaMeta;
    const isUnmeasurable =
      meta?.durationSec === undefined ||
      meta?.supportsHttpRange === false ||
      meta?.hasMoovFaststart === false;

    if (isUnmeasurable) {
      unmeasurableVideoSpike = true;
      billedVideoSec += familyMaxVideoSec;
      measuredVideoSec += meta?.durationSec ?? 5;
      notes.push(
        `Reference video ${vref.slotTag} is unmeasurable (missing durationSec, HTTP Range, or +faststart); gateway may bill full ${familyMaxVideoSec}s cap.`
      );
    } else {
      billedVideoSec += meta.durationSec!;
      measuredVideoSec += meta.durationSec!;
    }
  }

  const firstFrameMeta = refs.find(
    (r) => r.apiRole === 'first_frame' || r.apiRole === 'reference_video'
  )?.mediaMeta;
  const dims = getResolutionDimensions(
    input.resolution,
    input.aspectRatio,
    input.sourceDims ??
      (firstFrameMeta?.width && firstFrameMeta?.height
        ? { width: firstFrameMeta.width, height: firstFrameMeta.height }
        : undefined)
  );

  const outputSec = input.outputSeconds > 0 ? input.outputSeconds : 5;
  const { rawTokens, billedTokens } = calculateSeedanceTokens(
    billedVideoSec,
    outputSec,
    dims.width,
    dims.height,
    profile.fps
  );

  const rate =
    pricingTable[profile.canonicalModelId] ??
    pricingTable[profile.effectiveModelId] ??
    DEFAULT_MODELARK_PRICING['dreamina-seedance-2-5-260628']!;

  let usdPerMillion = hasVideoInput
    ? rate.usdPerMillionTokensWithVideo
    : rate.usdPerMillionTokensNoVideo;
  if (input.generateAudio === false && rate.audioOffMultiplier !== undefined) {
    usdPerMillion *= rate.audioOffMultiplier;
  }

  const estimatedUsd = Number(((billedTokens / 1_000_000) * usdPerMillion).toFixed(4));

  let potentialExtraTokens = 0;
  let potentialExtraUsd = 0;
  if (unmeasurableVideoSpike) {
    const expected = calculateSeedanceTokens(
      measuredVideoSec,
      outputSec,
      dims.width,
      dims.height,
      profile.fps
    );
    potentialExtraTokens = Math.max(0, billedTokens - expected.billedTokens);
    potentialExtraUsd = Number(
      ((potentialExtraTokens / 1_000_000) * usdPerMillion).toFixed(4)
    );
  }

  return {
    width: dims.width,
    height: dims.height,
    fps: 24,
    inputVideoSeconds: billedVideoSec,
    outputSeconds: outputSec,
    rawTokens,
    billedTokens,
    estimatedUsd,
    hasVideoInput,
    unmeasurableVideoSpike,
    potentialExtraTokens,
    potentialExtraUsd,
    isEstimate: true,
    notes,
  };
}

/**
 * Compares Seedance 2.5 Standard Two-Stage Draft workflow (N x 480p drafts + 1 x target upgrade)
 * against direct rendering N takes at targetResolution. Blocks unsupported models (E5).
 */
export function estimateDraftWorkflowCost(
  input: Omit<CostEstimateInput, 'resolution'>,
  profile: EffectiveModelCapabilityProfile,
  options?: { draftTakes?: number; targetResolution?: '720p' | '1080p' },
  pricingTable: PricingRateTable = DEFAULT_MODELARK_PRICING
): DraftCostComparison {
  const draftTakes = Math.max(1, options?.draftTakes ?? 3);
  const targetResolution = options?.targetResolution ?? '1080p';

  if (!profile.supportsDraftMode) {
    return {
      supported: false,
      reason: `Draft Mode is unsupported on ${profile.displayName} (${profile.canonicalModelId}). Use Seedance 2.5 Standard (dreamina-seedance-2-5-260628).`,
      draftTakes,
      targetResolution,
      draftPerTakeTokens: 0,
      draftStageTokens: 0,
      draftStageUsd: 0,
      upgradeStageTokens: 0,
      upgradeStageUsd: 0,
      totalTwoStageUsd: 0,
      directRenderTokens: 0,
      directRenderUsd: 0,
      savingsUsd: 0,
      savingsPercent: 0,
    };
  }

  const singleDraft = estimateShotTokenCost(
    { ...input, resolution: '480p' },
    profile,
    pricingTable
  );
  const singleTarget = estimateShotTokenCost(
    { ...input, resolution: targetResolution },
    profile,
    pricingTable
  );

  const draftStageTokens = singleDraft.billedTokens * draftTakes;
  const draftStageUsd = Number((singleDraft.estimatedUsd * draftTakes).toFixed(4));
  const upgradeStageTokens = singleTarget.billedTokens;
  const upgradeStageUsd = singleTarget.estimatedUsd;
  const totalTwoStageUsd = Number((draftStageUsd + upgradeStageUsd).toFixed(4));

  const directRenderTokens = singleTarget.billedTokens * draftTakes;
  const directRenderUsd = Number((singleTarget.estimatedUsd * draftTakes).toFixed(4));
  const savingsUsd = Number((directRenderUsd - totalTwoStageUsd).toFixed(4));
  const savingsPercent =
    directRenderUsd > 0 ? Number(((savingsUsd / directRenderUsd) * 100).toFixed(1)) : 0;

  return {
    supported: true,
    draftTakes,
    targetResolution,
    draftPerTakeTokens: singleDraft.billedTokens,
    draftStageTokens,
    draftStageUsd,
    upgradeStageTokens,
    upgradeStageUsd,
    totalTwoStageUsd,
    directRenderTokens,
    directRenderUsd,
    savingsUsd,
    savingsPercent,
  };
}

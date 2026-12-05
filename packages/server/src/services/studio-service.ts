import { AsyncLocalStorage } from 'node:async_hooks';
import { copyFileSync, existsSync, readFileSync, statSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import path from 'node:path';
import {
  AspectRatioSchema,
  AssetRecordSchema,
  CameraAngleSchema,
  CameraZoneSideSchema,
  ClipOverlaySchema,
  ClipTransitionSchema,
  DAWConnectorConfigSchema,
  GlobalStyleSchema,
  MODEL_ID_ALIASES,
  MediaKindSchema,
  ResolutionSchema,
  SceneSchema,
  ScreenplayProjectSchema,
  SeedanceOutputFormatSchema,
  SeedanceTaskModeSchema,
  ShotSizeSchema,
  TimelineEditOperationSchema,
  TimelineProjectSchema,
  TrackKindSchema,
  applyReturnLastFrameChaining,
  auditShotContinuity,
  autoFixSeedanceShot,
  buildSeedanceTaskFromShot,
  buildVisualBible,
  compileSeedancePrompt,
  createDefaultWorkflowRegistry,
  deepClone,
  estimateShotTokenCost,
  executeWorkflow,
  extractReachableChainSubgraph,
  extractScreenplayElements,
  generateId,
  generateShotBreakdown,
  generateSpottingSheet,
  lintSeedanceShot,
  listModelProfiles,
  parseScreenplay,
  parseWorkflowManifest,
  resolveEffectiveProfile,
  validateWorkflowInputs,
  validateWorkflowManifest,
  type ApprovalDecision,
  type AspectRatio,
  type AssetRecord,
  type AudioMode,
  type CanonicalToolName,
  type ClipOverlay,
  type ClipTransition,
  type DAWConnectorConfig,
  type DAWExportFormat,
  type DialogueLine,
  type EyelineDirection,
  type FramePosition,
  type FrameSide,
  type GlobalStyle,
  type LintIssue,
  type MediaGenerationRequest,
  type MediaJob,
  type MediaKind,
  type MediaReference,
  type MixBusState,
  type MultimodalApiRole,
  type MultimodalRefSlot,
  type MultimodalSourceType,
  type ProviderProfileOverride,
  type Resolution,
  type Scene,
  type ScreenplayAST,
  type ScreenplayElement,
  type ScreenplayFormat,
  type ScreenplayProject,
  type SeedanceTaskMode,
  type Shot,
  type ShotChainLink,
  type TimedBeat,
  type TimelineEditOperation,
  type TimelineProject,
  type TrackEq,
  type TrackKind,
  type TransitionType,
  type VisualBible,
  type WorkflowDefinition,
  type WorkflowExecutionTrace,
  type WorkflowRegistry,
} from '@seedance/core';
import type { SeedanceToolExecutor, ToolExecutionContext } from '@seedance/mcp';
import {
  DAWBridgeError,
  DAWConnectorRegistry,
  DAWExporter,
  FFmpegRenderer,
  MediaProviderError,
  MediaProviderRegistry,
  NLEExporter,
  TimelineEngine,
  applyMixBusUpdate,
  assertSafeOutboundUrl,
  assertSafePathSegment,
  buildMediaJob,
  createDefaultMediaProviderRegistry,
  importMixdownToTimeline,
  makeAssetRecord,
  parseWav,
  probeFfmpeg,
  probeMediaFile,
  renderMultitrackMixdown,
  toggleMasterMixAB,
  type DAWConnectorStatus,
  type DAWSyncExecutionResult,
  type EditTimelineToolCallInput,
  type ExportAssetMeta,
  type FfmpegProbeResult,
  type TimelineAssetInput,
  type UnifiedDAWSyncInput,
} from '@seedance/media';
import { DirectorChatComposer } from '../chat/composer.js';
import type { ChatComposerRequest, ChatComposerResponse, ChatSseEvent } from '../chat/types.js';
import type { ResolvedStudioConfig } from '../config.js';
import { StudioError, badRequest, forbidden, notFound } from '../errors.js';
import { StudioStore, type ProjectSummary } from '../store/studio-store.js';
import {
  AssetStorage,
  assertContainedInDir,
  isValidHttpMediaType,
  sanitizeFilename,
} from './asset-storage.js';
import { ProjectLockManager } from './project-lock.js';
import { hydrateWorkflowRegistry } from './workflow-loader.js';

const MAX_WORKFLOW_NESTING_DEPTH = 4;
const workflowCallStack = new AsyncLocalStorage<string[]>();

export interface StudioServiceOptions {
  config: ResolvedStudioConfig;
  llmFetchImpl?: typeof globalThis.fetch;
  mediaFetchImpl?: typeof globalThis.fetch;
}

export interface IngestAssetInput {
  projectId?: string;
  shotId?: string;
  jobId?: string;
  kind?: MediaKind;
  filename?: string;
  mimeType?: string;
  bytes: Buffer;
  sourceType?: string;
  metadata?: Record<string, unknown>;
}

export interface MixBusPatch {
  volumeDb?: number;
  pan?: number;
  muted?: boolean;
  solo?: boolean;
  eq?: Partial<TrackEq>;
  useDawMixdown?: boolean;
  dawMixdownAssetId?: string;
}

function buildScenesFromAst(ast: ScreenplayAST, visualBible: VisualBible): Scene[] {
  return ast.scenes.map((sceneNode) => {
    const matchedLoc = visualBible.locations.find(
      (loc) => loc.name.trim().toLowerCase() === sceneNode.location.trim().toLowerCase()
    );
    return SceneSchema.parse({
      sceneId: sceneNode.sceneId,
      sceneNumber: sceneNode.sceneNumber,
      slugline: sceneNode.slugline,
      locationId: matchedLoc?.id,
      pageEighths: Math.max(1, Math.round(sceneNode.pageEighths || 1)),
      estimatedDurationSec: sceneNode.omitted
        ? 0
        : Math.max(0, Number(sceneNode.estimatedDurationSec || 0)),
      omitted: Boolean(sceneNode.omitted),
      continuityFloorplan: {
        sceneId: sceneNode.sceneId,
        lineOfActionDeg: 0,
        cameraZoneSide: 'A',
        axisOfAction: '180-degree axis pending shot breakdown',
        subjectPositions: {},
        lightingLock:
          matchedLoc?.lightingSpec ??
          `${sceneNode.intExt} ${sceneNode.timeOfDay} consistent key lighting`,
        keyLightDirection: matchedLoc?.keyLightDirection ?? 'screen-left',
      },
      beats: [],
      notes: [...sceneNode.directorNotes],
    });
  });
}

function normalizePacing(raw?: string): 'tight' | 'balanced' | 'long_take' {
  if (!raw) return 'balanced';
  const lower = raw.trim().toLowerCase();
  if (lower === 'tight' || lower === 'fast' || lower === 'rapid' || lower === 'action') {
    return 'tight';
  }
  if (lower === 'long_take' || lower === 'slow' || lower === 'oner' || lower === 'long') {
    return 'long_take';
  }
  return 'balanced';
}

function normalizeTrackKind(raw: unknown, fallback: TrackKind): TrackKind {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  const lower = raw.trim().toLowerCase();
  if (lower === 'subtitles' || lower === 'caption' || lower === 'captions') return 'subtitle';
  if (lower === 'overlays') return 'overlay';
  if (lower === 'dx' || lower === 'dialog') return 'dialogue';
  if (lower === 'mx') return 'music';
  if (lower === 'bg') return 'ambience';
  const parsed = TrackKindSchema.safeParse(lower);
  return parsed.success ? parsed.data : fallback;
}

function normalizeTransition(raw: unknown): ClipTransition | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const rawType = typeof rec['type'] === 'string' ? rec['type'].trim().toLowerCase() : 'cut';
  const mappedType: TransitionType =
    rawType === 'wipe'
      ? 'wipe_left'
      : rawType === 'dissolve' || rawType === 'fade'
        ? 'crossfade'
        : rawType === 'cut' ||
            rawType === 'crossfade' ||
            rawType === 'fade_to_black' ||
            rawType === 'wipe_left' ||
            rawType === 'wipe_right'
          ? rawType
          : 'crossfade';
  const durationSec =
    typeof rec['durationSec'] === 'number' && Number.isFinite(rec['durationSec'])
      ? Math.max(0, rec['durationSec'])
      : mappedType === 'cut'
        ? 0
        : 0.5;
  return ClipTransitionSchema.parse({ type: mappedType, durationSec });
}

function buildBusesDictionary(mixBuses: readonly MixBusState[] | undefined): Record<string, MixBusState> {
  const dict: Record<string, MixBusState> = {};
  for (const bus of mixBuses ?? []) {
    dict[bus.kind] = bus;
  }
  return dict;
}

function clampTimedBeatsToDuration(beats: TimedBeat[], durationSec: number): TimedBeat[] {
  if (beats.length === 0 || durationSec <= 0) return beats;
  const targetDur = Math.max(1, Math.round(durationSec));
  const count = Math.min(beats.length, targetDur);
  const sliced = beats.slice(0, count);
  const out: TimedBeat[] = [];
  for (let i = 0; i < count; i++) {
    const startSec = Math.round((i * targetDur) / count);
    const endSec = i === count - 1 ? targetDur : Math.max(startSec + 1, Math.round(((i + 1) * targetDur) / count));
    out.push({
      ...sliced[i]!,
      startSec,
      endSec: Math.min(targetDur, Math.max(startSec + 1, endSec)),
    });
  }
  return out;
}

function normalizeDialogueEntries(raw: unknown): DialogueLine[] {
  if (!Array.isArray(raw)) return [];
  const lines: DialogueLine[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && item.trim()) {
      lines.push({ speakerName: 'SPEAKER', line: item.trim() });
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      const rec = item as Record<string, unknown>;
      const lineText =
        typeof rec['line'] === 'string'
          ? rec['line']
          : typeof rec['text'] === 'string'
            ? rec['text']
            : '';
      if (!lineText.trim()) continue;
      const speakerName =
        typeof rec['speakerName'] === 'string' && rec['speakerName'].trim()
          ? rec['speakerName'].trim()
          : typeof rec['speaker'] === 'string' && rec['speaker'].trim()
            ? rec['speaker'].trim()
            : 'SPEAKER';
      lines.push({
        speakerId: typeof rec['speakerId'] === 'string' ? rec['speakerId'] : undefined,
        speakerName,
        language: typeof rec['language'] === 'string' ? rec['language'] : undefined,
        delivery: typeof rec['delivery'] === 'string' ? rec['delivery'] : undefined,
        line: lineText.trim(),
        isDualDialogue: typeof rec['isDualDialogue'] === 'boolean' ? rec['isDualDialogue'] : undefined,
        isOffScreen: typeof rec['isOffScreen'] === 'boolean' ? rec['isOffScreen'] : undefined,
        isVoiceOver: typeof rec['isVoiceOver'] === 'boolean' ? rec['isVoiceOver'] : undefined,
      });
    }
  }
  return lines;
}

function normalizeInlineMultimodalRefs(
  rawRefs: unknown[],
  taskMode: SeedanceTaskMode
): MultimodalRefSlot[] {
  let imgIdx = 0;
  let vidIdx = 0;
  let audIdx = 0;
  let wmIdx = 0;

  const result: MultimodalRefSlot[] = [];
  for (const raw of rawRefs) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const item = raw as Record<string, unknown>;
    const uri =
      typeof item['uri'] === 'string' && item['uri'].trim()
        ? item['uri'].trim()
        : typeof item['url'] === 'string' && item['url'].trim()
          ? item['url'].trim()
          : '';
    if (!uri) continue;

    const rawRole = String(item['apiRole'] ?? item['role'] ?? 'reference_image').trim().toLowerCase();
    const rawIndex =
      typeof item['index'] === 'number' && Number.isInteger(item['index']) && item['index'] > 0
        ? item['index']
        : undefined;

    let apiRole: MultimodalApiRole;
    let sourceType: MultimodalSourceType;
    let slotTag: string;

    if (rawRole === 'white_model' || item['sourceType'] === 'white_model') {
      wmIdx += 1;
      apiRole = 'reference_video';
      sourceType = 'white_model';
      slotTag =
        typeof item['slotTag'] === 'string' && item['slotTag'].trim()
          ? item['slotTag'].trim()
          : `@WhiteModel ${rawIndex ?? wmIdx}`;
    } else if (
      rawRole === 'green_screen' ||
      item['sourceType'] === 'green_screen' ||
      (taskMode === 'green_screen_render' && rawRole === 'reference_video')
    ) {
      vidIdx += 1;
      apiRole = 'reference_video';
      sourceType = 'green_screen';
      slotTag =
        typeof item['slotTag'] === 'string' && item['slotTag'].trim()
          ? item['slotTag'].trim()
          : `@Video ${rawIndex ?? vidIdx}`;
    } else if (rawRole === 'reference_video') {
      vidIdx += 1;
      apiRole = 'reference_video';
      sourceType =
        typeof item['sourceType'] === 'string'
          ? (item['sourceType'] as MultimodalSourceType)
          : taskMode === 'edit_video' || taskMode === 'edit_audio'
            ? 'edit_source'
            : 'camera_motion';
      slotTag =
        typeof item['slotTag'] === 'string' && item['slotTag'].trim()
          ? item['slotTag'].trim()
          : `@Video ${rawIndex ?? vidIdx}`;
    } else if (rawRole === 'reference_audio') {
      audIdx += 1;
      apiRole = 'reference_audio';
      sourceType =
        typeof item['sourceType'] === 'string'
          ? (item['sourceType'] as MultimodalSourceType)
          : 'audio_voice';
      slotTag =
        typeof item['slotTag'] === 'string' && item['slotTag'].trim()
          ? item['slotTag'].trim()
          : `@Audio ${rawIndex ?? audIdx}`;
    } else if (rawRole === 'first_frame' || rawRole === 'last_frame') {
      imgIdx += 1;
      apiRole = rawRole;
      sourceType =
        typeof item['sourceType'] === 'string'
          ? (item['sourceType'] as MultimodalSourceType)
          : 'storyboard';
      slotTag =
        typeof item['slotTag'] === 'string' && item['slotTag'].trim()
          ? item['slotTag'].trim()
          : `@Image ${rawIndex ?? imgIdx}`;
    } else {
      imgIdx += 1;
      apiRole = 'reference_image';
      sourceType =
        typeof item['sourceType'] === 'string'
          ? (item['sourceType'] as MultimodalSourceType)
          : 'character';
      slotTag =
        typeof item['slotTag'] === 'string' && item['slotTag'].trim()
          ? item['slotTag'].trim()
          : `@Image ${rawIndex ?? imgIdx}`;
    }

    const assignedJob =
      typeof item['assignedJob'] === 'string' && item['assignedJob'].trim()
        ? item['assignedJob'].trim()
        : typeof item['label'] === 'string' && item['label'].trim()
          ? item['label'].trim()
          : rawRole;

    const existingMeta =
      item['mediaMeta'] && typeof item['mediaMeta'] === 'object' && !Array.isArray(item['mediaMeta'])
        ? { ...(item['mediaMeta'] as Record<string, unknown>) }
        : {};
    for (const metaKey of [
      'format',
      'mimeType',
      'fileSizeBytes',
      'width',
      'height',
      'durationSec',
      'fps',
      'supportsHttpRange',
      'hasMoovFaststart',
      'containsRealHumanFace',
    ] as const) {
      if (item[metaKey] !== undefined && existingMeta[metaKey] === undefined) {
        existingMeta[metaKey] = item[metaKey];
      }
    }
    if (existingMeta['fileSizeBytes'] === undefined) {
      if (typeof item['sizeBytes'] === 'number' && Number.isFinite(item['sizeBytes'])) {
        existingMeta['fileSizeBytes'] = item['sizeBytes'];
      } else if (
        typeof existingMeta['sizeBytes'] === 'number' &&
        Number.isFinite(existingMeta['sizeBytes'])
      ) {
        existingMeta['fileSizeBytes'] = existingMeta['sizeBytes'];
      }
    }

    const isRealHumanFace =
      typeof item['isRealHumanFace'] === 'boolean'
        ? item['isRealHumanFace']
        : item['realHumanFacePolicy'] === 'unverified_real_photo' ||
            item['realHumanFacePolicy'] === 'asset_library_verified'
          ? true
          : undefined;

    result.push({
      slotTag,
      apiRole,
      sourceType,
      uri,
      assetId: typeof item['assetId'] === 'string' ? item['assetId'] : undefined,
      characterId: typeof item['characterId'] === 'string' ? item['characterId'] : undefined,
      assignedJob,
      ...(isRealHumanFace !== undefined ? { isRealHumanFace } : {}),
      ...(Object.keys(existingMeta).length > 0
        ? { mediaMeta: existingMeta as MultimodalRefSlot['mediaMeta'] }
        : {}),
    });
  }

  return result;
}

const NON_DRAFT_UPGRADE_MODES = new Set<SeedanceTaskMode>([
  'edit_video',
  'edit_audio',
  'extend_forward',
  'extend_backward',
  'seamless_transition',
  'white_model_render',
  'green_screen_render',
]);

function normalizeInlineEyeline(raw: unknown): EyelineDirection {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (
    s === 'l->r' ||
    s === 'right' ||
    s === 'right-level' ||
    s === 'right-up' ||
    s === 'right-down' ||
    s === 'screen-right' ||
    s === 'frame-right'
  ) {
    return 'L->R';
  }
  if (
    s === 'r->l' ||
    s === 'left' ||
    s === 'left-level' ||
    s === 'left-up' ||
    s === 'left-down' ||
    s === 'screen-left' ||
    s === 'frame-left'
  ) {
    return 'R->L';
  }
  if (s === 'camera' || s === 'lens' || s === 'direct') return 'camera';
  if (s === 'up') return 'up';
  if (s === 'down') return 'down';
  if (s === 'off-camera-left') return 'off-camera-left';
  if (s === 'off-camera-right') return 'off-camera-right';
  return 'L->R';
}

function normalizeInlineFrameSide(raw: unknown): FrameSide {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (
    s === 'left' ||
    s === 'center' ||
    s === 'right' ||
    s === 'offscreen-left' ||
    s === 'offscreen-right'
  ) {
    return s;
  }
  return 'center';
}

function normalizeInlineFramePositions(
  raw: unknown,
  visualBible?: VisualBible
): FramePosition[] {
  if (!Array.isArray(raw)) return [];
  const positions: FramePosition[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const rawCharName =
      typeof rec['characterName'] === 'string' && rec['characterName'].trim()
        ? rec['characterName'].trim()
        : typeof rec['character'] === 'string' && rec['character'].trim()
          ? rec['character'].trim()
          : undefined;
    const rawCharId =
      typeof rec['characterId'] === 'string' && rec['characterId'].trim()
        ? rec['characterId'].trim()
        : undefined;
    if (!rawCharName && !rawCharId) continue;

    const matchedChar = visualBible?.characters.find(
      (c) =>
        (rawCharId && c.id === rawCharId) ||
        (rawCharName && c.name.toLowerCase() === rawCharName.toLowerCase())
    );
    const characterName = matchedChar?.name ?? rawCharName ?? rawCharId!;
    const characterId =
      matchedChar?.id ??
      rawCharId ??
      `char_${characterName.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`;

    positions.push({
      characterId,
      characterName,
      side: normalizeInlineFrameSide(rec['side'] ?? rec['frameSide']),
      eyeline: normalizeInlineEyeline(rec['eyeline']),
      ...(typeof rec['offscreenTarget'] === 'string'
        ? { offscreenTarget: rec['offscreenTarget'] }
        : {}),
      ...(typeof rec['breakFourthWall'] === 'boolean'
        ? { breakFourthWall: rec['breakFourthWall'] }
        : {}),
      ...(typeof rec['characterMovesAcrossFrame'] === 'boolean'
        ? { characterMovesAcrossFrame: rec['characterMovesAcrossFrame'] }
        : {}),
    });
  }
  return positions;
}

function buildGatewayProfileOverride(
  raw: unknown
): Partial<ProviderProfileOverride> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const existingCap =
    obj['maxReferencesCap'] &&
    typeof obj['maxReferencesCap'] === 'object' &&
    !Array.isArray(obj['maxReferencesCap'])
      ? (obj['maxReferencesCap'] as Record<string, unknown>)
      : undefined;

  const total =
    typeof obj['maxTotalRefs'] === 'number' && Number.isFinite(obj['maxTotalRefs'])
      ? obj['maxTotalRefs']
      : typeof existingCap?.['total'] === 'number' && Number.isFinite(existingCap['total'])
        ? (existingCap['total'] as number)
        : undefined;
  const images =
    typeof obj['maxImages'] === 'number' && Number.isFinite(obj['maxImages'])
      ? obj['maxImages']
      : typeof existingCap?.['images'] === 'number' && Number.isFinite(existingCap['images'])
        ? (existingCap['images'] as number)
        : undefined;
  const videos =
    typeof obj['maxVideos'] === 'number' && Number.isFinite(obj['maxVideos'])
      ? obj['maxVideos']
      : typeof existingCap?.['videos'] === 'number' && Number.isFinite(existingCap['videos'])
        ? (existingCap['videos'] as number)
        : undefined;
  const audios =
    typeof obj['maxAudios'] === 'number' && Number.isFinite(obj['maxAudios'])
      ? obj['maxAudios']
      : typeof existingCap?.['audios'] === 'number' && Number.isFinite(existingCap['audios'])
        ? (existingCap['audios'] as number)
        : undefined;

  const maxReferencesCap: ProviderProfileOverride['maxReferencesCap'] =
    total !== undefined || images !== undefined || videos !== undefined || audios !== undefined
      ? {
          ...(total !== undefined ? { total } : {}),
          ...(images !== undefined ? { images } : {}),
          ...(videos !== undefined ? { videos } : {}),
          ...(audios !== undefined ? { audios } : {}),
        }
      : undefined;

  const override: Partial<ProviderProfileOverride> = {
    ...(typeof obj['providerId'] === 'string' ? { providerId: obj['providerId'] } : {}),
    ...(typeof obj['displayName'] === 'string' ? { displayName: obj['displayName'] } : {}),
    ...(maxReferencesCap ? { maxReferencesCap } : {}),
    ...(typeof obj['supportsDraftModeOverride'] === 'boolean'
      ? { supportsDraftModeOverride: obj['supportsDraftModeOverride'] }
      : {}),
    ...(typeof obj['enforcesRealFaceAssetLibrary'] === 'boolean'
      ? { enforcesRealFaceAssetLibrary: obj['enforcesRealFaceAssetLibrary'] }
      : {}),
  };

  return Object.keys(override).length > 0 ? override : undefined;
}

function applyShotOverrides(
  baseShot: Shot,
  rawInput: Record<string, unknown> | undefined,
  baseGlobalStyle: GlobalStyle,
  mode: 'compile' | 'validate',
  visualBible?: VisualBible
): {
  shot: Shot;
  profileIdOverride?: string;
  effectiveGlobalStyle: GlobalStyle;
  requestedRatio?: AspectRatio;
  requestedResolution?: Resolution;
  explicitGenerateAudio?: boolean;
  hasInlineOverrides: boolean;
  explicitDraft: boolean;
  explicitDraftTaskId: boolean;
} {
  const shot = deepClone(baseShot);
  const effectiveGlobalStyle = deepClone(baseGlobalStyle);

  if (!rawInput) {
    if (mode === 'compile') {
      shot.apiPayload = undefined;
    }
    return {
      shot,
      effectiveGlobalStyle,
      hasInlineOverrides: false,
      explicitDraft: false,
      explicitDraftTaskId: false,
    };
  }

  const profileIdOverride =
    typeof rawInput['modelProfileId'] === 'string' && rawInput['modelProfileId'].trim()
      ? rawInput['modelProfileId'].trim()
      : typeof rawInput['modelProfile'] === 'string' && rawInput['modelProfile'].trim()
        ? rawInput['modelProfile'].trim()
        : typeof rawInput['model'] === 'string' && rawInput['model'].trim()
          ? rawInput['model'].trim()
          : undefined;

  const rawTaskMode = rawInput['seedanceTaskMode'] ?? rawInput['taskMode'];
  let explicitTaskMode = false;
  if (typeof rawTaskMode === 'string') {
    const parsedMode = SeedanceTaskModeSchema.safeParse(rawTaskMode);
    if (parsedMode.success) {
      shot.seedanceTaskMode = parsedMode.data;
      explicitTaskMode = true;
    }
  }

  let requestedResolution: Resolution | undefined;
  if (typeof rawInput['resolution'] === 'string') {
    const parsedRes = ResolutionSchema.safeParse(rawInput['resolution'].trim().toLowerCase());
    if (parsedRes.success) {
      requestedResolution = parsedRes.data;
      effectiveGlobalStyle.resolution = parsedRes.data;
    }
  }

  let requestedRatio: AspectRatio | undefined;
  const rawRatio = rawInput['ratio'] ?? rawInput['aspectRatio'];
  if (typeof rawRatio === 'string') {
    const parsedRatio = AspectRatioSchema.safeParse(rawRatio.trim());
    if (parsedRatio.success) {
      requestedRatio = parsedRatio.data;
      if (parsedRatio.data !== 'adaptive') {
        effectiveGlobalStyle.aspectRatio = parsedRatio.data;
      }
    }
  }

  const returnLastFrame = rawInput['return_last_frame'] ?? rawInput['returnLastFrame'];
  if (typeof returnLastFrame === 'boolean') {
    shot.continuity.returnLastFrame = returnLastFrame;
  }

  if (typeof rawInput['chainFromPreviousShotId'] === 'string') {
    shot.continuity.chainFromPreviousShotId = rawInput['chainFromPreviousShotId'];
  }

  const rawContainer =
    rawInput['output_format'] ?? rawInput['outputFormat'] ?? rawInput['outputContainer'];
  if (typeof rawContainer === 'string') {
    const parsedContainer = SeedanceOutputFormatSchema.safeParse(rawContainer.trim().toLowerCase());
    if (parsedContainer.success) {
      shot.outputContainer = parsedContainer.data;
    }
  }

  if (typeof rawInput['endState'] === 'string') {
    shot.continuity.endState = rawInput['endState'];
  }
  if (typeof rawInput['startState'] === 'string') {
    shot.continuity.startState = rawInput['startState'];
  }

  let hasContinuityOverride = false;
  if (typeof rawInput['shotSize'] === 'string') {
    const parsedSize = ShotSizeSchema.safeParse(rawInput['shotSize'].trim().toUpperCase());
    if (parsedSize.success) {
      shot.shotSize = parsedSize.data;
      hasContinuityOverride = true;
    }
  }
  if (typeof rawInput['cameraAngle'] === 'string') {
    const parsedAngle = CameraAngleSchema.safeParse(rawInput['cameraAngle'].trim().toLowerCase());
    if (parsedAngle.success) {
      shot.cameraAngle = parsedAngle.data;
      hasContinuityOverride = true;
    }
  }
  if (
    typeof rawInput['cameraAzimuthDeg'] === 'number' &&
    Number.isFinite(rawInput['cameraAzimuthDeg'])
  ) {
    shot.cameraAzimuthDeg = Math.max(0, Math.min(360, rawInput['cameraAzimuthDeg']));
    hasContinuityOverride = true;
  }
  if (typeof rawInput['cameraZoneSide'] === 'string') {
    const parsedZone = CameraZoneSideSchema.safeParse(rawInput['cameraZoneSide'].trim().toUpperCase());
    if (parsedZone.success) {
      shot.cameraZoneSide = parsedZone.data;
      hasContinuityOverride = true;
    }
  }
  if (Array.isArray(rawInput['framePositions'])) {
    shot.continuity.framePositions = normalizeInlineFramePositions(
      rawInput['framePositions'],
      visualBible
    );
    hasContinuityOverride = true;
  }

  const hasMultimodalOverride = Array.isArray(rawInput['multimodalRefs']);
  if (hasMultimodalOverride) {
    const normalizedRefs = normalizeInlineMultimodalRefs(
      rawInput['multimodalRefs'] as unknown[],
      shot.seedanceTaskMode
    );
    shot.multimodalRefs = normalizedRefs;
    if (!explicitTaskMode) {
      const hasFirst = normalizedRefs.some((r) => r.apiRole === 'first_frame');
      const hasLast = normalizedRefs.some((r) => r.apiRole === 'last_frame');
      const hasWhiteModel = normalizedRefs.some((r) => r.sourceType === 'white_model');
      const hasGreenScreen = normalizedRefs.some((r) => r.sourceType === 'green_screen');
      const hasRefVideo = normalizedRefs.some((r) => r.apiRole === 'reference_video');
      if (hasWhiteModel) {
        shot.seedanceTaskMode = 'white_model_render';
      } else if (hasGreenScreen) {
        shot.seedanceTaskMode = 'green_screen_render';
      } else if (hasFirst && hasLast) {
        shot.seedanceTaskMode = 'first_last_frame_i2v';
      } else if (hasFirst) {
        shot.seedanceTaskMode = 'first_frame_i2v';
      } else if (
        !hasRefVideo &&
        (shot.seedanceTaskMode === 'white_model_render' ||
          shot.seedanceTaskMode === 'green_screen_render' ||
          shot.seedanceTaskMode === 'edit_video' ||
          shot.seedanceTaskMode === 'edit_audio' ||
          shot.seedanceTaskMode === 'extend_forward' ||
          shot.seedanceTaskMode === 'extend_backward' ||
          shot.seedanceTaskMode === 'seamless_transition')
      ) {
        shot.seedanceTaskMode = normalizedRefs.length > 0 ? 'omni_r2v' : 't2v';
      }
    }
  }

  const effectiveIsEditMode =
    shot.seedanceTaskMode === 'edit_video' || shot.seedanceTaskMode === 'edit_audio';
  const effectiveIsNonDraftMode = NON_DRAFT_UPGRADE_MODES.has(shot.seedanceTaskMode);

  const rawDuration = rawInput['durationSec'] ?? rawInput['duration'];
  let durationChanged = false;
  if (typeof rawDuration === 'number' && Number.isFinite(rawDuration)) {
    const rounded = Math.round(rawDuration);
    if (mode === 'compile' && effectiveIsEditMode && rounded === -1) {
      // buildSeedanceTaskFromShot already emits duration: -1 for edit modes;
      // keep positive shot.durationSec intact so -1 never bleeds into subsequent non-edit modes.
      if (shot.durationSec <= 0) {
        shot.durationSec = baseShot.durationSec > 0 ? baseShot.durationSec : 5;
      }
    } else {
      if (rounded !== shot.durationSec) {
        durationChanged = true;
      }
      shot.durationSec = rounded;
    }
  } else if (!effectiveIsEditMode && shot.durationSec <= 0) {
    shot.durationSec = baseShot.durationSec > 0 ? baseShot.durationSec : 5;
    durationChanged = true;
  }

  const rawDraft = rawInput['draft'] ?? rawInput['draftMode'];
  const rawDraftTaskId = rawInput['draft_task_id'] ?? rawInput['draftTaskId'];
  const explicitDraft = typeof rawDraft === 'boolean';
  const explicitDraftTaskId = typeof rawDraftTaskId === 'string' || rawDraftTaskId === null;

  const rawBeats = Array.isArray(rawInput['timedBeats'])
    ? (rawInput['timedBeats'] as unknown[])
    : Array.isArray(rawInput['beats'])
      ? (rawInput['beats'] as unknown[])
      : undefined;

  const hasTopAudioOrSub =
    rawInput['dialogue'] !== undefined ||
    rawInput['sfx'] !== undefined ||
    rawInput['music'] !== undefined ||
    rawInput['subtitles'] !== undefined;

  const rawPrompt = typeof rawInput['prompt'] === 'string' ? rawInput['prompt'] : undefined;
  const rawCompiledPrompt =
    typeof rawInput['compiledPrompt'] === 'string' ? rawInput['compiledPrompt'] : undefined;
  const rawEditRange =
    typeof rawInput['editTimestampRange'] === 'string'
      ? rawInput['editTimestampRange'].trim()
      : undefined;

  const explicitGenerateAudio =
    typeof rawInput['generate_audio'] === 'boolean'
      ? rawInput['generate_audio']
      : typeof rawInput['generateAudio'] === 'boolean'
        ? rawInput['generateAudio']
        : undefined;

  const hasInlineOverrides =
    rawTaskMode !== undefined ||
    rawDuration !== undefined ||
    rawInput['resolution'] !== undefined ||
    rawRatio !== undefined ||
    returnLastFrame !== undefined ||
    rawInput['chainFromPreviousShotId'] !== undefined ||
    rawDraft !== undefined ||
    rawDraftTaskId !== undefined ||
    rawContainer !== undefined ||
    rawInput['endState'] !== undefined ||
    rawInput['startState'] !== undefined ||
    hasContinuityOverride ||
    rawInput['previousShot'] !== undefined ||
    hasMultimodalOverride ||
    (rawBeats !== undefined && rawBeats.length > 0) ||
    hasTopAudioOrSub ||
    rawPrompt !== undefined ||
    rawCompiledPrompt !== undefined ||
    rawEditRange !== undefined ||
    explicitGenerateAudio !== undefined;

  if (typeof rawDraft === 'boolean') {
    shot.draftMode = rawDraft;
  } else if (
    (requestedResolution !== undefined && requestedResolution !== '480p') ||
    explicitTaskMode ||
    effectiveIsNonDraftMode ||
    rawDraftTaskId !== undefined
  ) {
    shot.draftMode = false;
  }

  if (typeof rawDraftTaskId === 'string') {
    shot.draftTaskId = rawDraftTaskId;
  } else if (rawDraftTaskId === null) {
    shot.draftTaskId = undefined;
  } else if (rawDraft === true || effectiveIsNonDraftMode || hasInlineOverrides) {
    shot.draftTaskId = undefined;
  }

  if (rawBeats && rawBeats.length > 0) {
    const totalDur = Math.max(4, shot.durationSec > 0 ? shot.durationSec : 8);
    const beatCount = rawBeats.length;
    shot.timedBeats = rawBeats.map((rawBeat, idx) => {
      const rec =
        rawBeat && typeof rawBeat === 'object' && !Array.isArray(rawBeat)
          ? (rawBeat as Record<string, unknown>)
          : {};
      const defaultStart = Math.round((idx * totalDur) / beatCount);
      const defaultEnd =
        idx === beatCount - 1
          ? totalDur
          : Math.max(defaultStart + 1, Math.round(((idx + 1) * totalDur) / beatCount));
      const startSec =
        typeof rec['startSec'] === 'number' && Number.isFinite(rec['startSec'])
          ? Math.max(0, Math.round(rec['startSec']))
          : defaultStart;
      const endSec =
        typeof rec['endSec'] === 'number' && Number.isFinite(rec['endSec'])
          ? Math.max(startSec + 1, Math.round(rec['endSec']))
          : defaultEnd;
      const action =
        typeof rec['action'] === 'string'
          ? rec['action']
          : typeof rec['description'] === 'string'
            ? rec['description']
            : typeof rawBeat === 'string'
              ? rawBeat
              : '';
      return {
        startSec,
        endSec,
        action,
        camera: typeof rec['camera'] === 'string' ? rec['camera'] : undefined,
        dialogue: normalizeDialogueEntries(rec['dialogue']),
        sfx: Array.isArray(rec['sfx']) ? rec['sfx'].map(String) : [],
        music: typeof rec['music'] === 'string' ? rec['music'] : undefined,
        subtitles: Array.isArray(rec['subtitles']) ? rec['subtitles'].map(String) : [],
      };
    });
  } else if (durationChanged && shot.durationSec > 0 && shot.timedBeats.length > 0) {
    shot.timedBeats = clampTimedBeatsToDuration(shot.timedBeats, shot.durationSec);
  }

  if (hasTopAudioOrSub) {
    if (shot.timedBeats.length === 0) {
      shot.timedBeats = [
        {
          startSec: 0,
          endSec: Math.max(4, shot.durationSec > 0 ? shot.durationSec : 8),
          action: shot.description || 'Primary shot action.',
          dialogue: [],
          sfx: [],
          subtitles: [],
        },
      ];
    }
    const firstBeat = shot.timedBeats[0]!;
    if (rawInput['dialogue'] !== undefined) {
      firstBeat.dialogue = normalizeDialogueEntries(rawInput['dialogue']);
    }
    if (Array.isArray(rawInput['sfx'])) {
      firstBeat.sfx = rawInput['sfx'].map(String);
    } else if (typeof rawInput['sfx'] === 'string' && rawInput['sfx'].trim()) {
      firstBeat.sfx = [rawInput['sfx'].trim()];
    }
    if (typeof rawInput['music'] === 'string') {
      firstBeat.music = rawInput['music'];
    }
    if (Array.isArray(rawInput['subtitles'])) {
      firstBeat.subtitles = rawInput['subtitles'].map(String);
    } else if (typeof rawInput['subtitles'] === 'string' && rawInput['subtitles'].trim()) {
      firstBeat.subtitles = [rawInput['subtitles'].trim()];
    }
  }

  if (rawPrompt !== undefined || rawEditRange !== undefined) {
    const baseDesc = rawPrompt ?? shot.description;
    shot.description = rawEditRange ? `[${rawEditRange}] ${baseDesc}` : baseDesc;
    if (!(rawBeats && rawBeats.length > 0)) {
      if (rawPrompt !== undefined) {
        const existingFirst = shot.timedBeats[0];
        shot.timedBeats = [
          {
            startSec: 0,
            endSec: Math.max(1, Math.round(shot.durationSec > 0 ? shot.durationSec : 6)),
            action: shot.description,
            camera: existingFirst?.camera,
            dialogue: hasTopAudioOrSub && existingFirst ? existingFirst.dialogue : [],
            sfx: hasTopAudioOrSub && existingFirst ? existingFirst.sfx : [],
            music: hasTopAudioOrSub && existingFirst ? existingFirst.music : undefined,
            subtitles: hasTopAudioOrSub && existingFirst ? existingFirst.subtitles : [],
          },
        ];
      } else if (rawEditRange !== undefined && shot.timedBeats.length > 0) {
        shot.timedBeats[0] = {
          ...shot.timedBeats[0]!,
          action: `[${rawEditRange}] ${shot.timedBeats[0]!.action}`,
        };
      }
    }
  }

  if (mode === 'validate') {
    if (rawCompiledPrompt !== undefined) {
      shot.compiledPrompt = rawCompiledPrompt;
    } else if (rawPrompt !== undefined) {
      shot.compiledPrompt = rawEditRange ? `[${rawEditRange}] ${rawPrompt}` : rawPrompt;
    } else if (rawBeats && rawBeats.length > 0) {
      shot.compiledPrompt = '';
    } else if (hasMultimodalOverride) {
      // Clear stale compiled prompt and description on the cloned validation copy so
      // prior @-tags or trigger verbs cannot bleed into linter.ts:getEffectivePrompt.
      shot.compiledPrompt = '';
      shot.description = '';
    }
  } else if (rawCompiledPrompt !== undefined) {
    shot.compiledPrompt = rawCompiledPrompt;
  } else if (rawPrompt !== undefined) {
    shot.compiledPrompt = rawEditRange ? `[${rawEditRange}] ${rawPrompt}` : rawPrompt;
  } else if (rawBeats && rawBeats.length > 0) {
    shot.compiledPrompt = '';
  }

  // Always clear stale apiPayload on compile or when inline overrides mutate payload/prompt fields
  if (
    mode === 'compile' ||
    requestedRatio !== undefined ||
    requestedResolution !== undefined ||
    durationChanged ||
    rawDuration !== undefined ||
    explicitTaskMode ||
    rawDraft !== undefined ||
    rawDraftTaskId !== undefined ||
    rawContainer !== undefined ||
    hasMultimodalOverride ||
    explicitGenerateAudio !== undefined ||
    rawPrompt !== undefined ||
    rawCompiledPrompt !== undefined ||
    rawEditRange !== undefined ||
    Boolean(rawBeats && rawBeats.length > 0) ||
    hasTopAudioOrSub
  ) {
    shot.apiPayload = undefined;
  }

  return {
    shot,
    profileIdOverride,
    effectiveGlobalStyle,
    requestedRatio,
    requestedResolution,
    explicitGenerateAudio,
    hasInlineOverrides,
    explicitDraft,
    explicitDraftTaskId,
  };
}

function inferKindFromMime(mimeType: string): MediaKind {
  const lower = mimeType.toLowerCase();
  if (lower.startsWith('video/')) return 'video';
  if (lower.startsWith('audio/')) return 'audio';
  return 'image';
}

function inferMimeFromFilename(filename: string, kind?: MediaKind): string {
  const ext = path.extname(filename).toLowerCase();
  switch (ext) {
    case '.png':
      return 'image/png';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.webp':
      return 'image/webp';
    case '.svg':
      return 'image/svg+xml';
    case '.mp4':
      return 'video/mp4';
    case '.mov':
      return 'video/quicktime';
    case '.webm':
      return 'video/webm';
    case '.wav':
      return 'audio/wav';
    case '.mp3':
      return 'audio/mpeg';
    case '.flac':
      return 'audio/flac';
    case '.dawproject':
    case '.zip':
      return 'application/zip';
    case '.rpp':
      return 'text/plain; charset=utf-8';
    case '.mid':
    case '.midi':
      return 'audio/midi';
    case '.otio':
    case '.json':
      return 'application/json; charset=utf-8';
    case '.fcpxml':
    case '.xml':
      return 'application/xml; charset=utf-8';
    case '.edl':
    case '.srt':
      return 'text/plain; charset=utf-8';
    default:
      if (kind === 'video') return 'video/mp4';
      if (kind === 'audio') return 'audio/wav';
      return 'application/octet-stream';
  }
}

export class StudioService implements SeedanceToolExecutor {
  public readonly config: ResolvedStudioConfig;
  public readonly store: StudioStore;
  public readonly assetStorage: AssetStorage;
  public readonly workflowRegistry: WorkflowRegistry;
  public readonly mediaRegistry: MediaProviderRegistry;
  public readonly nleExporter: NLEExporter;
  public readonly ffmpegRenderer: FFmpegRenderer;
  public readonly dawExporter: DAWExporter;
  public readonly dawConnectors: DAWConnectorRegistry;
  public readonly chatComposer: DirectorChatComposer;
  public readonly locks: ProjectLockManager;

  private ffmpegProbeCache?: FfmpegProbeResult;
  private ffmpegProbePromise?: Promise<FfmpegProbeResult>;

  constructor(options: StudioServiceOptions) {
    this.config = options.config;
    this.store = new StudioStore(options.config.dbPath);
    this.assetStorage = new AssetStorage(options.config.assetsDir);
    this.locks = new ProjectLockManager();

    // Workflow registry: 10 built-ins + workflows/ disk discovery + SQLite custom workflows
    this.workflowRegistry = createDefaultWorkflowRegistry();
    hydrateWorkflowRegistry(
      this.workflowRegistry,
      options.config.workflowsDir,
      this.store.listCustomWorkflows()
    );

    // Media provider registry
    const baseUrl =
      options.config.publicBaseUrl ??
      `http://${options.config.host}:${options.config.port || 4173}`;
    this.mediaRegistry = createDefaultMediaProviderRegistry({
      outputDir: this.assetStorage.assetsDir,
      assetBaseUrl: '/api/assets-raw',
      env: options.config.env,
      fetch: options.mediaFetchImpl,
      antigravity: {
        ingestBaseUrl: baseUrl,
      },
      openai: {
        allowLocalhostUrls: true,
      },
    });

    this.nleExporter = new NLEExporter();
    this.ffmpegRenderer = new FFmpegRenderer();
    this.dawExporter = new DAWExporter({ nleExporter: this.nleExporter });
    this.dawConnectors = new DAWConnectorRegistry({ dawExporter: this.dawExporter });

    // Hydrate persisted DAW connectors from SQLite on startup!
    for (const entry of this.store.listAllDawConnectors()) {
      try {
        this.dawConnectors.register(entry.config);
      } catch {
        // Skip invalid stored connector
      }
    }

    // Multi-Provider LLM Director Chat Composer
    this.chatComposer = new DirectorChatComposer({
      store: this.store,
      env: options.config.env,
      fetchImpl: options.llmFetchImpl,
      runtime: {
        getProject: (projectId) => this.store.getProject(projectId),
        executeCanonicalTool: (name, args, ctx) => this.executeTool(name, args, ctx),
        listWorkflowIds: () => this.workflowRegistry.list().map((w) => w.metadata.id),
        saveUndoSnapshot: (projectId, project, chatMessageId) => {
          const snapshotId = generateId('snap');
          this.store.saveProjectSnapshot({
            snapshotId,
            projectId,
            chatMessageId,
            revision: project.revision,
            project,
            createdAt: new Date().toISOString(),
          });
          return snapshotId;
        },
        appendMessage: (projectId, msg) => this.store.appendChatMessage(projectId, msg),
        updateMessage: (projectId, msg) => this.store.updateChatMessage(projectId, msg),
        listMessages: (projectId) => this.store.listChatMessages(projectId),
      },
    });
  }

  public async getFfmpegProbe(): Promise<FfmpegProbeResult> {
    if (this.ffmpegProbeCache) return this.ffmpegProbeCache;
    if (!this.ffmpegProbePromise) {
      this.ffmpegProbePromise = probeFfmpeg().then((res) => {
        this.ffmpegProbeCache = res;
        return res;
      });
    }
    return this.ffmpegProbePromise;
  }

  public async getHealth(): Promise<{
    status: 'ok';
    ffmpegAvailable: boolean;
    ffprobeAvailable: boolean;
    ffmpegVersion?: string;
    version: string;
    providersReady: string[];
  }> {
    const [probe, providers] = await Promise.all([
      this.getFfmpegProbe(),
      this.mediaRegistry.listProviders(),
    ]);
    return {
      status: 'ok',
      ffmpegAvailable: probe.ffmpegAvailable,
      ffprobeAvailable: probe.ffprobeAvailable,
      ...(probe.ffmpegVersion ? { ffmpegVersion: probe.ffmpegVersion } : {}),
      version: '0.1.0',
      providersReady: providers.filter((p) => p.ready).map((p) => p.id),
    };
  }

  private assertProjectId(projectId: string): string {
    try {
      return assertSafePathSegment(projectId, 'projectId', /^[a-zA-Z0-9._-]+$/);
    } catch (err) {
      throw badRequest(err instanceof Error ? err.message : 'Invalid projectId', 'INVALID_ID');
    }
  }

  public requireProject(projectId: string): ScreenplayProject {
    const safeId = this.assertProjectId(projectId);
    const project = this.store.getProject(safeId);
    if (!project) {
      throw notFound(`Project not found: ${safeId}`);
    }
    return project;
  }

  /**
   * Rewrites an asset's URL to `/api/assets/${assetId}/content`, ensures its file
   * resides cleanly inside `assetsDir`, and persists it in SQLite.
   */
  public persistManagedAsset(asset: AssetRecord): AssetRecord {
    const copy = deepClone(asset);
    assertSafePathSegment(copy.assetId, 'assetId', /^[a-zA-Z0-9._-]+$/);
    copy.url = this.assetStorage.getContentUrl(copy.assetId);

    if (copy.localPath && existsSync(copy.localPath)) {
      const resolvedAssetsDir = path.resolve(this.assetStorage.assetsDir);
      const resolvedLocal = path.resolve(copy.localPath);
      if (
        resolvedLocal !== resolvedAssetsDir &&
        !resolvedLocal.startsWith(resolvedAssetsDir + path.sep)
      ) {
        const dest = assertContainedInDir(
          resolvedAssetsDir,
          path.join(resolvedAssetsDir, `${copy.assetId}_${sanitizeFilename(copy.filename)}`)
        );
        copyFileSync(resolvedLocal, dest);
        copy.localPath = dest;
      }
      copy.fileSizeBytes = statSync(copy.localPath).size;
    }

    return this.store.saveAsset(AssetRecordSchema.parse(copy));
  }

  private normalizeAndPersistJob(job: MediaJob): MediaJob {
    const copy = deepClone(job);
    if (copy.asset) {
      copy.asset = this.persistManagedAsset(copy.asset);
    }
    if (copy.lastFrameAsset) {
      copy.lastFrameAsset = this.persistManagedAsset(copy.lastFrameAsset);
    }
    return this.store.saveMediaJob(copy);
  }

  // ---------------------------------------------------------------------------
  // Projects CRUD
  // ---------------------------------------------------------------------------

  public createProject(input?: {
    title?: string;
    targetModelProfile?: string;
    formatSource?: ScreenplayProject['formatSource'];
    rawScreenplay?: string;
    globalStyle?: Partial<GlobalStyle>;
  }): ScreenplayProject {
    const id = generateId('proj');
    const now = new Date().toISOString();
    const title = input?.title?.trim() || 'Untitled Project';
    const targetModelProfile = input?.targetModelProfile?.trim() || 'seedance-2.5';
    // Validate model profile if provided
    resolveEffectiveProfile(targetModelProfile);

    const globalStyle = GlobalStyleSchema.parse(input?.globalStyle ?? {});
    const defaultTimeline = TimelineEngine.createDefault({
      projectId: id,
      name: `${title} Timeline`,
      fps: 24,
    }).getState();

    let project = ScreenplayProjectSchema.parse({
      id,
      title,
      createdAt: now,
      updatedAt: now,
      formatSource: input?.formatSource ?? 'fountain',
      rawScreenplay: input?.rawScreenplay,
      targetModelProfile,
      globalStyle,
      timeline: defaultTimeline,
    });

    project = this.store.createProject(project);

    if (input?.rawScreenplay && input.rawScreenplay.trim().length > 0) {
      const parsed = parseScreenplay(input.rawScreenplay, { format: 'auto' });
      const breakdown = extractScreenplayElements(parsed);
      const visualBible = buildVisualBible(parsed, breakdown);
      project.screenplayAst = parsed;
      project.formatSource = parsed.format === 'markdown' ? 'plaintext' : parsed.format;
      project.visualBible = visualBible;
      project.scenes = buildScenesFromAst(parsed, visualBible);
      project = this.store.saveProject(project, { bumpRevision: false });
    }

    return this.store.getProject(project.id) ?? project;
  }

  public listProjects(): ProjectSummary[] {
    return this.store.listProjects();
  }

  public getProjectState(
    projectId: string,
    options?: {
      includeAst?: boolean;
      includeShots?: boolean;
      includeTimeline?: boolean;
    }
  ): ScreenplayProject {
    const project = this.requireProject(projectId);
    const clone = deepClone(project);
    if (options?.includeAst === false) {
      delete clone.screenplayAst;
    }
    if (options?.includeShots === false) {
      clone.shots = [];
    }
    if (options?.includeTimeline === false) {
      delete clone.timeline;
    }
    return clone;
  }

  public async updateProject(
    projectId: string,
    patch: {
      title?: string;
      targetModelProfile?: string;
      rawScreenplay?: string;
      globalStyle?: Partial<GlobalStyle>;
      visualBible?: ScreenplayProject['visualBible'];
      scenes?: ScreenplayProject['scenes'];
      shots?: ScreenplayProject['shots'];
      activeWorkflowIds?: string[];
    }
  ): Promise<ScreenplayProject> {
    return this.locks.runExclusive(projectId, () => {
      const project = this.requireProject(projectId);
      if (patch.title !== undefined) {
        if (!patch.title.trim()) throw badRequest('title must be non-empty');
        project.title = patch.title.trim();
      }
      if (patch.targetModelProfile !== undefined) {
        const profile = resolveEffectiveProfile(patch.targetModelProfile);
        project.targetModelProfile = profile.id;
      }
      if (patch.rawScreenplay !== undefined) {
        project.rawScreenplay = patch.rawScreenplay;
      }
      if (patch.globalStyle !== undefined) {
        project.globalStyle = GlobalStyleSchema.parse({
          ...project.globalStyle,
          ...patch.globalStyle,
        });
      }
      if (patch.visualBible !== undefined) {
        project.visualBible = patch.visualBible;
      }
      if (patch.scenes !== undefined) {
        project.scenes = patch.scenes;
      }
      if (patch.shots !== undefined) {
        project.shots = patch.shots;
      }
      if (patch.activeWorkflowIds !== undefined) {
        project.activeWorkflowIds = patch.activeWorkflowIds;
      }

      const saved = this.store.saveProject(project);
      return this.store.getProject(saved.id) ?? saved;
    });
  }

  public async deleteProject(projectId: string): Promise<{ deleted: true; projectId: string }> {
    const safeId = this.assertProjectId(projectId);
    return this.locks.runExclusive(safeId, async () => {
      const projectConnectors = this.store.listDawConnectors(safeId);
      const result = this.store.deleteProject(safeId);
      if (!result.deleted) {
        throw notFound(`Project not found: ${safeId}`);
      }
      for (const asset of result.deletedAssets) {
        this.assetStorage.deleteAssetFile(asset);
      }
      await Promise.all(projectConnectors.map((c) => this.dawConnectors.unregister(c.id)));
      return { deleted: true, projectId: safeId };
    });
  }

  // ---------------------------------------------------------------------------
  // Screenplay, Shots, Compiler & Linter
  // ---------------------------------------------------------------------------

  public async parseProjectScreenplay(
    projectId: string,
    input: { content: string; format?: ScreenplayFormat | 'auto'; filename?: string }
  ) {
    if (!input.content || !input.content.trim()) {
      throw badRequest('Screenplay content must be non-empty');
    }
    return this.locks.runExclusive(projectId, () => {
      const project = this.requireProject(projectId);
      const ast = parseScreenplay(input.content, {
        format: input.format ?? 'auto',
        filename: input.filename,
      });
      const fatalErrors = ast.warnings.filter((w) => w.severity === 'error');
      if (fatalErrors.length > 0) {
        throw badRequest(
          `Malformed ${ast.format.toUpperCase()} screenplay: ${fatalErrors.map((e) => e.message).join('; ')}`,
          fatalErrors[0]?.code || 'SCREENPLAY_PARSE_ERROR',
          { warnings: fatalErrors }
        );
      }

      const breakdown = extractScreenplayElements(ast);
      const visualBible = buildVisualBible(ast, breakdown);

      project.rawScreenplay = input.content;
      project.screenplayAst = ast;
      project.formatSource = ast.format === 'markdown' ? 'plaintext' : ast.format;
      project.visualBible = visualBible;
      project.scenes = buildScenesFromAst(ast, visualBible);
      if (ast.titlePage?.title && project.title === 'Untitled Project') {
        project.title = ast.titlePage.title;
      }

      const saved = this.store.saveProject(project);
      const hydrated = this.store.getProject(saved.id) ?? saved;

      // Sanitize boneyard blocks, forced "@" character markers, & raw unstripped source
      // from HTTP parse response while preserving full rawScreenplay and screenplayAst in SQLite.
      const sanitizeForcedCharacterElement = (el: ScreenplayElement): ScreenplayElement =>
        el.type === 'character' && el.forced
          ? { ...el, rawText: el.rawText.replace(/^\s*@/, '') }
          : el;
      const sanitizedAst: ScreenplayAST = {
        ...ast,
        boneyardBlocks: [],
        elements: ast.elements.map(sanitizeForcedCharacterElement),
        scenes: ast.scenes.map((sc) => ({
          ...sc,
          elements: sc.elements.map(sanitizeForcedCharacterElement),
        })),
      };
      const responseProject = deepClone(hydrated);
      delete responseProject.rawScreenplay;
      responseProject.screenplayAst = sanitizedAst;

      return {
        projectId: hydrated.id,
        format: ast.format,
        ast: sanitizedAst,
        boneyardCount: ast.boneyardBlocks.length,
        scenes: hydrated.scenes,
        breakdown,
        visualBible,
        warnings: ast.warnings,
        fidelityReport: ast.fidelityReport,
        project: responseProject,
      };
    });
  }

  public async generateProjectShots(
    projectId: string,
    input?: {
      targetModel?: string;
      targetModelProfile?: string;
      providerId?: string;
      sceneIds?: string[];
      pacing?: string;
      audioMode?: AudioMode;
    }
  ) {
    return this.locks.runExclusive(projectId, () => {
      const project = this.requireProject(projectId);
      if (!project.screenplayAst) {
        throw badRequest(
          'Project has no parsed screenplay AST. Parse a screenplay first via POST /api/projects/:id/screenplay/parse.'
        );
      }

      const modelId =
        input?.targetModel ?? input?.targetModelProfile ?? project.targetModelProfile;
      const profile = resolveEffectiveProfile(modelId, input?.providerId);
      const audioMode = input?.audioMode ?? project.globalStyle.audioMode;

      const breakdown = generateShotBreakdown(project.screenplayAst, project.visualBible, {
        profile,
        targetModelProfile: profile.id,
        providerId: input?.providerId,
        audioMode,
        pacing: normalizePacing(input?.pacing),
        globalStyle: project.globalStyle,
        sceneIds: input?.sceneIds,
      });

      const spottingSheet = generateSpottingSheet({
        projectId: project.id,
        scenes: breakdown.scenes,
        shots: breakdown.shots,
        visualBible: project.visualBible,
        audioMode,
      });

      project.targetModelProfile = profile.id;
      project.scenes = breakdown.scenes;
      project.shots = breakdown.shots;
      project.spottingSheet = spottingSheet.cues;
      this.store.saveProject(project);

      return {
        projectId: project.id,
        modelProfileId: profile.id,
        scenes: breakdown.scenes,
        shots: breakdown.shots,
        floorplans: breakdown.floorplans,
        spottingSheet,
        continuityAudit: breakdown.continuityAudit,
        warnings: breakdown.warnings,
      };
    });
  }

  public async compileProjectShot(
    projectId: string,
    shotId: string,
    input?: {
      modelProfileId?: string;
      providerId?: string;
      audioMode?: AudioMode;
      autoWorkaround?: boolean;
      whiteModelTagStyle?: 'en' | 'zh';
      [key: string]: unknown;
    }
  ) {
    assertSafePathSegment(shotId, 'shotId', /^[a-zA-Z0-9._-]+$/);
    return this.locks.runExclusive(projectId, () => {
      const project = this.requireProject(projectId);
      const shotIdx = project.shots.findIndex((s) => s.shotId === shotId);
      if (shotIdx === -1) {
        throw notFound(`Shot not found: ${shotId}`);
      }

      const applied = applyShotOverrides(
        project.shots[shotIdx]!,
        input as Record<string, unknown> | undefined,
        project.globalStyle,
        'compile',
        project.visualBible
      );
      let shot = applied.shot;
      const effectiveGlobalStyle = applied.effectiveGlobalStyle;
      const profileId =
        applied.profileIdOverride ?? shot.modelProfileOverride ?? project.targetModelProfile;
      const gatewayOverride = buildGatewayProfileOverride(input?.['gatewayOverrides']);
      const profile = resolveEffectiveProfile(profileId, input?.providerId, gatewayOverride);
      if (!applied.explicitDraft && !profile.supportsDraftMode) {
        shot.draftMode = false;
        if (!applied.explicitDraftTaskId) {
          shot.draftTaskId = undefined;
        }
      }
      const audioMode = input?.audioMode ?? shot.audioModeOverride ?? effectiveGlobalStyle.audioMode;
      const scene = project.scenes.find((s) => s.sceneId === shot.sceneId);

      // F5: Wire applyReturnLastFrameChaining when chainFromPreviousShotId is configured
      let chainLinks: ShotChainLink[] = [];
      let chainErrors: LintIssue[] = [];
      let chainedPredecessorShot: Shot | undefined;
      if (shot.continuity.chainFromPreviousShotId) {
        const hasExplicitFirstFrame =
          Array.isArray(input?.['multimodalRefs']) &&
          shot.multimodalRefs.some((r) => r.apiRole === 'first_frame');
        const shotsWithOverride = project.shots.map((s, idx) => (idx === shotIdx ? shot : s));
        const shotsForChain = extractReachableChainSubgraph(shotsWithOverride, shot.shotId);
        const chainStrategy =
          input?.['framingStrategy'] === 'two_pass' || input?.autoWorkaround === false
            ? 'two_pass'
            : 'omni_workaround';
        const chainRes = applyReturnLastFrameChaining(
          shotsForChain,
          (s) =>
            s.shotId === shot.shotId
              ? profile
              : resolveEffectiveProfile(
                  s.modelProfileOverride ?? project.targetModelProfile,
                  input?.providerId,
                  gatewayOverride
                ),
          { conflictStrategy: chainStrategy }
        );
        chainErrors = chainRes.errors;
        chainLinks = chainRes.links.filter((l) => l.toShotId === shot.shotId);
        if (chainRes.errors.length === 0) {
          const prevId = shot.continuity.chainFromPreviousShotId;
          chainedPredecessorShot = chainRes.shots.find((s) => s.shotId === prevId);
          // When caller didn't explicitly supply a first_frame ref, bind predecessor's lastFrameUrl/chain URI
          if (!hasExplicitFirstFrame) {
            const updatedShot = chainRes.shots.find((s) => s.shotId === shot.shotId);
            if (updatedShot) {
              shot = updatedShot;
            }
          }
        }
      }

      let appliedAutoFixes: string[] | undefined;
      const explicitAutoFix = input?.['autoFix'] === true;
      const defaultE1Workaround = input?.autoWorkaround !== false;
      if (explicitAutoFix || defaultE1Workaround) {
        const preLint = lintSeedanceShot(shot, {
          profile,
          visualBible: project.visualBible,
          audioMode,
        });
        const shouldApplyAutoFix = explicitAutoFix
          ? preLint.issues.some((i) => i.autoFixable)
          : preLint.issues.some((i) => i.severity === 'error' && i.edgeCaseId === 'E1');
        if (shouldApplyAutoFix) {
          const fixed = autoFixSeedanceShot(shot, {
            profile,
            visualBible: project.visualBible,
            audioMode,
            framingStrategy: 'omni_workaround',
          });
          shot = fixed.shot;
          appliedAutoFixes = fixed.appliedRuleIds;
        }
      }

      let compiled = compileSeedancePrompt(shot, {
        profile,
        audioMode,
        visualBible: project.visualBible,
        scene,
        globalStyle: effectiveGlobalStyle,
        whiteModelTagStyle: input?.whiteModelTagStyle,
        omniFirstFrameSlotTag: shot.omniFirstFrameSlotTag,
      });

      let task = buildSeedanceTaskFromShot(shot, {
        profile,
        providerId: input?.providerId,
        audioMode,
        visualBible: project.visualBible,
        scene,
        globalStyle: effectiveGlobalStyle,
      });

      shot.compiledPrompt = compiled.compiledPrompt;
      shot.apiPayload = task.payload;

      let lintResult = lintSeedanceShot(shot, {
        profile,
        visualBible: project.visualBible,
        audioMode,
      });

      if (explicitAutoFix && lintResult.issues.some((i) => i.autoFixable)) {
        const postFixed = autoFixSeedanceShot(shot, {
          profile,
          visualBible: project.visualBible,
          audioMode,
          framingStrategy: 'omni_workaround',
        });
        if (postFixed.appliedRuleIds.length > 0) {
          shot = postFixed.shot;
          appliedAutoFixes = Array.from(
            new Set([...(appliedAutoFixes ?? []), ...postFixed.appliedRuleIds])
          );
          compiled = compileSeedancePrompt(shot, {
            profile,
            audioMode,
            visualBible: project.visualBible,
            scene,
            globalStyle: effectiveGlobalStyle,
            whiteModelTagStyle: input?.whiteModelTagStyle,
            omniFirstFrameSlotTag: shot.omniFirstFrameSlotTag,
          });
          task = buildSeedanceTaskFromShot(shot, {
            profile,
            providerId: input?.providerId,
            audioMode,
            visualBible: project.visualBible,
            scene,
            globalStyle: effectiveGlobalStyle,
          });
          shot.compiledPrompt = compiled.compiledPrompt;
          shot.apiPayload = task.payload;
          lintResult = lintSeedanceShot(shot, {
            profile,
            visualBible: project.visualBible,
            audioMode,
          });
        }
      }

      if (chainErrors.length > 0) {
        const mergedIssues = [...lintResult.issues, ...chainErrors];
        const errorCount = mergedIssues.filter((i) => i.severity === 'error').length;
        const warningCount = mergedIssues.filter((i) => i.severity === 'warning').length;
        const infoCount = mergedIssues.filter((i) => i.severity === 'info').length;
        lintResult = {
          ...lintResult,
          valid: errorCount === 0,
          errorCount,
          warningCount,
          infoCount,
          issues: mergedIssues,
        };
      }

      const rawCostEstimate = estimateShotTokenCost(
        {
          outputSeconds: task.payload.duration > 0 ? task.payload.duration : Math.max(4, shot.durationSec),
          resolution: task.payload.resolution,
          aspectRatio:
            task.payload.ratio === 'adaptive' ? effectiveGlobalStyle.aspectRatio : task.payload.ratio,
          multimodalRefs: shot.multimodalRefs,
          generateAudio: task.payload.generate_audio,
        },
        profile
      );
      const costEstimate = {
        ...rawCostEstimate,
        tokens: rawCostEstimate.billedTokens,
        estimatedTokens: rawCostEstimate.billedTokens,
        totalTokens: rawCostEstimate.billedTokens,
        cost: rawCostEstimate.estimatedUsd,
      };

      if (!applied.hasInlineOverrides) {
        // Persist compiled output only for standard compiles of the persisted base shot.
        // Transient inline-override compiles must not write split-brain compiledPrompt/apiPayload
        // onto the base shot in SQLite.
        shot.lintResults = lintResult.issues;
        project.shots[shotIdx] = shot;
        if (chainedPredecessorShot) {
          const prevIdx = project.shots.findIndex(
            (s) => s.shotId === chainedPredecessorShot!.shotId
          );
          if (prevIdx !== -1 && prevIdx !== shotIdx) {
            project.shots[prevIdx] = chainedPredecessorShot;
          }
        }
        this.store.saveProject(project);
      }

      return {
        shotId: shot.shotId,
        modelProfileId: profile.id,
        compiledPrompt: compiled.compiledPrompt,
        layers: compiled.layers,
        apiPayload: task.payload,
        mediaRequest: task.mediaRequest,
        lintResult,
        costEstimate,
        realFaceReport: task.realFaceReport,
        ...(chainLinks.length > 0 ? { chainLinks } : {}),
        ...(appliedAutoFixes ? { appliedAutoFixes } : {}),
      };
    });
  }

  public async validateProjectShot(
    projectId: string,
    shotId: string,
    input?: {
      modelProfileId?: string;
      providerId?: string;
      audioMode?: AudioMode;
      autoFix?: boolean;
      framingStrategy?: 'omni_workaround' | 'two_pass';
      [key: string]: unknown;
    }
  ) {
    assertSafePathSegment(shotId, 'shotId', /^[a-zA-Z0-9._-]+$/);
    return this.locks.runExclusive(projectId, () => {
      const project = this.requireProject(projectId);
      const shotIdx = project.shots.findIndex((s) => s.shotId === shotId);
      if (shotIdx === -1) {
        throw notFound(`Shot not found: ${shotId}`);
      }

      const applied = applyShotOverrides(
        project.shots[shotIdx]!,
        input as Record<string, unknown> | undefined,
        project.globalStyle,
        'validate',
        project.visualBible
      );
      let shot = applied.shot;
      const effectiveGlobalStyle = applied.effectiveGlobalStyle;
      const profileId =
        applied.profileIdOverride ?? shot.modelProfileOverride ?? project.targetModelProfile;
      const gatewayOverride = buildGatewayProfileOverride(input?.['gatewayOverrides']);
      const profile = resolveEffectiveProfile(profileId, input?.providerId, gatewayOverride);
      if (
        shot.apiPayload?.model &&
        shot.apiPayload.model !== profile.id &&
        shot.apiPayload.model !== profile.effectiveModelId
      ) {
        shot.apiPayload = undefined;
      }
      if (!applied.explicitDraft && !profile.supportsDraftMode) {
        shot.draftMode = false;
        if (!applied.explicitDraftTaskId) {
          shot.draftTaskId = undefined;
        }
        if (shot.apiPayload) {
          delete shot.apiPayload.draft;
          if (!applied.explicitDraftTaskId) {
            delete shot.apiPayload.draft_task_id;
          }
        }
      }
      const audioMode = input?.audioMode ?? shot.audioModeOverride ?? effectiveGlobalStyle.audioMode;

      if (
        applied.requestedRatio !== undefined ||
        applied.requestedResolution !== undefined ||
        applied.explicitGenerateAudio !== undefined
      ) {
        shot.apiPayload = {
          model: profile.effectiveModelId,
          content: [{ type: 'text', text: shot.compiledPrompt || shot.description || 'Shot' }],
          ratio: applied.requestedRatio ?? effectiveGlobalStyle.aspectRatio,
          duration: shot.durationSec,
          resolution: applied.requestedResolution ?? effectiveGlobalStyle.resolution,
          output_format: shot.outputContainer ?? 'mp4',
          generate_audio: applied.explicitGenerateAudio ?? audioMode !== 'silent_for_daw',
          ...(shot.continuity.returnLastFrame !== undefined
            ? { return_last_frame: shot.continuity.returnLastFrame }
            : {}),
          ...(shot.draftMode ? { draft: true } : {}),
          ...(shot.draftTaskId ? { draft_task_id: shot.draftTaskId } : {}),
        };
      }

      // F5: Validate return_last_frame chain (cycles, dangling predecessor, unsupported profile)
      let chainErrors: LintIssue[] = [];
      let chainLinks: ShotChainLink[] = [];
      let chainedPredecessorShot: Shot | undefined;
      if (shot.continuity.chainFromPreviousShotId) {
        const shotsWithOverride = project.shots.map((s, idx) => (idx === shotIdx ? shot : s));
        const shotsForChain = extractReachableChainSubgraph(shotsWithOverride, shot.shotId);
        const chainRes = applyReturnLastFrameChaining(
          shotsForChain,
          (s) =>
            s.shotId === shot.shotId
              ? profile
              : resolveEffectiveProfile(
                  s.modelProfileOverride ?? project.targetModelProfile,
                  input?.providerId,
                  gatewayOverride
                ),
          { conflictStrategy: input?.framingStrategy ?? 'omni_workaround' }
        );
        chainErrors = chainRes.errors;
        chainLinks = chainRes.links.filter((l) => l.toShotId === shot.shotId);
        if (chainRes.errors.length === 0 && input?.autoFix) {
          const hasExplicitFirstFrame =
            Array.isArray(input?.['multimodalRefs']) &&
            shot.multimodalRefs.some((r) => r.apiRole === 'first_frame');
          const prevId = shot.continuity.chainFromPreviousShotId;
          chainedPredecessorShot = chainRes.shots.find((s) => s.shotId === prevId);
          if (!hasExplicitFirstFrame) {
            const updatedShot = chainRes.shots.find((s) => s.shotId === shot.shotId);
            if (updatedShot) {
              shot = updatedShot;
            }
          }
        }
      }

      let fixedShot: typeof shot | undefined;
      let appliedRuleIds: string[] | undefined;

      if (input?.autoFix) {
        const fixed = autoFixSeedanceShot(shot, {
          profile,
          visualBible: project.visualBible,
          audioMode,
          framingStrategy: input.framingStrategy ?? 'omni_workaround',
        });
        shot = fixed.shot;
        fixedShot = fixed.shot;
        appliedRuleIds = fixed.appliedRuleIds;
        if (!applied.hasInlineOverrides) {
          project.shots[shotIdx] = shot;
          if (chainedPredecessorShot) {
            const prevIdx = project.shots.findIndex(
              (s) => s.shotId === chainedPredecessorShot!.shotId
            );
            if (prevIdx !== -1 && prevIdx !== shotIdx) {
              project.shots[prevIdx] = chainedPredecessorShot;
            }
          }
          this.store.saveProject(project);
        }
      }

      const lint = lintSeedanceShot(shot, {
        profile,
        visualBible: project.visualBible,
        audioMode,
      });

      const rawPrevShot =
        input?.['previousShot'] &&
        typeof input['previousShot'] === 'object' &&
        !Array.isArray(input['previousShot'])
          ? (input['previousShot'] as Record<string, unknown>)
          : undefined;

      let continuityIssues;
      if (rawPrevShot) {
        const prevShotId =
          typeof rawPrevShot['shotId'] === 'string' && rawPrevShot['shotId'].trim()
            ? rawPrevShot['shotId'].trim()
            : undefined;
        const basePrev =
          (prevShotId ? project.shots.find((s) => s.shotId === prevShotId) : undefined) ??
          (shotIdx > 0 ? project.shots[shotIdx - 1] : undefined) ??
          shot;
        const prevApplied = applyShotOverrides(
          basePrev,
          rawPrevShot,
          project.globalStyle,
          'validate',
          project.visualBible
        );
        const prevShot = prevApplied.shot;
        const currShotForAudit = deepClone(shot);

        prevShot.sceneId = currShotForAudit.sceneId;
        prevShot.orderIndex = 0;
        currShotForAudit.orderIndex = 1;
        if (prevShot.shotId === currShotForAudit.shotId) {
          prevShot.shotId = `${currShotForAudit.shotId}_prev`;
        }
        prevShot.isNeutralAxisBridge = false;
        currShotForAudit.isNeutralAxisBridge = false;
        if (
          prevShot.coverageRole === 'insert' ||
          prevShot.coverageRole === 'cutaway' ||
          prevShot.coverageRole === 'establishing'
        ) {
          prevShot.coverageRole = 'single_mcu';
        }
        if (
          currShotForAudit.coverageRole === 'insert' ||
          currShotForAudit.coverageRole === 'cutaway' ||
          currShotForAudit.coverageRole === 'establishing'
        ) {
          currShotForAudit.coverageRole = 'single_mcu';
        }
        if (
          typeof rawPrevShot['cameraAngle'] === 'string' &&
          typeof input?.['cameraAngle'] === 'string' &&
          rawPrevShot['cameraAngle'].trim().toLowerCase() ===
            input['cameraAngle'].trim().toLowerCase() &&
          rawPrevShot['cameraAzimuthDeg'] === undefined &&
          input?.['cameraAzimuthDeg'] === undefined
        ) {
          currShotForAudit.cameraAzimuthDeg = prevShot.cameraAzimuthDeg;
        }

        const continuity = auditShotContinuity(
          project.scenes,
          [prevShot, currShotForAudit],
          profile
        );
        continuityIssues = continuity.issues.filter((i) => i.shotId === currShotForAudit.shotId);
      } else {
        const shotsForAudit = project.shots.map((s, idx) => (idx === shotIdx ? shot : s));
        const continuity = auditShotContinuity(project.scenes, shotsForAudit, profile);
        continuityIssues = continuity.issues.filter(
          (i) => i.shotId === shot.shotId || (!i.shotId && i.sceneId === shot.sceneId)
        );
      }

      const mappedContinuityIssues: LintIssue[] = continuityIssues.map((ci) => ({
        ruleId: ci.code,
        severity: ci.severity,
        field: 'continuity',
        shotId: ci.shotId,
        sceneId: ci.sceneId,
        message: ci.message,
        remediation: ci.suggestedFix,
        autoFixable: false,
      }));

      const errors = [
        ...lint.issues.filter((i) => i.severity === 'error'),
        ...chainErrors.filter((i) => i.severity === 'error'),
        ...mappedContinuityIssues.filter((i) => i.severity === 'error'),
      ];
      const warnings = [
        ...lint.issues.filter((i) => i.severity === 'warning'),
        ...chainErrors.filter((i) => i.severity === 'warning'),
        ...mappedContinuityIssues.filter((i) => i.severity === 'warning'),
      ];

      return {
        valid:
          lint.valid &&
          !chainErrors.some((i) => i.severity === 'error') &&
          !continuityIssues.some((i) => i.severity === 'error'),
        modelId: lint.modelId,
        providerId: lint.providerId,
        errors,
        warnings,
        autoFixes: lint.issues
          .filter((i) => i.autoFixable)
          .map((i) => ({
            ruleId: i.ruleId,
            description: i.autoFixDescription ?? i.remediation,
            autoFix: i.autoFix,
          })),
        continuityIssues,
        ...(chainLinks.length > 0 ? { chainLinks } : {}),
        ...(fixedShot ? { fixedShot } : {}),
        ...(appliedRuleIds ? { appliedRuleIds } : {}),
      };
    });
  }

  // ---------------------------------------------------------------------------
  // Pluggable Workflows
  // ---------------------------------------------------------------------------

  public listWorkflows(filter?: { tag?: string; model?: string; builtInOnly?: boolean }) {
    if (filter?.tag !== undefined && typeof filter.tag !== 'string') {
      throw badRequest("Query parameter 'tag' must be a single string", 'VALIDATION_ERROR');
    }
    if (filter?.model !== undefined && typeof filter.model !== 'string') {
      throw badRequest("Query parameter 'model' must be a single string", 'VALIDATION_ERROR');
    }
    let workflows = this.workflowRegistry.list({
      tag: filter?.tag,
      model: filter?.model,
    });
    if (filter?.builtInOnly) {
      workflows = workflows.filter((w) => w.metadata.builtIn === true);
    }
    return { workflows };
  }

  public registerWorkflow(input: { manifest?: string; definition?: unknown }) {
    let validation;
    if (typeof input.manifest === 'string') {
      validation = parseWorkflowManifest(input.manifest);
    } else if (input.definition && typeof input.definition === 'object') {
      validation = validateWorkflowManifest(input.definition);
    } else {
      throw badRequest(
        'Request must provide either "manifest" (YAML/JSON string) or "definition" (workflow object)',
        'INVALID_WORKFLOW'
      );
    }

    if (!validation.valid || !validation.definition) {
      const messages = [
        ...validation.schemaErrors.map((e) => `${e.path}: ${e.message}`),
        ...validation.dagDiagnostics.map((d) => d.message),
      ];
      throw badRequest(
        `Workflow validation failed: ${messages.join('; ')}`,
        'INVALID_WORKFLOW',
        {
          schemaErrors: validation.schemaErrors,
          dagDiagnostics: validation.dagDiagnostics,
        }
      );
    }

    const definition = validation.definition;
    const existingWf = this.workflowRegistry.get(definition.metadata.id);
    if (existingWf?.metadata.builtIn === true) {
      throw new StudioError(
        409,
        'BUILTIN_WORKFLOW_IMMUTABLE',
        `Cannot overwrite built-in workflow "${definition.metadata.id}"`
      );
    }
    definition.metadata.builtIn = false;

    this.workflowRegistry.registerDefinition(definition);
    this.store.saveWorkflow(definition, 'custom');

    return {
      registered: true,
      workflowId: definition.metadata.id,
      version: definition.metadata.version,
      executionOrder: validation.executionOrder,
      validationWarnings: validation.dagDiagnostics.map((d) => d.message),
      workflow: definition,
    };
  }

  public async runWorkflow(
    projectId: string,
    workflowId: string,
    input?: {
      inputs?: Record<string, unknown>;
      dryRun?: boolean;
      resumeExecutionId?: string;
      gateDecision?: ApprovalDecision;
    }
  ): Promise<WorkflowExecutionTrace> {
    assertSafePathSegment(workflowId, 'workflowId', /^[a-zA-Z0-9._-]+$/);
    const project = this.requireProject(projectId);
    const definition = this.workflowRegistry.get(workflowId);
    if (!definition) {
      throw notFound(`Workflow not found: ${workflowId}`);
    }
    const activeStack = workflowCallStack.getStore() ?? [];
    if (activeStack.includes(definition.metadata.id)) {
      throw new StudioError(
        400,
        'WORKFLOW_RECURSION_ERROR',
        `Recursive workflow invocation detected: ${[...activeStack, definition.metadata.id].join(' -> ')}`
      );
    }
    if (activeStack.length >= MAX_WORKFLOW_NESTING_DEPTH) {
      throw new StudioError(
        400,
        'WORKFLOW_RECURSION_ERROR',
        `Maximum nested workflow depth (${MAX_WORKFLOW_NESTING_DEPTH}) exceeded`
      );
    }

    let resumeTrace: WorkflowExecutionTrace | undefined;
    if (input?.resumeExecutionId !== undefined && input.resumeExecutionId.length > 0) {
      const candidate = this.store.getWorkflowExecution(input.resumeExecutionId);
      if (!candidate || candidate.projectId !== project.id) {
        throw notFound(`Workflow execution not found: ${input.resumeExecutionId}`);
      }
      if (candidate.workflowId !== definition.metadata.id) {
        throw badRequest(
          `Workflow execution "${input.resumeExecutionId}" does not match workflow "${definition.metadata.id}"`,
          'WORKFLOW_EXECUTION_MISMATCH'
        );
      }
      resumeTrace = candidate;
    }

    const effectiveRawInputs: Record<string, unknown> = resumeTrace
      ? {
          ...(input?.inputs ?? {}),
          ...Object.fromEntries(
            Object.entries(resumeTrace.inputs ?? {}).filter(([, value]) => value !== undefined)
          ),
        }
      : (input?.inputs ?? {});

    const inputCheck = validateWorkflowInputs(definition, effectiveRawInputs, {
      projectId: project.id,
    });
    if (!resumeTrace && !inputCheck.valid) {
      throw badRequest(
        `Missing required workflow input(s): ${inputCheck.missingInputs.join(', ')}`,
        'MISSING_WORKFLOW_INPUT',
        { missingInputs: inputCheck.missingInputs }
      );
    }

    const trace = await workflowCallStack.run(
      [...activeStack, definition.metadata.id],
      async () =>
        executeWorkflow(
          definition,
          {
            invokeBuiltinTool: async (toolName, toolArgs) => {
              const out = await this.executeTool(toolName as CanonicalToolName, {
                ...toolArgs,
                projectId: project.id,
              });
              if (
                toolName === 'run_workflow' &&
                out &&
                typeof out === 'object' &&
                (out as { status?: string }).status === 'failed'
              ) {
                const failedTrace = out as { error?: string; errorCode?: string };
                throw new StudioError(
                  400,
                  failedTrace.errorCode ?? 'NESTED_WORKFLOW_FAILED',
                  failedTrace.error ?? 'Nested workflow execution failed'
                );
              }
              return out;
            },
            invokeMediaGenerate: async (provider, params, ctx) =>
              this.generateMedia(project.id, {
                projectId: project.id,
                providerId: provider || 'local-deterministic',
                kind: ctx.mediaKind ?? (params['kind'] as MediaKind) ?? 'image',
                prompt: String(params['prompt'] ?? `Workflow step ${ctx.stepId}`),
                shotId: typeof params['shotId'] === 'string' ? params['shotId'] : undefined,
                aspectRatio: params['aspectRatio'] as MediaGenerationRequest['aspectRatio'],
                resolution: params['resolution'] as MediaGenerationRequest['resolution'],
                durationSec:
                  typeof params['durationSec'] === 'number' ? params['durationSec'] : undefined,
                generateAudio:
                  typeof params['generateAudio'] === 'boolean' ? params['generateAudio'] : true,
                references: Array.isArray(params['references'])
                  ? (params['references'] as MediaGenerationRequest['references'])
                  : [],
                taskMode: params['taskMode'] as MediaGenerationRequest['taskMode'],
                audioSubtype: params['audioSubtype'] as MediaGenerationRequest['audioSubtype'],
              }),
            invokeDawExport: async (format, params) =>
              this.exportDaw(project.id, {
                format: format as DAWExportFormat,
                includeSpottingSheet:
                  typeof params['includeSpottingSheet'] === 'boolean'
                    ? params['includeSpottingSheet']
                    : true,
                bpm: typeof params['bpm'] === 'number' ? params['bpm'] : undefined,
              }),
            invokeNleExport: async (format, params) =>
              this.renderTimeline(project.id, {
                format: format as 'mp4' | 'otio' | 'fcpxml' | 'edl' | 'srt',
                resolution: params['resolution'] as '480p' | '720p' | '1080p' | undefined,
                fps: typeof params['fps'] === 'number' ? params['fps'] : undefined,
              }),
            invokeLlmStep: async (step, resolvedInput, ctx) => ({
              stepId: step.id,
              skillId: ctx.skill?.id,
              mode: 'studio-deterministic',
              summary: `Completed workflow LLM step "${step.id}" for project "${project.title}"`,
              resolvedInput,
            }),
          },
          {
            projectId: project.id,
            inputs: inputCheck.resolvedInputs,
            dryRun: Boolean(input?.dryRun),
            resumeTrace,
            gateDecision: input?.gateDecision,
          }
        )
    );

    this.store.saveWorkflowExecution(trace);
    return trace;
  }

  // ---------------------------------------------------------------------------
  // Media Generation, Jobs, Asset Ingest & Restart-Safe Antigravity Handoff
  // ---------------------------------------------------------------------------

  public async listMediaProviders(kind?: MediaKind) {
    const providers = await this.mediaRegistry.listProviders(kind);
    return { providers };
  }

  public async generateMedia(
    projectId: string,
    rawReq: Partial<MediaGenerationRequest> & {
      fallbackToLocal?: boolean;
      ratio?: string;
      seedanceTaskMode?: string;
      multimodalRefs?: unknown[];
      [key: string]: unknown;
    }
  ): Promise<MediaJob> {
    const project = this.requireProject(projectId);
    const rawRec = rawReq as Record<string, unknown>;

    const parsedRatio =
      typeof rawRec['ratio'] === 'string'
        ? AspectRatioSchema.safeParse(rawRec['ratio'].trim())
        : undefined;
    const providerId = rawReq.providerId ?? 'local-deterministic';
    const explicitAspectRatio =
      rawReq.aspectRatio ?? (parsedRatio?.success ? parsedRatio.data : undefined);
    const aspectRatio =
      explicitAspectRatio ??
      (providerId === 'seedance-ark' ? undefined : project.globalStyle.aspectRatio);

    const seedanceTaskMode =
      typeof rawRec['seedanceTaskMode'] === 'string' && rawRec['seedanceTaskMode'].trim()
        ? rawRec['seedanceTaskMode'].trim()
        : undefined;

    let references: MediaReference[] = Array.isArray(rawReq.references) ? rawReq.references : [];
    if (references.length === 0 && Array.isArray(rawRec['multimodalRefs'])) {
      references = (rawRec['multimodalRefs'] as unknown[])
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
        .map((item) => {
          const rawRole = String(item['role'] ?? item['apiRole'] ?? 'reference_image').trim();
          const role: MediaReference['role'] =
            rawRole === 'first_frame' ||
            rawRole === 'last_frame' ||
            rawRole === 'reference_image' ||
            rawRole === 'reference_video' ||
            rawRole === 'reference_audio' ||
            rawRole === 'white_model' ||
            rawRole === 'style_ref' ||
            rawRole === 'character_ref'
              ? rawRole
              : rawRole === 'green_screen'
                ? 'reference_video'
                : 'reference_image';
          const url =
            typeof item['url'] === 'string' && item['url'].trim()
              ? item['url'].trim()
              : typeof item['uri'] === 'string' && item['uri'].trim()
                ? item['uri'].trim()
                : '';
          const mediaMeta =
            item['mediaMeta'] && typeof item['mediaMeta'] === 'object'
              ? (item['mediaMeta'] as Record<string, unknown>)
              : undefined;
          const durationSec =
            typeof item['durationSec'] === 'number'
              ? item['durationSec']
              : typeof mediaMeta?.['durationSec'] === 'number'
                ? (mediaMeta['durationSec'] as number)
                : undefined;
          return {
            role,
            url,
            ...(typeof item['assetId'] === 'string' ? { assetId: item['assetId'] } : {}),
            ...(typeof item['label'] === 'string'
              ? { label: item['label'] }
              : typeof item['slotTag'] === 'string'
                ? { label: item['slotTag'] }
                : {}),
            ...(durationSec !== undefined ? { durationSec } : {}),
          };
        })
        .filter((ref) => ref.url.length > 0);
    }

    const providerOptions =
      rawReq.providerOptions || seedanceTaskMode
        ? {
            ...(rawReq.providerOptions ?? {}),
            ...(seedanceTaskMode ? { seedanceTaskMode } : {}),
          }
        : undefined;

    const req: MediaGenerationRequest = {
      projectId: project.id,
      shotId: rawReq.shotId,
      kind: rawReq.kind ?? 'image',
      providerId,
      modelId: rawReq.modelId,
      prompt: rawReq.prompt ?? '',
      negativePrompt: rawReq.negativePrompt,
      aspectRatio,
      resolution: rawReq.resolution ?? project.globalStyle.resolution,
      durationSec: rawReq.durationSec,
      fps: rawReq.fps ?? 24,
      generateAudio: rawReq.generateAudio ?? true,
      returnLastFrame: rawReq.returnLastFrame,
      draft: rawReq.draft,
      draftTaskId: rawReq.draftTaskId,
      outputFormat: rawReq.outputFormat,
      taskMode: rawReq.taskMode,
      seed: rawReq.seed,
      references,
      audioSubtype: rawReq.audioSubtype,
      voiceId: rawReq.voiceId,
      providerOptions,
    };

    const job = await this.mediaRegistry.submit(req, {
      fallbackToLocal: rawReq.fallbackToLocal,
    });
    return this.normalizeAndPersistJob(job);
  }

  public async getMediaJob(jobId: string): Promise<MediaJob> {
    assertSafePathSegment(jobId, 'jobId', /^[a-zA-Z0-9._-]+$/);
    const inMem = this.mediaRegistry.getJob(jobId);
    if (inMem) {
      if (
        inMem.status === 'completed' ||
        inMem.status === 'failed' ||
        inMem.status === 'cancelled'
      ) {
        return this.normalizeAndPersistJob(inMem);
      }
      const polled = await this.mediaRegistry.poll(jobId);
      return this.normalizeAndPersistJob(polled);
    }

    // Restart-safe fallback to SQLite media_jobs
    const stored = this.store.getMediaJob(jobId);
    if (!stored) {
      throw notFound(`Media job not found: ${jobId}`);
    }
    return stored;
  }

  public async ingestAsset(input: IngestAssetInput): Promise<{
    asset: AssetRecord;
    job?: MediaJob;
  }> {
    if (!input.bytes || input.bytes.byteLength === 0) {
      throw badRequest('Uploaded asset payload is empty');
    }

    if (input.jobId !== undefined) {
      if (typeof input.jobId !== 'string') {
        throw badRequest("Field 'jobId' must be a string", 'VALIDATION_ERROR');
      }
      const safeJobId = assertSafePathSegment(input.jobId, 'jobId', /^[a-zA-Z0-9._-]+$/);
      return this.locks.runExclusive(`media-job:${safeJobId}`, () =>
        this.performIngestAsset(input, safeJobId)
      );
    }

    return this.performIngestAsset(input);
  }

  private async performIngestAsset(
    input: IngestAssetInput,
    safeJobId?: string
  ): Promise<{
    asset: AssetRecord;
    job?: MediaJob;
  }> {
    if (input.projectId !== undefined && typeof input.projectId !== 'string') {
      throw badRequest("Field 'projectId' must be a string", 'VALIDATION_ERROR');
    }
    if (input.shotId !== undefined && typeof input.shotId !== 'string') {
      throw badRequest("Field 'shotId' must be a string", 'VALIDATION_ERROR');
    }
    if (input.filename !== undefined && typeof input.filename !== 'string') {
      throw badRequest("Field 'filename' must be a string", 'VALIDATION_ERROR');
    }
    if (input.mimeType !== undefined && typeof input.mimeType !== 'string') {
      throw badRequest("Field 'mimeType' must be a string", 'VALIDATION_ERROR');
    }
    if (input.sourceType !== undefined && typeof input.sourceType !== 'string') {
      throw badRequest("Field 'sourceType' must be a string", 'VALIDATION_ERROR');
    }
    if (input.kind !== undefined) {
      MediaKindSchema.parse(input.kind);
    }
    if (
      input.metadata !== undefined &&
      (typeof input.metadata !== 'object' ||
        input.metadata === null ||
        Array.isArray(input.metadata))
    ) {
      throw badRequest("Field 'metadata' must be a plain JSON object", 'VALIDATION_ERROR');
    }

    let linkedJob: MediaJob | undefined;
    if (safeJobId) {
      linkedJob = this.mediaRegistry.getJob(safeJobId) ?? this.store.getMediaJob(safeJobId);
      if (!linkedJob) {
        throw notFound(`Handoff media job not found: ${safeJobId}`);
      }
      if (input.projectId !== undefined && linkedJob.projectId && input.projectId !== linkedJob.projectId) {
        if (!input.projectId.trim()) {
          throw badRequest("Field 'projectId' must be a non-empty string", 'VALIDATION_ERROR');
        }
        throw forbidden('Handoff job belongs to a different project.', 'PROJECT_SCOPE_MISMATCH');
      }
      if (linkedJob.status !== 'awaiting_handoff') {
        throw new StudioError(
          409,
          'HANDOFF_JOB_NOT_PENDING',
          `Media job "${linkedJob.jobId}" is not awaiting handoff (status: ${linkedJob.status})`
        );
      }
    }

    const projectId = input.projectId ?? linkedJob?.projectId ?? 'default';
    if (projectId !== 'default') {
      this.assertProjectId(projectId);
    }

    let validatedMime: string | undefined;
    if (input.mimeType !== undefined) {
      if (/[^\x20-\x7e]/.test(input.mimeType)) {
        throw badRequest(
          'Invalid mimeType: only printable ASCII characters are allowed in media type',
          'VALIDATION_ERROR'
        );
      }
      const trimmedMime = input.mimeType.trim();
      if (trimmedMime.length > 0) {
        if (!isValidHttpMediaType(trimmedMime)) {
          throw badRequest(
            'Invalid mimeType: must be a valid RFC 9110 media type (e.g. "text/plain; charset=utf-8")',
            'VALIDATION_ERROR'
          );
        }
        validatedMime = trimmedMime;
      }
    }
    const mimeType =
      validatedMime ||
      inferMimeFromFilename(input.filename ?? 'asset.bin', input.kind ?? linkedJob?.kind);
    const kind: MediaKind = input.kind ?? linkedJob?.kind ?? inferKindFromMime(mimeType);
    const assetId = generateId('asset');
    const safeFilename = sanitizeFilename(
      input.filename,
      kind === 'audio' ? `${assetId}.wav` : kind === 'video' ? `${assetId}.mp4` : `${assetId}.png`
    );
    const contentUrl = this.assetStorage.getContentUrl(assetId);
    const resolvedShotId = input.shotId ?? linkedJob?.shotId;
    const resolvedSourceType = input.sourceType ?? (linkedJob ? 'antigravity-handoff' : 'upload');

    // Pre-validate AssetRecord schema BEFORE writing bytes to disk
    makeAssetRecord({
      assetId,
      projectId,
      shotId: resolvedShotId,
      kind,
      mimeType,
      filename: safeFilename,
      url: contentUrl,
      fileSizeBytes: input.bytes.byteLength,
      sourceType: resolvedSourceType,
      providerId: linkedJob?.providerId,
      metadata: input.metadata,
    });

    const written = this.assetStorage.writeAssetBytes(assetId, safeFilename, input.bytes);
    let savedToStore = false;

    try {
      let width: number | undefined;
      let height: number | undefined;
      let durationSec: number | undefined;
      let sampleRate: number | undefined;
      let channels: number | undefined;

      if (kind === 'audio' && (mimeType.includes('wav') || safeFilename.toLowerCase().endsWith('.wav'))) {
        try {
          const wavRes = parseWav(input.bytes);
          if (wavRes.valid && wavRes.metadata) {
            durationSec = wavRes.metadata.durationSec;
            sampleRate = wavRes.metadata.sampleRate;
            channels = wavRes.metadata.channels;
          }
        } catch {
          // non-WAV audio or metadata unavailable
        }
      } else if (kind === 'video' || kind === 'image') {
        try {
          const probe = await this.getFfmpegProbe();
          if (probe.ffprobeAvailable) {
            const fileProbe = await probeMediaFile(written.localPath);
            if (fileProbe.width && fileProbe.width > 0) width = fileProbe.width;
            if (fileProbe.height && fileProbe.height > 0) height = fileProbe.height;
            if (fileProbe.durationSec > 0) durationSec = fileProbe.durationSec;
            if (fileProbe.sampleRate && fileProbe.sampleRate > 0) sampleRate = fileProbe.sampleRate;
            if (fileProbe.channels && fileProbe.channels > 0) channels = fileProbe.channels;
          }
        } catch {
          // probe optional
        }
      }

      const rawAsset = makeAssetRecord({
        assetId,
        projectId,
        shotId: resolvedShotId,
        kind,
        mimeType,
        filename: written.safeFilename,
        url: contentUrl,
        localPath: written.localPath,
        fileSizeBytes: written.fileSizeBytes,
        width,
        height,
        durationSec,
        sampleRate,
        channels,
        sourceType: resolvedSourceType,
        providerId: linkedJob?.providerId,
        metadata: input.metadata,
      });

      const asset = this.store.saveAsset(rawAsset);
      savedToStore = true;

      let completedJob: MediaJob | undefined;
      if (safeJobId && linkedJob) {
        if (this.mediaRegistry.getJob(safeJobId)) {
          const done = this.mediaRegistry.completeHandoffJob(safeJobId, asset);
          completedJob = this.normalizeAndPersistJob(done);
        } else {
          // Restart-safe SQLite handoff completion!
          const updated = buildMediaJob({
            ...linkedJob,
            status: 'completed',
            progress: 100,
            asset,
            updatedAt: new Date().toISOString(),
          });
          completedJob = this.store.saveMediaJob(updated);
        }
      }

      return {
        asset,
        ...(completedJob ? { job: completedJob } : {}),
      };
    } catch (err) {
      if (savedToStore) {
        try {
          this.store.deleteAsset(assetId);
        } catch {
          // Ignore DB rollback failure
        }
      }
      await unlink(written.localPath).catch(() => undefined);
      throw err;
    }
  }

  public getAssetForServing(assetId: string): {
    asset: AssetRecord;
    localPath: string;
    size: number;
    etag: string;
  } {
    let safeId: string;
    try {
      safeId = assertSafePathSegment(assetId, 'assetId', /^[a-zA-Z0-9._-]+$/);
    } catch (err) {
      throw badRequest(err instanceof Error ? err.message : 'Invalid assetId', 'PATH_TRAVERSAL');
    }
    const asset = this.store.getAsset(safeId);
    if (!asset) {
      throw notFound(`Asset not found: ${safeId}`);
    }
    const file = this.assetStorage.resolveAssetFile(asset);
    return {
      asset,
      localPath: file.localPath,
      size: file.size,
      etag: file.etag,
    };
  }

  // ---------------------------------------------------------------------------
  // NLE Timeline & FFmpeg Render (with Restart-Safe Undo/Redo)
  // ---------------------------------------------------------------------------

  private ensureProjectTimeline(project: ScreenplayProject): TimelineProject {
    if (!project.timeline) {
      project.timeline = TimelineEngine.createDefault({
        projectId: project.id,
        name: `${project.title} Timeline`,
        fps: 24,
      }).getState();
      this.store.saveProject(project, { bumpRevision: false });
    }
    return project.timeline;
  }

  public getProjectTimeline(projectId: string) {
    const project = this.requireProject(projectId);
    const timeline = this.ensureProjectTimeline(project);
    const engine = new TimelineEngine(timeline);
    const state = engine.getState();
    const stacks = this.store.getTimelineStacks(project.id);
    const mixBuses = state.mixBuses ?? [];
    return {
      timeline: state,
      durationSec: engine.getDurationSec(),
      canUndo: stacks.undo.length > 0,
      canRedo: stacks.redo.length > 0,
      ...(mixBuses.length > 0
        ? {
            buses: buildBusesDictionary(mixBuses),
            mixBuses,
          }
        : {}),
    };
  }

  private resolveOrCreateTrackId(
    engine: TimelineEngine,
    rawTrackId: string | undefined,
    rawTrackKind: unknown,
    defaultKind: TrackKind
  ): string {
    const state = engine.getState();
    if (rawTrackId && state.tracks.some((t) => t.id === rawTrackId)) {
      return rawTrackId;
    }
    const kind = normalizeTrackKind(rawTrackKind, defaultKind);
    const existing = state.tracks.find((t) => t.kind === kind);
    if (existing) {
      return existing.id;
    }
    const prettyName = kind.charAt(0).toUpperCase() + kind.slice(1).replace(/_/g, ' ');
    const nextState = engine.addTrack({ name: prettyName, kind });
    const created = nextState.tracks.find((t) => t.kind === kind);
    return created?.id ?? state.tracks[0]?.id ?? 'v1';
  }

  private findTrackIdForClip(timeline: TimelineProject, clipId: string): string | undefined {
    for (const track of timeline.tracks) {
      if (track.clips.some((c) => c.id === clipId)) {
        return track.id;
      }
    }
    return undefined;
  }

  public async editProjectTimeline(
    projectId: string,
    rawBody: Record<string, unknown>
  ): Promise<{
    timeline: TimelineProject;
    appliedOperation: string;
    canUndo: boolean;
    canRedo: boolean;
  }> {
    return this.locks.runExclusive(projectId, () => {
      const project = this.requireProject(projectId);
      const currentTimeline = this.ensureProjectTimeline(project);
      const stacks = this.store.getTimelineStacks(project.id);

      const operationName =
        typeof rawBody['operation'] === 'string'
          ? rawBody['operation']
          : typeof rawBody['op'] === 'string'
            ? rawBody['op']
            : '';

      // Restart-safe undo / redo backed directly by SQLite timeline_history!
      if (operationName === 'undo') {
        if (stacks.undo.length === 0) {
          return {
            timeline: currentTimeline,
            appliedOperation: 'undo',
            canUndo: false,
            canRedo: stacks.redo.length > 0,
          };
        }
        const previous = stacks.undo.pop()!;
        stacks.redo.push(deepClone(currentTimeline));
        project.timeline = previous;
        this.store.saveProject(project);
        this.store.saveTimelineStacks(project.id, stacks.undo, stacks.redo);
        return {
          timeline: previous,
          appliedOperation: 'undo',
          canUndo: stacks.undo.length > 0,
          canRedo: stacks.redo.length > 0,
        };
      }

      if (operationName === 'redo') {
        if (stacks.redo.length === 0) {
          return {
            timeline: currentTimeline,
            appliedOperation: 'redo',
            canUndo: stacks.undo.length > 0,
            canRedo: false,
          };
        }
        const next = stacks.redo.pop()!;
        stacks.undo.push(deepClone(currentTimeline));
        project.timeline = next;
        this.store.saveProject(project);
        this.store.saveTimelineStacks(project.id, stacks.undo, stacks.redo);
        return {
          timeline: next,
          appliedOperation: 'redo',
          canUndo: stacks.undo.length > 0,
          canRedo: stacks.redo.length > 0,
        };
      }

      const assetDurations: Record<string, number> = {};
      for (const a of project.assets) {
        if (typeof a.durationSec === 'number' && Number.isFinite(a.durationSec) && a.durationSec > 0) {
          assetDurations[a.assetId] = a.durationSec;
        }
      }
      const engine = new TimelineEngine(deepClone(currentTimeline), { assetDurations });
      const beforeSnapshot = deepClone(currentTimeline);
      let updatedTimeline: TimelineProject;
      let appliedOperation: string;

      const payload =
        rawBody['payload'] && typeof rawBody['payload'] === 'object' && !Array.isArray(rawBody['payload'])
          ? (rawBody['payload'] as Record<string, unknown>)
          : undefined;
      const trackId =
        typeof rawBody['trackId'] === 'string'
          ? rawBody['trackId']
          : typeof payload?.['trackId'] === 'string'
            ? payload['trackId']
            : undefined;
      const clipId =
        typeof rawBody['clipId'] === 'string'
          ? rawBody['clipId']
          : typeof payload?.['clipId'] === 'string'
            ? payload['clipId']
            : undefined;

      const hasExplicitClipParams = Boolean(
        trackId ||
          rawBody['trackKind'] ||
          rawBody['clip'] ||
          rawBody['assetId'] ||
          rawBody['durationSec'] !== undefined ||
          payload?.['trackKind'] ||
          payload?.['clip'] ||
          payload?.['assetId'] ||
          payload?.['durationSec'] !== undefined
      );

      // Special handling for rough-cut-assembler built-in workflow & auto_assemble
      if (
        operationName === 'auto_assemble_from_shots' ||
        operationName === 'auto_assemble' ||
        (operationName === 'add_clip' && !hasExplicitClipParams)
      ) {
        const assetsByShotId: Record<string, AssetRecord> = {};
        for (const asset of project.assets) {
          if (!asset.shotId) continue;
          const existing = assetsByShotId[asset.shotId];
          if (!existing || (existing.kind !== 'video' && asset.kind === 'video')) {
            assetsByShotId[asset.shotId] = asset;
          }
        }
        updatedTimeline = engine.autoAssembleFromShots(project.shots, assetsByShotId);
        appliedOperation = 'auto_assemble_from_shots';
      } else if (operationName === 'add_clip') {
        const clipObj =
          rawBody['clip'] && typeof rawBody['clip'] === 'object' && !Array.isArray(rawBody['clip'])
            ? (rawBody['clip'] as Record<string, unknown>)
            : payload?.['clip'] &&
                typeof payload['clip'] === 'object' &&
                !Array.isArray(payload['clip'])
              ? (payload['clip'] as Record<string, unknown>)
              : payload ?? rawBody;

        const resolvedTrackId = this.resolveOrCreateTrackId(
          engine,
          trackId ?? (typeof clipObj['trackId'] === 'string' ? clipObj['trackId'] : undefined),
          rawBody['trackKind'] ?? payload?.['trackKind'] ?? clipObj['trackKind'],
          'video'
        );

        const assetId =
          typeof clipObj['assetId'] === 'string'
            ? clipObj['assetId']
            : typeof rawBody['assetId'] === 'string'
              ? rawBody['assetId']
              : undefined;
        let matchedAsset: AssetRecord | undefined;
        if (assetId) {
          const projectAsset = project.assets.find((a) => a.assetId === assetId);
          if (projectAsset) {
            matchedAsset = projectAsset;
          } else {
            const storedAsset = this.store.getAsset(assetId);
            if (storedAsset) {
              if (storedAsset.projectId !== project.id && storedAsset.projectId !== 'default') {
                throw notFound(`Asset not found: ${assetId}`);
              }
              matchedAsset = storedAsset;
            }
          }
        }

        const rawStart = clipObj['startSec'] ?? rawBody['startSec'];
        const rawDur = clipObj['durationSec'] ?? rawBody['durationSec'] ?? matchedAsset?.durationSec ?? 4;
        const startSec = typeof rawStart === 'number' && Number.isFinite(rawStart) ? Math.max(0, rawStart) : 0;
        const durationSec = typeof rawDur === 'number' && Number.isFinite(rawDur) ? rawDur : 4;
        const label =
          typeof clipObj['label'] === 'string' && clipObj['label'].trim()
            ? clipObj['label']
            : typeof rawBody['label'] === 'string' && rawBody['label'].trim()
              ? rawBody['label']
              : matchedAsset?.filename ?? 'Clip';

        const transitionIn = normalizeTransition(clipObj['transitionIn'] ?? rawBody['transitionIn']);
        const transitionOut = normalizeTransition(clipObj['transitionOut'] ?? rawBody['transitionOut']);
        const rawOverlay = clipObj['overlay'] ?? rawBody['overlay'];

        updatedTimeline = engine.addClip(resolvedTrackId, {
          id: typeof clipObj['id'] === 'string' ? clipObj['id'] : undefined,
          shotId: typeof clipObj['shotId'] === 'string' ? clipObj['shotId'] : undefined,
          assetId,
          label,
          startSec,
          durationSec,
          sourceInSec: typeof clipObj['sourceInSec'] === 'number' ? clipObj['sourceInSec'] : undefined,
          sourceOutSec: typeof clipObj['sourceOutSec'] === 'number' ? clipObj['sourceOutSec'] : undefined,
          speed: typeof clipObj['speed'] === 'number' ? clipObj['speed'] : undefined,
          volumeDb: typeof clipObj['volumeDb'] === 'number' ? clipObj['volumeDb'] : undefined,
          pan: typeof clipObj['pan'] === 'number' ? clipObj['pan'] : undefined,
          fadeInSec: typeof clipObj['fadeInSec'] === 'number' ? clipObj['fadeInSec'] : undefined,
          fadeOutSec: typeof clipObj['fadeOutSec'] === 'number' ? clipObj['fadeOutSec'] : undefined,
          ...(transitionIn ? { transitionIn } : {}),
          ...(transitionOut ? { transitionOut } : {}),
          ...(rawOverlay && typeof rawOverlay === 'object'
            ? { overlay: ClipOverlaySchema.parse(rawOverlay) }
            : {}),
        });
        appliedOperation = 'add_clip';
      } else if (operationName === 'reorder' || operationName === 'reorder_clip') {
        if (!clipId) throw badRequest('reorder requires "clipId"');
        const resolvedTrackId = trackId ?? this.findTrackIdForClip(currentTimeline, clipId);
        if (!resolvedTrackId) throw notFound(`Clip not found on timeline: ${clipId}`);
        const rawIdx =
          rawBody['toIndex'] ?? rawBody['newIndex'] ?? payload?.['toIndex'] ?? payload?.['newIndex'] ?? 0;
        const targetIdx = typeof rawIdx === 'number' && Number.isFinite(rawIdx) ? rawIdx : 0;
        updatedTimeline = engine.reorderClip(resolvedTrackId, clipId, targetIdx);
        appliedOperation = 'reorder_clip';
      } else if (operationName === 'split' || operationName === 'split_clip') {
        if (!clipId) throw badRequest('split_clip requires "clipId"');
        const rawSplitAt =
          rawBody['splitAtSec'] ??
          rawBody['splitTimeSec'] ??
          rawBody['timeSec'] ??
          payload?.['splitAtSec'] ??
          payload?.['splitTimeSec'] ??
          payload?.['timeSec'];
        const splitAtSec = Number(rawSplitAt);
        if (!Number.isFinite(splitAtSec)) {
          throw badRequest('split_clip requires finite "splitAtSec" or "splitTimeSec"');
        }
        updatedTimeline = engine.splitClip(clipId, splitAtSec).timeline;
        appliedOperation = 'split_clip';
      } else if (operationName === 'trim' || operationName === 'trim_clip') {
        if (!clipId) throw badRequest('trim_clip requires "clipId"');
        const src = payload ?? rawBody;
        updatedTimeline = engine.trimClip(clipId, {
          startSec: typeof src['startSec'] === 'number' ? src['startSec'] : undefined,
          durationSec: typeof src['durationSec'] === 'number' ? src['durationSec'] : undefined,
          sourceInSec: typeof src['sourceInSec'] === 'number' ? src['sourceInSec'] : undefined,
          sourceOutSec: typeof src['sourceOutSec'] === 'number' ? src['sourceOutSec'] : undefined,
        });
        appliedOperation = 'trim_clip';
      } else if (operationName === 'slip' || operationName === 'slip_clip') {
        if (!clipId) throw badRequest('slip_clip requires "clipId"');
        const rawDelta =
          rawBody['deltaSourceSec'] ??
          rawBody['deltaSec'] ??
          payload?.['deltaSourceSec'] ??
          payload?.['deltaSec'];
        const delta = Number(rawDelta);
        if (!Number.isFinite(delta)) {
          throw badRequest('slip_clip requires finite "deltaSourceSec" or "deltaSec"');
        }
        updatedTimeline = engine.slipClip(clipId, delta);
        appliedOperation = 'slip_clip';
      } else if (operationName === 'move' || operationName === 'move_clip') {
        if (!clipId) throw badRequest('move_clip requires "clipId"');
        const src = payload ?? rawBody;
        const startSec = Number(src['startSec']);
        if (!Number.isFinite(startSec)) {
          throw badRequest('move_clip requires finite "startSec"');
        }
        updatedTimeline = engine.moveClip(clipId, {
          startSec,
          targetTrackId: typeof src['targetTrackId'] === 'string' ? src['targetTrackId'] : undefined,
        });
        appliedOperation = 'move_clip';
      } else if (
        operationName === 'delete' ||
        operationName === 'delete_clip' ||
        operationName === 'remove_clip'
      ) {
        if (!clipId) throw badRequest('delete_clip requires "clipId"');
        const src = payload ?? rawBody;
        updatedTimeline = engine.deleteClip(clipId, {
          ripple: typeof src['ripple'] === 'boolean' ? src['ripple'] : undefined,
        });
        appliedOperation = 'delete_clip';
      } else if (operationName === 'duplicate' || operationName === 'duplicate_clip') {
        if (!clipId) throw badRequest('duplicate_clip requires "clipId"');
        const src = payload ?? rawBody;
        updatedTimeline = engine.duplicateClip(clipId, {
          startSec: typeof src['startSec'] === 'number' ? src['startSec'] : undefined,
          targetTrackId: typeof src['targetTrackId'] === 'string' ? src['targetTrackId'] : undefined,
        }).timeline;
        appliedOperation = 'duplicate_clip';
      } else if (operationName === 'set_speed' || operationName === 'speed') {
        if (!clipId) throw badRequest('set_speed requires "clipId"');
        const speed = Number(rawBody['speed'] ?? payload?.['speed']);
        if (!Number.isFinite(speed)) {
          throw badRequest('set_speed requires finite "speed"');
        }
        updatedTimeline = engine.setClipSpeed(clipId, speed);
        appliedOperation = 'set_speed';
      } else if (operationName === 'set_transition') {
        if (!clipId) throw badRequest('set_transition requires "clipId"');
        const src = payload ?? rawBody;
        const transIn =
          src['transitionIn'] !== undefined ? normalizeTransition(src['transitionIn']) : undefined;
        const transOut =
          src['transitionOut'] !== undefined ? normalizeTransition(src['transitionOut']) : undefined;

        if (transIn && transOut) {
          engine.setTransition(clipId, 'in', transIn);
          updatedTimeline = engine.setTransition(clipId, 'out', transOut);
          appliedOperation = 'set_transition';
        } else if (transIn) {
          updatedTimeline = engine.setTransition(clipId, 'in', transIn);
          appliedOperation = 'set_transition';
        } else if (transOut) {
          updatedTimeline = engine.setTransition(clipId, 'out', transOut);
          appliedOperation = 'set_transition';
        } else {
          const edge: 'in' | 'out' = src['edge'] === 'out' ? 'out' : 'in';
          const transInput: unknown =
            src['transition'] ??
            (typeof src['type'] === 'string'
              ? { type: src['type'], durationSec: src['durationSec'] ?? 0.5 }
              : undefined);
          const transition = normalizeTransition(transInput);
          if (!transition) {
            throw badRequest('set_transition requires "transition", "transitionIn", or "transitionOut"');
          }
          updatedTimeline = engine.setTransition(clipId, edge, transition);
          appliedOperation = 'set_transition';
        }
      } else if (operationName === 'add_overlay') {
        const src = payload ?? rawBody;
        const resolvedTrackId = this.resolveOrCreateTrackId(
          engine,
          trackId,
          rawBody['trackKind'] ?? payload?.['trackKind'],
          'subtitle'
        );
        const overlayRaw =
          src['overlay'] && typeof src['overlay'] === 'object' && !Array.isArray(src['overlay'])
            ? (src['overlay'] as Record<string, unknown>)
            : {
                style: typeof src['style'] === 'string' ? src['style'] : 'subtitle',
                text: typeof src['text'] === 'string' ? src['text'] : '',
                subtext: typeof src['subtext'] === 'string' ? src['subtext'] : undefined,
                position: typeof src['position'] === 'string' ? src['position'] : 'bottom',
                fontSize: typeof src['fontSize'] === 'number' ? src['fontSize'] : undefined,
                color: typeof src['color'] === 'string' ? src['color'] : undefined,
                bgColor: typeof src['bgColor'] === 'string' ? src['bgColor'] : undefined,
              };
        const overlay: ClipOverlay = ClipOverlaySchema.parse(overlayRaw);
        const startSec =
          typeof src['startSec'] === 'number' && Number.isFinite(src['startSec'])
            ? Math.max(0, src['startSec'])
            : 0;
        const durationSec =
          typeof src['durationSec'] === 'number' && Number.isFinite(src['durationSec'])
            ? src['durationSec']
            : 3;
        updatedTimeline = engine.addOverlay(resolvedTrackId, {
          startSec,
          durationSec,
          overlay,
          label: typeof src['label'] === 'string' ? src['label'] : undefined,
        });
        appliedOperation = 'add_overlay';
      } else if (operationName === 'add_marker') {
        const src = payload ?? rawBody;
        const nestedMarker =
          rawBody['marker'] && typeof rawBody['marker'] === 'object' && !Array.isArray(rawBody['marker'])
            ? (rawBody['marker'] as Record<string, unknown>)
            : payload?.['marker'] &&
                typeof payload['marker'] === 'object' &&
                !Array.isArray(payload['marker'])
              ? (payload['marker'] as Record<string, unknown>)
              : undefined;
        const markerSrc = nestedMarker ?? src;
        const rawTimeSec = markerSrc['timeSec'];
        if (typeof rawTimeSec !== 'number' || !Number.isFinite(rawTimeSec) || rawTimeSec < 0) {
          throw badRequest('add_marker requires a finite non-negative numeric "timeSec"');
        }
        const timeSec = rawTimeSec;
        const label =
          typeof markerSrc['label'] === 'string' ? markerSrc['label'] : '';
        if (!label.trim()) {
          throw badRequest('add_marker requires a non-empty string "label"');
        }
        updatedTimeline = engine.addMarker({
          id: typeof markerSrc['id'] === 'string' && markerSrc['id'].trim() ? markerSrc['id'].trim() : undefined,
          timeSec,
          label,
          color: typeof markerSrc['color'] === 'string' ? markerSrc['color'] : undefined,
          cueId: typeof markerSrc['cueId'] === 'string' ? markerSrc['cueId'] : undefined,
        });
        appliedOperation = 'add_marker';
      } else if (operationName === 'remove_marker') {
        const markerId =
          (typeof rawBody['markerId'] === 'string' && rawBody['markerId'].trim()) ||
          (typeof payload?.['markerId'] === 'string' && payload['markerId'].trim()) ||
          (typeof rawBody['id'] === 'string' && rawBody['id'].trim()) ||
          (typeof payload?.['id'] === 'string' && payload['id'].trim()) ||
          '';
        if (!markerId) {
          throw badRequest('remove_marker requires "markerId"');
        }
        updatedTimeline = engine.removeMarker(markerId);
        appliedOperation = 'remove_marker';
      } else if (typeof rawBody['op'] === 'string') {
        const parsedOp: TimelineEditOperation = TimelineEditOperationSchema.parse(rawBody);
        updatedTimeline = engine.applyOperation(parsedOp, { shots: project.shots });
        appliedOperation = parsedOp.op;
      } else if (typeof rawBody['operation'] === 'string') {
        const res = engine.applyToolCall({
          operation: rawBody['operation'] as EditTimelineToolCallInput['operation'],
          clipId,
          trackId,
          payload,
        });
        updatedTimeline = res.timeline;
        appliedOperation = res.appliedOperation;
      } else {
        throw badRequest('Timeline edit requires "operation" or "op" field');
      }

      stacks.undo.push(beforeSnapshot);
      stacks.redo = [];
      project.timeline = updatedTimeline;
      this.store.saveProject(project);
      this.store.saveTimelineStacks(project.id, stacks.undo, stacks.redo);

      return {
        timeline: updatedTimeline,
        appliedOperation,
        canUndo: stacks.undo.length > 0,
        canRedo: false,
      };
    });
  }

  public async renderTimeline(
    projectId: string,
    input: {
      format: 'mp4' | 'otio' | 'fcpxml' | 'edl' | 'srt';
      resolution?: '480p' | '720p' | '1080p';
      fps?: number;
      preset?: 'ultrafast' | 'veryfast' | 'fast' | 'medium';
    }
  ) {
    const project = this.requireProject(projectId);
    const timeline = this.ensureProjectTimeline(project);
    const format = input.format;

    if (format === 'mp4') {
      const totalClips = timeline.tracks.reduce((sum, t) => sum + t.clips.length, 0);
      if (totalClips === 0) {
        throw badRequest(
          'Cannot render MP4 for an empty timeline with no clips',
          'EMPTY_TIMELINE'
        );
      }
      const assetInputs: Record<string, TimelineAssetInput> = {};
      for (const asset of project.assets) {
        if (
          asset.localPath &&
          existsSync(asset.localPath) &&
          (asset.kind === 'image' || asset.kind === 'video' || asset.kind === 'audio')
        ) {
          assetInputs[asset.assetId] = {
            assetId: asset.assetId,
            localPath: asset.localPath,
            kind: asset.kind,
            durationSec: asset.durationSec,
            filename: asset.filename,
            url: asset.url,
          };
        }
      }

      const renderAssetId = generateId('asset');
      const outputFilename = `${sanitizeFilename(project.title, 'timeline')}_${renderAssetId}.mp4`;
      const outputPath = path.join(this.assetStorage.assetsDir, `${renderAssetId}_${outputFilename}`);
      const scriptPath = path.join(this.assetStorage.assetsDir, `${renderAssetId}_render.sh`);

      const renderResult = await this.ffmpegRenderer.render(timeline, assetInputs, {
        outputPath,
        scriptPath,
        resolution: input.resolution ?? (project.globalStyle.resolution === '4k' ? '1080p' : project.globalStyle.resolution),
        fps: input.fps ?? 24,
        preset: input.preset ?? 'veryfast',
      });

      if (renderResult.ok && renderResult.outputPath && existsSync(renderResult.outputPath)) {
        const size = statSync(renderResult.outputPath).size;
        const asset = this.store.saveAsset(
          makeAssetRecord({
            assetId: renderAssetId,
            projectId: project.id,
            kind: 'video',
            mimeType: 'video/mp4',
            filename: outputFilename,
            url: this.assetStorage.getContentUrl(renderAssetId),
            localPath: renderResult.outputPath,
            fileSizeBytes: size,
            width: renderResult.probe?.width && renderResult.probe.width > 0 ? renderResult.probe.width : undefined,
            height: renderResult.probe?.height && renderResult.probe.height > 0 ? renderResult.probe.height : undefined,
            durationSec: renderResult.probe?.durationSec && renderResult.probe.durationSec >= 0 ? renderResult.probe.durationSec : undefined,
            fps: renderResult.probe?.fps && renderResult.probe.fps > 0 ? renderResult.probe.fps : undefined,
            hasAudio: renderResult.probe?.hasAudio,
            channels:
              renderResult.probe?.channels && renderResult.probe.channels > 0
                ? renderResult.probe.channels
                : undefined,
            sampleRate:
              renderResult.probe?.sampleRate && renderResult.probe.sampleRate > 0
                ? renderResult.probe.sampleRate
                : undefined,
            sourceType: 'nle-render',
          })
        );
        return {
          status: 'completed' as const,
          format: 'mp4',
          assetId: asset.assetId,
          outputUrl: asset.url,
          downloadUrl: asset.url,
          filename: asset.filename,
          mimeType: asset.mimeType,
          fileSizeBytes: asset.fileSizeBytes,
          engine: renderResult.engine,
          probe: renderResult.probe,
          warnings: renderResult.warnings,
          diagnostics: renderResult.diagnostics,
        };
      }

      // Fallback when FFmpeg unavailable or failed: persist render script as managed asset
      const scriptAssetId = generateId('asset');
      const writtenScript = this.assetStorage.writeAssetBytes(
        scriptAssetId,
        'render_timeline.sh',
        Buffer.from(renderResult.renderScriptSh, 'utf8')
      );
      const scriptAsset = this.store.saveAsset(
        makeAssetRecord({
          assetId: scriptAssetId,
          projectId: project.id,
          kind: 'video',
          mimeType: 'text/x-shellscript; charset=utf-8',
          filename: writtenScript.safeFilename,
          url: this.assetStorage.getContentUrl(scriptAssetId),
          localPath: writtenScript.localPath,
          fileSizeBytes: writtenScript.fileSizeBytes,
          sourceType: 'nle-render-fallback',
        })
      );
      return {
        status: 'fallback' as const,
        format: 'mp4',
        assetId: scriptAsset.assetId,
        outputUrl: scriptAsset.url,
        downloadUrl: scriptAsset.url,
        renderScriptUrl: scriptAsset.url,
        filename: scriptAsset.filename,
        mimeType: scriptAsset.mimeType,
        fileSizeBytes: scriptAsset.fileSizeBytes,
        engine: renderResult.engine,
        warnings: renderResult.warnings,
        diagnostics: renderResult.diagnostics,
      };
    }

    // Text NLE interchange exports: otio | fcpxml | edl | srt
    const assetLookup = this.buildExportAssetLookup(project.assets);

    let content: string;
    let mimeType: string;
    switch (format) {
      case 'otio':
        content = this.nleExporter.exportOtio(timeline, assetLookup);
        mimeType = 'application/json; charset=utf-8';
        break;
      case 'fcpxml':
        content = this.nleExporter.exportFcpxml(timeline, assetLookup);
        mimeType = 'application/xml; charset=utf-8';
        break;
      case 'edl':
        content = this.nleExporter.exportEdl(timeline, assetLookup);
        mimeType = 'text/plain; charset=utf-8';
        break;
      case 'srt':
        content = this.nleExporter.exportSrt(timeline);
        mimeType = 'text/plain; charset=utf-8';
        break;
      default:
        throw badRequest(`Unsupported timeline render format: ${String(format)}`);
    }

    const assetId = generateId('asset');
    const filename = `${sanitizeFilename(project.title, 'timeline')}.${format}`;
    const bytes = Buffer.from(content, 'utf8');
    const written = this.assetStorage.writeAssetBytes(assetId, filename, bytes);
    const asset = this.store.saveAsset(
      makeAssetRecord({
        assetId,
        projectId: project.id,
        kind: 'video',
        mimeType,
        filename: written.safeFilename,
        url: this.assetStorage.getContentUrl(assetId),
        localPath: written.localPath,
        fileSizeBytes: written.fileSizeBytes,
        sourceType: `nle-export-${format}`,
      })
    );

    return {
      status: 'completed' as const,
      format,
      assetId: asset.assetId,
      outputUrl: asset.url,
      downloadUrl: asset.url,
      filename: asset.filename,
      mimeType: asset.mimeType,
      fileSizeBytes: asset.fileSizeBytes,
      ...(bytes.byteLength <= 262_144 ? { content } : {}),
    };
  }

  // ---------------------------------------------------------------------------
  // Pluggable DAW Engine, Mix Bus & Round-Trip Mixdown Import
  // ---------------------------------------------------------------------------

  private buildExportAssetLookup(assets: readonly AssetRecord[]): Record<string, ExportAssetMeta> {
    const lookup: Record<string, ExportAssetMeta> = {};
    for (const a of assets) {
      lookup[a.assetId] = {
        assetId: a.assetId,
        filename: a.filename,
        url: a.url,
        localPath: a.localPath,
        durationSec: a.durationSec,
        width: a.width,
        height: a.height,
        sampleRate: a.sampleRate,
        channels: a.channels,
        hasVideo: a.kind === 'video' || a.kind === 'image',
        hasAudio: a.kind === 'audio' || (a.kind === 'video' && (a.hasAudio === true || (a.channels ?? 0) > 0)),
      };
    }
    return lookup;
  }

  private createAudioAssetResolver(project: ScreenplayProject) {
    const assetById = new Map(project.assets.map((a) => [a.assetId, a]));
    return (assetId: string): Buffer | undefined => {
      const asset = assetById.get(assetId) ?? this.store.getAsset(assetId);
      if (!asset) return undefined;
      if (asset.projectId !== project.id && asset.projectId !== 'default') {
        return undefined;
      }
      return this.assetStorage.readAssetBuffer(asset);
    };
  }

  public async exportDaw(
    projectId: string,
    input: { format: DAWExportFormat; includeSpottingSheet?: boolean; bpm?: number }
  ) {
    const project = this.requireProject(projectId);
    const timeline = this.ensureProjectTimeline(project);
    const includeSpottingSheet = input.includeSpottingSheet !== false;
    const spottingSheet = includeSpottingSheet
      ? generateSpottingSheet({
          projectId: project.id,
          scenes: project.scenes,
          shots: project.shots,
          visualBible: project.visualBible,
          audioMode: project.globalStyle.audioMode,
        })
      : undefined;

    const assetLookup = this.buildExportAssetLookup(project.assets);

    const exported = await this.dawExporter.export({
      format: input.format,
      timeline,
      projectTitle: project.title,
      bpm: input.bpm ?? 120,
      spottingSheet,
      assetResolver: this.createAudioAssetResolver(project),
      assets: assetLookup,
    });

    const assetId = generateId('asset');
    const written = this.assetStorage.writeAssetBytes(
      assetId,
      exported.filename,
      exported.buffer
    );
    const asset = this.store.saveAsset(
      makeAssetRecord({
        assetId,
        projectId: project.id,
        kind: 'audio',
        mimeType: exported.mimeType,
        filename: written.safeFilename,
        url: this.assetStorage.getContentUrl(assetId),
        localPath: written.localPath,
        fileSizeBytes: written.fileSizeBytes,
        sourceType: `daw-export-${exported.format}`,
      })
    );

    return {
      exportId: generateId('dawexp'),
      projectId: project.id,
      format: exported.format,
      assetId: asset.assetId,
      url: asset.url,
      downloadUrl: asset.url,
      filename: asset.filename,
      mimeType: asset.mimeType,
      fileSizeBytes: asset.fileSizeBytes,
      fileCount: exported.fileCount,
      stemCount: exported.stemCount,
      spottingSheetIncluded: exported.spottingSheetIncluded ?? includeSpottingSheet,
      warnings: exported.warnings,
      createdAt: asset.createdAt,
    };
  }

  private validateDawBridgeUrl(bridgeUrl: string | undefined): void {
    if (!bridgeUrl) return;
    try {
      assertSafeOutboundUrl(bridgeUrl, {
        allowHttpLocalhost: true,
        allowPrivateNetwork: false,
      });
    } catch (err) {
      if (err instanceof MediaProviderError) {
        throw badRequest(err.message, 'SSRF_BLOCKED');
      }
      throw badRequest(
        `Invalid DAW bridgeUrl: ${err instanceof Error ? err.message : String(err)}`,
        'SSRF_BLOCKED'
      );
    }
  }

  private validateDawWatchFolderPath(watchFolderPath: string | undefined): string | undefined {
    if (!watchFolderPath || !watchFolderPath.trim()) return undefined;
    const raw = watchFolderPath.trim();
    if (raw.includes('\0')) {
      throw new StudioError(400, 'PATH_TRAVERSAL', 'Invalid watchFolderPath: NUL byte is forbidden');
    }

    const defaultWatchRoot = path.join(this.config.dataDir, 'watch-folders');
    let resolvedSafe: string | undefined;

    if (!path.isAbsolute(raw)) {
      // Relative watchFolderPath MUST remain strictly inside dataDir/watch-folders
      const candidate = path.resolve(defaultWatchRoot, raw);
      resolvedSafe = assertContainedInDir(defaultWatchRoot, candidate);
    } else {
      const candidate = path.resolve(raw);
      const allowedRoots =
        this.config.allowedWatchFolders.length > 0
          ? this.config.allowedWatchFolders
          : [defaultWatchRoot];

      for (const root of allowedRoots) {
        try {
          resolvedSafe = assertContainedInDir(root, candidate);
          break;
        } catch {
          // try next allowed root
        }
      }
      if (!resolvedSafe) {
        throw new StudioError(
          400,
          'PATH_TRAVERSAL',
          `watchFolderPath "${watchFolderPath}" escapes allowed watch folder root`
        );
      }
    }

    // Defense-in-depth: NEVER permit raw dataDir, dbPath directory root, or anything inside assetsDir
    const forbiddenExactRoots = [this.config.dataDir];
    if (this.config.dbPath !== ':memory:') {
      forbiddenExactRoots.push(path.dirname(path.resolve(this.config.dbPath)));
    }
    const canonicalCandidate = assertContainedInDir(resolvedSafe, resolvedSafe);
    for (const forbidden of forbiddenExactRoots) {
      const canonicalForbidden = assertContainedInDir(forbidden, forbidden);
      if (canonicalCandidate === canonicalForbidden) {
        throw new StudioError(
          400,
          'PATH_TRAVERSAL',
          `watchFolderPath "${watchFolderPath}" cannot target protected server storage root`
        );
      }
    }

    const canonicalAssets = assertContainedInDir(this.config.assetsDir, this.config.assetsDir);
    const assetsPrefix = canonicalAssets.endsWith(path.sep)
      ? canonicalAssets
      : canonicalAssets + path.sep;
    if (canonicalCandidate === canonicalAssets || canonicalCandidate.startsWith(assetsPrefix)) {
      throw new StudioError(
        400,
        'PATH_TRAVERSAL',
        `watchFolderPath "${watchFolderPath}" cannot target managed asset storage`
      );
    }

    return resolvedSafe;
  }

  public registerDawConnector(
    projectId: string,
    rawConfig: Partial<DAWConnectorConfig> & { endpoint?: string; url?: string }
  ): { connector: DAWConnectorStatus } {
    const project = this.requireProject(projectId);
    let bridgeUrl = rawConfig.bridgeUrl?.trim() || undefined;
    if (!bridgeUrl) {
      if (typeof rawConfig.endpoint === 'string' && rawConfig.endpoint.trim()) {
        bridgeUrl = rawConfig.endpoint.trim();
      } else if (typeof rawConfig.url === 'string' && rawConfig.url.trim()) {
        bridgeUrl = rawConfig.url.trim();
      } else if (
        rawConfig.transport === 'http-ws-bridge' &&
        typeof rawConfig.host === 'string' &&
        rawConfig.host.trim() &&
        typeof rawConfig.sendPort === 'number' &&
        Number.isFinite(rawConfig.sendPort)
      ) {
        bridgeUrl = `http://${rawConfig.host.trim()}:${Math.trunc(rawConfig.sendPort)}`;
      }
    }
    const safeWatchFolderPath = this.validateDawWatchFolderPath(rawConfig.watchFolderPath);
    const config = DAWConnectorConfigSchema.parse({
      ...rawConfig,
      ...(bridgeUrl ? { bridgeUrl } : {}),
      ...(safeWatchFolderPath ? { watchFolderPath: safeWatchFolderPath } : {}),
      id: rawConfig.id?.trim() || generateId('daw'),
    });
    this.validateDawBridgeUrl(config.bridgeUrl);

    const existingOwner = this.store.getDawConnectorOwner(config.id);
    if (existingOwner && existingOwner !== project.id) {
      throw new StudioError(
        409,
        'CONNECTOR_ID_CONFLICT',
        `DAW connector "${config.id}" already belongs to another project`
      );
    }

    this.store.saveDawConnector(project.id, config);
    const connector = this.dawConnectors.register(config);
    return { connector: connector.getStatus() };
  }

  public listDawConnectors(projectId: string): {
    connectors: DAWConnectorStatus[];
    companionScripts: {
      reaperLuaUrl: string;
      watchFolderMjsUrl: string;
      watchFolderShUrl: string;
    };
  } {
    const project = this.requireProject(projectId);
    const storedIds = new Set(this.store.listDawConnectors(project.id).map((c) => c.id));
    const liveStatuses = this.dawConnectors.list().filter((s) => storedIds.has(s.id));

    return {
      connectors: liveStatuses,
      companionScripts: {
        reaperLuaUrl: `/api/projects/${encodeURIComponent(project.id)}/daw/companion-scripts?script=reaper-lua`,
        watchFolderMjsUrl: `/api/projects/${encodeURIComponent(project.id)}/daw/companion-scripts?script=watch-folder-mjs`,
        watchFolderShUrl: `/api/projects/${encodeURIComponent(project.id)}/daw/companion-scripts?script=watch-folder-sh`,
      },
    };
  }

  public async syncDawConnector(
    projectId: string,
    input: Omit<UnifiedDAWSyncInput, 'timeline' | 'action'> & {
      action: UnifiedDAWSyncInput['action'] | 'export_project' | 'set_param';
    }
  ): Promise<DAWSyncExecutionResult> {
    const project = this.requireProject(projectId);
    const projectConnectors = this.store.listDawConnectors(project.id);
    const storedConfig = projectConnectors.find((c) => c.id === input.connectorId);
    if (!storedConfig) {
      throw notFound(`DAW connector not found: ${input.connectorId}`);
    }
    this.validateDawBridgeUrl(storedConfig.bridgeUrl);
    if (storedConfig.watchFolderPath) {
      this.validateDawWatchFolderPath(storedConfig.watchFolderPath);
    }

    if (!this.dawConnectors.get(storedConfig.id)) {
      this.dawConnectors.register(storedConfig);
    }

    const normalizedAction: UnifiedDAWSyncInput['action'] =
      input.action === 'export_project'
        ? 'push_project'
        : input.action === 'set_param'
          ? 'track_param'
          : input.action;

    let safeMixdownPath: string | undefined;
    if (input.mixdownPath !== undefined) {
      if (input.mixdownPath.includes('\0')) {
        throw new StudioError(400, 'PATH_TRAVERSAL', 'Invalid mixdownPath: NUL byte is forbidden');
      }
      if (input.mixdownPath.trim().length > 0) {
        if (!storedConfig.watchFolderPath || !storedConfig.watchFolderPath.trim()) {
          throw badRequest(
            'DAW connector must configure watchFolderPath before importing a mixdownPath',
            'VALIDATION_ERROR'
          );
        }
        const canonicalWatchRoot = assertContainedInDir(
          storedConfig.watchFolderPath,
          storedConfig.watchFolderPath
        );
        const candidate = path.isAbsolute(input.mixdownPath)
          ? input.mixdownPath
          : path.resolve(storedConfig.watchFolderPath, input.mixdownPath);
        safeMixdownPath = assertContainedInDir(storedConfig.watchFolderPath, candidate);
        if (safeMixdownPath === canonicalWatchRoot) {
          throw badRequest(
            'mixdownPath must point to a WAV file inside the connector watch folder',
            'VALIDATION_ERROR'
          );
        }
        if (normalizedAction === 'import_mixdown') {
          if (!existsSync(safeMixdownPath)) {
            throw notFound('Mixdown file not found in watch folder.', 'MIXDOWN_NOT_FOUND');
          }
          let st;
          try {
            st = statSync(safeMixdownPath);
          } catch {
            throw notFound('Mixdown file not found in watch folder.', 'MIXDOWN_NOT_FOUND');
          }
          if (!st.isFile()) {
            throw badRequest(
              'mixdownPath must point to a regular file inside the connector watch folder',
              'VALIDATION_ERROR'
            );
          }
        }
      }
    }

    if (normalizedAction === 'import_mixdown') {
      if (!storedConfig.watchFolderPath || !storedConfig.watchFolderPath.trim()) {
        throw badRequest(
          'DAW connector must configure watchFolderPath before importing a mixdown',
          'VALIDATION_ERROR'
        );
      }

      let wavBuffer: Buffer;
      let filename: string;

      if (safeMixdownPath) {
        wavBuffer = readFileSync(safeMixdownPath);
        filename = path.basename(safeMixdownPath);
      } else {
        const connector = this.dawConnectors.get(storedConfig.id)!;
        const found = await connector.scanWatchFolderForLatestMixdown();
        if (!found) {
          throw notFound('No WAV mixdown found in watch folder.', 'MIXDOWN_NOT_FOUND');
        }
        const canonicalWatchRoot = assertContainedInDir(
          storedConfig.watchFolderPath,
          storedConfig.watchFolderPath
        );
        const safeScannedPath = assertContainedInDir(storedConfig.watchFolderPath, found.filePath);
        if (safeScannedPath === canonicalWatchRoot) {
          throw badRequest(
            'Scanned mixdown must be a regular file inside the connector watch folder',
            'VALIDATION_ERROR'
          );
        }
        let st;
        try {
          st = statSync(safeScannedPath);
        } catch {
          throw notFound('Mixdown file not found in watch folder.', 'MIXDOWN_NOT_FOUND');
        }
        if (!st.isFile()) {
          throw badRequest(
            'Scanned mixdown must be a regular file inside the connector watch folder',
            'VALIDATION_ERROR'
          );
        }
        wavBuffer = found.buffer;
        filename = path.basename(safeScannedPath);
      }

      const imported = await this.importDawMixdown(project.id, {
        wavBuffer,
        filename,
        activateMasterMix: true,
      });

      return {
        connectorId: input.connectorId,
        ok: true,
        details: {
          assetId: imported.asset.assetId,
          importedAssetId: imported.asset.assetId,
          importedUrl: imported.asset.url,
          trackId: imported.trackId,
          clipId: imported.clipId,
          durationSec: imported.wavMetadata.durationSec,
          sampleRate: imported.wavMetadata.sampleRate,
          masterMixActive: imported.masterMixActive,
          timeline: imported.timeline,
        },
      };
    }

    const timeline = this.ensureProjectTimeline(project);
    let result: DAWSyncExecutionResult;
    try {
      result = await this.dawConnectors.executeSyncCommand({
        ...input,
        action: normalizedAction,
        mixdownPath: safeMixdownPath,
        timeline,
      });
    } catch (err) {
      if (err instanceof DAWBridgeError) {
        throw new StudioError(
          err.code === 'DAW_BRIDGE_TIMEOUT' ? 504 : 502,
          err.code,
          err.message
        );
      }
      throw err;
    }

    return result;
  }

  public async updateMixBus(
    projectId: string,
    input: {
      trackId?: string;
      volumeDb?: number;
      pan?: number;
      muted?: boolean;
      solo?: boolean;
      eq?: Partial<TrackEq>;
      useDawMixdown?: boolean;
      dawMixdownAssetId?: string;
      enableMasterMix?: boolean;
      renderMixdown?: boolean;
      buses?:
        | Record<string, MixBusPatch>
        | Array<
            MixBusPatch & {
              id?: string;
              trackId?: string;
              track?: string;
              busId?: string;
              kind?: string;
              name?: string;
              bus?: string;
            }
          >;
    }
  ) {
    return this.locks.runExclusive(projectId, async () => {
      const project = this.requireProject(projectId);
      let timeline = this.ensureProjectTimeline(project);
      let updatedTrack: unknown;
      let updatedBus: unknown;

      const validatePatchValues = (patch: MixBusPatch, label: string): void => {
        if (patch.volumeDb !== undefined) {
          if (
            typeof patch.volumeDb !== 'number' ||
            !Number.isFinite(patch.volumeDb) ||
            patch.volumeDb < -60 ||
            patch.volumeDb > 12
          ) {
            throw badRequest(`${label} volumeDb must be a finite number between -60 and 12`);
          }
        }
        if (patch.pan !== undefined) {
          if (
            typeof patch.pan !== 'number' ||
            !Number.isFinite(patch.pan) ||
            patch.pan < -1 ||
            patch.pan > 1
          ) {
            throw badRequest(`${label} pan must be a finite number between -1 and 1`);
          }
        }
      };

      const assertMixdownAssetOwnership = (assetId: string | undefined): void => {
        const trimmed = assetId?.trim();
        if (!trimmed) return;
        const existing = this.store.getAsset(trimmed);
        if (!existing || (existing.projectId !== project.id && existing.projectId !== 'default')) {
          throw notFound(`Asset not found: ${trimmed}`);
        }
      };

      validatePatchValues(input, 'updateMixBus');
      assertMixdownAssetOwnership(input.dawMixdownAssetId);

      let hasNonEmptyBuses = false;
      if (input.buses !== undefined) {
        if (Array.isArray(input.buses)) {
          if (input.buses.length === 0) {
            throw badRequest('update_mix_bus "buses" array must not be empty');
          }
          for (let i = 0; i < input.buses.length; i++) {
            const item = input.buses[i];
            if (!item || typeof item !== 'object' || Array.isArray(item)) {
              throw badRequest(`update_mix_bus buses[${i}] must be an object`);
            }
            const targetKey = (
              item.trackId ??
              item.kind ??
              item.busId ??
              item.id ??
              item.bus ??
              item.track ??
              item.name ??
              ''
            ).trim();
            if (!targetKey) {
              throw badRequest(`update_mix_bus buses[${i}] requires a non-empty bus target key`);
            }
            validatePatchValues(item, `update_mix_bus buses[${i}]`);
            assertMixdownAssetOwnership(item.dawMixdownAssetId);
          }
          hasNonEmptyBuses = true;
        } else if (input.buses && typeof input.buses === 'object') {
          const entries = Object.entries(input.buses);
          if (entries.length === 0) {
            throw badRequest('update_mix_bus "buses" object must not be empty');
          }
          for (const [busKey, patch] of entries) {
            if (!busKey.trim()) {
              throw badRequest('update_mix_bus "buses" key must not be empty');
            }
            if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
              throw badRequest(`update_mix_bus buses["${busKey}"] must be an object`);
            }
            validatePatchValues(patch, `update_mix_bus buses["${busKey}"]`);
            assertMixdownAssetOwnership(patch.dawMixdownAssetId);
          }
          hasNonEmptyBuses = true;
        } else {
          throw badRequest('update_mix_bus "buses" must be a non-empty object or array');
        }
      }

      const trimmedTrackId = input.trackId?.trim() || undefined;
      if (
        !trimmedTrackId &&
        !hasNonEmptyBuses &&
        typeof input.enableMasterMix !== 'boolean' &&
        input.renderMixdown !== true
      ) {
        throw badRequest(
          'update_mix_bus requires "trackId", "bus", "track", "busId", non-empty "buses", "enableMasterMix", or "renderMixdown"'
        );
      }

      if (typeof input.enableMasterMix === 'boolean') {
        timeline = toggleMasterMixAB(timeline, input.enableMasterMix);
      }

      if (hasNonEmptyBuses && input.buses) {
        if (Array.isArray(input.buses)) {
          for (const item of input.buses) {
            const targetKey = (
              item.trackId ??
              item.kind ??
              item.busId ??
              item.id ??
              item.bus ??
              item.track ??
              item.name ??
              ''
            ).trim();
            if (!targetKey) continue;
            const res = applyMixBusUpdate(timeline, {
              trackId: targetKey,
              volumeDb: item.volumeDb,
              pan: item.pan,
              muted: item.muted,
              solo: item.solo,
              eq: item.eq,
              useDawMixdown: item.useDawMixdown,
              dawMixdownAssetId: item.dawMixdownAssetId,
            });
            timeline = res.timeline;
            updatedTrack = res.updatedTrack ?? updatedTrack;
            updatedBus = res.updatedBus ?? updatedBus;
          }
        } else {
          for (const [busKey, patch] of Object.entries(input.buses)) {
            if (!patch) continue;
            const res = applyMixBusUpdate(timeline, {
              trackId: busKey,
              volumeDb: patch.volumeDb,
              pan: patch.pan,
              muted: patch.muted,
              solo: patch.solo,
              eq: patch.eq,
              useDawMixdown: patch.useDawMixdown,
              dawMixdownAssetId: patch.dawMixdownAssetId,
            });
            timeline = res.timeline;
            updatedTrack = res.updatedTrack ?? updatedTrack;
            updatedBus = res.updatedBus ?? updatedBus;
          }
        }
      }

      if (trimmedTrackId) {
        const res = applyMixBusUpdate(timeline, {
          trackId: trimmedTrackId,
          volumeDb: input.volumeDb,
          pan: input.pan,
          muted: input.muted,
          solo: input.solo,
          eq: input.eq,
          useDawMixdown: input.useDawMixdown,
          dawMixdownAssetId: input.dawMixdownAssetId,
        });
        timeline = res.timeline;
        updatedTrack = res.updatedTrack;
        updatedBus = res.updatedBus;
      }

      project.timeline = timeline;
      this.store.saveProject(project);

      let mixdownAssetId: string | undefined;
      let mixdownUrl: string | undefined;
      let mixdownStats: Record<string, unknown> | undefined;

      if (input.renderMixdown === true) {
        const mixdown = await renderMultitrackMixdown(timeline, {
          assetResolver: this.createAudioAssetResolver(project),
          synthesizeMissing: true,
        });
        const assetId = generateId('asset');
        const filename = `${sanitizeFilename(project.title, 'mixdown')}_mixdown.wav`;
        const written = this.assetStorage.writeAssetBytes(assetId, filename, mixdown.wavBuffer);
        const asset = this.store.saveAsset(
          makeAssetRecord({
            assetId,
            projectId: project.id,
            kind: 'audio',
            mimeType: 'audio/wav',
            filename: written.safeFilename,
            url: this.assetStorage.getContentUrl(assetId),
            localPath: written.localPath,
            fileSizeBytes: written.fileSizeBytes,
            durationSec: mixdown.durationSec,
            sampleRate: mixdown.sampleRate,
            channels: mixdown.channels,
            sourceType: 'studio-mixdown',
          })
        );
        mixdownAssetId = asset.assetId;
        mixdownUrl = asset.url;
        mixdownStats = {
          sampleRate: mixdown.sampleRate,
          channels: mixdown.channels,
          bitDepth: mixdown.bitDepth,
          durationSec: mixdown.durationSec,
          peakDb: mixdown.peakDb,
          rmsDb: mixdown.rmsDb,
          clippedSamples: mixdown.clippedSamples,
          activeTrackIds: mixdown.activeTrackIds,
        };
      }

      const mixBuses = timeline.mixBuses ?? [];
      return {
        ...(updatedTrack !== undefined ? { track: updatedTrack } : {}),
        ...(updatedBus !== undefined ? { bus: updatedBus } : {}),
        buses: buildBusesDictionary(mixBuses),
        mixBuses,
        timeline,
        ...(mixdownAssetId ? { mixdownAssetId, mixdownUrl, mixdownStats } : {}),
      };
    });
  }

  public async importDawMixdown(
    projectId: string,
    input: {
      wavBuffer?: Buffer;
      assetId?: string;
      filename?: string;
      label?: string;
      activateMasterMix?: boolean;
    }
  ) {
    return this.locks.runExclusive(projectId, () => {
      const project = this.requireProject(projectId);
      const timeline = this.ensureProjectTimeline(project);

      let wavBuffer = input.wavBuffer;
      let filename = input.filename ?? 'daw_mixdown.wav';
      let existingAsset: AssetRecord | undefined;

      if (!wavBuffer && input.assetId) {
        existingAsset = this.store.getAsset(input.assetId);
        if (
          !existingAsset ||
          (existingAsset.projectId !== project.id && existingAsset.projectId !== 'default')
        ) {
          throw notFound(`Asset not found: ${input.assetId}`);
        }
        wavBuffer = this.assetStorage.readAssetBuffer(existingAsset);
        filename = existingAsset.filename;
      }

      if (!wavBuffer || wavBuffer.byteLength === 0) {
        throw badRequest('WAV mixdown audio bytes or valid assetId is required');
      }

      const targetAssetId = existingAsset?.assetId ?? generateId('asset');

      let imported;
      try {
        imported = importMixdownToTimeline(timeline, wavBuffer, {
          assetId: targetAssetId,
          filename,
          label: input.label,
          activateMasterMix: input.activateMasterMix ?? true,
        });
      } catch (err) {
        throw badRequest(
          `Invalid WAV mixdown: ${err instanceof Error ? err.message : String(err)}`,
          'INVALID_WAV'
        );
      }

      let asset = existingAsset;
      if (!asset) {
        const written = this.assetStorage.writeAssetBytes(targetAssetId, filename, wavBuffer);
        asset = this.store.saveAsset(
          makeAssetRecord({
            assetId: targetAssetId,
            projectId: project.id,
            kind: 'audio',
            mimeType: 'audio/wav',
            filename: written.safeFilename,
            url: this.assetStorage.getContentUrl(targetAssetId),
            localPath: written.localPath,
            fileSizeBytes: written.fileSizeBytes,
            durationSec: imported.wavMetadata.durationSec,
            sampleRate: imported.wavMetadata.sampleRate,
            channels: imported.wavMetadata.channels,
            sourceType: 'daw-mixdown-import',
          })
        );
      }

      project.timeline = imported.timeline;
      this.store.saveProject(project);

      return {
        asset,
        timeline: imported.timeline,
        trackId: imported.trackId,
        clipId: imported.clipId,
        wavMetadata: imported.wavMetadata,
        masterMixActive: imported.masterMixActive,
      };
    });
  }

  // ---------------------------------------------------------------------------
  // Multi-Provider LLM Chat Composer
  // ---------------------------------------------------------------------------

  public async composeChat(
    projectId: string,
    req: ChatComposerRequest,
    options?: {
      headerApiKey?: string;
      stream?: boolean;
      signal?: AbortSignal;
      onEvent?: (event: ChatSseEvent) => void;
    }
  ): Promise<ChatComposerResponse> {
    return this.chatComposer.compose(projectId, req, options);
  }

  // ---------------------------------------------------------------------------
  // SeedanceToolExecutor (Zero-Circular-Dependency Bridge to @seedance/mcp)
  // ---------------------------------------------------------------------------

  public async executeTool(
    name: CanonicalToolName,
    args: Record<string, unknown>,
    _ctx?: ToolExecutionContext
  ): Promise<unknown> {
    switch (name) {
      case 'parse_screenplay': {
        let projectId =
          typeof args['projectId'] === 'string' && args['projectId'].trim().length > 0
            ? args['projectId'].trim()
            : undefined;
        if (!projectId) {
          const created = this.createProject({
            title:
              typeof args['filename'] === 'string' && args['filename'].trim()
                ? args['filename'].trim()
                : 'MCP Screenplay Project',
          });
          projectId = created.id;
        }
        return this.parseProjectScreenplay(projectId, {
          content: String(args['content'] ?? ''),
          format: args['format'] as ScreenplayFormat | 'auto' | undefined,
          filename: typeof args['filename'] === 'string' ? args['filename'] : undefined,
        });
      }

      case 'generate_shot_list':
        return this.generateProjectShots(String(args['projectId'] ?? ''), {
          targetModel:
            typeof args['targetModel'] === 'string'
              ? args['targetModel']
              : typeof args['targetModelProfile'] === 'string'
                ? args['targetModelProfile']
                : undefined,
          sceneIds: Array.isArray(args['sceneIds']) ? args['sceneIds'].map(String) : undefined,
          pacing: typeof args['pacing'] === 'string' ? args['pacing'] : undefined,
          audioMode: args['audioMode'] as AudioMode | undefined,
        });

      case 'compile_seedance_prompt': {
        const compileArgs: Record<string, unknown> = {
          modelProfileId:
            typeof args['modelProfileId'] === 'string'
              ? args['modelProfileId']
              : typeof args['modelProfile'] === 'string'
                ? args['modelProfile']
                : undefined,
          providerId: typeof args['providerId'] === 'string' ? args['providerId'] : undefined,
          audioMode: args['audioMode'] as AudioMode | undefined,
          autoWorkaround:
            typeof args['autoWorkaround'] === 'boolean' ? args['autoWorkaround'] : undefined,
          autoFix: typeof args['autoFix'] === 'boolean' ? args['autoFix'] : undefined,
          whiteModelTagStyle:
            args['whiteModelTagStyle'] === 'en' || args['whiteModelTagStyle'] === 'zh'
              ? args['whiteModelTagStyle']
              : undefined,
          taskMode: typeof args['taskMode'] === 'string' ? args['taskMode'] : undefined,
          seedanceTaskMode:
            typeof args['seedanceTaskMode'] === 'string' ? args['seedanceTaskMode'] : undefined,
          ratio: typeof args['ratio'] === 'string' ? args['ratio'] : undefined,
          aspectRatio: typeof args['aspectRatio'] === 'string' ? args['aspectRatio'] : undefined,
          duration: typeof args['duration'] === 'number' ? args['duration'] : undefined,
          durationSec: typeof args['durationSec'] === 'number' ? args['durationSec'] : undefined,
          resolution: typeof args['resolution'] === 'string' ? args['resolution'] : undefined,
          return_last_frame:
            typeof args['return_last_frame'] === 'boolean'
              ? args['return_last_frame']
              : typeof args['returnLastFrame'] === 'boolean'
                ? args['returnLastFrame']
                : undefined,
          draft:
            typeof args['draft'] === 'boolean'
              ? args['draft']
              : typeof args['draftMode'] === 'boolean'
                ? args['draftMode']
                : undefined,
          draft_task_id:
            typeof args['draft_task_id'] === 'string'
              ? args['draft_task_id']
              : typeof args['draftTaskId'] === 'string'
                ? args['draftTaskId']
                : undefined,
          chainFromPreviousShotId:
            typeof args['chainFromPreviousShotId'] === 'string'
              ? args['chainFromPreviousShotId']
              : undefined,
          output_format:
            typeof args['output_format'] === 'string'
              ? args['output_format']
              : typeof args['outputFormat'] === 'string'
                ? args['outputFormat']
                : undefined,
          multimodalRefs: Array.isArray(args['multimodalRefs'])
            ? args['multimodalRefs']
            : undefined,
        };
        for (const key of Object.keys(compileArgs)) {
          if (compileArgs[key] === undefined) {
            delete compileArgs[key];
          }
        }
        return this.compileProjectShot(
          String(args['projectId'] ?? ''),
          String(args['shotId'] ?? ''),
          compileArgs
        );
      }

      case 'validate_seedance_shot':
        return this.validateProjectShot(
          String(args['projectId'] ?? ''),
          String(args['shotId'] ?? ''),
          {
            modelProfileId:
              typeof args['modelProfileId'] === 'string' ? args['modelProfileId'] : undefined,
            providerId: typeof args['providerId'] === 'string' ? args['providerId'] : undefined,
            audioMode: args['audioMode'] as AudioMode | undefined,
            autoFix: typeof args['autoFix'] === 'boolean' ? args['autoFix'] : undefined,
            framingStrategy:
              args['framingStrategy'] === 'omni_workaround' || args['framingStrategy'] === 'two_pass'
                ? args['framingStrategy']
                : undefined,
            ...(typeof args['chainFromPreviousShotId'] === 'string'
              ? { chainFromPreviousShotId: args['chainFromPreviousShotId'] }
              : {}),
          }
        );

      case 'list_workflows':
        return this.listWorkflows({
          tag: typeof args['tag'] === 'string' ? args['tag'] : undefined,
          model: typeof args['model'] === 'string' ? args['model'] : undefined,
        });

      case 'run_workflow': {
        const rawGate =
          args['gateDecision'] && typeof args['gateDecision'] === 'object'
            ? (args['gateDecision'] as Record<string, unknown>)
            : undefined;
        const gateDecision: ApprovalDecision | undefined =
          rawGate &&
          typeof rawGate['stepId'] === 'string' &&
          rawGate['stepId'].trim().length > 0 &&
          typeof rawGate['approved'] === 'boolean'
            ? {
                stepId: rawGate['stepId'].trim(),
                approved: rawGate['approved'],
                payload: rawGate['payload'],
                note: typeof rawGate['note'] === 'string' ? rawGate['note'] : undefined,
                reason: typeof rawGate['reason'] === 'string' ? rawGate['reason'] : undefined,
              }
            : undefined;
        return this.runWorkflow(
          String(args['projectId'] ?? ''),
          String(args['workflowId'] ?? ''),
          {
            inputs:
              args['inputs'] && typeof args['inputs'] === 'object'
                ? (args['inputs'] as Record<string, unknown>)
                : undefined,
            dryRun: typeof args['dryRun'] === 'boolean' ? args['dryRun'] : undefined,
            resumeExecutionId:
              typeof args['resumeExecutionId'] === 'string' &&
              args['resumeExecutionId'].trim().length > 0
                ? args['resumeExecutionId'].trim()
                : undefined,
            gateDecision,
          }
        );
      }

      case 'register_workflow': {
        const manifest =
          typeof args['manifest'] === 'string'
            ? args['manifest']
            : typeof args['workflowYaml'] === 'string'
              ? args['workflowYaml']
              : typeof args['yaml'] === 'string'
                ? args['yaml']
                : undefined;
        return this.registerWorkflow({
          manifest,
          definition: args['definition'],
        });
      }

      case 'generate_media':
        return this.generateMedia(String(args['projectId'] ?? ''), {
          shotId: typeof args['shotId'] === 'string' ? args['shotId'] : undefined,
          kind: args['kind'] as MediaKind,
          providerId: String(args['providerId'] ?? 'local-deterministic'),
          modelId: typeof args['modelId'] === 'string' ? args['modelId'] : undefined,
          prompt: String(args['prompt'] ?? ''),
          aspectRatio: args['aspectRatio'] as MediaGenerationRequest['aspectRatio'],
          resolution: args['resolution'] as MediaGenerationRequest['resolution'],
          durationSec:
            typeof args['durationSec'] === 'number' ? args['durationSec'] : undefined,
          generateAudio:
            typeof args['generateAudio'] === 'boolean' ? args['generateAudio'] : undefined,
          references: Array.isArray(args['references'])
            ? (args['references'] as MediaGenerationRequest['references'])
            : undefined,
          taskMode: args['taskMode'] as MediaGenerationRequest['taskMode'],
        });

      case 'get_media_job':
        return this.getMediaJob(String(args['jobId'] ?? ''));

      case 'list_media_providers':
        return this.listMediaProviders(args['kind'] as MediaKind | undefined);

      case 'get_timeline':
        return this.getProjectTimeline(String(args['projectId'] ?? ''));

      case 'edit_timeline':
        return this.editProjectTimeline(String(args['projectId'] ?? ''), args);

      case 'render_timeline':
        return this.renderTimeline(String(args['projectId'] ?? ''), {
          format: (args['format'] as 'mp4' | 'otio' | 'fcpxml' | 'edl' | 'srt') ?? 'mp4',
          resolution: args['resolution'] as '480p' | '720p' | '1080p' | undefined,
          fps: typeof args['fps'] === 'number' ? args['fps'] : undefined,
        });

      case 'export_daw_project':
        return this.exportDaw(String(args['projectId'] ?? ''), {
          format: (args['format'] as DAWExportFormat) ?? 'dawproject',
          includeSpottingSheet:
            typeof args['includeSpottingSheet'] === 'boolean'
              ? args['includeSpottingSheet']
              : undefined,
        });

      case 'sync_daw_connector': {
        const rawAction =
          typeof args['action'] === 'string' && args['action'].trim()
            ? args['action'].trim()
            : undefined;
        const rawCommand =
          typeof args['command'] === 'string' && args['command'].trim()
            ? args['command'].trim()
            : undefined;
        const resolvedRaw = rawAction ?? rawCommand;
        if (!resolvedRaw) {
          throw badRequest('sync_daw_connector requires "action" or "command"');
        }
        const isOneBasedCommandTrackParam =
          rawAction === undefined && rawCommand === 'trackParam';
        const resolvedAction = (
          resolvedRaw === 'trackParam' ? 'track_param' : resolvedRaw
        ) as UnifiedDAWSyncInput['action'] | 'export_project' | 'set_param';
        const rawTrackIndex =
          typeof args['trackIndex'] === 'number' ? args['trackIndex'] : undefined;
        const normalizedTrackIndex =
          isOneBasedCommandTrackParam && rawTrackIndex !== undefined
            ? rawTrackIndex >= 1
              ? rawTrackIndex - 1
              : 0
            : rawTrackIndex;
        return this.syncDawConnector(String(args['projectId'] ?? ''), {
          connectorId: String(args['connectorId'] ?? ''),
          action: resolvedAction,
          transportCmd: args['transportCmd'] as 'play' | 'stop' | 'pause' | 'seek' | undefined,
          timeSec: typeof args['timeSec'] === 'number' ? args['timeSec'] : undefined,
          bpm: typeof args['bpm'] === 'number' ? args['bpm'] : undefined,
          trackIndex: normalizedTrackIndex,
          param: args['param'] as 'volume' | 'pan' | 'mute' | 'solo' | undefined,
          value:
            typeof args['value'] === 'number' || typeof args['value'] === 'boolean'
              ? args['value']
              : undefined,
          exportFormat: args['exportFormat'] as DAWExportFormat | undefined,
          mixdownPath: typeof args['mixdownPath'] === 'string' ? args['mixdownPath'] : undefined,
        });
      }

      case 'update_mix_bus': {
        const trackId =
          (typeof args['trackId'] === 'string' && args['trackId'].trim()) ||
          (typeof args['bus'] === 'string' && args['bus'].trim()) ||
          (typeof args['track'] === 'string' && args['track'].trim()) ||
          (typeof args['busId'] === 'string' && args['busId'].trim()) ||
          undefined;
        const rawBuses = args['buses'];
        let hasNonEmptyBuses = false;
        let buses: Parameters<StudioService['updateMixBus']>[1]['buses'];
        if (rawBuses !== undefined) {
          if (Array.isArray(rawBuses)) {
            if (rawBuses.length === 0) {
              throw badRequest('update_mix_bus "buses" array must not be empty');
            }
            hasNonEmptyBuses = true;
            buses = rawBuses as Parameters<StudioService['updateMixBus']>[1]['buses'];
          } else if (rawBuses && typeof rawBuses === 'object') {
            if (Object.keys(rawBuses as Record<string, unknown>).length === 0) {
              throw badRequest('update_mix_bus "buses" object must not be empty');
            }
            hasNonEmptyBuses = true;
            buses = rawBuses as Parameters<StudioService['updateMixBus']>[1]['buses'];
          } else {
            throw badRequest('update_mix_bus "buses" must be a non-empty object or array');
          }
        }
        const enableMasterMix =
          typeof args['enableMasterMix'] === 'boolean' ? args['enableMasterMix'] : undefined;
        const useDawMixdown =
          typeof args['useDawMixdown'] === 'boolean' ? args['useDawMixdown'] : undefined;
        const dawMixdownAssetId =
          typeof args['dawMixdownAssetId'] === 'string' ? args['dawMixdownAssetId'] : undefined;
        const renderMixdown =
          typeof args['renderMixdown'] === 'boolean' ? args['renderMixdown'] : undefined;

        if (
          !trackId &&
          !hasNonEmptyBuses &&
          enableMasterMix === undefined &&
          renderMixdown !== true
        ) {
          throw badRequest(
            'update_mix_bus requires "trackId", "bus", "track", "busId", non-empty "buses", "enableMasterMix", or "renderMixdown"'
          );
        }

        return this.updateMixBus(String(args['projectId'] ?? ''), {
          trackId,
          volumeDb: typeof args['volumeDb'] === 'number' ? args['volumeDb'] : undefined,
          pan: typeof args['pan'] === 'number' ? args['pan'] : undefined,
          muted: typeof args['muted'] === 'boolean' ? args['muted'] : undefined,
          solo: typeof args['solo'] === 'boolean' ? args['solo'] : undefined,
          eq: args['eq'] as Partial<TrackEq> | undefined,
          useDawMixdown,
          dawMixdownAssetId,
          enableMasterMix,
          buses,
          renderMixdown,
        });
      }

      case 'get_project_state':
        return {
          project: this.getProjectState(String(args['projectId'] ?? ''), {
            includeAst:
              typeof args['includeAst'] === 'boolean' ? args['includeAst'] : undefined,
            includeShots:
              typeof args['includeShots'] === 'boolean' ? args['includeShots'] : undefined,
            includeTimeline:
              typeof args['includeTimeline'] === 'boolean' ? args['includeTimeline'] : undefined,
          }),
        };

      case 'compose_chat_action':
        return this.composeChat(String(args['projectId'] ?? ''), {
          message: String(args['message'] ?? ''),
          provider: typeof args['provider'] === 'string' ? args['provider'] : undefined,
          applyPatches:
            typeof args['applyPatches'] === 'boolean' ? args['applyPatches'] : undefined,
          stream: false,
        });

      default: {
        const exhaustive: never = name;
        throw new MediaProviderError('VALIDATION_ERROR', `Unknown tool: ${String(exhaustive)}`);
      }
    }
  }

  public async readModelsResource() {
    return {
      models: listModelProfiles(),
      aliases: MODEL_ID_ALIASES,
    };
  }

  public async readWorkflowsResource() {
    return this.listWorkflows();
  }

  public async readProvidersResource() {
    return this.listMediaProviders();
  }

  public async readProjectResource(projectId: string) {
    return {
      project: this.getProjectState(projectId),
    };
  }

  public async close(): Promise<void> {
    await this.dawConnectors.disconnectAll();
    this.store.close();
  }
}

import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  AspectRatioSchema,
  MODEL_ID_ALIASES,
  ResolutionSchema,
  ScreenplayProjectSchema,
  SeedanceOutputFormatSchema,
  SeedanceTaskModeSchema,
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
  validateWorkflowManifest,
  type ApprovalDecision,
  type AudioMode,
  type CanonicalToolName,
  type DAWExportFormat,
  type LintIssue,
  type MediaGenerationRequest,
  type MediaKind,
  type MultimodalApiRole,
  type MultimodalRefSlot,
  type MultimodalSourceType,
  type ScreenplayFormat,
  type ScreenplayProject,
  type SeedanceTaskMode,
  type Shot,
  type ShotChainLink,
  type TrackEq,
  type WorkflowDefinition,
  type WorkflowExecutionTrace,
} from '@seedance/core';
import {
  DAWConnectorRegistry,
  DAWExporter,
  FFmpegRenderer,
  NLEExporter,
  TimelineEngine,
  applyMixBusUpdate,
  createDefaultMediaProviderRegistry,
  renderMultitrackMixdown,
  toggleMasterMixAB,
  type EditTimelineToolCallInput,
  type TimelineAssetInput,
} from '@seedance/media';
import type {
  EmbeddedExecutorOptions,
  SeedanceToolExecutor,
  ToolExecutionContext,
} from './types.js';

const MAX_WORKFLOW_NESTING_DEPTH = 4;
const workflowCallStack = new AsyncLocalStorage<string[]>();

function normalizeEmbeddedMultimodalRefs(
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
      ...(item['mediaMeta'] && typeof item['mediaMeta'] === 'object' && !Array.isArray(item['mediaMeta'])
        ? { mediaMeta: item['mediaMeta'] as MultimodalRefSlot['mediaMeta'] }
        : {}),
    });
  }
  return result;
}

/**
 * Creates a standalone, zero-server-required `SeedanceToolExecutor` backed
 * directly by `@seedance/core` and `@seedance/media`.
 *
 * Used automatically by `seedance-studio-mcp` (stdio CLI) when `STUDIO_API_URL`
 * is unset so every tool works out-of-the-box offline.
 */
export function createEmbeddedToolExecutor(
  options?: EmbeddedExecutorOptions
): SeedanceToolExecutor {
  const outputDir =
    options?.outputDir ?? mkdtempSync(path.join(tmpdir(), 'seedance-mcp-'));
  mkdirSync(outputDir, { recursive: true });

  const projects = new Map<string, ScreenplayProject>();
  const engines = new Map<string, TimelineEngine>();
  const workflowTraces = new Map<string, WorkflowExecutionTrace>();
  const workflowRegistry = createDefaultWorkflowRegistry();
  const mediaRegistry = createDefaultMediaProviderRegistry({
    outputDir,
    env: options?.env ?? process.env,
  });
  const nleExporter = new NLEExporter();
  const ffmpegRenderer = new FFmpegRenderer();
  const dawExporter = new DAWExporter({ nleExporter });
  const dawConnectors = new DAWConnectorRegistry({ dawExporter });

  function getOrCreateProject(projectId?: string, title?: string): ScreenplayProject {
    if (projectId && projects.has(projectId)) {
      return projects.get(projectId)!;
    }
    const id = projectId?.trim() || generateId('proj');
    const now = new Date().toISOString();
    const timelineEngine = TimelineEngine.createDefault({
      projectId: id,
      name: `${title || 'Embedded Project'} Timeline`,
    });
    const project = ScreenplayProjectSchema.parse({
      id,
      title: title?.trim() || 'Embedded Screenplay Project',
      createdAt: now,
      updatedAt: now,
      timeline: timelineEngine.getState(),
    });
    projects.set(id, project);
    engines.set(id, timelineEngine);
    return project;
  }

  function requireProject(projectId: unknown): ScreenplayProject {
    if (typeof projectId !== 'string' || !projectId.trim()) {
      throw new Error('projectId is required');
    }
    const proj = projects.get(projectId);
    if (!proj) {
      throw new Error(`Project not found: ${projectId}`);
    }
    return proj;
  }

  function getTimelineEngine(project: ScreenplayProject): TimelineEngine {
    let engine = engines.get(project.id);
    if (!engine) {
      engine = project.timeline
        ? new TimelineEngine(project.timeline)
        : TimelineEngine.createDefault({
            projectId: project.id,
            name: `${project.title} Timeline`,
          });
      engines.set(project.id, engine);
      project.timeline = engine.getState();
    }
    return engine;
  }

  const executor: SeedanceToolExecutor = {
    async executeTool(
      name: CanonicalToolName,
      args: Record<string, unknown>,
      _ctx?: ToolExecutionContext
    ): Promise<unknown> {
      switch (name) {
        case 'parse_screenplay': {
          const content = String(args['content'] ?? '');
          if (!content.trim()) {
            throw new Error('Screenplay content must be non-empty');
          }
          const format = (args['format'] as ScreenplayFormat | 'auto' | undefined) ?? 'auto';
          const filename = typeof args['filename'] === 'string' ? args['filename'] : undefined;
          const project = getOrCreateProject(
            typeof args['projectId'] === 'string' ? args['projectId'] : undefined,
            filename
          );

          const ast = parseScreenplay(content, { format, filename });
          const fatalErrors = ast.warnings.filter((w) => w.severity === 'error');
          if (fatalErrors.length > 0) {
            throw new Error(
              `Malformed ${ast.format.toUpperCase()} screenplay: ${fatalErrors.map((e) => e.message).join('; ')}`
            );
          }
          const breakdown = extractScreenplayElements(ast);
          const visualBible = buildVisualBible(ast, breakdown);

          project.rawScreenplay = content;
          project.screenplayAst = ast;
          project.formatSource = ast.format === 'markdown' ? 'plaintext' : ast.format;
          project.visualBible = visualBible;
          if (ast.titlePage?.title && project.title === 'Embedded Screenplay Project') {
            project.title = ast.titlePage.title;
          }
          project.updatedAt = new Date().toISOString();
          project.revision += 1;

          return {
            projectId: project.id,
            format: ast.format,
            ast,
            scenes: ast.scenes,
            breakdown,
            visualBible,
            warnings: ast.warnings,
            fidelityReport: ast.fidelityReport,
          };
        }

        case 'generate_shot_list': {
          const project = requireProject(args['projectId']);
          if (!project.screenplayAst) {
            throw new Error('Project has no parsed screenplay AST. Run parse_screenplay first.');
          }
          const targetModel =
            typeof args['targetModel'] === 'string' && args['targetModel'].trim().length > 0
              ? args['targetModel'].trim()
              : typeof args['targetModelProfile'] === 'string' &&
                  args['targetModelProfile'].trim().length > 0
                ? args['targetModelProfile'].trim()
                : project.targetModelProfile;
          const profile = resolveEffectiveProfile(targetModel);
          const audioMode =
            (args['audioMode'] as AudioMode | undefined) ?? project.globalStyle.audioMode;
          const pacing =
            (args['pacing'] as 'tight' | 'balanced' | 'long_take' | undefined) ?? 'balanced';
          const sceneIds = Array.isArray(args['sceneIds'])
            ? args['sceneIds'].map(String)
            : undefined;

          const breakdown = generateShotBreakdown(project.screenplayAst, project.visualBible, {
            profile,
            targetModelProfile: profile.id,
            audioMode,
            pacing,
            globalStyle: project.globalStyle,
            sceneIds,
          });
          const spotting = generateSpottingSheet({
            projectId: project.id,
            scenes: breakdown.scenes,
            shots: breakdown.shots,
            visualBible: project.visualBible,
            audioMode,
          });

          project.targetModelProfile = profile.id;
          project.scenes = breakdown.scenes;
          project.shots = breakdown.shots;
          project.spottingSheet = spotting.cues;
          project.updatedAt = new Date().toISOString();
          project.revision += 1;

          return {
            projectId: project.id,
            scenes: breakdown.scenes,
            shots: breakdown.shots,
            floorplans: breakdown.floorplans,
            spottingSheet: spotting,
            continuityAudit: breakdown.continuityAudit,
            warnings: breakdown.warnings,
          };
        }

        case 'compile_seedance_prompt': {
          const project = requireProject(args['projectId']);
          const shotId = String(args['shotId'] ?? '');
          const shotIdx = project.shots.findIndex((s) => s.shotId === shotId);
          if (shotIdx === -1) {
            throw new Error(`Shot not found: ${shotId}`);
          }
          let shot = deepClone(project.shots[shotIdx]!);
          const effectiveGlobalStyle = deepClone(project.globalStyle);
          const profileId =
            typeof args['modelProfileId'] === 'string'
              ? args['modelProfileId']
              : typeof args['modelProfile'] === 'string'
                ? args['modelProfile']
                : project.targetModelProfile;
          const providerId =
            typeof args['providerId'] === 'string' && args['providerId'].trim()
              ? args['providerId'].trim()
              : undefined;
          const profile = resolveEffectiveProfile(profileId, providerId);

          let hasInlineOverrides = false;
          let explicitTaskMode = false;
          const rawTaskMode = args['seedanceTaskMode'] ?? args['taskMode'];
          if (typeof rawTaskMode === 'string') {
            const parsedMode = SeedanceTaskModeSchema.safeParse(rawTaskMode);
            if (parsedMode.success) {
              shot.seedanceTaskMode = parsedMode.data;
              explicitTaskMode = true;
              hasInlineOverrides = true;
            }
          }
          const rawRatio = args['ratio'] ?? args['aspectRatio'];
          if (typeof rawRatio === 'string') {
            const parsedRatio = AspectRatioSchema.safeParse(rawRatio.trim());
            if (parsedRatio.success) {
              if (parsedRatio.data !== 'adaptive') {
                effectiveGlobalStyle.aspectRatio = parsedRatio.data;
              }
              hasInlineOverrides = true;
            }
          }
          if (typeof args['resolution'] === 'string') {
            const parsedRes = ResolutionSchema.safeParse(args['resolution'].trim().toLowerCase());
            if (parsedRes.success) {
              effectiveGlobalStyle.resolution = parsedRes.data;
              hasInlineOverrides = true;
            }
          }
          const rawContainer =
            args['output_format'] ?? args['outputFormat'] ?? args['outputContainer'];
          if (typeof rawContainer === 'string') {
            const parsedContainer = SeedanceOutputFormatSchema.safeParse(
              rawContainer.trim().toLowerCase()
            );
            if (parsedContainer.success) {
              shot.outputContainer = parsedContainer.data;
              hasInlineOverrides = true;
            }
          }
          const hasMultimodalOverride = Array.isArray(args['multimodalRefs']);
          if (hasMultimodalOverride) {
            const normalizedRefs = normalizeEmbeddedMultimodalRefs(
              args['multimodalRefs'] as unknown[],
              shot.seedanceTaskMode
            );
            shot.multimodalRefs = normalizedRefs;
            hasInlineOverrides = true;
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
              } else if (!hasRefVideo && normalizedRefs.length > 0) {
                shot.seedanceTaskMode = 'omni_r2v';
              }
            }
          }
          const rawDuration = args['durationSec'] ?? args['duration'];
          if (typeof rawDuration === 'number' && Number.isFinite(rawDuration)) {
            const rounded = Math.round(rawDuration);
            const isEditMode =
              shot.seedanceTaskMode === 'edit_video' || shot.seedanceTaskMode === 'edit_audio';
            if (!(isEditMode && rounded === -1)) {
              shot.durationSec = rounded;
            }
            hasInlineOverrides = true;
          }
          const rawReturnLastFrame = args['return_last_frame'] ?? args['returnLastFrame'];
          if (typeof rawReturnLastFrame === 'boolean') {
            shot.continuity.returnLastFrame = rawReturnLastFrame;
            hasInlineOverrides = true;
          }
          const rawDraft = args['draft'] ?? args['draftMode'];
          if (typeof rawDraft === 'boolean') {
            shot.draftMode = rawDraft;
            hasInlineOverrides = true;
          }
          const rawDraftTaskId = args['draft_task_id'] ?? args['draftTaskId'];
          if (typeof rawDraftTaskId === 'string') {
            shot.draftTaskId = rawDraftTaskId;
            hasInlineOverrides = true;
          }
          if (typeof args['chainFromPreviousShotId'] === 'string') {
            shot.continuity.chainFromPreviousShotId = args['chainFromPreviousShotId'];
            hasInlineOverrides = true;
          }

          const audioMode =
            (args['audioMode'] as AudioMode | undefined) ??
            shot.audioModeOverride ??
            effectiveGlobalStyle.audioMode;
          const scene = project.scenes.find((s) => s.sceneId === shot.sceneId);

          let chainErrors: LintIssue[] = [];
          let chainLinks: ShotChainLink[] = [];
          let chainedPredecessorShot: Shot | undefined;
          if (shot.continuity.chainFromPreviousShotId) {
            const hasExplicitFirstFrame =
              hasMultimodalOverride &&
              shot.multimodalRefs.some((r) => r.apiRole === 'first_frame');
            const shotsWithOverride = project.shots.map((s, idx) => (idx === shotIdx ? shot : s));
            const shotsForChain = extractReachableChainSubgraph(shotsWithOverride, shot.shotId);
            const chainRes = applyReturnLastFrameChaining(
              shotsForChain,
              (s) =>
                s.shotId === shot.shotId
                  ? profile
                  : resolveEffectiveProfile(
                      s.modelProfileOverride ?? project.targetModelProfile,
                      providerId
                    ),
              { conflictStrategy: args['autoWorkaround'] === false ? 'two_pass' : 'omni_workaround' }
            );
            chainErrors = chainRes.errors;
            chainLinks = chainRes.links.filter((l) => l.toShotId === shot.shotId);
            if (chainRes.errors.length === 0) {
              const prevId = shot.continuity.chainFromPreviousShotId;
              chainedPredecessorShot = chainRes.shots.find((s) => s.shotId === prevId);
              if (!hasExplicitFirstFrame) {
                const chainedShot = chainRes.shots.find((s) => s.shotId === shot.shotId);
                if (chainedShot) {
                  shot = chainedShot;
                }
              }
            }
          }

          let appliedAutoFixes: string[] | undefined;
          const explicitAutoFix = args['autoFix'] === true;
          const defaultE1Workaround = args['autoWorkaround'] !== false;
          if (explicitAutoFix || defaultE1Workaround) {
            const initialLint = lintSeedanceShot(shot, {
              profile,
              visualBible: project.visualBible,
              audioMode,
            });
            const shouldApplyAutoFix = explicitAutoFix
              ? initialLint.issues.some((i) => i.autoFixable)
              : initialLint.issues.some(
                  (i) => i.severity === 'error' && i.edgeCaseId === 'E1'
                );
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

          const whiteModelTagStyle =
            args['whiteModelTagStyle'] === 'en' || args['whiteModelTagStyle'] === 'zh'
              ? args['whiteModelTagStyle']
              : undefined;

          let compiled = compileSeedancePrompt(shot, {
            profile,
            audioMode,
            visualBible: project.visualBible,
            scene,
            globalStyle: effectiveGlobalStyle,
            whiteModelTagStyle,
            omniFirstFrameSlotTag: shot.omniFirstFrameSlotTag,
          });
          let task = buildSeedanceTaskFromShot(shot, {
            profile,
            providerId,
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
                whiteModelTagStyle,
                omniFirstFrameSlotTag: shot.omniFirstFrameSlotTag,
              });
              task = buildSeedanceTaskFromShot(shot, {
                profile,
                providerId,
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
          const costEstimate = estimateShotTokenCost(
            {
              outputSeconds:
                task.payload.duration > 0 ? task.payload.duration : Math.max(4, shot.durationSec),
              resolution: task.payload.resolution,
              aspectRatio:
                task.payload.ratio === 'adaptive'
                  ? effectiveGlobalStyle.aspectRatio
                  : task.payload.ratio,
              multimodalRefs: shot.multimodalRefs,
              generateAudio: task.payload.generate_audio,
            },
            profile
          );

          if (!hasInlineOverrides) {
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
            project.updatedAt = new Date().toISOString();
            project.revision += 1;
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
        }

        case 'validate_seedance_shot': {
          const project = requireProject(args['projectId']);
          const shotId = String(args['shotId'] ?? '');
          const shotIdx = project.shots.findIndex((s) => s.shotId === shotId);
          if (shotIdx === -1) {
            throw new Error(`Shot not found: ${shotId}`);
          }
          let shot = deepClone(project.shots[shotIdx]!);
          let hasInlineOverride = false;
          if (typeof args['chainFromPreviousShotId'] === 'string') {
            shot.continuity.chainFromPreviousShotId = args['chainFromPreviousShotId'];
            hasInlineOverride = true;
          }
          const profileId =
            typeof args['modelProfileId'] === 'string'
              ? args['modelProfileId']
              : project.targetModelProfile;
          const providerId =
            typeof args['providerId'] === 'string' ? args['providerId'] : undefined;
          const profile = resolveEffectiveProfile(profileId, providerId);
          const audioMode =
            (args['audioMode'] as AudioMode | undefined) ??
            shot.audioModeOverride ??
            project.globalStyle.audioMode;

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
                      providerId
                    ),
              {
                conflictStrategy:
                  args['framingStrategy'] === 'two_pass' ? 'two_pass' : 'omni_workaround',
              }
            );
            chainErrors = chainRes.errors;
            chainLinks = chainRes.links.filter((l) => l.toShotId === shot.shotId);
            if (chainRes.errors.length === 0 && args['autoFix'] === true) {
              const prevId = shot.continuity.chainFromPreviousShotId;
              chainedPredecessorShot = chainRes.shots.find((s) => s.shotId === prevId);
              const chainedShot = chainRes.shots.find((s) => s.shotId === shot.shotId);
              if (chainedShot) {
                shot = chainedShot;
              }
            }
          }

          let fixedShot: Shot | undefined;
          let appliedRuleIds: string[] | undefined;
          if (args['autoFix'] === true) {
            const fixed = autoFixSeedanceShot(shot, {
              profile,
              visualBible: project.visualBible,
              audioMode,
              framingStrategy:
                args['framingStrategy'] === 'two_pass' ? 'two_pass' : 'omni_workaround',
            });
            shot = fixed.shot;
            fixedShot = fixed.shot;
            appliedRuleIds = fixed.appliedRuleIds;
            if (!hasInlineOverride) {
              project.shots[shotIdx] = shot;
              if (chainedPredecessorShot) {
                const prevIdx = project.shots.findIndex(
                  (s) => s.shotId === chainedPredecessorShot!.shotId
                );
                if (prevIdx !== -1 && prevIdx !== shotIdx) {
                  project.shots[prevIdx] = chainedPredecessorShot;
                }
              }
            }
          }

          const lint = lintSeedanceShot(shot, {
            profile,
            visualBible: project.visualBible,
            audioMode,
          });
          const shotsForAudit = project.shots.map((s, idx) => (idx === shotIdx ? shot : s));
          const continuity = auditShotContinuity(project.scenes, shotsForAudit, profile);
          const continuityIssues = continuity.issues.filter(
            (i) => i.shotId === shot.shotId || (!i.shotId && i.sceneId === shot.sceneId)
          );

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
        }

        case 'list_workflows': {
          const tag = typeof args['tag'] === 'string' ? args['tag'] : undefined;
          const model = typeof args['model'] === 'string' ? args['model'] : undefined;
          const workflows = workflowRegistry.list({ tag, model });
          return { workflows };
        }

        case 'register_workflow': {
          const manifestSource =
            typeof args['manifest'] === 'string'
              ? args['manifest']
              : typeof args['workflowYaml'] === 'string'
                ? args['workflowYaml']
                : typeof args['yaml'] === 'string'
                  ? args['yaml']
                  : undefined;
          let validation;
          if (manifestSource !== undefined) {
            validation = parseWorkflowManifest(manifestSource);
          } else if (args['definition'] && typeof args['definition'] === 'object') {
            validation = validateWorkflowManifest(args['definition']);
          } else {
            throw new Error(
              'register_workflow requires either "manifest" (YAML/JSON string) or "definition" (object)'
            );
          }

          if (!validation.valid || !validation.definition) {
            throw new Error(
              `Invalid workflow manifest: ${[
                ...validation.schemaErrors.map((e) => `${e.path}: ${e.message}`),
                ...validation.dagDiagnostics.map((d) => d.message),
              ].join('; ')}`
            );
          }

          const existingWf = workflowRegistry.get(validation.definition.metadata.id);
          if (existingWf?.metadata.builtIn === true) {
            throw new Error(
              `BUILTIN_WORKFLOW_IMMUTABLE: Cannot overwrite built-in workflow "${validation.definition.metadata.id}"`
            );
          }
          validation.definition.metadata.builtIn = false;

          workflowRegistry.registerDefinition(validation.definition);
          return {
            registered: true,
            workflowId: validation.definition.metadata.id,
            version: validation.definition.metadata.version,
            executionOrder: validation.executionOrder,
            validationWarnings: validation.dagDiagnostics.map((d) => d.message),
          };
        }

        case 'run_workflow': {
          const project = requireProject(args['projectId']);
          const workflowId = String(args['workflowId'] ?? '');
          const definition: WorkflowDefinition | undefined = workflowRegistry.get(workflowId);
          if (!definition) {
            throw new Error(`Workflow not found: ${workflowId}`);
          }
          const activeStack = workflowCallStack.getStore() ?? [];
          if (activeStack.includes(definition.metadata.id)) {
            const err = new Error(
              `WORKFLOW_RECURSION_ERROR: Recursive workflow invocation detected (${[...activeStack, definition.metadata.id].join(' -> ')})`
            );
            err.name = 'WORKFLOW_RECURSION_ERROR';
            throw err;
          }
          if (activeStack.length >= MAX_WORKFLOW_NESTING_DEPTH) {
            const err = new Error(
              `WORKFLOW_RECURSION_ERROR: Maximum nested workflow depth (${MAX_WORKFLOW_NESTING_DEPTH}) exceeded`
            );
            err.name = 'WORKFLOW_RECURSION_ERROR';
            throw err;
          }
          const callerInputs =
            args['inputs'] && typeof args['inputs'] === 'object' && !Array.isArray(args['inputs'])
              ? (args['inputs'] as Record<string, unknown>)
              : {};
          const dryRun = Boolean(args['dryRun']);

          let resumeTrace: WorkflowExecutionTrace | undefined;
          const resumeExecutionId =
            typeof args['resumeExecutionId'] === 'string'
              ? args['resumeExecutionId'].trim()
              : '';
          if (resumeExecutionId.length > 0) {
            const candidate = workflowTraces.get(resumeExecutionId);
            if (!candidate || candidate.projectId !== project.id) {
              throw new Error(`Workflow execution not found: ${resumeExecutionId}`);
            }
            if (candidate.workflowId !== definition.metadata.id) {
              throw new Error(
                `Workflow execution "${resumeExecutionId}" does not match workflow "${definition.metadata.id}"`
              );
            }
            resumeTrace = candidate;
          }

          const inputs: Record<string, unknown> = resumeTrace
            ? {
                ...callerInputs,
                ...Object.fromEntries(
                  Object.entries(resumeTrace.inputs ?? {}).filter(([, value]) => value !== undefined)
                ),
              }
            : callerInputs;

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

          const trace = await workflowCallStack.run(
            [...activeStack, definition.metadata.id],
            async () =>
              executeWorkflow(
                definition,
                {
                  invokeBuiltinTool: async (toolName, toolArgs) => {
                    const out = await executor.executeTool(toolName as CanonicalToolName, {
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
                      const nestedErr = new Error(
                        failedTrace.error ?? 'Nested workflow execution failed'
                      );
                      nestedErr.name = failedTrace.errorCode ?? 'NESTED_WORKFLOW_FAILED';
                      throw nestedErr;
                    }
                    return out;
                  },
                  invokeMediaGenerate: async (provider, params, ctx) =>
                    executor.executeTool('generate_media', {
                      ...params,
                      projectId: project.id,
                      providerId:
                        provider ||
                        (typeof params['providerId'] === 'string' &&
                        params['providerId'].trim().length > 0
                          ? params['providerId'].trim()
                          : 'local-deterministic'),
                      kind: ctx.mediaKind ?? (params['kind'] as MediaKind) ?? 'image',
                      prompt: String(params['prompt'] ?? `Workflow step ${ctx.stepId}`),
                    }),
                  invokeDawExport: async (format, params) =>
                    executor.executeTool('export_daw_project', {
                      ...params,
                      projectId: project.id,
                      format,
                    }),
                  invokeNleExport: async (format, params) =>
                    executor.executeTool('render_timeline', {
                      ...params,
                      projectId: project.id,
                      format,
                    }),
                  invokeLlmStep: async (step, resolvedInput) => ({
                    stepId: step.id,
                    mode: 'embedded-deterministic',
                    summary: `Synthesized deterministic output for workflow step "${step.id}"`,
                    resolvedInput,
                  }),
                },
                {
                  projectId: project.id,
                  inputs,
                  dryRun,
                  resumeTrace,
                  gateDecision,
                }
              )
          );

          workflowTraces.set(trace.executionId, trace);
          return trace;
        }

        case 'list_media_providers': {
          const kind = args['kind'] as MediaKind | undefined;
          const providers = await mediaRegistry.listProviders(kind);
          return { providers };
        }

        case 'generate_media': {
          const project = requireProject(args['projectId']);
          const req: MediaGenerationRequest = {
            projectId: project.id,
            shotId: typeof args['shotId'] === 'string' ? args['shotId'] : undefined,
            kind: (args['kind'] as MediaKind) ?? 'image',
            providerId: String(args['providerId'] ?? 'local-deterministic'),
            modelId: typeof args['modelId'] === 'string' ? args['modelId'] : undefined,
            prompt: String(args['prompt'] ?? ''),
            aspectRatio: args['aspectRatio'] as MediaGenerationRequest['aspectRatio'],
            resolution: args['resolution'] as MediaGenerationRequest['resolution'],
            durationSec:
              typeof args['durationSec'] === 'number' ? args['durationSec'] : undefined,
            generateAudio:
              typeof args['generateAudio'] === 'boolean' ? args['generateAudio'] : true,
            references: Array.isArray(args['references'])
              ? (args['references'] as MediaGenerationRequest['references'])
              : [],
            taskMode: args['taskMode'] as MediaGenerationRequest['taskMode'],
          };

          const job = await mediaRegistry.submit(req, { fallbackToLocal: false });
          if (job.asset) {
            project.assets.push(job.asset);
          }
          if (job.lastFrameAsset) {
            project.assets.push(job.lastFrameAsset);
          }
          project.updatedAt = new Date().toISOString();
          return job;
        }

        case 'get_media_job': {
          const jobId = String(args['jobId'] ?? '');
          return mediaRegistry.poll(jobId);
        }

        case 'get_timeline': {
          const project = requireProject(args['projectId']);
          const engine = getTimelineEngine(project);
          return {
            timeline: engine.getState(),
            durationSec: engine.getDurationSec(),
            canUndo: engine.canUndo(),
            canRedo: engine.canRedo(),
          };
        }

        case 'edit_timeline': {
          const project = requireProject(args['projectId']);
          const engine = getTimelineEngine(project);
          const rawOperation = String(args['operation'] ?? args['op'] ?? '').trim();
          if (!rawOperation) {
            throw new Error('edit_timeline requires "operation" or "op"');
          }
          const operationAliases: Record<string, string> = {
            split: 'split_clip',
            trim: 'trim_clip',
            move: 'move_clip',
            slip: 'slip_clip',
            delete: 'delete_clip',
            remove_clip: 'delete_clip',
            reorder: 'reorder_clip',
            duplicate: 'duplicate_clip',
            speed: 'set_speed',
          };
          const operation = operationAliases[rawOperation] ?? rawOperation;
          const trackId = typeof args['trackId'] === 'string' ? args['trackId'] : undefined;
          const clipId = typeof args['clipId'] === 'string' ? args['clipId'] : undefined;
          const explicitPayload =
            args['payload'] && typeof args['payload'] === 'object' && !Array.isArray(args['payload'])
              ? (args['payload'] as Record<string, unknown>)
              : undefined;
          const flatFields: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(args)) {
            if (
              k === 'projectId' ||
              k === 'operation' ||
              k === 'op' ||
              k === 'trackId' ||
              k === 'clipId' ||
              k === 'payload' ||
              v === undefined
            ) {
              continue;
            }
            flatFields[k] = v;
          }
          const mergedPayload =
            Object.keys(flatFields).length > 0 || explicitPayload
              ? { ...flatFields, ...(explicitPayload ?? {}) }
              : undefined;

          if (
            operation === 'auto_assemble_from_shots' ||
            operation === 'auto_assemble' ||
            (operation === 'add_clip' &&
              !trackId &&
              !mergedPayload?.['clip'] &&
              !mergedPayload?.['durationSec'])
          ) {
            const assetsByShotId: Record<string, (typeof project.assets)[number]> = {};
            for (const asset of project.assets) {
              if (!asset.shotId) continue;
              const existing = assetsByShotId[asset.shotId];
              if (!existing || (existing.kind !== 'video' && asset.kind === 'video')) {
                assetsByShotId[asset.shotId] = asset;
              }
            }
            const timeline = engine.autoAssembleFromShots(project.shots, assetsByShotId);
            project.timeline = timeline;
            project.updatedAt = new Date().toISOString();
            project.revision += 1;
            return {
              timeline,
              appliedOperation: 'auto_assemble_from_shots',
              canUndo: engine.canUndo(),
              canRedo: engine.canRedo(),
            };
          }

          const result = engine.applyToolCall({
            operation: operation as EditTimelineToolCallInput['operation'],
            clipId,
            trackId,
            payload: mergedPayload,
          });
          project.timeline = result.timeline;
          project.updatedAt = new Date().toISOString();
          project.revision += 1;
          return result;
        }

        case 'render_timeline': {
          const project = requireProject(args['projectId']);
          const engine = getTimelineEngine(project);
          const timeline = engine.getState();
          const format = String(args['format'] ?? 'mp4');

          if (format === 'mp4') {
            const assetInputs: Record<string, TimelineAssetInput> = {};
            for (const asset of project.assets) {
              if (
                asset.localPath &&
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
            const outPath = path.join(outputDir, `render_${generateId('mp4')}.mp4`);
            const renderResult = await ffmpegRenderer.render(timeline, assetInputs, {
              outputPath: outPath,
              resolution: args['resolution'] as '480p' | '720p' | '1080p' | undefined,
              fps: typeof args['fps'] === 'number' ? args['fps'] : undefined,
            });
            return {
              status: renderResult.ok ? 'completed' : 'fallback',
              format: 'mp4',
              engine: renderResult.engine,
              outputPath: renderResult.outputPath,
              scriptPath: renderResult.scriptPath,
              probe: renderResult.probe,
              warnings: renderResult.warnings,
            };
          }

          const content =
            format === 'otio'
              ? nleExporter.exportOtio(timeline)
              : format === 'fcpxml'
                ? nleExporter.exportFcpxml(timeline)
                : format === 'edl'
                  ? nleExporter.exportEdl(timeline)
                  : format === 'srt'
                    ? nleExporter.exportSrt(timeline)
                    : (() => {
                        throw new Error(`Unsupported render format: ${format}`);
                      })();
          const outPath = path.join(outputDir, `export_${generateId(format)}.${format}`);
          writeFileSync(outPath, content, 'utf8');
          return {
            status: 'completed',
            format,
            outputPath: outPath,
            content,
          };
        }

        case 'export_daw_project': {
          const project = requireProject(args['projectId']);
          const engine = getTimelineEngine(project);
          const format = String(args['format'] ?? 'dawproject') as DAWExportFormat;
          const includeSpottingSheet = args['includeSpottingSheet'] !== false;
          const spottingSheet = includeSpottingSheet
            ? generateSpottingSheet({
                projectId: project.id,
                scenes: project.scenes,
                shots: project.shots,
                visualBible: project.visualBible,
                audioMode: project.globalStyle.audioMode,
              })
            : undefined;
          const exported = await dawExporter.export({
            format,
            timeline: engine.getState(),
            projectTitle: project.title,
            spottingSheet,
          });
          const outPath = path.join(outputDir, `${generateId('daw')}_${exported.filename}`);
          writeFileSync(outPath, exported.buffer);
          return {
            format: exported.format,
            filename: exported.filename,
            mimeType: exported.mimeType,
            outputPath: outPath,
            fileSizeBytes: exported.buffer.byteLength,
            fileCount: exported.fileCount,
            stemCount: exported.stemCount,
            spottingSheetIncluded: exported.spottingSheetIncluded,
            warnings: exported.warnings,
          };
        }

        case 'sync_daw_connector': {
          const project = requireProject(args['projectId']);
          const engine = getTimelineEngine(project);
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
            throw new Error('sync_daw_connector requires "action" or "command"');
          }
          const isOneBasedCommandTrackParam =
            rawAction === undefined && rawCommand === 'trackParam';
          const normalizedAction =
            resolvedRaw === 'trackParam' || resolvedRaw === 'set_param'
              ? 'track_param'
              : resolvedRaw === 'export_project'
                ? 'push_project'
                : resolvedRaw;
          const rawTrackIndex =
            typeof args['trackIndex'] === 'number' ? args['trackIndex'] : undefined;
          const normalizedTrackIndex =
            isOneBasedCommandTrackParam && rawTrackIndex !== undefined
              ? rawTrackIndex >= 1
                ? rawTrackIndex - 1
                : 0
              : rawTrackIndex;
          return dawConnectors.executeSyncCommand({
            connectorId: String(args['connectorId'] ?? ''),
            action: normalizedAction as Parameters<
              DAWConnectorRegistry['executeSyncCommand']
            >[0]['action'],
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
            timeline: engine.getState(),
          });
        }

        case 'update_mix_bus': {
          const project = requireProject(args['projectId']);
          const engine = getTimelineEngine(project);
          const validatePatchValues = (rec: Record<string, unknown>, label: string): void => {
            if (rec['volumeDb'] !== undefined) {
              if (
                typeof rec['volumeDb'] !== 'number' ||
                !Number.isFinite(rec['volumeDb']) ||
                rec['volumeDb'] < -60 ||
                rec['volumeDb'] > 12
              ) {
                throw new Error(`${label} volumeDb must be a finite number between -60 and 12`);
              }
            }
            if (rec['pan'] !== undefined) {
              if (
                typeof rec['pan'] !== 'number' ||
                !Number.isFinite(rec['pan']) ||
                rec['pan'] < -1 ||
                rec['pan'] > 1
              ) {
                throw new Error(`${label} pan must be a finite number between -1 and 1`);
              }
            }
          };

          validatePatchValues(args, 'update_mix_bus');

          const rawTrackId =
            (typeof args['trackId'] === 'string' && args['trackId'].trim()) ||
            (typeof args['bus'] === 'string' && args['bus'].trim()) ||
            (typeof args['track'] === 'string' && args['track'].trim()) ||
            (typeof args['busId'] === 'string' && args['busId'].trim()) ||
            '';
          const rawBuses = args['buses'];
          let hasNonEmptyBuses = false;
          if (rawBuses !== undefined) {
            if (Array.isArray(rawBuses)) {
              if (rawBuses.length === 0) {
                throw new Error('update_mix_bus "buses" array must not be empty');
              }
              for (let i = 0; i < rawBuses.length; i++) {
                const item = rawBuses[i];
                if (!item || typeof item !== 'object' || Array.isArray(item)) {
                  throw new Error(`update_mix_bus buses[${i}] must be an object`);
                }
                const rec = item as Record<string, unknown>;
                const key = String(
                  rec['trackId'] ??
                    rec['kind'] ??
                    rec['busId'] ??
                    rec['id'] ??
                    rec['bus'] ??
                    rec['track'] ??
                    rec['name'] ??
                    ''
                ).trim();
                if (!key) {
                  throw new Error(`update_mix_bus buses[${i}] requires a non-empty bus target key`);
                }
                validatePatchValues(rec, `update_mix_bus buses[${i}]`);
              }
              hasNonEmptyBuses = true;
            } else if (rawBuses && typeof rawBuses === 'object') {
              const entries = Object.entries(rawBuses as Record<string, unknown>);
              if (entries.length === 0) {
                throw new Error('update_mix_bus "buses" object must not be empty');
              }
              for (const [busKey, patch] of entries) {
                if (!busKey.trim()) {
                  throw new Error('update_mix_bus "buses" key must not be empty');
                }
                if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
                  throw new Error(`update_mix_bus buses["${busKey}"] must be an object`);
                }
                validatePatchValues(patch as Record<string, unknown>, `update_mix_bus buses["${busKey}"]`);
              }
              hasNonEmptyBuses = true;
            } else {
              throw new Error('update_mix_bus "buses" must be a non-empty object or array');
            }
          }

          const enableMasterMix =
            typeof args['enableMasterMix'] === 'boolean' ? args['enableMasterMix'] : undefined;
          const useDawMixdown =
            typeof args['useDawMixdown'] === 'boolean' ? args['useDawMixdown'] : undefined;
          const dawMixdownAssetId =
            typeof args['dawMixdownAssetId'] === 'string' ? args['dawMixdownAssetId'] : undefined;
          const renderMixdown = args['renderMixdown'] === true;

          if (!rawTrackId && !hasNonEmptyBuses && enableMasterMix === undefined && !renderMixdown) {
            throw new Error(
              'update_mix_bus requires "trackId", "bus", "track", "busId", non-empty "buses", "enableMasterMix", or "renderMixdown"'
            );
          }

          let timeline = engine.getState();
          let updatedTrack: unknown;
          let updatedBus: unknown;

          if (enableMasterMix !== undefined) {
            timeline = toggleMasterMixAB(timeline, enableMasterMix);
          }

          if (hasNonEmptyBuses && rawBuses && typeof rawBuses === 'object') {
            if (Array.isArray(rawBuses)) {
              for (const item of rawBuses) {
                const rec = item as Record<string, unknown>;
                const key = String(
                  rec['trackId'] ??
                    rec['kind'] ??
                    rec['busId'] ??
                    rec['id'] ??
                    rec['bus'] ??
                    rec['track'] ??
                    rec['name'] ??
                    ''
                ).trim();
                const res = applyMixBusUpdate(timeline, {
                  trackId: key,
                  volumeDb: typeof rec['volumeDb'] === 'number' ? rec['volumeDb'] : undefined,
                  pan: typeof rec['pan'] === 'number' ? rec['pan'] : undefined,
                  muted: typeof rec['muted'] === 'boolean' ? rec['muted'] : undefined,
                  solo: typeof rec['solo'] === 'boolean' ? rec['solo'] : undefined,
                  eq: rec['eq'] as Partial<TrackEq> | undefined,
                  useDawMixdown:
                    typeof rec['useDawMixdown'] === 'boolean' ? rec['useDawMixdown'] : undefined,
                  dawMixdownAssetId:
                    typeof rec['dawMixdownAssetId'] === 'string'
                      ? rec['dawMixdownAssetId']
                      : undefined,
                });
                timeline = res.timeline;
                updatedTrack = res.updatedTrack ?? updatedTrack;
                updatedBus = res.updatedBus ?? updatedBus;
              }
            } else {
              for (const [busKey, patch] of Object.entries(rawBuses as Record<string, unknown>)) {
                const rec = patch as Record<string, unknown>;
                const res = applyMixBusUpdate(timeline, {
                  trackId: busKey,
                  volumeDb: typeof rec['volumeDb'] === 'number' ? rec['volumeDb'] : undefined,
                  pan: typeof rec['pan'] === 'number' ? rec['pan'] : undefined,
                  muted: typeof rec['muted'] === 'boolean' ? rec['muted'] : undefined,
                  solo: typeof rec['solo'] === 'boolean' ? rec['solo'] : undefined,
                  eq: rec['eq'] as Partial<TrackEq> | undefined,
                  useDawMixdown:
                    typeof rec['useDawMixdown'] === 'boolean' ? rec['useDawMixdown'] : undefined,
                  dawMixdownAssetId:
                    typeof rec['dawMixdownAssetId'] === 'string'
                      ? rec['dawMixdownAssetId']
                      : undefined,
                });
                timeline = res.timeline;
                updatedTrack = res.updatedTrack ?? updatedTrack;
                updatedBus = res.updatedBus ?? updatedBus;
              }
            }
          }

          if (rawTrackId) {
            const res = applyMixBusUpdate(timeline, {
              trackId: rawTrackId,
              volumeDb: typeof args['volumeDb'] === 'number' ? args['volumeDb'] : undefined,
              pan: typeof args['pan'] === 'number' ? args['pan'] : undefined,
              muted: typeof args['muted'] === 'boolean' ? args['muted'] : undefined,
              solo: typeof args['solo'] === 'boolean' ? args['solo'] : undefined,
              eq: args['eq'] as Partial<TrackEq> | undefined,
              useDawMixdown,
              dawMixdownAssetId,
            });
            timeline = res.timeline;
            updatedTrack = res.updatedTrack;
            updatedBus = res.updatedBus;
          }

          project.timeline = timeline;
          const existingEngine = engines.get(project.id);
          if (existingEngine) {
            existingEngine.replaceStatePreservingHistory(timeline);
          } else {
            engines.set(project.id, new TimelineEngine(timeline));
          }
          project.updatedAt = new Date().toISOString();
          project.revision += 1;

          let mixdownPath: string | undefined;
          if (renderMixdown) {
            const mixdown = await renderMultitrackMixdown(timeline, {
              synthesizeMissing: true,
            });
            mixdownPath = path.join(outputDir, `mixdown_${generateId('wav')}.wav`);
            writeFileSync(mixdownPath, mixdown.wavBuffer);
          }

          return {
            ...(updatedTrack !== undefined ? { track: updatedTrack } : {}),
            ...(updatedBus !== undefined ? { bus: updatedBus } : {}),
            timeline,
            mixdownPath,
          };
        }

        case 'get_project_state': {
          const project = requireProject(args['projectId']);
          const clone = deepClone(project);
          if (args['includeAst'] === false) {
            delete clone.screenplayAst;
          }
          if (args['includeShots'] === false) {
            clone.shots = [];
          }
          if (args['includeTimeline'] === false) {
            delete clone.timeline;
          }
          return { project: clone };
        }

        case 'compose_chat_action': {
          const project = requireProject(args['projectId']);
          const message = String(args['message'] ?? '').trim();
          return {
            reply: `Embedded Seedance Director received your request for "${project.title}" (${project.shots.length} shots, target ${project.targetModelProfile}): ${message}`,
            toolCalls: [],
            proposedPatches: [],
            applied: false,
          };
        }

        default: {
          const exhaustive: never = name;
          throw new Error(`Unsupported canonical tool: ${String(exhaustive)}`);
        }
      }
    },

    async readModelsResource() {
      return {
        models: listModelProfiles(),
        aliases: MODEL_ID_ALIASES,
      };
    },

    async readWorkflowsResource() {
      return { workflows: workflowRegistry.list() };
    },

    async readProvidersResource() {
      return { providers: await mediaRegistry.listProviders() };
    },

    async readProjectResource(projectId: string) {
      return executor.executeTool('get_project_state', { projectId });
    },
  };

  return executor;
}

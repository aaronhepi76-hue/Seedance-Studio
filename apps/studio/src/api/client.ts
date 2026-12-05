import type {
  AssetRecord,
  AudioMode,
  ContinuityFloorplan,
  DAWConnectorConfig,
  DAWExportFormat,
  GlobalStyle,
  LintIssue,
  LintResult,
  MediaGenerationRequest,
  MediaJob,
  MediaProviderInfo,
  MixBusState,
  Scene,
  ScreenplayAST,
  ScreenplayProject,
  SeedanceArkTaskPayload,
  Shot,
  SpottingSheet,
  TimelineEditOperation,
  TimelineProject,
  TimelineTrack,
  VisualBible,
  WorkflowDefinition,
  WorkflowExecutionTrace,
} from '@seedance/core';

export class StudioApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;
  readonly issues?: unknown;

  constructor(
    message: string,
    status: number,
    code = 'API_ERROR',
    details?: unknown,
    issues?: unknown
  ) {
    super(message);
    this.name = 'StudioApiError';
    this.status = status;
    this.code = code;
    this.details = details;
    this.issues = issues;
  }
}

export interface HealthResponse {
  status: string;
  ffmpegAvailable: boolean;
  ffprobeAvailable: boolean;
  ffmpegVersion?: string;
  version: string;
  providersReady: string[];
}

export interface ProjectSummary {
  id: string;
  title: string;
  targetModelProfile: string;
  formatSource: string;
  sceneCount: number;
  shotCount: number;
  assetCount: number;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface ParseWarningItem {
  code?: string;
  severity?: string;
  line?: number;
  column?: number;
  message: string;
}

export interface ParseScreenplayResponse {
  projectId: string;
  format: string;
  ast: ScreenplayAST;
  scenes: ScreenplayAST['scenes'];
  breakdown: Record<string, unknown>;
  visualBible: VisualBible;
  warnings: Array<string | ParseWarningItem>;
  fidelityReport?: Record<string, unknown>;
  project: ScreenplayProject;
}

export interface GenerateShotsResponse {
  projectId: string;
  modelProfileId: string;
  scenes: Scene[];
  shots: Shot[];
  floorplans: ContinuityFloorplan[];
  spottingSheet: SpottingSheet;
  continuityAudit: {
    valid?: boolean;
    issues?: Array<{ code: string; severity: string; message: string; shotId?: string }>;
  };
  warnings: string[];
}

export interface CompileShotResponse {
  shotId: string;
  modelProfileId: string;
  compiledPrompt: string;
  layers: Record<string, unknown>;
  apiPayload: SeedanceArkTaskPayload;
  mediaRequest: MediaGenerationRequest;
  lintResult: LintResult;
  costEstimate: {
    modelId?: string;
    width?: number;
    height?: number;
    fps?: number;
    outputDurationSec?: number;
    inputVideoDurationSec?: number;
    billedTokens?: number;
    estimatedUsd?: number;
    draftEstimatedUsd?: number;
    unmeasurableVideoSpike?: boolean;
    warnings?: string[];
  };
  realFaceReport?: {
    hasUnverifiedRealFace?: boolean;
    blockedCharacterIds?: string[];
    warnings?: string[];
  };
  appliedAutoFixes?: string[];
}

export interface ValidateShotResponse {
  valid: boolean;
  modelId: string;
  providerId: string;
  errors: LintIssue[];
  warnings: LintIssue[];
  autoFixes: Array<{ ruleId: string; description: string; autoFix?: unknown }>;
  continuityIssues: Array<{ code: string; severity: string; message: string; shotId?: string }>;
  fixedShot?: Shot;
  appliedRuleIds?: string[];
}

export interface TimelineStateResponse {
  timeline: TimelineProject;
  durationSec: number;
  canUndo: boolean;
  canRedo: boolean;
}

export interface TimelineEditResponse {
  timeline: TimelineProject;
  appliedOperation: string;
  canUndo: boolean;
  canRedo: boolean;
}

export interface TimelineRenderResponse {
  status: 'completed' | 'fallback';
  format: 'mp4' | 'otio' | 'fcpxml' | 'edl' | 'srt';
  assetId?: string;
  outputUrl?: string;
  downloadUrl?: string;
  renderScriptUrl?: string;
  filename: string;
  mimeType: string;
  fileSizeBytes: number;
  engine?: string;
  probe?: {
    width?: number;
    height?: number;
    durationSec?: number;
    videoCodec?: string;
    audioCodec?: string;
  };
  content?: string;
  warnings?: string[];
}

export interface DawExportResponse {
  exportId: string;
  projectId: string;
  format: DAWExportFormat;
  assetId: string;
  url: string;
  downloadUrl: string;
  filename: string;
  mimeType: string;
  fileSizeBytes: number;
  fileCount?: number;
  stemCount?: number;
  spottingSheetIncluded: boolean;
  warnings: string[];
  createdAt: string;
}

export interface DawConnectorStatus {
  id: string;
  name: string;
  dawPreset: DAWConnectorConfig['dawPreset'];
  transport: DAWConnectorConfig['transport'];
  enabled: boolean;
  connected: boolean;
  host?: string;
  sendPort?: number;
  listenPort?: number;
  bridgeUrl?: string;
  watchFolderPath?: string;
}

export interface DawConnectorsResponse {
  connectors: DawConnectorStatus[];
  companionScripts: {
    reaperLuaUrl: string;
    watchFolderMjsUrl: string;
    watchFolderShUrl: string;
  };
}

export interface DawMixResponse {
  track?: TimelineTrack;
  bus?: MixBusState;
  timeline: TimelineProject;
  mixdownAssetId?: string;
  mixdownUrl?: string;
  mixdownStats?: {
    sampleRate: number;
    channels: number;
    bitDepth: number;
    durationSec: number;
    peakDb: number;
    rmsDb: number;
    clippedSamples: number;
    activeTrackIds: string[];
  };
}

export interface DawImportMixdownResponse {
  asset: AssetRecord;
  timeline: TimelineProject;
  trackId: string;
  clipId: string;
  wavMetadata: {
    sampleRate?: number;
    channels?: number;
    bitDepth?: number;
    durationSec?: number;
  };
  masterMixActive: boolean;
}

export interface RegisterWorkflowResponse {
  registered: true;
  workflowId: string;
  version: string;
  executionOrder: string[];
  validationWarnings: string[];
  workflow: WorkflowDefinition;
}

export type PluginPlatformId =
  | 'antigravity'
  | 'claude'
  | 'chatgpt'
  | 'gemini'
  | 'kimi-mobile';

export interface PlatformPluginBundle {
  platform: PluginPlatformId;
  name: string;
  version: string;
  endpoints: {
    baseUrl: string;
    mcpUrl: string;
    openapiJsonUrl: string;
    openapiYamlUrl: string;
    manifestUrl: string;
  };
  tools: unknown[];
  files: Array<{ path: string; presentOnDisk: boolean; parsed?: unknown }>;
  manifests: Record<string, unknown>;
  installSteps: string[];
  operationCount?: number;
  openApiMetadata?: Record<string, unknown>;
}

export interface MobilePairResponse {
  pairingId: string;
  code: string;
  token: string;
  expiresAt: string;
  ttlSeconds: number;
  projectId?: string;
  deepLinkUrl: string;
  webhookUrl: string;
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  if (!res.ok) {
    let code = 'API_ERROR';
    let message = `Request failed (${res.status} ${res.statusText})`;
    let details: unknown;
    let issues: unknown;
    try {
      const data = (await res.json()) as {
        error?: { code?: string; message?: string; details?: unknown; issues?: unknown };
      };
      if (data?.error) {
        code = data.error.code ?? code;
        message = data.error.message ?? message;
        details = data.error.details;
        issues = data.error.issues;
      }
    } catch {
      // non-JSON response
    }
    throw new StudioApiError(message, res.status, code, details, issues);
  }
  return (await res.json()) as T;
}

export const studioApi = {
  getHealth(): Promise<HealthResponse> {
    return requestJson<HealthResponse>('/api/health');
  },

  listProjects(): Promise<{ projects: ProjectSummary[] }> {
    return requestJson<{ projects: ProjectSummary[] }>('/api/projects');
  },

  createProject(body: {
    title?: string;
    targetModelProfile?: string;
    formatSource?: 'fountain' | 'fdx' | 'plaintext';
    rawScreenplay?: string;
    globalStyle?: Partial<GlobalStyle>;
  }): Promise<{ project: ScreenplayProject }> {
    return requestJson<{ project: ScreenplayProject }>('/api/projects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  },

  getProject(id: string): Promise<{ project: ScreenplayProject }> {
    return requestJson<{ project: ScreenplayProject }>(`/api/projects/${encodeURIComponent(id)}`);
  },

  patchProject(
    id: string,
    patch: {
      title?: string;
      targetModelProfile?: string;
      rawScreenplay?: string;
      globalStyle?: Partial<GlobalStyle>;
      visualBible?: VisualBible;
      scenes?: Scene[];
      shots?: Shot[];
      activeWorkflowIds?: string[];
    }
  ): Promise<{ project: ScreenplayProject }> {
    return requestJson<{ project: ScreenplayProject }>(`/api/projects/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
  },

  deleteProject(id: string): Promise<{ deleted: true; projectId: string }> {
    return requestJson<{ deleted: true; projectId: string }>(
      `/api/projects/${encodeURIComponent(id)}`,
      { method: 'DELETE' }
    );
  },

  parseScreenplay(
    projectId: string,
    body: {
      content: string;
      format?: 'auto' | 'fountain' | 'fdx' | 'markdown' | 'plaintext';
      filename?: string;
    }
  ): Promise<ParseScreenplayResponse> {
    return requestJson<ParseScreenplayResponse>(
      `/api/projects/${encodeURIComponent(projectId)}/screenplay/parse`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }
    );
  },

  generateShots(
    projectId: string,
    body: {
      targetModel?: string;
      providerId?: string;
      sceneIds?: string[];
      pacing?: 'tight' | 'balanced' | 'long_take';
      audioMode?: AudioMode;
    }
  ): Promise<GenerateShotsResponse> {
    return requestJson<GenerateShotsResponse>(
      `/api/projects/${encodeURIComponent(projectId)}/shots/generate`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }
    );
  },

  compileShot(
    projectId: string,
    shotId: string,
    body: {
      modelProfileId?: string;
      providerId?: string;
      audioMode?: AudioMode;
      autoWorkaround?: boolean;
      whiteModelTagStyle?: 'en' | 'zh';
    } = {}
  ): Promise<CompileShotResponse> {
    return requestJson<CompileShotResponse>(
      `/api/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(shotId)}/compile`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }
    );
  },

  validateShot(
    projectId: string,
    shotId: string,
    body: {
      modelProfileId?: string;
      providerId?: string;
      audioMode?: AudioMode;
      autoFix?: boolean;
      framingStrategy?: 'omni_workaround' | 'two_pass';
    } = {}
  ): Promise<ValidateShotResponse> {
    return requestJson<ValidateShotResponse>(
      `/api/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(shotId)}/validate`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }
    );
  },

  listMediaProviders(kind?: 'image' | 'video' | 'audio'): Promise<{ providers: MediaProviderInfo[] }> {
    const query = kind ? `?kind=${encodeURIComponent(kind)}` : '';
    return requestJson<{ providers: MediaProviderInfo[] }>(`/api/media/providers${query}`);
  },

  generateMedia(
    projectId: string,
    body: Partial<MediaGenerationRequest> & { fallbackToLocal?: boolean }
  ): Promise<MediaJob> {
    return requestJson<MediaJob>(
      `/api/projects/${encodeURIComponent(projectId)}/media/generate`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }
    );
  },

  getMediaJob(jobId: string): Promise<MediaJob> {
    return requestJson<MediaJob>(`/api/media/jobs/${encodeURIComponent(jobId)}`);
  },

  ingestAssetFile(params: {
    file: Blob;
    filename: string;
    projectId: string;
    shotId?: string;
    jobId?: string;
    kind?: 'image' | 'video' | 'audio';
  }): Promise<{ asset: AssetRecord; job?: MediaJob }> {
    const form = new FormData();
    form.append('projectId', params.projectId);
    if (params.shotId) form.append('shotId', params.shotId);
    if (params.jobId) form.append('jobId', params.jobId);
    if (params.kind) form.append('kind', params.kind);
    form.append('filename', params.filename);
    form.append('file', params.file, params.filename);
    return requestJson<{ asset: AssetRecord; job?: MediaJob }>('/api/assets/ingest', {
      method: 'POST',
      body: form,
    });
  },

  getTimeline(projectId: string): Promise<TimelineStateResponse> {
    return requestJson<TimelineStateResponse>(
      `/api/projects/${encodeURIComponent(projectId)}/timeline`
    );
  },

  editTimeline(
    projectId: string,
    body:
      | TimelineEditOperation
      | { operation: string; trackId?: string; clipId?: string; payload?: Record<string, unknown> }
  ): Promise<TimelineEditResponse> {
    return requestJson<TimelineEditResponse>(
      `/api/projects/${encodeURIComponent(projectId)}/timeline/edit`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }
    );
  },

  renderTimeline(
    projectId: string,
    body: {
      format?: 'mp4' | 'otio' | 'fcpxml' | 'edl' | 'srt';
      resolution?: '480p' | '720p' | '1080p';
      fps?: number;
      preset?: 'ultrafast' | 'veryfast' | 'fast' | 'medium';
    } = {}
  ): Promise<TimelineRenderResponse> {
    return requestJson<TimelineRenderResponse>(
      `/api/projects/${encodeURIComponent(projectId)}/timeline/render`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }
    );
  },

  exportDaw(
    projectId: string,
    body: {
      format?: DAWExportFormat;
      includeSpottingSheet?: boolean;
      bpm?: number;
    }
  ): Promise<DawExportResponse> {
    return requestJson<DawExportResponse>(
      `/api/projects/${encodeURIComponent(projectId)}/daw/export`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }
    );
  },

  listDawConnectors(projectId: string): Promise<DawConnectorsResponse> {
    return requestJson<DawConnectorsResponse>(
      `/api/projects/${encodeURIComponent(projectId)}/daw/connectors`
    );
  },

  registerDawConnector(
    projectId: string,
    body: Partial<DAWConnectorConfig> & {
      name: string;
      dawPreset: DAWConnectorConfig['dawPreset'];
      transport: DAWConnectorConfig['transport'];
    }
  ): Promise<{ connector: DawConnectorStatus }> {
    return requestJson<{ connector: DawConnectorStatus }>(
      `/api/projects/${encodeURIComponent(projectId)}/daw/connectors`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }
    );
  },

  syncDawConnector(
    projectId: string,
    body: {
      connectorId: string;
      action:
        | 'connect'
        | 'disconnect'
        | 'transport'
        | 'track_param'
        | 'set_param'
        | 'push_project'
        | 'export_project'
        | 'import_mixdown'
        | 'play'
        | 'stop'
        | 'pause'
        | 'seek'
        | 'push_stems';
      transportCmd?: 'play' | 'stop' | 'pause' | 'seek';
      timeSec?: number;
      bpm?: number;
      trackIndex?: number;
      param?: 'volume' | 'pan' | 'mute' | 'solo';
      value?: number | boolean;
      exportFormat?: DAWExportFormat;
    }
  ): Promise<{ connectorId: string; ok: boolean; details: Record<string, unknown> }> {
    return requestJson<{ connectorId: string; ok: boolean; details: Record<string, unknown> }>(
      `/api/projects/${encodeURIComponent(projectId)}/daw/sync`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }
    );
  },

  updateDawMix(
    projectId: string,
    body: {
      trackId?: string;
      volumeDb?: number;
      pan?: number;
      muted?: boolean;
      solo?: boolean;
      eq?: { lowDb?: number; midDb?: number; highDb?: number };
      useDawMixdown?: boolean;
      dawMixdownAssetId?: string;
      enableMasterMix?: boolean;
      renderMixdown?: boolean;
    }
  ): Promise<DawMixResponse> {
    return requestJson<DawMixResponse>(
      `/api/projects/${encodeURIComponent(projectId)}/daw/mix`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }
    );
  },

  importDawMixdown(
    projectId: string,
    wavBlob: Blob,
    filename = 'studio_mixdown.wav',
    activateMasterMix = true
  ): Promise<DawImportMixdownResponse> {
    const form = new FormData();
    form.append('filename', filename);
    form.append('label', 'Studio Web Audio Mixdown');
    form.append('activateMasterMix', String(activateMasterMix));
    form.append('file', wavBlob, filename);
    return requestJson<DawImportMixdownResponse>(
      `/api/projects/${encodeURIComponent(projectId)}/daw/import-mixdown`,
      {
        method: 'POST',
        body: form,
      }
    );
  },

  listWorkflows(): Promise<{ workflows: WorkflowDefinition[] }> {
    return requestJson<{ workflows: WorkflowDefinition[] }>('/api/workflows');
  },

  registerWorkflowManifest(manifest: string): Promise<RegisterWorkflowResponse> {
    return requestJson<RegisterWorkflowResponse>('/api/workflows', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ manifest }),
    });
  },

  runWorkflow(
    projectId: string,
    workflowId: string,
    body: {
      inputs?: Record<string, unknown>;
      dryRun?: boolean;
      resumeExecutionId?: string;
      gateDecision?: {
        stepId: string;
        approved: boolean;
        payload?: unknown;
        note?: string;
        reason?: string;
      };
    } = {}
  ): Promise<WorkflowExecutionTrace> {
    return requestJson<WorkflowExecutionTrace>(
      `/api/projects/${encodeURIComponent(projectId)}/workflows/${encodeURIComponent(workflowId)}/run`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }
    );
  },

  getPlatformPlugin(platform: PluginPlatformId): Promise<PlatformPluginBundle> {
    return requestJson<PlatformPluginBundle>(`/api/plugins/${encodeURIComponent(platform)}`);
  },

  createMobilePairing(body: {
    projectId?: string;
    deviceLabel?: string;
    ttlSeconds?: number;
  }): Promise<MobilePairResponse> {
    return requestJson<MobilePairResponse>('/api/mobile/bridge/pair', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  },
};

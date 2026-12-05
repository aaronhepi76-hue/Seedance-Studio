import { z } from 'zod';
import { IsoTimestampSchema, JsonSchemaObjectSchema } from './common.js';

export const WorkflowPermissionSchema = z.enum([
  'project:read',
  'project:write',
  'llm:invoke',
  'media:generate_image',
  'media:generate_video',
  'media:generate_audio',
  'daw:export',
  'daw:sync',
  'nle:edit',
  'nle:export',
  'nle:render',
  'hooks:prompt_transform',
  'network:webhook',
]);
export type WorkflowPermission = z.infer<typeof WorkflowPermissionSchema>;

export const WorkflowStepTypeSchema = z.enum([
  'builtin_tool',
  'llm_step',
  'media_generate',
  'parallel_map',
  'branch',
  'human_gate',
  'daw_export',
  'nle_export',
]);
export type WorkflowStepType = z.infer<typeof WorkflowStepTypeSchema>;

export const WorkflowApprovalGateSchema = z.object({
  required: z.boolean().default(true),
  uiView: z.string().optional(),
  message: z.string().optional(),
});
export type WorkflowApprovalGate = z.infer<typeof WorkflowApprovalGateSchema>;

export const WorkflowCostGuardSchema = z.object({
  requireConfirmationAboveUsd: z.number().nonnegative().optional(),
  maxBudgetUsd: z.number().nonnegative().optional(),
});
export type WorkflowCostGuard = z.infer<typeof WorkflowCostGuardSchema>;

export const WorkflowSkillRefSchema = z.object({
  id: z.string().min(1),
  name: z.string().optional(),
  systemPromptTemplate: z.string().optional(),
  inlineSystemPrompt: z.string().optional(),
  knowledgeRefs: z.array(z.string()).optional(),
});
export type WorkflowSkillRef = z.infer<typeof WorkflowSkillRefSchema>;

export const HookTransformOpSchema = z.object({
  op: z.enum(['set', 'append', 'prepend', 'replace']),
  path: z.string().min(1),
  value: z.unknown(),
  pattern: z.string().optional(),
});
export type HookTransformOp = z.infer<typeof HookTransformOpSchema>;

export const HookTransformSpecSchema = z.object({
  operations: z.array(HookTransformOpSchema),
  timeoutMs: z.number().int().positive().max(30000).default(5000),
});
export type HookTransformSpec = z.infer<typeof HookTransformSpecSchema>;

export const HookBindingSchema = z.union([z.string().min(1), HookTransformSpecSchema]);
export type HookBinding = z.infer<typeof HookBindingSchema>;

export const WorkflowHooksSchema = z.object({
  onProjectLoad: HookBindingSchema.optional(),
  onScreenplayParsed: HookBindingSchema.optional(),
  beforeVisualBibleGen: HookBindingSchema.optional(),
  beforeShotCompile: HookBindingSchema.optional(),
  afterPromptCompile: HookBindingSchema.optional(),
  beforeRender: HookBindingSchema.optional(),
  afterRender: HookBindingSchema.optional(),
  onContinuityAudit: HookBindingSchema.optional(),
  beforeExport: HookBindingSchema.optional(),
});
export type WorkflowHooks = z.infer<typeof WorkflowHooksSchema>;

export interface WorkflowBranchCase {
  when: string;
  step: WorkflowStep;
}

export interface WorkflowStep {
  id: string;
  name?: string;
  type: WorkflowStepType;
  dependsOn?: string[];
  when?: string;
  onError?: 'fail' | 'skip' | 'fallback_local';
  approvalGate?: WorkflowApprovalGate;
  costGuard?: WorkflowCostGuard;
  // builtin_tool
  tool?: string;
  with?: Record<string, unknown>;
  // llm_step
  skill?: string;
  promptTemplate?: string;
  outputSchema?: string | Record<string, unknown>;
  validators?: string[];
  // media_generate
  provider?: string;
  mediaKind?: 'image' | 'video' | 'audio';
  params?: Record<string, unknown>;
  // parallel_map
  items?: string;
  maxConcurrency?: number;
  step?: WorkflowStep;
  // branch
  cases?: WorkflowBranchCase[];
  default?: WorkflowStep;
  condition?: string;
  thenBranch?: unknown;
  elseBranch?: unknown;
  // human_gate
  prompt?: string;
  uiView?: string;
  required?: boolean;
  // daw_export & nle_export
  format?: string;
}

const WorkflowBranchCaseSchema: z.ZodType<WorkflowBranchCase, z.ZodTypeDef, unknown> = z.lazy(() =>
  z.object({
    when: z.string().min(1),
    step: WorkflowStepSchema,
  })
);

export const WorkflowStepSchema: z.ZodType<WorkflowStep, z.ZodTypeDef, unknown> = z.lazy(() =>
  z.object({
    id: z.string().min(1),
    name: z.string().optional(),
    type: WorkflowStepTypeSchema,
    dependsOn: z.array(z.string()).optional(),
    when: z.string().optional(),
    onError: z.enum(['fail', 'skip', 'fallback_local']).optional(),
    approvalGate: WorkflowApprovalGateSchema.optional(),
    costGuard: WorkflowCostGuardSchema.optional(),
    tool: z.string().optional(),
    with: z.record(z.string(), z.unknown()).optional(),
    skill: z.string().optional(),
    promptTemplate: z.string().optional(),
    outputSchema: z.union([z.string(), JsonSchemaObjectSchema]).optional(),
    validators: z.array(z.string()).optional(),
    provider: z.string().optional(),
    mediaKind: z.enum(['image', 'video', 'audio']).optional(),
    params: z.record(z.string(), z.unknown()).optional(),
    items: z.string().optional(),
    maxConcurrency: z.number().int().positive().max(32).optional(),
    step: WorkflowStepSchema.optional(),
    cases: z.array(WorkflowBranchCaseSchema).optional(),
    default: WorkflowStepSchema.optional(),
    condition: z.string().optional(),
    thenBranch: z.unknown().optional(),
    elseBranch: z.unknown().optional(),
    prompt: z.string().optional(),
    uiView: z.string().optional(),
    required: z.boolean().optional(),
    format: z.string().optional(),
  })
);

export const WorkflowMetadataSchema = z.object({
  id: z.string().regex(/^[a-z0-9._-]+$/i, 'Workflow ID must be alphanumeric/slug'),
  name: z.string().min(1),
  version: z
    .string()
    .regex(/^\d+\.\d+\.\d+(-[a-zA-Z0-9.-]+)?$/, 'Version must follow SemVer')
    .default('1.0.0'),
  author: z.string().optional(),
  description: z.string().min(1),
  tags: z.array(z.string()).default([]),
  builtIn: z.boolean().optional(),
  compatibleModels: z.array(z.string()).optional(),
  compatibleHosts: z
    .array(z.enum(['antigravity', 'gemini', 'claude', 'chatgpt', 'kimi', 'web-studio']))
    .optional(),
});
export type WorkflowMetadata = z.infer<typeof WorkflowMetadataSchema>;

export const WorkflowDefinitionSchema = z.object({
  apiVersion: z.literal('seedance-studio/v1').default('seedance-studio/v1'),
  kind: z.literal('WorkflowPlugin').default('WorkflowPlugin'),
  metadata: WorkflowMetadataSchema,
  permissions: z.array(WorkflowPermissionSchema).default(['project:read', 'project:write']),
  inputs: JsonSchemaObjectSchema.default({ type: 'object', properties: {} }),
  skills: z.array(WorkflowSkillRefSchema).default([]),
  bestPracticeRules: z.array(z.string()).optional(),
  steps: z.array(WorkflowStepSchema).min(1),
  hooks: WorkflowHooksSchema.optional(),
});
export type WorkflowDefinition = z.infer<typeof WorkflowDefinitionSchema>;

export const WorkflowStepTraceSchema = z.object({
  stepId: z.string(),
  name: z.string(),
  type: WorkflowStepTypeSchema,
  status: z.enum([
    'pending',
    'running',
    'completed',
    'skipped',
    'awaiting_approval',
    'failed',
  ]),
  startedAt: IsoTimestampSchema.optional(),
  completedAt: IsoTimestampSchema.optional(),
  durationMs: z.number().nonnegative().optional(),
  estimatedCostUsd: z.number().nonnegative().optional(),
  input: z.unknown().optional(),
  output: z.unknown().optional(),
  error: z.string().optional(),
  errorCode: z.string().optional(),
  warnings: z.array(z.string()).default([]),
});
export type WorkflowStepTrace = z.infer<typeof WorkflowStepTraceSchema>;

export const WorkflowExecutionTraceSchema = z.object({
  executionId: z.string(),
  workflowId: z.string(),
  workflowVersion: z.string(),
  projectId: z.string(),
  status: z.enum([
    'running',
    'paused_for_approval',
    'completed',
    'failed',
    'cancelled',
  ]),
  startedAt: IsoTimestampSchema,
  completedAt: IsoTimestampSchema.optional(),
  inputs: z.record(z.string(), z.unknown()),
  executionOrder: z.array(z.string()).default([]),
  totalEstimatedCostUsd: z.number().nonnegative().default(0),
  pausedAtStepId: z.string().optional(),
  stepTraces: z.array(WorkflowStepTraceSchema),
  outputs: z.record(z.string(), z.unknown()),
  error: z.string().optional(),
  errorCode: z.string().optional(),
});
export type WorkflowExecutionTrace = z.infer<typeof WorkflowExecutionTraceSchema>;

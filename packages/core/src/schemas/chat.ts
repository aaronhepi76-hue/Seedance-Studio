import { z } from 'zod';
import { IsoTimestampSchema, JsonPatchOpSchema } from './common.js';
import { ToolCallSchema, ToolResultSchema } from './tools.js';

export const ChatRoleSchema = z.enum(['system', 'user', 'assistant', 'tool']);
export type ChatRole = z.infer<typeof ChatRoleSchema>;

export const ChatProviderIdSchema = z.enum([
  'deterministic-director',
  'gemini',
  'claude',
  'chatgpt',
  'kimi',
  'antigravity-local',
  'openai-compatible',
]);
export type ChatProviderId = z.infer<typeof ChatProviderIdSchema>;

export const ChatProposedActionTypeSchema = z.enum([
  'AddShot',
  'UpdateShot',
  'UpdatePrompt',
  'SwapModelProfile',
  'BindReference',
  'ApplyLintFix',
  'RunWorkflowStep',
  'EditTimeline',
  'UpdateMixBus',
  'ExportDAW',
  'GenerateMedia',
  'JsonPatch',
]);
export type ChatProposedActionType = z.infer<typeof ChatProposedActionTypeSchema>;

export const ChatProposedActionSchema = z.object({
  actionId: z.string().min(1),
  type: ChatProposedActionTypeSchema,
  title: z.string().min(1),
  description: z.string(),
  status: z.enum(['proposed', 'applied', 'rejected', 'reverted']).default('proposed'),
  toolCall: ToolCallSchema.optional(),
  patches: z.array(JsonPatchOpSchema).optional(),
  requiresConfirmation: z.boolean().default(true),
  estimatedCostUsd: z.number().nonnegative().optional(),
});
export type ChatProposedAction = z.infer<typeof ChatProposedActionSchema>;

export const ChatMessageSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().optional(),
  role: ChatRoleSchema,
  content: z.string(),
  providerId: ChatProviderIdSchema.optional(),
  modelId: z.string().optional(),
  createdAt: IsoTimestampSchema,
  toolCalls: z.array(ToolCallSchema).optional(),
  toolResults: z.array(ToolResultSchema).optional(),
  proposedActions: z.array(ChatProposedActionSchema).optional(),
  thoughtSignature: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type ChatMessage = z.infer<typeof ChatMessageSchema>;

import { z } from 'zod';
import { JsonSchemaObjectSchema } from './common.js';

export const CANONICAL_TOOL_NAMES = [
  'parse_screenplay',
  'generate_shot_list',
  'compile_seedance_prompt',
  'validate_seedance_shot',
  'list_workflows',
  'run_workflow',
  'register_workflow',
  'generate_media',
  'get_media_job',
  'list_media_providers',
  'get_timeline',
  'edit_timeline',
  'render_timeline',
  'export_daw_project',
  'sync_daw_connector',
  'update_mix_bus',
  'get_project_state',
  'compose_chat_action',
] as const;

export const CanonicalToolNameSchema = z.enum(CANONICAL_TOOL_NAMES);
export type CanonicalToolName = z.infer<typeof CanonicalToolNameSchema>;

export const CanonicalToolCategorySchema = z.enum([
  'screenplay',
  'shots',
  'workflows',
  'media',
  'timeline',
  'daw',
  'project',
  'chat',
]);
export type CanonicalToolCategory = z.infer<typeof CanonicalToolCategorySchema>;

export const CanonicalToolDefinitionSchema = z.object({
  name: CanonicalToolNameSchema,
  operationId: z.string().min(1),
  httpMethod: z.enum(['GET', 'POST', 'PATCH', 'DELETE']),
  httpPath: z.string().min(1),
  summary: z.string().min(1),
  description: z.string().min(1),
  consequential: z.boolean(),
  category: CanonicalToolCategorySchema,
  inputJsonSchema: JsonSchemaObjectSchema,
  outputJsonSchema: JsonSchemaObjectSchema.optional(),
});
export type CanonicalToolDefinition = z.infer<typeof CanonicalToolDefinitionSchema>;

export const ToolCallSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  arguments: z.record(z.string(), z.unknown()),
});
export type ToolCall = z.infer<typeof ToolCallSchema>;

export const ToolResultSchema = z.object({
  toolCallId: z.string().min(1),
  name: z.string().min(1),
  ok: z.boolean(),
  result: z.unknown().optional(),
  error: z
    .object({
      code: z.string(),
      message: z.string(),
      validationErrors: z.array(z.string()).optional(),
    })
    .optional(),
});
export type ToolResult = z.infer<typeof ToolResultSchema>;

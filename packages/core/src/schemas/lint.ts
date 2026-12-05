import { z } from 'zod';
import { JsonPatchOpSchema } from './common.js';

export const LintSeveritySchema = z.enum(['error', 'warning', 'info']);
export type LintSeverity = z.infer<typeof LintSeveritySchema>;

export const LintAutoFixSchema = z.object({
  description: z.string(),
  patches: z.array(JsonPatchOpSchema).default([]),
});
export type LintAutoFix = z.infer<typeof LintAutoFixSchema>;

export const LintIssueSchema = z.object({
  ruleId: z.string().min(1),
  edgeCaseId: z.string().optional(),
  severity: LintSeveritySchema,
  field: z.string().optional(),
  shotId: z.string().optional(),
  sceneId: z.string().optional(),
  message: z.string(),
  remediation: z.string(),
  autoFixable: z.boolean().default(false),
  autoFixDescription: z.string().optional(),
  autoFix: LintAutoFixSchema.optional(),
});
export type LintIssue = z.infer<typeof LintIssueSchema>;

export const LintResultSchema = z.object({
  valid: z.boolean(),
  modelId: z.string(),
  providerId: z.string(),
  issues: z.array(LintIssueSchema),
  errorCount: z.number().int().nonnegative(),
  warningCount: z.number().int().nonnegative(),
  infoCount: z.number().int().nonnegative(),
});
export type LintResult = z.infer<typeof LintResultSchema>;

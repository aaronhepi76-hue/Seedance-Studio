import {
  ChatProposedActionSchema,
  generateId,
  type CanonicalToolName,
  type ChatProposedAction,
  type ChatProposedActionType,
  type JsonPatchOp,
  type ScreenplayProject,
  type ToolCall,
} from '@seedance/core';

export function mapToolToProposedActionType(toolName: CanonicalToolName): ChatProposedActionType {
  switch (toolName) {
    case 'generate_shot_list':
      return 'AddShot';
    case 'compile_seedance_prompt':
      return 'UpdatePrompt';
    case 'validate_seedance_shot':
      return 'ApplyLintFix';
    case 'run_workflow':
    case 'register_workflow':
      return 'RunWorkflowStep';
    case 'generate_media':
      return 'GenerateMedia';
    case 'edit_timeline':
    case 'render_timeline':
      return 'EditTimeline';
    case 'export_daw_project':
    case 'sync_daw_connector':
      return 'ExportDAW';
    case 'update_mix_bus':
      return 'UpdateMixBus';
    default:
      return 'JsonPatch';
  }
}

export function computePreviewPatches(
  project: ScreenplayProject,
  toolName: CanonicalToolName,
  args: Record<string, unknown>
): JsonPatchOp[] {
  switch (toolName) {
    case 'edit_timeline':
      return [
        {
          op: 'replace',
          path: '/timeline',
          value: {
            operation: args['operation'],
            trackId: args['trackId'],
            clipId: args['clipId'],
            payload: args['payload'],
          },
        },
      ];
    case 'update_mix_bus':
      return [
        {
          op: 'replace',
          path: `/timeline/mixBus/${String(args['trackId'] ?? 'master')}`,
          value: {
            volumeDb: args['volumeDb'],
            pan: args['pan'],
            muted: args['muted'],
            solo: args['solo'],
            eq: args['eq'],
          },
        },
      ];
    case 'generate_media':
      return [
        {
          op: 'add',
          path: '/assets/-',
          value: {
            kind: args['kind'],
            providerId: args['providerId'],
            shotId: args['shotId'],
            prompt: args['prompt'],
          },
        },
      ];
    case 'export_daw_project':
      return [
        {
          op: 'add',
          path: '/assets/-',
          value: {
            exportType: 'daw',
            format: args['format'],
            includeSpottingSheet: args['includeSpottingSheet'] ?? true,
          },
        },
      ];
    case 'render_timeline':
      return [
        {
          op: 'add',
          path: '/assets/-',
          value: {
            exportType: 'nle_render',
            format: args['format'],
            resolution: args['resolution'] ?? project.globalStyle.resolution,
          },
        },
      ];
    case 'run_workflow':
      return [
        {
          op: 'add',
          path: '/activeWorkflowIds/-',
          value: String(args['workflowId'] ?? ''),
        },
      ];
    default:
      return [
        {
          op: 'replace',
          path: `/meta/pending_${toolName}`,
          value: args,
        },
      ];
  }
}

export function buildProposedAction(
  project: ScreenplayProject,
  toolCall: ToolCall
): ChatProposedAction {
  const toolName = toolCall.name as CanonicalToolName;
  const patches = computePreviewPatches(project, toolName, toolCall.arguments);
  const actionType = mapToolToProposedActionType(toolName);

  let estimatedCostUsd: number | undefined;
  if (toolCall.name === 'generate_media') {
    const providerId = String(toolCall.arguments['providerId'] ?? 'local-deterministic');
    estimatedCostUsd = providerId === 'local-deterministic' ? 0 : 0.08;
  }

  return ChatProposedActionSchema.parse({
    actionId: generateId('act'),
    type: actionType,
    title: `Execute ${toolCall.name}`,
    description: `Proposed consequential action "${toolCall.name}" on project "${project.title}".`,
    status: 'proposed',
    toolCall,
    patches,
    requiresConfirmation: true,
    ...(estimatedCostUsd !== undefined ? { estimatedCostUsd } : {}),
  });
}

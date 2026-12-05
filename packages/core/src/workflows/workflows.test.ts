import { describe, expect, it } from 'vitest';
import {
  BUILTIN_WORKFLOWS,
  createDefaultWorkflowRegistry,
  evaluateExpression,
  executeWorkflow,
  invokeSandboxedHook,
  parseWorkflowManifest,
  resolveTemplateValue,
  serializeWorkflowYaml,
  UnsafeTemplatePathError,
  validateWorkflowDag,
  validateWorkflowInputs,
  validateWorkflowManifest,
  WorkflowInputError,
  WorkflowPermissionError,
  type WorkflowDefinition,
} from '../index.js';

describe('F14a — Declarative Workflow DAG Engine & All 10 Built-in Seedance Workflows', () => {
  it('preloads and validates all 10 built-in Seedance workflows in WorkflowRegistry', () => {
    const registry = createDefaultWorkflowRegistry();
    const list = registry.list();
    expect(list).toHaveLength(10);

    const expectedIds = [
      'screenplay-breakdown',
      'visual-bible-architect',
      'coverage-shot-planner',
      'seedance-2-0-director',
      'seedance-2-5-director',
      'multimodal-ref-planner',
      'continuity-pacing-auditor',
      'edit-extend-doctor',
      'sound-spotting-director',
      'rough-cut-assembler',
    ];
    expect(list.map((w) => w.metadata.id)).toEqual(expectedIds);

    // YAML round-trip check
    const yamlText = serializeWorkflowYaml(BUILTIN_WORKFLOWS[4]!);
    const parsed = parseWorkflowManifest(yamlText);
    expect(parsed.valid).toBe(true);
    expect(parsed.definition?.metadata.id).toBe('seedance-2-5-director');
  });

  it('E19: computes deterministic Kahn topological order and detects exact DAG cycle paths', () => {
    const acyclic = validateWorkflowDag({
      steps: [
        { id: 'c', type: 'builtin_tool', tool: 'get_timeline', dependsOn: ['a', 'b'] },
        { id: 'a', type: 'builtin_tool', tool: 'get_project_state' },
        { id: 'b', type: 'builtin_tool', tool: 'list_workflows', dependsOn: ['a'] },
      ],
    });
    expect(acyclic.valid).toBe(true);
    expect(acyclic.executionOrder).toEqual(['a', 'b', 'c']);

    // Cyclic DAG: step_a -> step_b -> step_a
    const cyclicYaml = `
apiVersion: seedance-studio/v1
kind: WorkflowPlugin
metadata:
  id: cyclic-test
  name: Cyclic Test
  version: 1.0.0
  description: Should fail cycle check
permissions:
  - project:read
steps:
  - id: step_a
    type: builtin_tool
    tool: get_project_state
    dependsOn: [step_b]
  - id: step_b
    type: builtin_tool
    tool: list_workflows
    dependsOn: [step_a]
`;
    const parsed = parseWorkflowManifest(cyclicYaml);
    expect(parsed.valid).toBe(false);
    expect(parsed.dagDiagnostics[0]?.code).toBe('CYCLIC_DAG');
    expect(parsed.dagDiagnostics[0]?.cyclePath).toEqual(['step_a', 'step_b', 'step_a']);
  });

  it('evaluates safe {{...}} templates & recursive-descent expressions while blocking prototype pollution', () => {
    const scope = {
      inputs: { useDraftMode: true, repairMode: 'edit', count: 3 },
      steps: { load: { output: { shots: [{ id: 's1' }, { id: 's2' }] } } },
    };

    expect(evaluateExpression('{{inputs.useDraftMode == true && inputs.count >= 3}}', scope)).toBe(
      true
    );
    expect(evaluateExpression("inputs.repairMode == 'extend' || inputs.count < 5", scope)).toBe(
      true
    );
    expect(resolveTemplateValue('{{steps.load.output.shots}}', scope)).toEqual([
      { id: 's1' },
      { id: 's2' },
    ]);
    expect(resolveTemplateValue('Mode: {{inputs.repairMode}}', scope)).toBe('Mode: edit');

    // Prototype pollution blocked
    expect(() => evaluateExpression('inputs.__proto__.polluted', scope)).toThrow(
      UnsafeTemplatePathError
    );
    expect(() => evaluateExpression('inputs.constructor.name', scope)).toThrow(
      UnsafeTemplatePathError
    );
  });

  it('E19: enforces fail-closed step permissions, sandboxed declarative hooks, costGuard, and human_gate checkpoint resume', async () => {
    // Unauthorized hook fails closed without hooks:prompt_transform
    await expect(
      invokeSandboxedHook(
        { permissions: ['project:read'] },
        'beforeShotCompile',
        { operations: [{ op: 'append', path: 'prompt', value: ' 35mm' }], timeoutMs: 5000 },
        { prompt: 'Rain' }
      )
    ).rejects.toThrow(WorkflowPermissionError);

    // Authorized declarative hook mutates cloned payload cleanly
    const transformed = await invokeSandboxedHook(
      { permissions: ['hooks:prompt_transform'] },
      'beforeShotCompile',
      { operations: [{ op: 'append', path: 'prompt', value: ', anamorphic lens' }], timeoutMs: 5000 },
      { prompt: 'Rainy street' }
    );
    expect(transformed.prompt).toBe('Rainy street, anamorphic lens');

    // Unauthorized media_generate step fails closed
    const unauthorizedWf: WorkflowDefinition = {
      apiVersion: 'seedance-studio/v1',
      kind: 'WorkflowPlugin',
      metadata: { id: 'unauth-wf', name: 'Unauth', version: '1.0.0', description: 'test', tags: [] },
      permissions: ['project:read'],
      inputs: { type: 'object', properties: {} },
      skills: [],
      steps: [
        {
          id: 'gen_vid',
          type: 'media_generate',
          mediaKind: 'video',
          provider: 'seedance-ark',
          params: { prompt: 'Test' },
        },
      ],
    };
    const deniedTrace = await executeWorkflow(unauthorizedWf, {}, { projectId: 'proj_1' });
    expect(deniedTrace.status).toBe('failed');
    expect(deniedTrace.errorCode).toBe('PERMISSION_DENIED');

    // Multi-step execution: parallel_map + branch + costGuard + human_gate pause & checkpoint resume
    const fullWf: WorkflowDefinition = {
      apiVersion: 'seedance-studio/v1',
      kind: 'WorkflowPlugin',
      metadata: { id: 'full-test', name: 'Full Test', version: '1.0.0', description: 'test', tags: [] },
      permissions: [
        'project:read',
        'project:write',
        'llm:invoke',
        'media:generate_video',
        'daw:export',
        'nle:export',
      ],
      inputs: { type: 'object', properties: {} },
      skills: [],
      steps: [
        {
          id: 'fetch',
          type: 'builtin_tool',
          tool: 'get_project_state',
          with: { projectId: '{{projectId}}' },
        },
        {
          id: 'map_shots',
          type: 'parallel_map',
          dependsOn: ['fetch'],
          items: '{{steps.fetch.output.shots}}',
          step: {
            id: 'compile_item',
            type: 'builtin_tool',
            tool: 'compile_seedance_prompt',
            with: { shotId: '{{item.shotId}}' },
          },
        },
        {
          id: 'branch_step',
          type: 'branch',
          dependsOn: ['map_shots'],
          cases: [
            {
              when: "{{inputs.mode == 'daw'}}",
              step: { id: 'do_daw', type: 'daw_export', format: 'dawproject' },
            },
          ],
          default: { id: 'do_nle', type: 'nle_export', format: 'mp4' },
        },
        {
          id: 'gate',
          type: 'human_gate',
          dependsOn: ['branch_step'],
          prompt: 'Approve final render?',
          required: true,
        },
        {
          id: 'render',
          type: 'media_generate',
          dependsOn: ['gate'],
          mediaKind: 'video',
          provider: 'seedance-ark',
          costGuard: { requireConfirmationAboveUsd: 5, maxBudgetUsd: 50 },
          params: { prompt: 'Final render' },
        },
      ],
    };

    let fetchCalls = 0;
    const handlers = {
      invokeBuiltinTool: async (tool: string, args: Record<string, unknown>) => {
        if (tool === 'get_project_state') {
          fetchCalls += 1;
          return { shots: [{ shotId: 'sh_1' }, { shotId: 'sh_2' }] };
        }
        return { compiled: args.shotId };
      },
      invokeDawExport: async (format: string) => ({ exported: format }),
      invokeMediaGenerate: async (provider: string) => ({ provider, status: 'completed' }),
      estimateStepCost: () => 8.5,
      confirmCost: async () => ({ approved: true }),
    };

    // Run 1: pauses at human_gate
    const paused = await executeWorkflow(fullWf, handlers, {
      projectId: 'proj_1',
      inputs: { mode: 'daw' },
    });
    expect(paused.status).toBe('paused_for_approval');
    expect(paused.pausedAtStepId).toBe('gate');
    expect(paused.outputs.map_shots).toEqual([{ compiled: 'sh_1' }, { compiled: 'sh_2' }]);
    expect(paused.outputs.branch_step).toEqual({ exported: 'dawproject' });
    expect(fetchCalls).toBe(1);

    // Run 2: resume from checkpoint with approval — prior completed steps NOT re-executed!
    const completed = await executeWorkflow(fullWf, handlers, {
      projectId: 'proj_1',
      inputs: { mode: 'daw' },
      resumeTrace: paused,
      gateDecision: { stepId: 'gate', approved: true },
    });
    expect(completed.status).toBe('completed');
    expect(fetchCalls).toBe(1); // Checkpoint preserved!
    expect(completed.totalEstimatedCostUsd).toBe(8.5);
  });

  it('Item 15: hydrates definition.inputs defaults and interpolates step.provider, step.format, and human_gate prompt across built-in workflows', async () => {
    const registry = createDefaultWorkflowRegistry();

    // 1. sound-spotting-director: interpolates step.format from inputs.dawFormat & hydrates default
    const spottingWf = registry.get('sound-spotting-director')!;
    const receivedFormats: string[] = [];
    const spottingRes = await executeWorkflow(
      spottingWf,
      {
        invokeBuiltinTool: async () => ({ project: { shots: [] } }),
        invokeLlmStep: async () => ({ cues: [] }),
        invokeDawExport: async (format) => {
          receivedFormats.push(format);
          return { format };
        },
      },
      { projectId: 'proj_1', inputs: { dawFormat: 'rpp' } }
    );
    expect(spottingRes.status).toBe('completed');
    expect(receivedFormats).toEqual(['rpp']);

    const spottingDefault = await executeWorkflow(
      spottingWf,
      {
        invokeBuiltinTool: async () => ({ project: { shots: [] } }),
        invokeLlmStep: async () => ({ cues: [] }),
        invokeDawExport: async (format) => {
          receivedFormats.push(format);
          return { format };
        },
      },
      { projectId: 'proj_1', inputs: {} }
    );
    expect(spottingDefault.status).toBe('completed');
    expect(receivedFormats).toEqual(['rpp', 'dawproject']);

    // 2. seedance-2-0-director: interpolates step.provider from inputs.provider
    const s20Wf = registry.get('seedance-2-0-director')!;
    const receivedProviders: string[] = [];
    const s20Res = await executeWorkflow(
      s20Wf,
      {
        invokeBuiltinTool: async () => ({ project: { shots: [{ shotId: 'sh_1' }] } }),
        invokeMediaGenerate: async (provider) => {
          receivedProviders.push(provider);
          return { provider, status: 'completed' };
        },
      },
      { projectId: 'proj_1', inputs: { provider: 'seedance-ark' } }
    );
    expect(s20Res.status).toBe('completed');
    expect(receivedProviders).toEqual(['seedance-ark']);

    // 3. seedance-2-5-director synced with workflows/seedance-2-5-director.sdworkflow.yaml:
    //    default inputs (requireApproval: false) complete cleanly; requireApproval: true pauses at approve_drafts
    const s25Wf = registry.get('seedance-2-5-director')!;
    const s25DefaultProviders: string[] = [];
    const s25Completed = await executeWorkflow(
      s25Wf,
      {
        invokeBuiltinTool: async () => ({ project: { shots: [{ shotId: 'sh_1' }] } }),
        invokeMediaGenerate: async (provider) => {
          s25DefaultProviders.push(provider);
          return { provider, status: 'completed' };
        },
      },
      { projectId: 'proj_1', inputs: {} }
    );
    expect(s25Completed.status).toBe('completed');
    expect(s25DefaultProviders).toEqual(['local-deterministic', 'local-deterministic']);

    const s25Providers: string[] = [];
    const s25Paused = await executeWorkflow(
      s25Wf,
      {
        invokeBuiltinTool: async () => ({ project: { shots: [{ shotId: 'sh_1' }] } }),
        invokeMediaGenerate: async (provider) => {
          s25Providers.push(provider);
          return { provider, status: 'completed' };
        },
      },
      { projectId: 'proj_1', inputs: { requireApproval: true } }
    );
    expect(s25Paused.status).toBe('paused_for_approval');
    expect(s25Paused.pausedAtStepId).toBe('approve_drafts');
    expect(s25Providers).toEqual(['local-deterministic']);

    // 4. human_gate prompt interpolation
    const gateWf: WorkflowDefinition = {
      apiVersion: 'seedance-studio/v1',
      kind: 'WorkflowPlugin',
      metadata: { id: 'gate-interp', name: 'Gate Interp', version: '1.0.0', description: 'test', tags: [] },
      permissions: [],
      inputs: {
        type: 'object',
        properties: { targetLabel: { type: 'string', default: 'Act I Master' } },
      },
      skills: [],
      steps: [
        {
          id: 'confirm',
          type: 'human_gate',
          prompt: 'Approve export for {{inputs.targetLabel}}?',
          required: true,
        },
      ],
    };
    const gateTrace = await executeWorkflow(gateWf, {}, { projectId: 'proj_1', inputs: {} });
    expect(gateTrace.status).toBe('paused_for_approval');
    expect((gateTrace.stepTraces[0]?.input as { prompt?: string })?.prompt).toBe(
      'Approve export for Act I Master?'
    );
  });

  it('Item 16: propagates awaiting_approval out of parallel_map for inner approvalGate and costGuard', async () => {
    // Inner approvalGate
    const mapApprovalWf: WorkflowDefinition = {
      apiVersion: 'seedance-studio/v1',
      kind: 'WorkflowPlugin',
      metadata: { id: 'test.mapgate', name: 'MapGate', version: '1.0.0', description: 'test', tags: [] },
      permissions: ['llm:invoke'],
      inputs: { type: 'object', properties: {} },
      skills: [],
      steps: [
        {
          id: 'map_step',
          type: 'parallel_map',
          items: '{{inputs.items}}',
          step: {
            id: 'inner_llm',
            type: 'llm_step',
            approvalGate: { required: true },
            promptTemplate: '{{item}}',
          },
        },
      ],
    };
    const paused1 = await executeWorkflow(mapApprovalWf, {}, {
      projectId: 'p1',
      inputs: { items: ['a', 'b'] },
    });
    expect(paused1.status).toBe('paused_for_approval');
    expect(paused1.pausedAtStepId).toBe('map_step');

    // Inner costGuard requiring confirmation without confirmCost handler
    const mapCostWf: WorkflowDefinition = {
      apiVersion: 'seedance-studio/v1',
      kind: 'WorkflowPlugin',
      metadata: { id: 'test.mapcost', name: 'MapCost', version: '1.0.0', description: 'test', tags: [] },
      permissions: ['media:generate_video'],
      inputs: { type: 'object', properties: {} },
      skills: [],
      steps: [
        {
          id: 'render_map',
          type: 'parallel_map',
          items: '{{inputs.shots}}',
          step: {
            id: 'render_one',
            type: 'media_generate',
            mediaKind: 'video',
            costGuard: { requireConfirmationAboveUsd: 2 },
            params: { shotId: '{{item}}' },
          },
        },
      ],
    };
    const paused2 = await executeWorkflow(
      mapCostWf,
      { estimateStepCost: () => 5.5 },
      { projectId: 'p1', inputs: { shots: ['sh_1', 'sh_2'] } }
    );
    expect(paused2.status).toBe('paused_for_approval');
    expect(paused2.pausedAtStepId).toBe('render_map');
    expect(paused2.errorCode).toBe('COST_CONFIRMATION_REQUIRED');
  });

  it('DEFECT-1 regression: supports approve-resume and reject-resume via pausedAtStepId for nested parallel_map & branch gates', async () => {
    // 1. parallel_map wrapping inner approvalGate
    const mapApprovalWf: WorkflowDefinition = {
      apiVersion: 'seedance-studio/v1',
      kind: 'WorkflowPlugin',
      metadata: { id: 'test.map-approval-resume', name: 'MapApproval', version: '1.0.0', description: 'test', tags: [] },
      permissions: ['llm:invoke'],
      inputs: { type: 'object', properties: {} },
      skills: [],
      steps: [
        {
          id: 'map_step',
          type: 'parallel_map',
          items: '{{inputs.items}}',
          step: {
            id: 'inner_llm',
            type: 'llm_step',
            approvalGate: { required: true },
            promptTemplate: '{{item}}',
          },
        },
      ],
    };

    let llmCalls = 0;
    const llmHandlers = {
      invokeLlmStep: async (_step: unknown, input: Record<string, unknown>) => {
        llmCalls += 1;
        return { echoed: input.prompt };
      },
    };

    const pausedMapApproval = await executeWorkflow(mapApprovalWf, llmHandlers, {
      projectId: 'p1',
      inputs: { items: ['a', 'b'] },
    });
    expect(pausedMapApproval.status).toBe('paused_for_approval');
    expect(pausedMapApproval.pausedAtStepId).toBe('map_step');
    expect(llmCalls).toBe(0);

    // Approve-resume via paused.pausedAtStepId
    const approvedMap = await executeWorkflow(mapApprovalWf, llmHandlers, {
      projectId: 'p1',
      inputs: { items: ['a', 'b'] },
      resumeTrace: pausedMapApproval,
      gateDecision: { stepId: pausedMapApproval.pausedAtStepId!, approved: true },
    });
    expect(approvedMap.status).toBe('completed');
    expect(llmCalls).toBe(2);
    expect(approvedMap.outputs.map_step).toEqual([{ echoed: 'a' }, { echoed: 'b' }]);

    // Reject-resume via paused.pausedAtStepId
    llmCalls = 0;
    const rejectedMap = await executeWorkflow(mapApprovalWf, llmHandlers, {
      projectId: 'p1',
      inputs: { items: ['a', 'b'] },
      resumeTrace: pausedMapApproval,
      gateDecision: {
        stepId: pausedMapApproval.pausedAtStepId!,
        approved: false,
        reason: 'Director declined batch',
      },
    });
    expect(rejectedMap.status).toBe('failed');
    expect(rejectedMap.errorCode).toBe('APPROVAL_REJECTED');
    expect(rejectedMap.error).toContain('Director declined batch');
    expect(llmCalls).toBe(0);

    // 2. parallel_map wrapping inner costGuard (without confirmCost handler)
    const mapCostWf: WorkflowDefinition = {
      apiVersion: 'seedance-studio/v1',
      kind: 'WorkflowPlugin',
      metadata: { id: 'test.map-cost-resume', name: 'MapCost', version: '1.0.0', description: 'test', tags: [] },
      permissions: ['media:generate_video'],
      inputs: { type: 'object', properties: {} },
      skills: [],
      steps: [
        {
          id: 'render_map',
          type: 'parallel_map',
          items: '{{inputs.shots}}',
          step: {
            id: 'render_one',
            type: 'media_generate',
            mediaKind: 'video',
            costGuard: { requireConfirmationAboveUsd: 2, maxBudgetUsd: 20 },
            params: { shotId: '{{item}}' },
          },
        },
      ],
    };

    let renderCalls = 0;
    const costHandlers = {
      estimateStepCost: () => 5.5,
      invokeMediaGenerate: async (_provider: string, params: Record<string, unknown>) => {
        renderCalls += 1;
        return { rendered: params.shotId };
      },
    };

    const pausedMapCost = await executeWorkflow(mapCostWf, costHandlers, {
      projectId: 'p1',
      inputs: { shots: ['sh_1', 'sh_2'] },
    });
    expect(pausedMapCost.status).toBe('paused_for_approval');
    expect(pausedMapCost.pausedAtStepId).toBe('render_map');
    expect(pausedMapCost.errorCode).toBe('COST_CONFIRMATION_REQUIRED');
    expect(renderCalls).toBe(0);

    // Approve-resume via paused.pausedAtStepId
    const approvedCost = await executeWorkflow(mapCostWf, costHandlers, {
      projectId: 'p1',
      inputs: { shots: ['sh_1', 'sh_2'] },
      resumeTrace: pausedMapCost,
      gateDecision: { stepId: pausedMapCost.pausedAtStepId!, approved: true },
    });
    expect(approvedCost.status).toBe('completed');
    expect(renderCalls).toBe(2);
    expect(approvedCost.outputs.render_map).toEqual([{ rendered: 'sh_1' }, { rendered: 'sh_2' }]);
    expect(approvedCost.totalEstimatedCostUsd).toBe(11);

    // Reject-resume via paused.pausedAtStepId
    renderCalls = 0;
    const rejectedCost = await executeWorkflow(mapCostWf, costHandlers, {
      projectId: 'p1',
      inputs: { shots: ['sh_1', 'sh_2'] },
      resumeTrace: pausedMapCost,
      gateDecision: {
        stepId: pausedMapCost.pausedAtStepId!,
        approved: false,
        reason: 'Over daily budget',
      },
    });
    expect(rejectedCost.status).toBe('failed');
    expect(rejectedCost.errorCode).toBe('COST_CONFIRMATION_REJECTED');
    expect(rejectedCost.error).toContain('Over daily budget');
    expect(renderCalls).toBe(0);

    // 3. branch routing to inner human_gate (and inner approvalGate)
    const branchGateWf: WorkflowDefinition = {
      apiVersion: 'seedance-studio/v1',
      kind: 'WorkflowPlugin',
      metadata: { id: 'test.branch-gate-resume', name: 'BranchGate', version: '1.0.0', description: 'test', tags: [] },
      permissions: ['llm:invoke'],
      inputs: { type: 'object', properties: {} },
      skills: [],
      steps: [
        {
          id: 'branch_step',
          type: 'branch',
          cases: [
            {
              when: "{{inputs.route == 'human'}}",
              step: {
                id: 'inner_gate',
                type: 'human_gate',
                prompt: 'Approve branch route?',
                required: true,
              },
            },
          ],
          default: {
            id: 'inner_llm_gated',
            type: 'llm_step',
            approvalGate: { required: true },
            promptTemplate: 'Fallback branch prompt',
          },
        },
      ],
    };

    const pausedBranchHuman = await executeWorkflow(branchGateWf, llmHandlers, {
      projectId: 'p1',
      inputs: { route: 'human' },
    });
    expect(pausedBranchHuman.status).toBe('paused_for_approval');
    expect(pausedBranchHuman.pausedAtStepId).toBe('branch_step');

    // Approve-resume branch -> human_gate
    const approvedBranchHuman = await executeWorkflow(branchGateWf, llmHandlers, {
      projectId: 'p1',
      inputs: { route: 'human' },
      resumeTrace: pausedBranchHuman,
      gateDecision: {
        stepId: pausedBranchHuman.pausedAtStepId!,
        approved: true,
        note: 'Looks great',
      },
    });
    expect(approvedBranchHuman.status).toBe('completed');
    expect(approvedBranchHuman.outputs.branch_step).toMatchObject({
      approved: true,
      note: 'Looks great',
    });

    // Reject-resume branch -> human_gate
    const rejectedBranchHuman = await executeWorkflow(branchGateWf, llmHandlers, {
      projectId: 'p1',
      inputs: { route: 'human' },
      resumeTrace: pausedBranchHuman,
      gateDecision: {
        stepId: pausedBranchHuman.pausedAtStepId!,
        approved: false,
        reason: 'Needs revision',
      },
    });
    expect(rejectedBranchHuman.status).toBe('failed');
    expect(rejectedBranchHuman.errorCode).toBe('HUMAN_GATE_REJECTED');
    expect(rejectedBranchHuman.error).toContain('Needs revision');

    // Also verify branch -> default inner approvalGate approve & reject
    llmCalls = 0;
    const pausedBranchDefault = await executeWorkflow(branchGateWf, llmHandlers, {
      projectId: 'p1',
      inputs: { route: 'other' },
    });
    expect(pausedBranchDefault.status).toBe('paused_for_approval');
    expect(pausedBranchDefault.pausedAtStepId).toBe('branch_step');

    const approvedBranchDefault = await executeWorkflow(branchGateWf, llmHandlers, {
      projectId: 'p1',
      inputs: { route: 'other' },
      resumeTrace: pausedBranchDefault,
      gateDecision: { stepId: pausedBranchDefault.pausedAtStepId!, approved: true },
    });
    expect(approvedBranchDefault.status).toBe('completed');
    expect(llmCalls).toBe(1);

    llmCalls = 0;
    const rejectedBranchDefault = await executeWorkflow(branchGateWf, llmHandlers, {
      projectId: 'p1',
      inputs: { route: 'other' },
      resumeTrace: pausedBranchDefault,
      gateDecision: { stepId: pausedBranchDefault.pausedAtStepId!, approved: false },
    });
    expect(rejectedBranchDefault.status).toBe('failed');
    expect(rejectedBranchDefault.errorCode).toBe('APPROVAL_REJECTED');
    expect(llmCalls).toBe(0);
  });

  it('M6-T1 regression: defaults missing metadata.description, assigns synthetic IDs to nested sub-steps, and executes branch shorthand (condition/thenBranch/elseBranch)', async () => {
    // 1. Nested parallel_map step lacking explicit id gets deterministic synthetic ID,
    //    while missing top-level step id is still rejected.
    const nestedNoId = validateWorkflowManifest({
      apiVersion: 'seedance-studio/v1',
      kind: 'WorkflowPlugin',
      metadata: { id: 'com.test.nested-id', name: 'Nested ID Test', version: '1.0.0' },
      permissions: ['project:read'],
      steps: [
        {
          id: 'map_shots',
          type: 'parallel_map',
          items: '{{inputs.shots}}',
          step: {
            type: 'builtin_tool',
            tool: 'compile_seedance_prompt',
            with: { shotId: '{{item}}' },
          },
        },
      ],
    });
    expect(nestedNoId.valid).toBe(true);
    expect(nestedNoId.definition?.metadata.description).toBe('Nested ID Test');
    expect(nestedNoId.definition?.steps[0]?.step?.id).toBe('map_shots_item');

    const topLevelNoId = validateWorkflowManifest({
      apiVersion: 'seedance-studio/v1',
      kind: 'WorkflowPlugin',
      metadata: { id: 'com.test.top-no-id', name: 'Missing Top ID', version: '1.0.0' },
      steps: [{ type: 'human_gate', prompt: 'Approve' }],
    });
    expect(topLevelNoId.valid).toBe(false);

    // 2. Branch shorthand with declarative JSON value & nested WorkflowStep
    const branchShorthand = validateWorkflowManifest({
      apiVersion: 'seedance-studio/v1',
      kind: 'WorkflowPlugin',
      metadata: { id: 'com.test.branch-short', name: 'Branch Shorthand', version: '1.0.0' },
      permissions: ['project:read'],
      inputs: {
        type: 'object',
        properties: {
          duration: { type: 'number', default: 10 },
          needs4K: { type: 'boolean', default: true },
        },
      },
      steps: [
        {
          id: 'route_model',
          type: 'branch',
          condition: '{{inputs.duration <= 15 && inputs.needs4K}}',
          thenBranch: { selectedModel: 'seedance-2.0' },
          elseBranch: { selectedModel: 'seedance-2.5' },
        },
      ],
    });
    expect(branchShorthand.valid).toBe(true);

    const traceTrue = await executeWorkflow(branchShorthand.definition!, {}, {
      projectId: 'p1',
      inputs: { duration: 10, needs4K: true },
    });
    expect(traceTrue.status).toBe('completed');
    expect(traceTrue.outputs['route_model']).toEqual({ selectedModel: 'seedance-2.0' });

    const traceFalse = await executeWorkflow(branchShorthand.definition!, {}, {
      projectId: 'p1',
      inputs: { duration: 24, needs4K: false },
    });
    expect(traceFalse.status).toBe('completed');
    expect(traceFalse.outputs['route_model']).toEqual({ selectedModel: 'seedance-2.5' });
  });

  it('M6-T2 regression: rejects unknown builtin_tool (top-level & nested), hook path traversal / missing permission, and missing inputs.required', async () => {
    // 1. Unknown top-level builtin_tool rejected
    const unknownTool = validateWorkflowManifest({
      apiVersion: 'seedance-studio/v1',
      kind: 'WorkflowPlugin',
      metadata: { id: 'com.test.bad-tool', name: 'Bad Tool', version: '1.0.0' },
      permissions: ['project:read'],
      steps: [{ id: 's1', type: 'builtin_tool', tool: 'rm_rf_system_tool' }],
    });
    expect(unknownTool.valid).toBe(false);
    expect(unknownTool.schemaErrors.some((e) => /rm_rf_system_tool/i.test(e.message))).toBe(true);

    // 2. Unknown nested builtin_tool inside parallel_map rejected
    const unknownNestedTool = validateWorkflowManifest({
      apiVersion: 'seedance-studio/v1',
      kind: 'WorkflowPlugin',
      metadata: { id: 'com.test.bad-nested-tool', name: 'Bad Nested Tool', version: '1.0.0' },
      permissions: ['project:read'],
      steps: [
        {
          id: 'map1',
          type: 'parallel_map',
          items: '{{inputs.items}}',
          step: { id: 'inner', type: 'builtin_tool', tool: 'exec_shell_cmd' },
        },
      ],
    });
    expect(unknownNestedTool.valid).toBe(false);
    expect(unknownNestedTool.schemaErrors.some((e) => /exec_shell_cmd/i.test(e.message))).toBe(true);

    // 3. Hook path traversal fails closed
    const traversalHook = validateWorkflowManifest({
      apiVersion: 'seedance-studio/v1',
      kind: 'WorkflowPlugin',
      metadata: { id: 'com.test.hook-trav', name: 'Hook Trav', version: '1.0.0' },
      permissions: ['project:read', 'hooks:prompt_transform'],
      hooks: { afterPromptCompile: '../../etc/passwd' },
      steps: [{ id: 's1', type: 'builtin_tool', tool: 'get_project_state' }],
    });
    expect(traversalHook.valid).toBe(false);
    expect(traversalHook.schemaErrors.some((e) => /path traversal|sandbox/i.test(e.message))).toBe(true);

    // 4. Hook without hooks:prompt_transform permission fails closed
    const unauthHook = validateWorkflowManifest({
      apiVersion: 'seedance-studio/v1',
      kind: 'WorkflowPlugin',
      metadata: { id: 'com.test.hook-noperm', name: 'Hook NoPerm', version: '1.0.0' },
      permissions: ['project:read'],
      hooks: { afterPromptCompile: './transform.js' },
      steps: [{ id: 's1', type: 'builtin_tool', tool: 'get_project_state' }],
    });
    expect(unauthHook.valid).toBe(false);
    expect(
      unauthHook.schemaErrors.some((e) => /hooks:prompt_transform|permission/i.test(e.message))
    ).toBe(true);

    // 5. Required workflow inputs validated after defaults & projectId injection
    const reqWf = validateWorkflowManifest({
      apiVersion: 'seedance-studio/v1',
      kind: 'WorkflowPlugin',
      metadata: { id: 'com.test.req-inputs', name: 'Req Inputs', version: '1.0.0' },
      permissions: ['project:read'],
      inputs: {
        type: 'object',
        required: ['projectId', 'productImageUrl', 'style'],
        properties: {
          projectId: { type: 'string' },
          productImageUrl: { type: 'string' },
          style: { type: 'string', default: 'cinematic' },
        },
      },
      steps: [{ id: 's1', type: 'builtin_tool', tool: 'get_project_state' }],
    });
    expect(reqWf.valid).toBe(true);

    const checkMissing = validateWorkflowInputs(reqWf.definition!, {}, { projectId: 'proj_1' });
    expect(checkMissing.valid).toBe(false);
    expect(checkMissing.missingInputs).toEqual(['productImageUrl']);

    await expect(
      executeWorkflow(reqWf.definition!, {}, { projectId: 'proj_1', inputs: {} })
    ).rejects.toThrow(WorkflowInputError);

    const okRun = await executeWorkflow(
      reqWf.definition!,
      { invokeBuiltinTool: async () => ({ ok: true }) },
      { projectId: 'proj_1', inputs: { productImageUrl: 'https://cdn.example/p.png' } }
    );
    expect(okRun.status).toBe('completed');
  });

  it('M6-T3 regression: daw_export and nle_export honor params.format when top-level step.format is omitted', async () => {
    const wf = validateWorkflowManifest({
      apiVersion: 'seedance-studio/v1',
      kind: 'WorkflowPlugin',
      metadata: {
        id: 'com.test.export-params-format',
        name: 'Export Params Format',
        version: '1.0.0',
      },
      permissions: ['daw:export', 'nle:export'],
      steps: [
        {
          id: 'export_daw',
          type: 'daw_export',
          params: { format: 'rpp', bpm: 128 },
        },
        {
          id: 'export_nle',
          type: 'nle_export',
          dependsOn: ['export_daw'],
          params: { format: 'fcpxml' },
        },
      ],
    });
    expect(wf.valid).toBe(true);

    const seenDawFormats: string[] = [];
    const seenNleFormats: string[] = [];
    const trace = await executeWorkflow(
      wf.definition!,
      {
        invokeDawExport: async (format) => {
          seenDawFormats.push(format);
          return { format };
        },
        invokeNleExport: async (format) => {
          seenNleFormats.push(format);
          return { format };
        },
      },
      { projectId: 'proj_export', inputs: {} }
    );

    expect(trace.status).toBe('completed');
    expect(seenDawFormats).toEqual(['rpp']);
    expect(seenNleFormats).toEqual(['fcpxml']);
  });

  it('M6-T3 Wave 3 regression (DEFECT-W3-A): executeWorkflow rejects mismatched resumeTrace.projectId and resumeTrace.workflowId', async () => {
    const wfA = validateWorkflowManifest({
      apiVersion: 'seedance-studio/v1',
      kind: 'WorkflowPlugin',
      metadata: {
        id: 'com.test.w3-resume-a',
        name: 'Resume Guard A',
        version: '1.0.0',
      },
      permissions: ['project:read'],
      steps: [
        { id: 's1', type: 'builtin_tool', tool: 'get_project_state' },
        { id: 'gate', type: 'human_gate', dependsOn: ['s1'], prompt: 'Approve?' },
        { id: 's2', type: 'builtin_tool', tool: 'get_timeline', dependsOn: ['gate'] },
      ],
    });
    expect(wfA.valid).toBe(true);

    const wfB = validateWorkflowManifest({
      apiVersion: 'seedance-studio/v1',
      kind: 'WorkflowPlugin',
      metadata: {
        id: 'com.test.w3-resume-b',
        name: 'Resume Guard B',
        version: '1.0.0',
      },
      permissions: ['project:read'],
      steps: [{ id: 's1', type: 'builtin_tool', tool: 'get_project_state' }],
    });
    expect(wfB.valid).toBe(true);

    const paused = await executeWorkflow(
      wfA.definition!,
      {
        invokeBuiltinTool: async (tool) => ({ secret: 'VICTIM_B_OUTPUT', tool }),
      },
      { projectId: 'proj_victim_b', inputs: {} }
    );
    expect(paused.status).toBe('paused_for_approval');

    // Cross-project resumeTrace must fail closed
    await expect(
      executeWorkflow(
        wfA.definition!,
        { invokeBuiltinTool: async () => ({ ok: true }) },
        {
          projectId: 'proj_attacker_a',
          inputs: {},
          resumeTrace: paused,
          gateDecision: { stepId: 'gate', approved: true },
        }
      )
    ).rejects.toThrow(/projectId mismatch/i);

    // Same-project cross-workflow resumeTrace must fail closed
    await expect(
      executeWorkflow(
        wfB.definition!,
        { invokeBuiltinTool: async () => ({ ok: true }) },
        {
          projectId: 'proj_victim_b',
          inputs: {},
          resumeTrace: paused,
        }
      )
    ).rejects.toThrow(/workflowId mismatch/i);

    // Legitimate same-project, same-workflow resume succeeds
    const resumed = await executeWorkflow(
      wfA.definition!,
      { invokeBuiltinTool: async (tool) => ({ ok: true, tool }) },
      {
        projectId: 'proj_victim_b',
        inputs: {},
        resumeTrace: paused,
        gateDecision: { stepId: 'gate', approved: true },
      }
    );
    expect(resumed.status).toBe('completed');
    expect(resumed.projectId).toBe('proj_victim_b');
    expect(resumed.workflowId).toBe('com.test.w3-resume-a');
  });

  it('M6-T4 Iter 2 regression [BLOCKER 1]: preserves authoritative resumeTrace.inputs and prevents human_gate rejection, zero-decision, and input-tamper bypasses', async () => {
    const registry = createDefaultWorkflowRegistry();
    const s25Wf = registry.get('seedance-2-5-director')!;

    const makeHandlers = () => {
      const mediaCalls: Array<{ stepId: string; resolution?: unknown; draft?: unknown }> = [];
      return {
        mediaCalls,
        handlers: {
          invokeBuiltinTool: async () => ({ project: { shots: [{ shotId: 'sh_1' }] } }),
          invokeMediaGenerate: async (
            provider: string,
            params: Record<string, unknown>,
            ctx: { stepId: string }
          ) => {
            mediaCalls.push({
              stepId: ctx.stepId,
              resolution: params['resolution'],
              draft: params['draft'],
            });
            return { provider, status: 'completed', resolution: params['resolution'] };
          },
        },
      };
    };

    const run1 = makeHandlers();
    const paused = await executeWorkflow(s25Wf, run1.handlers, {
      projectId: 'proj_gate_sec',
      inputs: {
        useDraftMode: true,
        requireApproval: true,
        targetResolution: '720p',
      },
    });
    expect(paused.status).toBe('paused_for_approval');
    expect(paused.pausedAtStepId).toBe('approve_drafts');
    expect(paused.inputs['targetResolution']).toBe('720p');
    expect(paused.inputs['requireApproval']).toBe(true);
    expect(run1.mediaCalls).toHaveLength(1);
    expect(run1.mediaCalls[0]?.stepId).toBe('render_drafts');

    // (a) Approve WITHOUT repeating inputs -> approve_drafts='completed' (NOT skipped) & upgrade_masters uses '720p'
    const approveRun = makeHandlers();
    const approved = await executeWorkflow(s25Wf, approveRun.handlers, {
      projectId: 'proj_gate_sec',
      resumeTrace: paused,
      gateDecision: { stepId: 'approve_drafts', approved: true, note: 'Ship 720p masters' },
    });
    expect(approved.status).toBe('completed');
    expect(approved.inputs['targetResolution']).toBe('720p');
    expect(approved.inputs['requireApproval']).toBe(true);
    const approveStep = approved.stepTraces.find((s) => s.stepId === 'approve_drafts');
    expect(approveStep?.status).toBe('completed');
    expect(approveStep?.output).toMatchObject({ approved: true, note: 'Ship 720p masters' });
    const upgradeStep = approved.stepTraces.find((s) => s.stepId === 'upgrade_masters');
    expect(upgradeStep?.status).toBe('completed');
    expect(approveRun.mediaCalls).toHaveLength(1);
    expect(approveRun.mediaCalls[0]).toMatchObject({
      stepId: 'upgrade_masters',
      resolution: '720p',
    });

    // (b) Reject WITHOUT repeating inputs -> approve_drafts='failed' (HUMAN_GATE_REJECTED), halts, upgrade_masters NOT run
    const rejectRun = makeHandlers();
    const rejected = await executeWorkflow(s25Wf, rejectRun.handlers, {
      projectId: 'proj_gate_sec',
      resumeTrace: paused,
      gateDecision: {
        stepId: 'approve_drafts',
        approved: false,
        reason: 'Director rejected draft continuity',
      },
    });
    expect(rejected.status).toBe('failed');
    expect(rejected.errorCode).toBe('HUMAN_GATE_REJECTED');
    expect(rejected.error).toContain('Director rejected draft continuity');
    const rejectedGateStep = rejected.stepTraces.find((s) => s.stepId === 'approve_drafts');
    expect(rejectedGateStep?.status).toBe('failed');
    expect(rejectedGateStep?.errorCode).toBe('HUMAN_GATE_REJECTED');
    expect(rejected.stepTraces.some((s) => s.stepId === 'upgrade_masters')).toBe(false);
    expect(rejectRun.mediaCalls).toHaveLength(0);

    // (c) Resume with NO gateDecision and NO inputs -> stays paused_for_approval at approve_drafts
    const noDecisionRun = makeHandlers();
    const stillPaused = await executeWorkflow(s25Wf, noDecisionRun.handlers, {
      projectId: 'proj_gate_sec',
      resumeTrace: paused,
    });
    expect(stillPaused.status).toBe('paused_for_approval');
    expect(stillPaused.pausedAtStepId).toBe('approve_drafts');
    expect(stillPaused.stepTraces.some((s) => s.stepId === 'upgrade_masters')).toBe(false);
    expect(noDecisionRun.mediaCalls).toHaveLength(0);

    // (d) Tamper attempt: passing inputs: { requireApproval: false, targetResolution: '480p' } CANNOT bypass gate or clobber inputs
    const tamperNoDecRun = makeHandlers();
    const tamperPaused = await executeWorkflow(s25Wf, tamperNoDecRun.handlers, {
      projectId: 'proj_gate_sec',
      inputs: { requireApproval: false, targetResolution: '480p' },
      resumeTrace: paused,
    });
    expect(tamperPaused.status).toBe('paused_for_approval');
    expect(tamperPaused.pausedAtStepId).toBe('approve_drafts');
    expect(tamperPaused.inputs['requireApproval']).toBe(true);
    expect(tamperPaused.inputs['targetResolution']).toBe('720p');
    expect(tamperNoDecRun.mediaCalls).toHaveLength(0);

    const tamperRejectRun = makeHandlers();
    const tamperRejected = await executeWorkflow(s25Wf, tamperRejectRun.handlers, {
      projectId: 'proj_gate_sec',
      inputs: { requireApproval: false, targetResolution: '480p' },
      resumeTrace: paused,
      gateDecision: { stepId: 'approve_drafts', approved: false, reason: 'Tampered reject' },
    });
    expect(tamperRejected.status).toBe('failed');
    expect(tamperRejected.errorCode).toBe('HUMAN_GATE_REJECTED');
    expect(tamperRejectRun.mediaCalls).toHaveLength(0);
  });

  it('M6-T5 regression [F-A07]: parallel_map enforces shared costGuard.maxBudgetUsd and evaluateExpression supports bracket-quoted keys safely', async () => {
    const budgetWf: WorkflowDefinition = {
      apiVersion: 'seedance-studio/v1',
      kind: 'WorkflowPlugin',
      metadata: {
        id: 'test.parallel-budget-guard',
        name: 'Parallel Budget Guard',
        version: '1.0.0',
        description: 'Enforces maxBudgetUsd across parallel_map items',
        tags: [],
      },
      permissions: ['media:generate_video'],
      inputs: { type: 'object', properties: {} },
      skills: [],
      steps: [
        {
          id: 'render_all',
          type: 'parallel_map',
          items: '{{inputs.shots}}',
          maxConcurrency: 2,
          costGuard: { maxBudgetUsd: 10 },
          step: {
            id: 'render_item',
            type: 'media_generate',
            mediaKind: 'video',
            costGuard: { maxBudgetUsd: 10 },
            params: { shotId: '{{item}}' },
          },
        },
      ],
    };

    let invocations = 0;
    const res = await executeWorkflow(
      budgetWf,
      {
        estimateStepCost: () => 4,
        invokeMediaGenerate: async (_provider, params) => {
          invocations += 1;
          return { shotId: params.shotId };
        },
      },
      {
        projectId: 'proj_budget',
        inputs: { shots: ['s1', 's2', 's3', 's4', 's5'] },
      }
    );

    expect(res.status).toBe('failed');
    expect(res.errorCode).toBe('COST_BUDGET_EXCEEDED');
    expect(invocations).toBeLessThanOrEqual(2);

    // Bracket-quoted keys in expressions (single & double quotes) while still blocking __proto__
    const scope = { steps: { parse: { output: { 'scene-1': 'ok' } } } };
    expect(evaluateExpression("steps.parse.output['scene-1'] == 'ok'", scope)).toBe(true);
    expect(evaluateExpression('steps.parse.output["scene-1"] == "ok"', scope)).toBe(true);
    expect(() =>
      evaluateExpression("steps.parse.output['__proto__'] == null", scope)
    ).toThrow(UnsafeTemplatePathError);
  });
});


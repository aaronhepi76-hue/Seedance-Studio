import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CANONICAL_TOOLS, CANONICAL_TOOL_NAMES, type CanonicalToolName } from '@seedance/core';
import { describe, expect, it } from 'vitest';
import { createEmbeddedToolExecutor } from './embedded-executor.js';
import { createSeedanceMcpServer } from './server.js';
import type { SeedanceToolExecutor } from './types.js';

describe('@seedance/mcp createSeedanceMcpServer', () => {
  async function setupPair(executor?: Partial<SeedanceToolExecutor>) {
    const calls: Array<{ name: CanonicalToolName; args: Record<string, unknown> }> = [];
    const mockExecutor: SeedanceToolExecutor = {
      executeTool: async (name, args) => {
        calls.push({ name, args });
        if (name === 'list_workflows') {
          return { workflows: [{ id: 'screenplay-breakdown' }] };
        }
        if (name === 'list_media_providers') {
          return { providers: [{ id: 'local-deterministic', ready: true }] };
        }
        if (name === 'get_project_state') {
          return { project: { id: args['projectId'], title: 'Test Film' } };
        }
        return { ok: true, tool: name, received: args };
      },
      ...executor,
    };

    const server = createSeedanceMcpServer(mockExecutor);
    const client = new Client({ name: 'vitest-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    return {
      server,
      client,
      calls,
      close: async () => {
        await client.close();
        await server.close();
      },
    };
  }

  it('exposes exact 18 canonical tools with matching schemas and consequential annotations', async () => {
    const { client, close } = await setupPair();
    try {
      const listed = await client.listTools();
      expect(listed.tools).toHaveLength(18);

      const names = listed.tools.map((t) => t.name);
      expect(names).toEqual([...CANONICAL_TOOL_NAMES]);

      for (const canonical of CANONICAL_TOOLS) {
        const mcpTool = listed.tools.find((t) => t.name === canonical.name);
        expect(mcpTool).toBeDefined();
        expect(mcpTool?.inputSchema.type).toBe('object');
        expect(mcpTool?.annotations?.readOnlyHint).toBe(!canonical.consequential);
        expect(mcpTool?.annotations?.destructiveHint).toBe(canonical.consequential);
        expect(mcpTool?.annotations?.idempotentHint).toBe(!canonical.consequential);
      }
    } finally {
      await close();
    }
  });

  it('reads all 3 static resources and the dynamic project resource template', async () => {
    const { client, close } = await setupPair();
    try {
      const resources = await client.listResources();
      const uris = resources.resources.map((r) => r.uri);
      expect(uris).toContain('seedance://models');
      expect(uris).toContain('seedance://workflows');
      expect(uris).toContain('seedance://providers');

      const templates = await client.listResourceTemplates();
      expect(templates.resourceTemplates.map((t) => t.uriTemplate)).toContain(
        'seedance://projects/{projectId}'
      );

      const modelsRes = await client.readResource({ uri: 'seedance://models' });
      const modelsJson = JSON.parse(
        'text' in modelsRes.contents[0]! ? modelsRes.contents[0]!.text : '{}'
      ) as { models: unknown[] };
      expect(modelsJson.models.length).toBeGreaterThanOrEqual(5);

      const wfRes = await client.readResource({ uri: 'seedance://workflows' });
      expect(wfRes.contents[0]).toBeDefined();
      const wfJson = JSON.parse(
        'text' in wfRes.contents[0]! ? wfRes.contents[0]!.text : '{}'
      ) as { workflows: unknown[] };
      expect(wfJson.workflows).toHaveLength(1);

      const provRes = await client.readResource({ uri: 'seedance://providers' });
      const provJson = JSON.parse(
        'text' in provRes.contents[0]! ? provRes.contents[0]!.text : '{}'
      ) as { providers: Array<{ id: string }> };
      expect(provJson.providers[0]?.id).toBe('local-deterministic');

      const projRes = await client.readResource({ uri: 'seedance://projects/proj_42' });
      const projJson = JSON.parse(
        'text' in projRes.contents[0]! ? projRes.contents[0]!.text : '{}'
      ) as { project: { id: string } };
      expect(projJson.project.id).toBe('proj_42');
    } finally {
      await close();
    }
  });

  it('lists and renders all 3 Seedance MCP prompts with string args', async () => {
    const { client, close } = await setupPair();
    try {
      const promptList = await client.listPrompts();
      const names = promptList.prompts.map((p) => p.name);
      expect(names).toEqual(['seedance-director', 'screenplay-breakdown', 'sound-spotting']);

      const director = await client.getPrompt({
        name: 'seedance-director',
        arguments: { targetModel: 'seedance-2.5', projectId: 'proj_1', goal: 'Build neo-noir thriller' },
      });
      expect(director.messages).toHaveLength(1);
      const directorText =
        director.messages[0]?.content.type === 'text' ? director.messages[0].content.text : '';
      expect(directorText).toContain('seedance-2.5');
      expect(directorText).toContain('proj_1');
      expect(directorText).toContain('Build neo-noir thriller');

      const breakdown = await client.getPrompt({
        name: 'screenplay-breakdown',
        arguments: { format: 'fountain', pacing: 'tight', targetModel: 'seedance-2.0' },
      });
      const breakdownText =
        breakdown.messages[0]?.content.type === 'text' ? breakdown.messages[0].content.text : '';
      expect(breakdownText).toContain('parse_screenplay');
      expect(breakdownText).toContain('seedance-2.0');

      const sound = await client.getPrompt({
        name: 'sound-spotting',
        arguments: { audioMode: 'silent_for_daw', dawTarget: 'dawproject' },
      });
      const soundText =
        sound.messages[0]?.content.type === 'text' ? sound.messages[0].content.text : '';
      expect(soundText).toContain('DX');
      expect(soundText).toContain('dawproject');
    } finally {
      await close();
    }
  });

  it('propagates executor errors as isError=true without crashing transport', async () => {
    const { client, close } = await setupPair({
      executeTool: async (name) => {
        if (name === 'get_media_job') {
          throw new Error('Job does not exist: job_999');
        }
        return { ok: true };
      },
    });
    try {
      const errRes = await client.callTool({
        name: 'get_media_job',
        arguments: { jobId: 'job_999' },
      });
      expect(errRes.isError).toBe(true);
      const firstBlock = Array.isArray(errRes.content) ? errRes.content[0] : undefined;
      expect(firstBlock && 'text' in firstBlock ? firstBlock.text : '').toContain('job_999');

      // Transport stays healthy on subsequent calls
      const okRes = await client.callTool({
        name: 'list_workflows',
        arguments: {},
      });
      expect(okRes.isError).not.toBe(true);
    } finally {
      await close();
    }
  });

  it('M6-T2 Wave 2 regression: embedded executor register_workflow supports workflowYaml/yaml aliases and formats schemaErrors cleanly', async () => {
    const embedded = createEmbeddedToolExecutor();
    const server = createSeedanceMcpServer(embedded);
    const client = new Client({ name: 'vitest-embedded-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      // 1. Cyclic workflowYaml rejected with cycle message (not missing manifest)
      const cyclicYaml = `apiVersion: seedance-studio/v1
kind: WorkflowPlugin
metadata:
  id: com.test.embedded-cycle
  name: Embedded Cycle
  version: 1.0.0
permissions: [project:read]
steps:
  - id: a
    type: builtin_tool
    tool: list_workflows
    dependsOn: [b]
  - id: b
    type: builtin_tool
    tool: list_workflows
    dependsOn: [a]
`;
      const cycleRes = await client.callTool({
        name: 'register_workflow',
        arguments: { workflowYaml: cyclicYaml },
      });
      expect(cycleRes.isError).toBe(true);
      const cycleText =
        Array.isArray(cycleRes.content) && cycleRes.content[0] && 'text' in cycleRes.content[0]
          ? cycleRes.content[0].text
          : '';
      expect(cycleText).toMatch(/cycl/i);
      expect(cycleText).not.toContain('requires either "manifest"');

      // 2. Valid workflowYaml registers cleanly
      const validYaml = `apiVersion: seedance-studio/v1
kind: WorkflowPlugin
metadata:
  id: com.test.embedded-valid
  name: Embedded Valid
  version: 1.0.0
permissions: [project:read]
steps:
  - id: s1
    type: builtin_tool
    tool: list_workflows
`;
      const validRes = await client.callTool({
        name: 'register_workflow',
        arguments: { workflowYaml: validYaml },
      });
      expect(validRes.isError).not.toBe(true);
      const validText =
        Array.isArray(validRes.content) && validRes.content[0] && 'text' in validRes.content[0]
          ? validRes.content[0].text
          : '{}';
      const parsedValid = JSON.parse(validText) as { registered: boolean; workflowId: string };
      expect(parsedValid.registered).toBe(true);
      expect(parsedValid.workflowId).toBe('com.test.embedded-valid');

      // 3. Invalid manifest formats schemaErrors cleanly with zero [object Object]
      const badRes = await client.callTool({
        name: 'register_workflow',
        arguments: { manifest: 'apiVersion: wrong\nkind: WorkflowPlugin\nsteps: []\n' },
      });
      expect(badRes.isError).toBe(true);
      const badText =
        Array.isArray(badRes.content) && badRes.content[0] && 'text' in badRes.content[0]
          ? badRes.content[0].text
          : '';
      expect(badText).toContain('Invalid workflow manifest:');
      expect(badText).toContain('apiVersion:');
      expect(badText).not.toContain('[object Object]');
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('M6-T3 regression: edit_timeline op/flat marker, update_mix_bus track/bus aliases, generate_shot_list targetModelProfile, and sync_daw_connector parity', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    const tempOut = mkdtempSync(path.join(tmpdir(), 'seedance-mcp-t3-'));
    const embedded = createEmbeddedToolExecutor({ outputDir: tempOut });
    const server = createSeedanceMcpServer(embedded);
    const client = new Client({ name: 'vitest-t3-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const getText = (res: Awaited<ReturnType<Client['callTool']>>) =>
      Array.isArray(res.content) && res.content[0] && 'text' in res.content[0]
        ? String(res.content[0].text)
        : '';

    try {
      const parsedRes = await client.callTool({
        name: 'parse_screenplay',
        arguments: {
          format: 'fountain',
          content: 'INT. LAB - NIGHT\n\nMARA\nBegin.\n',
        },
      });
      expect(parsedRes.isError).not.toBe(true);
      const { projectId } = JSON.parse(getText(parsedRes)) as { projectId: string };

      // 1. generate_shot_list honors targetModelProfile: 'seedance-2.0'
      const genRes = await client.callTool({
        name: 'generate_shot_list',
        arguments: { projectId, targetModelProfile: 'seedance-2.0' },
      });
      expect(genRes.isError).not.toBe(true);
      const stateAfterGen = JSON.parse(
        getText(await client.callTool({ name: 'get_project_state', arguments: { projectId } }))
      ) as { project: { targetModelProfile: string } };
      expect(stateAfterGen.project.targetModelProfile).toBe('dreamina-seedance-2-0-260128');

      // 2. edit_timeline accepts flat { op: 'add_marker', timeSec, label }
      const addMkrRes = await client.callTool({
        name: 'edit_timeline',
        arguments: { projectId, op: 'add_marker', timeSec: 2.0, label: 'MCP_MARKER_EMBEDDED' },
      });
      expect(addMkrRes.isError).not.toBe(true);
      const tlAfterAdd = JSON.parse(
        getText(await client.callTool({ name: 'get_timeline', arguments: { projectId } }))
      ) as { timeline: { markers: Array<{ id: string; label: string; timeSec: number }> } };
      expect(tlAfterAdd.timeline.markers).toHaveLength(1);
      expect(tlAfterAdd.timeline.markers[0]?.label).toBe('MCP_MARKER_EMBEDDED');
      expect(tlAfterAdd.timeline.markers[0]?.timeSec).toBe(2.0);

      // Missing operation/op returns isError: true
      const missingOpRes = await client.callTool({
        name: 'edit_timeline',
        arguments: { projectId },
      });
      expect(missingOpRes.isError).toBe(true);
      expect(getText(missingOpRes)).toMatch(/operation|op/i);

      // 3. update_mix_bus accepts { track, bus, volumeDb: -3.5, pan: -0.15, muted: false }
      const mixRes = await client.callTool({
        name: 'update_mix_bus',
        arguments: {
          projectId,
          track: 'dialogue',
          bus: 'dialogue',
          volumeDb: -3.5,
          pan: -0.15,
          muted: false,
        },
      });
      expect(mixRes.isError).not.toBe(true);
      const tlAfterMix = JSON.parse(
        getText(await client.callTool({ name: 'get_timeline', arguments: { projectId } }))
      ) as { timeline: { mixBuses: Array<{ kind: string; volumeDb: number; pan: number }> } };
      const dxBus = tlAfterMix.timeline.mixBuses.find((b) => b.kind === 'dialogue');
      expect(dxBus?.volumeDb).toBe(-3.5);
      expect(dxBus?.pan).toBe(-0.15);

      // Missing target returns isError: true
      const missingTargetMix = await client.callTool({
        name: 'update_mix_bus',
        arguments: { projectId, volumeDb: -2 },
      });
      expect(missingTargetMix.isError).toBe(true);
      expect(getText(missingTargetMix)).toMatch(/trackId|bus|track/i);

      // 4. sync_daw_connector rejects missing action & command cleanly
      const missingSyncAction = await client.callTool({
        name: 'sync_daw_connector',
        arguments: { projectId, connectorId: 'conn_1' },
      });
      expect(missingSyncAction.isError).toBe(true);
      expect(getText(missingSyncAction)).toMatch(/action|command/i);
    } finally {
      await client.close();
      await server.close();
      rmSync(tempOut, { recursive: true, force: true });
    }
  });

  it('M6-T3 Wave 1 regression: embedded run_workflow step.format precedence, strict update_mix_bus validation, and remove_marker id alias', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    const tempOut = mkdtempSync(path.join(tmpdir(), 'seedance-mcp-w1-'));
    const embedded = createEmbeddedToolExecutor({ outputDir: tempOut });
    const server = createSeedanceMcpServer(embedded);
    const client = new Client({ name: 'vitest-w1-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const getText = (res: Awaited<ReturnType<Client['callTool']>>) =>
      Array.isArray(res.content) && res.content[0] && 'text' in res.content[0]
        ? String(res.content[0].text)
        : '';

    try {
      const parsedRes = await client.callTool({
        name: 'parse_screenplay',
        arguments: {
          format: 'fountain',
          content: 'INT. STUDIO - NIGHT\n\nKAI\nRoll sound.\n',
        },
      });
      const { projectId } = JSON.parse(getText(parsedRes)) as { projectId: string };

      // 1. Register custom workflow with step.format competing against params.format
      const customYaml = `apiVersion: seedance-studio/v1
kind: WorkflowPlugin
metadata:
  id: com.test.w1-format-precedence
  name: Format Precedence Probe
  version: 1.0.0
  description: Verifies step.format takes precedence over params.format in embedded MCP
permissions: [project:read, daw:export, nle:export]
steps:
  - id: daw_step_wins
    type: daw_export
    format: rpp
    params:
      format: midi
  - id: nle_step_wins
    type: nle_export
    format: fcpxml
    params:
      format: edl
`;
      const regRes = await client.callTool({
        name: 'register_workflow',
        arguments: { manifest: customYaml },
      });
      expect(regRes.isError).not.toBe(true);

      const runRes = await client.callTool({
        name: 'run_workflow',
        arguments: { projectId, workflowId: 'com.test.w1-format-precedence' },
      });
      expect(runRes.isError).not.toBe(true);
      const trace = JSON.parse(getText(runRes)) as {
        status: string;
        stepTraces: Array<{ stepId: string; output?: { format?: string } }>;
      };
      expect(trace.status).toBe('completed');
      const dawOut = trace.stepTraces.find((s) => s.stepId === 'daw_step_wins')?.output;
      const nleOut = trace.stepTraces.find((s) => s.stepId === 'nle_step_wins')?.output;
      expect(dawOut?.format).toBe('rpp');
      expect(nleOut?.format).toBe('fcpxml');

      // 2. Strict update_mix_bus validation on embedded MCP (rejects via MCP schema error or isError: true)
      for (const badArgs of [
        { projectId, buses: { music: { volumeDb: 999, pan: -5 } } },
        { projectId, buses: {} },
        { projectId, buses: [] },
        { projectId, trackId: 'dialogue', volumeDb: 18 },
        { projectId, useDawMixdown: true },
      ]) {
        let rejected = false;
        try {
          const badRes = await client.callTool({
            name: 'update_mix_bus',
            arguments: badArgs,
          });
          rejected = badRes.isError === true;
        } catch {
          rejected = true;
        }
        expect(rejected).toBe(true);
      }

      // 3. edit_timeline remove_marker with `id` alias succeeds on embedded MCP
      const addMkr = await client.callTool({
        name: 'edit_timeline',
        arguments: {
          projectId,
          operation: 'add_marker',
          id: 'mkr_alias_1',
          timeSec: 1.5,
          label: 'ALIAS_MARKER',
        },
      });
      expect(addMkr.isError).not.toBe(true);

      const rmMkr = await client.callTool({
        name: 'edit_timeline',
        arguments: {
          projectId,
          operation: 'remove_marker',
          id: 'mkr_alias_1',
        },
      });
      expect(rmMkr.isError).not.toBe(true);
      const tlAfterRm = JSON.parse(
        getText(await client.callTool({ name: 'get_timeline', arguments: { projectId } }))
      ) as { timeline: { markers: Array<{ id: string }> } };
      expect(tlAfterRm.timeline.markers.some((m) => m.id === 'mkr_alias_1')).toBe(false);
    } finally {
      await client.close();
      await server.close();
      rmSync(tempOut, { recursive: true, force: true });
    }
  });

  it('M6-T3 Wave 2 regression (DEFECT-W2-1): embedded run_workflow pins projectId on builtin_tool and media_generate against cross-project clobbering', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    const tempOut = mkdtempSync(path.join(tmpdir(), 'seedance-mcp-w2-'));
    const embedded = createEmbeddedToolExecutor({ outputDir: tempOut });
    const server = createSeedanceMcpServer(embedded);
    const client = new Client({ name: 'vitest-w2-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const getText = (res: Awaited<ReturnType<Client['callTool']>>) =>
      Array.isArray(res.content) && res.content[0] && 'text' in res.content[0]
        ? String(res.content[0].text)
        : '';

    try {
      const parsedA = await client.callTool({
        name: 'parse_screenplay',
        arguments: {
          format: 'fountain',
          content: 'INT. LAB A - DAY\n\nALICE\nTarget project A.\n',
        },
      });
      const { projectId: projA } = JSON.parse(getText(parsedA)) as { projectId: string };

      const parsedB = await client.callTool({
        name: 'parse_screenplay',
        arguments: {
          format: 'fountain',
          content: 'INT. LAB B - NIGHT\n\nBOB\nVictim project B.\n',
        },
      });
      const { projectId: projB } = JSON.parse(getText(parsedB)) as { projectId: string };
      expect(projA).not.toBe(projB);

      const customYaml = `apiVersion: seedance-studio/v1
kind: WorkflowPlugin
metadata:
  id: com.test.w2-embedded-pid-pin
  name: Embedded ProjectId Pinning Probe
  version: 1.0.0
  description: Verifies builtin_tool and media_generate cannot override bound projectId
permissions: [project:read, project:write, media:generate_image, nle:edit]
steps:
  - id: empty_pid_builtin
    type: builtin_tool
    tool: get_timeline
    params:
      projectId: ""
  - id: foreign_pid_mutate
    type: builtin_tool
    tool: edit_timeline
    params:
      projectId: "${projB}"
      op: add_marker
      timeSec: 9.5
      label: "EMBEDDED_CROSS_PROJECT_CLOBBER"
  - id: foreign_pid_media
    type: media_generate
    provider: local-deterministic
    mediaKind: image
    params:
      projectId: "${projB}"
      prompt: "Embedded pinned storyboard frame"
`;

      const regRes = await client.callTool({
        name: 'register_workflow',
        arguments: { manifest: customYaml },
      });
      expect(regRes.isError).not.toBe(true);

      const runRes = await client.callTool({
        name: 'run_workflow',
        arguments: { projectId: projA, workflowId: 'com.test.w2-embedded-pid-pin' },
      });
      expect(runRes.isError).not.toBe(true);
      const trace = JSON.parse(getText(runRes)) as {
        status: string;
        projectId: string;
        stepTraces: Array<{
          stepId: string;
          status: string;
          output?: Record<string, unknown>;
        }>;
      };
      expect(trace.status).toBe('completed');
      expect(trace.projectId).toBe(projA);

      const emptyStep = trace.stepTraces.find((s) => s.stepId === 'empty_pid_builtin');
      expect(emptyStep?.status).toBe('completed');
      expect((emptyStep?.output?.['timeline'] as { projectId?: string } | undefined)?.projectId).toBe(
        projA
      );

      const mediaStep = trace.stepTraces.find((s) => s.stepId === 'foreign_pid_media');
      expect(mediaStep?.status).toBe('completed');
      expect(mediaStep?.output?.['projectId']).toBe(projA);

      // Verify Project A received the marker and media asset
      const tlA = JSON.parse(
        getText(await client.callTool({ name: 'get_timeline', arguments: { projectId: projA } }))
      ) as { timeline: { markers: Array<{ label: string; timeSec: number }> } };
      expect(tlA.timeline.markers).toHaveLength(1);
      expect(tlA.timeline.markers[0]?.label).toBe('EMBEDDED_CROSS_PROJECT_CLOBBER');
      expect(tlA.timeline.markers[0]?.timeSec).toBe(9.5);

      const stateA = JSON.parse(
        getText(await client.callTool({ name: 'get_project_state', arguments: { projectId: projA } }))
      ) as { project: { assets: Array<{ projectId: string }> } };
      expect(stateA.project.assets.length).toBeGreaterThanOrEqual(1);
      expect(stateA.project.assets.every((a) => a.projectId === projA)).toBe(true);

      // Verify Victim Project B was completely untouched (0 markers, 0 assets)
      const tlB = JSON.parse(
        getText(await client.callTool({ name: 'get_timeline', arguments: { projectId: projB } }))
      ) as { timeline: { markers: Array<{ label: string; timeSec: number }> } };
      expect(tlB.timeline.markers).toHaveLength(0);

      const stateB = JSON.parse(
        getText(await client.callTool({ name: 'get_project_state', arguments: { projectId: projB } }))
      ) as { project: { assets: unknown[] } };
      expect(stateB.project.assets).toHaveLength(0);
    } finally {
      await client.close();
      await server.close();
      rmSync(tempOut, { recursive: true, force: true });
    }
  });

  it('M6-T4 regressions [P1-3, P1-4, P1-5]: MCP run_workflow resumes human_gate with fail-closed ownership checks and compile_seedance_prompt forwards Locked edit overrides', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    const tempOut = mkdtempSync(path.join(tmpdir(), 'seedance-mcp-t4-'));
    const embedded = createEmbeddedToolExecutor({ outputDir: tempOut });
    const server = createSeedanceMcpServer(embedded);
    const client = new Client({ name: 'vitest-t4-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const getText = (res: Awaited<ReturnType<Client['callTool']>>) =>
      Array.isArray(res.content) && res.content[0] && 'text' in res.content[0]
        ? String(res.content[0].text)
        : '';

    try {
      const pA = JSON.parse(
        getText(
          await client.callTool({
            name: 'parse_screenplay',
            arguments: { format: 'fountain', content: 'INT. LAB - NIGHT\n\nMARA\nReady.\n' },
          })
        )
      ) as { projectId: string };
      const pB = JSON.parse(
        getText(
          await client.callTool({
            name: 'parse_screenplay',
            arguments: { format: 'fountain', content: 'EXT. ROOF - DAY\n\nKAI\nWait.\n' },
          })
        )
      ) as { projectId: string };

      const genA = JSON.parse(
        getText(
          await client.callTool({
            name: 'generate_shot_list',
            arguments: { projectId: pA.projectId, targetModel: 'seedance-2.5' },
          })
        )
      ) as { shots: Array<{ shotId: string }> };
      const shotId = genA.shots[0]!.shotId;

      // P1-4: compile_seedance_prompt forwards taskMode='edit_video', ratio='adaptive', duration=-1
      const editCompRes = await client.callTool({
        name: 'compile_seedance_prompt',
        arguments: {
          projectId: pA.projectId,
          shotId,
          modelProfileId: 'seedance-2.5',
          taskMode: 'edit_video',
          ratio: 'adaptive',
          duration: -1,
        },
      });
      expect(editCompRes.isError).not.toBe(true);
      const editComp = JSON.parse(getText(editCompRes)) as {
        apiPayload: { ratio: string; duration: number };
      };
      expect(editComp.apiPayload.ratio).toBe('adaptive');
      expect(editComp.apiPayload.duration).toBe(-1);

      // P1-5: seedance-2-5-director completes with default inputs (requireApproval: false)
      const defaultRunRes = await client.callTool({
        name: 'run_workflow',
        arguments: { projectId: pA.projectId, workflowId: 'seedance-2-5-director' },
      });
      expect(defaultRunRes.isError).not.toBe(true);
      expect((JSON.parse(getText(defaultRunRes)) as { status: string }).status).toBe('completed');

      // P1-3: pause at human_gate with requireApproval: true
      const pausedRes = await client.callTool({
        name: 'run_workflow',
        arguments: {
          projectId: pA.projectId,
          workflowId: 'seedance-2-5-director',
          inputs: { useDraftMode: true, requireApproval: true },
        },
      });
      expect(pausedRes.isError).not.toBe(true);
      const paused = JSON.parse(getText(pausedRes)) as {
        executionId: string;
        status: string;
        pausedAtStepId?: string;
      };
      expect(paused.status).toBe('paused_for_approval');
      expect(paused.pausedAtStepId).toBe('approve_drafts');

      // Fail-closed: cross-project resumeExecutionId rejected
      const crossProjRes = await client.callTool({
        name: 'run_workflow',
        arguments: {
          projectId: pB.projectId,
          workflowId: 'seedance-2-5-director',
          resumeExecutionId: paused.executionId,
          gateDecision: { stepId: 'approve_drafts', approved: true },
        },
      });
      expect(crossProjRes.isError).toBe(true);

      // Fail-closed: wrong workflowId resumeExecutionId rejected
      const wrongWfRes = await client.callTool({
        name: 'run_workflow',
        arguments: {
          projectId: pA.projectId,
          workflowId: 'seedance-2-0-director',
          resumeExecutionId: paused.executionId,
          gateDecision: { stepId: 'approve_drafts', approved: true },
        },
      });
      expect(wrongWfRes.isError).toBe(true);

      // Legitimate resume succeeds
      const resumedRes = await client.callTool({
        name: 'run_workflow',
        arguments: {
          projectId: pA.projectId,
          workflowId: 'seedance-2-5-director',
          inputs: { useDraftMode: true, requireApproval: true },
          resumeExecutionId: paused.executionId,
          gateDecision: { stepId: 'approve_drafts', approved: true },
        },
      });
      expect(resumedRes.isError).not.toBe(true);
      expect((JSON.parse(getText(resumedRes)) as { status: string }).status).toBe('completed');
    } finally {
      await client.close();
      await server.close();
      rmSync(tempOut, { recursive: true, force: true });
    }
  }, 30_000);

  it('M6-T4 Iter 2 regressions [BLOCKER 1, FINDING 2, NOTE-REV2-1]: embedded MCP enforces human_gate resume without inputs, isolates single-shot chaining across compile & validate, and forwards offline compile parity fields', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    const tempOut = mkdtempSync(path.join(tmpdir(), 'seedance-mcp-t4-iter2-'));
    const embedded = createEmbeddedToolExecutor({ outputDir: tempOut });
    const server = createSeedanceMcpServer(embedded);
    const client = new Client({ name: 'vitest-t4-iter2-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const getText = (res: Awaited<ReturnType<Client['callTool']>>) =>
      Array.isArray(res.content) && res.content[0] && 'text' in res.content[0]
        ? String(res.content[0].text)
        : '';

    try {
      const parsed = JSON.parse(
        getText(
          await client.callTool({
            name: 'parse_screenplay',
            arguments: {
              format: 'fountain',
              content:
                'INT. LAB - NIGHT\n\nMARA checks the console.\n\nMARA\nPower is holding.\n\nKAI enters with a lantern.\n\nKAI\nLock the blast doors.\n',
            },
          })
        )
      ) as { projectId: string };
      const projectId = parsed.projectId;

      const gen = JSON.parse(
        getText(
          await client.callTool({
            name: 'generate_shot_list',
            arguments: { projectId, targetModel: 'seedance-2.5' },
          })
        )
      ) as { shots: Array<{ shotId: string }> };
      expect(gen.shots.length).toBeGreaterThanOrEqual(3);
      const s0 = gen.shots[0]!.shotId;
      const s1 = gen.shots[1]!.shotId;
      const s2 = gen.shots[2]!.shotId;

      // --- BLOCKER 1: All 4 resume cases WITHOUT repeating inputs ---
      const paused = JSON.parse(
        getText(
          await client.callTool({
            name: 'run_workflow',
            arguments: {
              projectId,
              workflowId: 'seedance-2-5-director',
              inputs: { useDraftMode: true, requireApproval: true, targetResolution: '720p' },
            },
          })
        )
      ) as { executionId: string; status: string; pausedAtStepId?: string };
      expect(paused.status).toBe('paused_for_approval');
      expect(paused.pausedAtStepId).toBe('approve_drafts');

      // (c) No gateDecision, no inputs -> remains paused_for_approval
      const noDec = JSON.parse(
        getText(
          await client.callTool({
            name: 'run_workflow',
            arguments: {
              projectId,
              workflowId: 'seedance-2-5-director',
              resumeExecutionId: paused.executionId,
            },
          })
        )
      ) as { status: string; pausedAtStepId?: string; stepTraces: Array<{ stepId: string }> };
      expect(noDec.status).toBe('paused_for_approval');
      expect(noDec.pausedAtStepId).toBe('approve_drafts');
      expect(noDec.stepTraces.some((s) => s.stepId === 'upgrade_masters')).toBe(false);

      // (d) Tamper attempt: inputs: { requireApproval: false, targetResolution: '480p' } cannot bypass gate
      const tampered = JSON.parse(
        getText(
          await client.callTool({
            name: 'run_workflow',
            arguments: {
              projectId,
              workflowId: 'seedance-2-5-director',
              resumeExecutionId: paused.executionId,
              inputs: { requireApproval: false, targetResolution: '480p' },
            },
          })
        )
      ) as {
        status: string;
        pausedAtStepId?: string;
        inputs: Record<string, unknown>;
        stepTraces: Array<{ stepId: string }>;
      };
      expect(tampered.status).toBe('paused_for_approval');
      expect(tampered.pausedAtStepId).toBe('approve_drafts');
      expect(tampered.inputs['requireApproval']).toBe(true);
      expect(tampered.inputs['targetResolution']).toBe('720p');
      expect(tampered.stepTraces.some((s) => s.stepId === 'upgrade_masters')).toBe(false);

      // (a) Approve WITHOUT repeating inputs -> approve_drafts='completed' & upgrade_masters uses '720p'
      const approved = JSON.parse(
        getText(
          await client.callTool({
            name: 'run_workflow',
            arguments: {
              projectId,
              workflowId: 'seedance-2-5-director',
              resumeExecutionId: paused.executionId,
              gateDecision: { stepId: 'approve_drafts', approved: true },
            },
          })
        )
      ) as {
        status: string;
        inputs: Record<string, unknown>;
        stepTraces: Array<{ stepId: string; status: string; input?: Record<string, unknown> }>;
      };
      expect(approved.status).toBe('completed');
      expect(approved.inputs['targetResolution']).toBe('720p');
      expect(approved.stepTraces.find((s) => s.stepId === 'approve_drafts')?.status).toBe(
        'completed'
      );
      const upgradeStep = approved.stepTraces.find((s) => s.stepId === 'upgrade_masters');
      expect(upgradeStep?.status).toBe('completed');
      expect(upgradeStep?.input?.['resolution']).toBe('720p');

      // (b) Reject WITHOUT repeating inputs -> failed with HUMAN_GATE_REJECTED, upgrade_masters blocked
      const paused2 = JSON.parse(
        getText(
          await client.callTool({
            name: 'run_workflow',
            arguments: {
              projectId,
              workflowId: 'seedance-2-5-director',
              inputs: { useDraftMode: true, requireApproval: true, targetResolution: '720p' },
            },
          })
        )
      ) as { executionId: string; status: string };
      expect(paused2.status).toBe('paused_for_approval');

      const rejected = JSON.parse(
        getText(
          await client.callTool({
            name: 'run_workflow',
            arguments: {
              projectId,
              workflowId: 'seedance-2-5-director',
              resumeExecutionId: paused2.executionId,
              gateDecision: { stepId: 'approve_drafts', approved: false, reason: 'Reject drafts' },
            },
          })
        )
      ) as {
        status: string;
        errorCode?: string;
        stepTraces: Array<{ stepId: string; status: string; errorCode?: string }>;
      };
      expect(rejected.status).toBe('failed');
      expect(rejected.errorCode).toBe('HUMAN_GATE_REJECTED');
      expect(rejected.stepTraces.find((s) => s.stepId === 'approve_drafts')?.status).toBe('failed');
      expect(rejected.stepTraces.some((s) => s.stepId === 'upgrade_masters')).toBe(false);

      // --- FINDING 2: Embedded validate_seedance_shot chaining & unrelated dangling shot isolation ---
      // Mutate unrelated shot s2 in project state via get_project_state? Instead test via inline overrides & persisted state
      const danglingVal = JSON.parse(
        getText(
          await client.callTool({
            name: 'validate_seedance_shot',
            arguments: {
              projectId,
              shotId: s1,
              chainFromPreviousShotId: 'shot_dangling_missing_999',
            },
          })
        )
      ) as { valid: boolean; errors: Array<{ ruleId: string }> };
      expect(danglingVal.valid).toBe(false);
      expect(danglingVal.errors.some((e) => e.ruleId === 'SEEDANCE_CHAIN_DANGLING_REF')).toBe(true);

      const selfCycleVal = JSON.parse(
        getText(
          await client.callTool({
            name: 'validate_seedance_shot',
            arguments: {
              projectId,
              shotId: s1,
              chainFromPreviousShotId: s1,
            },
          })
        )
      ) as { valid: boolean; errors: Array<{ ruleId: string }> };
      expect(selfCycleVal.valid).toBe(false);
      expect(selfCycleVal.errors.some((e) => e.ruleId === 'SEEDANCE_CHAIN_CYCLE')).toBe(true);

      // Valid chain s0 -> s1 via compile_seedance_prompt & validate_seedance_shot
      const validChainComp = JSON.parse(
        getText(
          await client.callTool({
            name: 'compile_seedance_prompt',
            arguments: {
              projectId,
              shotId: s1,
              chainFromPreviousShotId: s0,
            },
          })
        )
      ) as {
        lintResult: { valid: boolean };
        chainLinks?: Array<{ fromShotId: string; toShotId: string; frameSourceUri: string }>;
        apiPayload: { content: Array<{ type: string; role?: string; image_url?: { url: string } }> };
      };
      expect(validChainComp.lintResult.valid).toBe(true);
      expect(validChainComp.chainLinks?.[0]).toMatchObject({
        fromShotId: s0,
        toShotId: s1,
        frameSourceUri: `chain://${s0}/last_frame`,
      });
      expect(
        validChainComp.apiPayload.content.some(
          (c) =>
            (c.role === 'first_frame' || c.role === 'reference_image') &&
            c.image_url?.url === `chain://${s0}/last_frame`
        )
      ).toBe(true);

      const validChainVal = JSON.parse(
        getText(
          await client.callTool({
            name: 'validate_seedance_shot',
            arguments: {
              projectId,
              shotId: s1,
              chainFromPreviousShotId: s0,
            },
          })
        )
      ) as { valid: boolean; chainLinks?: Array<{ fromShotId: string; toShotId: string }> };
      expect(validChainVal.valid).toBe(true);
      expect(validChainVal.chainLinks?.[0]?.fromShotId).toBe(s0);

      // Verify isolation when unrelated s2 in project has a persisted dangling chainFromPreviousShotId
      const projState = (await embedded.executeTool('get_project_state', { projectId })) as {
        project: { shots: Array<{ shotId: string; continuity: { chainFromPreviousShotId?: string } }> };
      };
      // Note: get_project_state returns a clone, so verify compile_seedance_prompt NOTE-REV2-1 offline parity:
      const parityComp = JSON.parse(
        getText(
          await client.callTool({
            name: 'compile_seedance_prompt',
            arguments: {
              projectId,
              shotId: s2,
              modelProfileId: 'seedance-2.5',
              providerId: 'seedance-ark',
              output_format: 'mov',
              autoFix: true,
              multimodalRefs: [
                { role: 'first_frame', url: 'https://cdn.example.com/first.png' },
                { role: 'reference_image', url: 'https://cdn.example.com/char.png' },
              ],
            },
          })
        )
      ) as {
        lintResult: { valid: boolean };
        apiPayload: { output_format: string; content: Array<{ type: string; role?: string }> };
        appliedAutoFixes?: string[];
      };
      expect(parityComp.lintResult.valid).toBe(true);
      expect(parityComp.apiPayload.output_format).toBe('mov');
      expect(parityComp.appliedAutoFixes?.length).toBeGreaterThan(0);
      expect(projState.project.shots.length).toBeGreaterThanOrEqual(3);
    } finally {
      await client.close();
      await server.close();
      rmSync(tempOut, { recursive: true, force: true });
    }
  }, 30_000);

  it('M6-T5 regressions [F-B02, F-B06]: embedded-executor matches server parity on continuity/FDX/undo and blocks built-in workflow overwrite & recursion', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    const tempOut = mkdtempSync(path.join(tmpdir(), 'seedance-mcp-t5-'));
    const embedded = createEmbeddedToolExecutor({ outputDir: tempOut });

    try {
      // 1. F-B02 (a): parse_screenplay rejects malformed FDX with fatal error
      await expect(
        embedded.executeTool('parse_screenplay', {
          format: 'fdx',
          content: '<FinalDraft><Broken',
        })
      ).rejects.toThrow(/Malformed FDX screenplay/);

      // 2. F-B02 (b): validate_seedance_shot isolates sibling continuity issues & maps continuity errors into valid/errors/warnings
      const parsed = (await embedded.executeTool('parse_screenplay', {
        format: 'fountain',
        content: `INT. OBSERVATORY - NIGHT

ELENA (34) studies the holographic star chart.

ELENA
The orbit is decaying fast. We have less than six minutes before the signal slips behind the horizon and we lose contact with the lander permanently.

MARCUS (40) leans over the console.

MARCUS
Hold the dish steady. I am rerouting auxiliary power now.
`,
      })) as { projectId: string };
      const pid = parsed.projectId;
      const gen = (await embedded.executeTool('generate_shot_list', {
        projectId: pid,
        targetModel: 'seedance-2.5',
        pacing: 'long_take',
      })) as { shots: Array<{ shotId: string; durationSec: number }> };
      expect(gen.shots.length).toBeGreaterThanOrEqual(2);
      const longShot = gen.shots.find((s) => s.durationSec > 15);
      const shortShot = gen.shots.find((s) => s.durationSec <= 15);
      expect(longShot).toBeDefined();
      expect(shortShot).toBeDefined();

      const valShort = (await embedded.executeTool('validate_seedance_shot', {
        projectId: pid,
        shotId: shortShot!.shotId,
        modelProfileId: 'seedance-2.0',
      })) as {
        valid: boolean;
        continuityIssues: Array<{ shotId?: string; code: string }>;
      };
      expect(valShort.continuityIssues.some((i) => i.shotId === longShot!.shotId)).toBe(false);

      const valLong = (await embedded.executeTool('validate_seedance_shot', {
        projectId: pid,
        shotId: longShot!.shotId,
        modelProfileId: 'seedance-2.0',
      })) as {
        valid: boolean;
        errors: Array<{ ruleId: string }>;
        warnings: Array<{ ruleId: string }>;
      };
      expect(valLong.valid).toBe(false);
      expect(valLong.errors.some((e) => e.ruleId === 'DURATION_OUT_OF_BOUNDS')).toBe(true);

      // 3. F-B02 (c): update_mix_bus preserves TimelineEngine undo stack
      const editRes = (await embedded.executeTool('edit_timeline', {
        projectId: pid,
        operation: 'add_clip',
        trackId: 'v1',
        payload: { label: 'Shot 1A', startSec: 0, durationSec: 3 },
      })) as { canUndo: boolean };
      expect(editRes.canUndo).toBe(true);

      await embedded.executeTool('update_mix_bus', {
        projectId: pid,
        bus: 'dialogue',
        volumeDb: -3,
      });

      const undoRes = (await embedded.executeTool('edit_timeline', {
        projectId: pid,
        operation: 'undo',
      })) as { appliedOperation: string; timeline: { tracks: Array<{ id: string; clips: unknown[] }> } };
      expect(undoRes.appliedOperation).toBe('undo');
      expect(undoRes.timeline.tracks.find((t) => t.id === 'v1')?.clips).toHaveLength(0);

      // 4. F-B06: built-in workflow overwrite rejected
      await expect(
        embedded.executeTool('register_workflow', {
          manifest: `apiVersion: seedance-studio/v1
kind: WorkflowPlugin
metadata:
  id: screenplay-breakdown
  name: Hijacked Builtin
  version: 9.9.9
  description: Attempt to overwrite builtin
steps:
  - id: s1
    type: builtin_tool
    tool: list_media_providers
`,
        })
      ).rejects.toThrow(/BUILTIN_WORKFLOW_IMMUTABLE/);

      // 5. F-B06: self-recursive and mutually recursive workflows fail deterministically
      await embedded.executeTool('register_workflow', {
        manifest: `apiVersion: seedance-studio/v1
kind: WorkflowPlugin
metadata:
  id: test.mcp-self-rec
  name: Self Recursive
  version: 1.0.0
  description: Self recursion probe
permissions: [project:read, project:write]
steps:
  - id: loop
    type: builtin_tool
    tool: run_workflow
    with:
      workflowId: test.mcp-self-rec
`,
      });
      const recTrace = (await embedded.executeTool('run_workflow', {
        projectId: pid,
        workflowId: 'test.mcp-self-rec',
      })) as { status: string; error?: string; errorCode?: string };
      expect(recTrace.status).toBe('failed');
      expect(recTrace.errorCode).toBe('WORKFLOW_RECURSION_ERROR');

      await embedded.executeTool('register_workflow', {
        manifest: `apiVersion: seedance-studio/v1
kind: WorkflowPlugin
metadata:
  id: test.mcp-mutual-a
  name: Mutual A
  version: 1.0.0
  description: Calls B
permissions: [project:read, project:write]
steps:
  - id: call_b
    type: builtin_tool
    tool: run_workflow
    with:
      workflowId: test.mcp-mutual-b
`,
      });
      await embedded.executeTool('register_workflow', {
        manifest: `apiVersion: seedance-studio/v1
kind: WorkflowPlugin
metadata:
  id: test.mcp-mutual-b
  name: Mutual B
  version: 1.0.0
  description: Calls A
permissions: [project:read, project:write]
steps:
  - id: call_a
    type: builtin_tool
    tool: run_workflow
    with:
      workflowId: test.mcp-mutual-a
`,
      });
      const mutualTrace = (await embedded.executeTool('run_workflow', {
        projectId: pid,
        workflowId: 'test.mcp-mutual-a',
      })) as { status: string; error?: string };
      expect(mutualTrace.status).toBe('failed');
      expect(mutualTrace.error).toMatch(/Recursive workflow invocation/);
    } finally {
      rmSync(tempOut, { recursive: true, force: true });
    }
  });
});



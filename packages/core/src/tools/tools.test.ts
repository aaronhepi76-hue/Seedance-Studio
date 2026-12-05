import { describe, expect, it } from 'vitest';
import {
  CANONICAL_TOOL_NAMES,
  CANONICAL_TOOLS,
  cleanSchemaForOpenApiSubset,
  exportAnthropicTools,
  exportAntigravityTools,
  exportGeminiTools,
  exportKimiTools,
  exportMcpTools,
  exportOpenAiTools,
  exportOpenApiToolMetadata,
} from '../index.js';

describe('F14b — Canonical 18-Tool Registry & Multi-Platform Schema Exporters', () => {
  it('registers exact 18 canonical tools with exact names and consequential flags from PROJECT.md', () => {
    expect(CANONICAL_TOOLS).toHaveLength(18);
    expect(CANONICAL_TOOL_NAMES).toHaveLength(18);

    const expectedConsequential: Record<string, boolean> = {
      parse_screenplay: false,
      generate_shot_list: false,
      compile_seedance_prompt: false,
      validate_seedance_shot: false,
      list_workflows: false,
      run_workflow: true,
      register_workflow: true,
      generate_media: true,
      get_media_job: false,
      list_media_providers: false,
      get_timeline: false,
      edit_timeline: true,
      render_timeline: true,
      export_daw_project: true,
      sync_daw_connector: true,
      update_mix_bus: true,
      get_project_state: false,
      compose_chat_action: true,
    };

    const actual = Object.fromEntries(CANONICAL_TOOLS.map((t) => [t.name, t.consequential]));
    expect(actual).toEqual(expectedConsequential);
  });

  it('cleans JSON Schema into strict OpenAPI-subset safe for Gemini/Antigravity (inlines $ref, strips forbidden keywords, flattens unions)', () => {
    const complex = {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      $defs: {
        Tag: {
          type: 'object',
          additionalProperties: false,
          properties: {
            label: { const: 'hero' },
            parent: { $ref: '#/$defs/Tag' }, // recursive cycle guard test
          },
          required: ['label', 'nonExistent'],
        },
      },
      type: 'object',
      additionalProperties: false,
      properties: {
        nullableNote: { type: ['string', 'null'] },
        tag: { $ref: '#/$defs/Tag' },
        mode: {
          oneOf: [
            { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] },
            { type: 'object', properties: { a: { type: 'string' }, b: { type: 'number' } }, required: ['a', 'b'] },
          ],
        },
      },
      required: ['tag'],
    };

    const cleaned = cleanSchemaForOpenApiSubset(complex);
    const json = JSON.stringify(cleaned);
    expect(json).not.toContain('$schema');
    expect(json).not.toContain('$defs');
    expect(json).not.toContain('$ref');
    expect(json).not.toContain('additionalProperties');
    expect(json).not.toContain('"oneOf"');
    expect(json).not.toContain('"const"');

    const props = cleaned.properties as Record<string, Record<string, unknown>>;
    expect(props.nullableNote?.type).toBe('string');
    expect(props.nullableNote?.nullable).toBe(true);
    expect((props.tag?.required as string[])).toEqual(['label']);
    expect((props.mode?.required as string[])).toEqual(['a']);
  });

  it('exports valid Anthropic, OpenAI/Kimi, Gemini/Antigravity, MCP, and OpenAPI (<=30 ops) tool declarations', () => {
    const anthropic = exportAnthropicTools();
    expect(anthropic).toHaveLength(18);
    expect(anthropic[0]?.input_schema.type).toBe('object');

    const openai = exportOpenAiTools();
    const kimi = exportKimiTools();
    expect(openai).toHaveLength(18);
    expect(kimi).toHaveLength(18);
    expect(openai[0]?.type).toBe('function');

    const gemini = exportGeminiTools();
    const antigravity = exportAntigravityTools();
    expect(gemini.tools[0].functionDeclarations).toHaveLength(18);
    expect(antigravity.tools[0].functionDeclarations).toHaveLength(18);
    const geminiStr = JSON.stringify(gemini);
    expect(geminiStr).not.toContain('additionalProperties');
    expect(geminiStr).not.toContain('$schema');
    expect(geminiStr).not.toContain('$defs');

    const mcp = exportMcpTools();
    expect(mcp).toHaveLength(18);
    expect(mcp.find((t) => t.name === 'parse_screenplay')?.annotations.readOnlyHint).toBe(true);
    expect(mcp.find((t) => t.name === 'render_timeline')?.annotations.destructiveHint).toBe(true);

    const openApi = exportOpenApiToolMetadata();
    expect(openApi.length).toBeLessThanOrEqual(30);
    expect(openApi.find((o) => o.operationId === 'run_workflow')?.['x-openai-isConsequential']).toBe(true);
    expect(openApi.find((o) => o.operationId === 'get_timeline')?.['x-openai-isConsequential']).toBe(false);
  });

  it('Item 17: preserves cleaned unions when flattenObjectUnions=false (sync_daw_connector.value) and ensures every exported property has type or oneOf/anyOf', () => {
    const assertAllPropsTyped = (schema: Record<string, unknown>, toolName: string) => {
      const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
      for (const [propName, propSchema] of Object.entries(props)) {
        const hasTypeOrUnion =
          typeof propSchema.type === 'string' ||
          Array.isArray(propSchema.oneOf) ||
          Array.isArray(propSchema.anyOf);
        expect(hasTypeOrUnion, `${toolName}.${propName} must have type or oneOf/anyOf`).toBe(true);
      }
    };

    const anthropic = exportAnthropicTools();
    const openai = exportOpenAiTools();
    const kimi = exportKimiTools();
    const mcp = exportMcpTools();
    const gemini = exportGeminiTools();
    const antigravity = exportAntigravityTools();

    for (const t of anthropic) assertAllPropsTyped(t.input_schema, `anthropic:${t.name}`);
    for (const t of openai) assertAllPropsTyped(t.function.parameters, `openai:${t.function.name}`);
    for (const t of kimi) assertAllPropsTyped(t.function.parameters, `kimi:${t.function.name}`);
    for (const t of mcp) assertAllPropsTyped(t.inputSchema, `mcp:${t.name}`);
    for (const t of gemini.tools[0].functionDeclarations) {
      assertAllPropsTyped(t.parameters, `gemini:${t.name}`);
    }
    for (const t of antigravity.tools[0].functionDeclarations) {
      assertAllPropsTyped(t.parameters, `antigravity:${t.name}`);
    }

    // Verify sync_daw_connector.properties.value preserves oneOf: [number, boolean] on non-flattening exports
    const anthSyncVal = (
      anthropic.find((t) => t.name === 'sync_daw_connector')!.input_schema.properties as Record<
        string,
        Record<string, unknown>
      >
    ).value!;
    expect(anthSyncVal.oneOf).toEqual([{ type: 'number' }, { type: 'boolean' }]);

    const openaiSyncVal = (
      openai.find((t) => t.function.name === 'sync_daw_connector')!.function.parameters
        .properties as Record<string, Record<string, unknown>>
    ).value!;
    expect(openaiSyncVal.oneOf).toEqual([{ type: 'number' }, { type: 'boolean' }]);

    const mcpSyncVal = (
      mcp.find((t) => t.name === 'sync_daw_connector')!.inputSchema.properties as Record<
        string,
        Record<string, unknown>
      >
    ).value!;
    expect(mcpSyncVal.oneOf).toEqual([{ type: 'number' }, { type: 'boolean' }]);

    // Gemini & Antigravity remain 100% free of forbidden OpenAPI-subset keywords
    for (const bundle of [gemini, antigravity]) {
      const serialized = JSON.stringify(bundle);
      expect(serialized).not.toContain('"oneOf"');
      expect(serialized).not.toContain('"anyOf"');
      expect(serialized).not.toContain('"$schema"');
      expect(serialized).not.toContain('"additionalProperties"');
      expect(serialized).not.toContain('"$defs"');
      expect(serialized).not.toContain('"$ref"');
    }
  });
});


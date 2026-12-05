import type { CanonicalToolDefinition } from '../schemas/index.js';
import { CANONICAL_TOOLS } from './registry.js';
import {
  cleanSchemaForOpenApiSubset,
  type JsonSchema,
  type OpenApiSubsetSchema,
} from './schema-cleaner.js';

export interface AnthropicToolDeclaration {
  name: string;
  description: string;
  input_schema: JsonSchema;
}

export interface OpenAiToolDeclaration {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: JsonSchema;
    strict: false;
  };
}

export interface GeminiToolBundle {
  tools: [
    {
      functionDeclarations: Array<{
        name: string;
        description: string;
        parameters: OpenApiSubsetSchema;
      }>;
    },
  ];
}

export interface McpToolDeclaration {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  annotations: {
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
  };
}

export interface OpenApiToolMetadataEntry {
  name: string;
  operationId: string;
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  path: string;
  summary: string;
  description: string;
  'x-openai-isConsequential': boolean;
  requestBodySchema: JsonSchema;
  responseSchema?: JsonSchema;
}

export function exportAnthropicTools(
  tools: readonly CanonicalToolDefinition[] = CANONICAL_TOOLS
): AnthropicToolDeclaration[] {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    input_schema: cleanSchemaForOpenApiSubset(tool.inputJsonSchema, {
      flattenObjectUnions: false,
      ensureTopLevelObject: true,
    }),
  }));
}

export function exportOpenAiTools(
  tools: readonly CanonicalToolDefinition[] = CANONICAL_TOOLS
): OpenAiToolDeclaration[] {
  return tools.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: cleanSchemaForOpenApiSubset(tool.inputJsonSchema, {
        flattenObjectUnions: false,
        ensureTopLevelObject: true,
      }),
      strict: false,
    },
  }));
}

export const exportKimiTools = exportOpenAiTools;

export function exportGeminiTools(
  tools: readonly CanonicalToolDefinition[] = CANONICAL_TOOLS
): GeminiToolBundle {
  return {
    tools: [
      {
        functionDeclarations: tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          parameters: cleanSchemaForOpenApiSubset(tool.inputJsonSchema, {
            flattenObjectUnions: true,
            ensureTopLevelObject: true,
          }),
        })),
      },
    ],
  };
}

export const exportAntigravityTools = exportGeminiTools;

export function exportMcpTools(
  tools: readonly CanonicalToolDefinition[] = CANONICAL_TOOLS
): McpToolDeclaration[] {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: cleanSchemaForOpenApiSubset(tool.inputJsonSchema, {
      flattenObjectUnions: false,
      ensureTopLevelObject: true,
    }),
    annotations: {
      readOnlyHint: !tool.consequential,
      destructiveHint: tool.consequential,
      idempotentHint: !tool.consequential,
    },
  }));
}

export function exportOpenApiToolMetadata(
  tools: readonly CanonicalToolDefinition[] = CANONICAL_TOOLS
): OpenApiToolMetadataEntry[] {
  if (tools.length > 30) {
    throw new Error(
      `OpenAPI tool surface has ${tools.length} operations, exceeding ChatGPT Custom Actions 30-operation cap.`
    );
  }
  return tools.map((tool) => ({
    name: tool.name,
    operationId: tool.operationId,
    method: tool.httpMethod,
    path: tool.httpPath,
    summary: tool.summary,
    description: tool.description,
    'x-openai-isConsequential': tool.consequential,
    requestBodySchema: tool.inputJsonSchema,
    responseSchema: tool.outputJsonSchema,
  }));
}

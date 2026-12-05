import {
  CANONICAL_TOOLS,
  DAWPresetSchema,
  DAWTransportTypeSchema,
  cleanSchemaForOpenApiSubset,
  exportOpenApiToolMetadata,
  type JsonSchema,
} from '@seedance/core';
import YAML from 'yaml';

export interface OpenApiParameter {
  name: string;
  in: 'path' | 'query' | 'header';
  required: boolean;
  description?: string;
  schema: Record<string, unknown>;
}

export interface OpenApiOperationObject {
  operationId: string;
  summary: string;
  description: string;
  'x-openai-isConsequential': boolean;
  parameters?: OpenApiParameter[];
  requestBody?: {
    required?: boolean;
    content: {
      'application/json': {
        schema: Record<string, unknown>;
      };
    };
  };
  responses: Record<
    string,
    {
      description: string;
      content?: {
        'application/json': {
          schema: Record<string, unknown>;
        };
      };
    }
  >;
}

export interface OpenApiDocument {
  openapi: '3.1.0';
  info: {
    title: string;
    version: string;
    description: string;
  };
  servers: Array<{
    url: string;
    description: string;
  }>;
  paths: Record<string, Record<string, OpenApiOperationObject>>;
  components?: {
    schemas?: Record<string, Record<string, unknown>>;
  };
}

function extractPathParamNames(openApiPath: string): string[] {
  const names: string[] = [];
  const regex = /\{([a-zA-Z0-9_]+)\}/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(openApiPath)) !== null) {
    names.push(match[1]!);
  }
  return names;
}

function stripPathParamsFromBodySchema(
  schema: JsonSchema,
  pathParams: readonly string[]
): Record<string, unknown> {
  const cleaned = cleanSchemaForOpenApiSubset(schema, {
    flattenObjectUnions: false,
    ensureTopLevelObject: true,
  }) as Record<string, unknown>;

  if (pathParams.length === 0) return cleaned;
  const props = cleaned['properties'] as Record<string, unknown> | undefined;
  if (!props || typeof props !== 'object') return cleaned;

  const nextProps: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(props)) {
    if (!pathParams.includes(key)) {
      nextProps[key] = val;
    }
  }
  const required = Array.isArray(cleaned['required'])
    ? (cleaned['required'] as string[]).filter((r) => !pathParams.includes(r))
    : undefined;

  return {
    type: 'object',
    properties: nextProps,
    ...(required && required.length > 0 ? { required } : {}),
  };
}

function extractQueryParamsFromSchema(
  schema: JsonSchema,
  pathParams: readonly string[]
): OpenApiParameter[] {
  const cleaned = cleanSchemaForOpenApiSubset(schema, {
    flattenObjectUnions: false,
    ensureTopLevelObject: true,
  }) as Record<string, unknown>;
  const props = cleaned['properties'] as Record<string, Record<string, unknown>> | undefined;
  if (!props || typeof props !== 'object') return [];
  const requiredSet = new Set<string>(
    Array.isArray(cleaned['required']) ? (cleaned['required'] as string[]) : []
  );

  const params: OpenApiParameter[] = [];
  for (const [key, propSchema] of Object.entries(props)) {
    if (pathParams.includes(key)) continue;
    const rawType = typeof propSchema?.['type'] === 'string' ? propSchema['type'] : 'string';
    const scalarType =
      rawType === 'boolean' || rawType === 'integer' || rawType === 'number'
        ? rawType
        : 'string';
    params.push({
      name: key,
      in: 'query',
      required: requiredSet.has(key),
      ...(typeof propSchema?.['description'] === 'string'
        ? { description: propSchema['description'] }
        : {}),
      schema: {
        type: scalarType,
        ...(Array.isArray(propSchema?.['enum']) ? { enum: propSchema['enum'] } : {}),
      },
    });
  }
  return params;
}

interface ExtraOpSpec {
  operationId: string;
  method: 'get' | 'post' | 'patch' | 'delete';
  path: string;
  summary: string;
  description: string;
  consequential: boolean;
  queryParams?: OpenApiParameter[];
  requestBodySchema?: Record<string, unknown>;
}

const EXTRA_STUDIO_OPERATIONS: readonly ExtraOpSpec[] = [
  {
    operationId: 'get_health',
    method: 'get',
    path: '/api/health',
    summary: 'Health check and runtime capability probe',
    description: 'Returns server health, FFmpeg/FFprobe availability, version, and ready media providers.',
    consequential: false,
  },
  {
    operationId: 'list_projects',
    method: 'get',
    path: '/api/projects',
    summary: 'List all Seedance projects',
    description: 'Returns summary metadata for all persisted Seedance Director Studio projects.',
    consequential: false,
  },
  {
    operationId: 'create_project',
    method: 'post',
    path: '/api/projects',
    summary: 'Create a new Seedance project',
    description: 'Creates and persists a new Seedance screenplay & video production project.',
    consequential: true,
    requestBodySchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        targetModelProfile: { type: 'string' },
        formatSource: { type: 'string', enum: ['fountain', 'fdx', 'plaintext'] },
        rawScreenplay: { type: 'string' },
      },
    },
  },
  {
    operationId: 'update_project',
    method: 'patch',
    path: '/api/projects/{projectId}',
    summary: 'Update project metadata, Visual Bible, scenes, or shots',
    description: 'Applies a validated partial update to a persisted project and increments its revision.',
    consequential: true,
    requestBodySchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        targetModelProfile: { type: 'string' },
        rawScreenplay: { type: 'string' },
        activeWorkflowIds: { type: 'array', items: { type: 'string' } },
      },
    },
  },
  {
    operationId: 'delete_project',
    method: 'delete',
    path: '/api/projects/{projectId}',
    summary: 'Delete a project and its managed artifacts',
    description: 'Permanently removes a project, its timeline history, DAW connectors, chat history, and managed assets.',
    consequential: true,
  },
  {
    operationId: 'ingest_asset',
    method: 'post',
    path: '/api/assets/ingest',
    summary: 'Ingest generated or uploaded media asset (incl. Antigravity handoff)',
    description: 'Stores an uploaded or base64-encoded image/video/audio asset and optionally completes an Antigravity handoff jobId.',
    consequential: true,
    requestBodySchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        shotId: { type: 'string' },
        jobId: { type: 'string' },
        kind: { type: 'string', enum: ['image', 'video', 'audio'] },
        filename: { type: 'string' },
        mimeType: { type: 'string' },
        dataBase64: { type: 'string' },
      },
    },
  },
  {
    operationId: 'list_daw_connectors',
    method: 'get',
    path: '/api/projects/{projectId}/daw/connectors',
    summary: 'List configured DAW connectors for a project',
    description: 'Returns registered OSC, Companion, and Watch-Folder DAW connectors and companion script URLs.',
    consequential: false,
  },
  {
    operationId: 'register_daw_connector',
    method: 'post',
    path: '/api/projects/{projectId}/daw/connectors',
    summary: 'Register a pluggable DAW connector (OSC / Companion / Watch Folder)',
    description: 'Persists and activates a REAPER, Ableton, Logic, Pro Tools, or custom DAW connector.',
    consequential: true,
    requestBodySchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        dawPreset: {
          type: 'string',
          enum: [...DAWPresetSchema.options],
        },
        transport: { type: 'string', enum: [...DAWTransportTypeSchema.options] },
        host: { type: 'string' },
        sendPort: { type: 'integer' },
        listenPort: { type: 'integer' },
        bridgeUrl: { type: 'string' },
        watchFolderPath: { type: 'string' },
      },
      required: ['name', 'dawPreset', 'transport'],
    },
  },
  {
    operationId: 'import_daw_mixdown',
    method: 'post',
    path: '/api/projects/{projectId}/daw/import-mixdown',
    summary: 'Import external DAW WAV mixdown back into the NLE timeline',
    description: 'Validates a stereo/mono PCM WAV mixdown, stores it as a managed asset, and attaches it to the Master Mix track.',
    consequential: true,
    requestBodySchema: {
      type: 'object',
      properties: {
        wavBase64: { type: 'string' },
        assetId: { type: 'string' },
        filename: { type: 'string' },
        label: { type: 'string' },
        activateMasterMix: { type: 'boolean' },
      },
    },
  },
  {
    operationId: 'get_plugin_bundle',
    method: 'get',
    path: '/api/plugins/{platform}',
    summary: 'Get validated platform plugin manifest bundle',
    description: 'Returns live tool schemas, server endpoints, and install manifests for antigravity, claude, chatgpt, gemini, or kimi-mobile.',
    consequential: false,
  },
];

export function countOpenApiOperations(doc: OpenApiDocument): number {
  let count = 0;
  for (const pathItem of Object.values(doc.paths)) {
    for (const method of Object.keys(pathItem)) {
      if (['get', 'post', 'put', 'patch', 'delete', 'options', 'head'].includes(method.toLowerCase())) {
        count += 1;
      }
    }
  }
  return count;
}

/**
 * Generates the canonical OpenAPI 3.1.0 document containing exactly 28 operations
 * (18 canonical tools + 10 core Studio REST ops — strictly <= 30 for ChatGPT Custom GPT Actions),
 * unique operationIds, explicit `x-openai-isConsequential` booleans, explicit `servers`,
 * zero `clientSecret`, and query parameters (no `requestBody`) on GET operations.
 */
export function buildOpenApiDocument(options?: {
  serverUrl?: string;
  version?: string;
}): OpenApiDocument {
  const serverUrl = (options?.serverUrl || 'http://127.0.0.1:4173').replace(/\/+$/, '');
  const version = options?.version || '0.1.0';
  const paths: Record<string, Record<string, OpenApiOperationObject>> = {};

  function addOperation(
    openApiPath: string,
    method: 'get' | 'post' | 'patch' | 'delete',
    op: OpenApiOperationObject
  ): void {
    if (!paths[openApiPath]) {
      paths[openApiPath] = {};
    }
    paths[openApiPath]![method] = op;
  }

  // 1. Add all 18 canonical tool operations
  const canonicalEntries = exportOpenApiToolMetadata(CANONICAL_TOOLS);
  for (const entry of canonicalEntries) {
    const method = entry.method.toLowerCase() as 'get' | 'post' | 'patch' | 'delete';
    const pathParamNames = extractPathParamNames(entry.path);
    const parameters: OpenApiParameter[] = pathParamNames.map((name) => ({
      name,
      in: 'path',
      required: true,
      schema: { type: 'string' },
    }));

    const op: OpenApiOperationObject = {
      operationId: entry.operationId,
      summary: entry.summary,
      description: entry.description,
      'x-openai-isConsequential': entry['x-openai-isConsequential'],
      responses: {
        '200': {
          description: 'Successful response',
          content: {
            'application/json': {
              schema: { type: 'object', additionalProperties: true },
            },
          },
        },
      },
    };

    if (method === 'get') {
      const queryParams = extractQueryParamsFromSchema(entry.requestBodySchema, pathParamNames);
      parameters.push(...queryParams);
    } else {
      const bodySchema = stripPathParamsFromBodySchema(entry.requestBodySchema, pathParamNames);
      op.requestBody = {
        required: true,
        content: {
          'application/json': {
            schema: bodySchema,
          },
        },
      };
    }

    if (parameters.length > 0) {
      op.parameters = parameters;
    }

    addOperation(entry.path, method, op);
  }

  // 2. Add the 10 core Studio management operations (total = 28 <= 30)
  for (const spec of EXTRA_STUDIO_OPERATIONS) {
    const pathParamNames = extractPathParamNames(spec.path);
    const parameters: OpenApiParameter[] = pathParamNames.map((name) => ({
      name,
      in: 'path',
      required: true,
      schema: { type: 'string' },
    }));
    if (spec.queryParams) {
      parameters.push(...spec.queryParams);
    }

    const op: OpenApiOperationObject = {
      operationId: spec.operationId,
      summary: spec.summary,
      description: spec.description,
      'x-openai-isConsequential': spec.consequential,
      ...(parameters.length > 0 ? { parameters } : {}),
      ...(spec.method !== 'get' && spec.requestBodySchema
        ? {
            requestBody: {
              required: false,
              content: {
                'application/json': {
                  schema: spec.requestBodySchema,
                },
              },
            },
          }
        : {}),
      responses: {
        '200': {
          description: 'Successful response',
          content: {
            'application/json': {
              schema: { type: 'object', additionalProperties: true },
            },
          },
        },
      },
    };

    addOperation(spec.path, spec.method, op);
  }

  const doc: OpenApiDocument = {
    openapi: '3.1.0',
    info: {
      title: 'Seedance Director Studio API',
      version,
      description:
        'Screenplay-to-shot-by-shot production studio API for Seedance 2.0 & 2.5, NLE editing, pluggable DAW mixing, custom workflows, and multi-platform AI agents.',
    },
    servers: [
      {
        url: serverUrl,
        description: 'Seedance Director Studio Server',
      },
    ],
    paths,
  };

  // Runtime self-assertions for ChatGPT Custom GPT Actions compliance
  const seenOpIds = new Set<string>();
  let totalOps = 0;
  for (const [p, pathItem] of Object.entries(doc.paths)) {
    const requiredPathParams = extractPathParamNames(p);
    for (const [m, op] of Object.entries(pathItem)) {
      totalOps += 1;
      if (seenOpIds.has(op.operationId)) {
        throw new Error(`Duplicate OpenAPI operationId: ${op.operationId}`);
      }
      seenOpIds.add(op.operationId);
      if (typeof op['x-openai-isConsequential'] !== 'boolean') {
        throw new Error(`Missing x-openai-isConsequential on ${op.operationId}`);
      }
      if (m === 'get' && op.requestBody !== undefined) {
        throw new Error(`GET operation ${op.operationId} must not declare requestBody`);
      }
      for (const paramName of requiredPathParams) {
        const hasParam = op.parameters?.some(
          (param) => param.in === 'path' && param.name === paramName && param.required === true
        );
        if (!hasParam) {
          throw new Error(`Missing required path parameter "${paramName}" on ${op.operationId}`);
        }
      }
    }
  }

  if (totalOps > 30) {
    throw new Error(`OpenAPI schema has ${totalOps} operations, exceeding the 30-operation cap.`);
  }

  return doc;
}

export function serializeOpenApiYaml(doc: OpenApiDocument): string {
  return YAML.stringify(doc);
}

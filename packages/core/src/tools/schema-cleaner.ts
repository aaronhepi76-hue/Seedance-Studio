import { z } from 'zod';
import type { JsonSchemaObject } from '../schemas/index.js';
import { deepClone } from '../utils/id.js';

export type JsonSchema = JsonSchemaObject;
export type OpenApiSubsetSchema = JsonSchemaObject;

interface ZodInternalDef {
  typeName?: string;
  description?: string;
  innerType?: z.ZodTypeAny;
  type?: z.ZodTypeAny;
  valueType?: z.ZodTypeAny;
  shape?: () => Record<string, z.ZodTypeAny>;
  values?: readonly string[];
  value?: unknown;
  options?: z.ZodTypeAny[] | Map<unknown, z.ZodTypeAny>;
  defaultValue?: () => unknown;
  checks?: Array<{
    kind: string;
    value?: number;
    regex?: RegExp;
    inclusive?: boolean;
  }>;
}

function getDef(schema: z.ZodTypeAny): ZodInternalDef {
  return (schema as unknown as { _def?: ZodInternalDef })._def ?? {};
}

/**
 * Pure TypeScript Zod v3 -> JSON Schema converter with zero external dependency bloat.
 */
export function zodToJsonSchema(schema: z.ZodTypeAny): JsonSchema {
  const def = getDef(schema);
  const typeName = def.typeName;
  const desc = def.description;

  const attachDesc = (obj: JsonSchema): JsonSchema => {
    if (desc && !obj.description) {
      obj.description = desc;
    }
    return obj;
  };

  switch (typeName) {
    case 'ZodOptional':
      return attachDesc(def.innerType ? zodToJsonSchema(def.innerType) : { type: 'string' });

    case 'ZodDefault': {
      const inner = def.innerType ? zodToJsonSchema(def.innerType) : { type: 'string' };
      try {
        if (def.defaultValue) inner.default = def.defaultValue();
      } catch {
        // ignore dynamic defaults
      }
      return attachDesc(inner);
    }

    case 'ZodNullable': {
      const inner = def.innerType ? zodToJsonSchema(def.innerType) : { type: 'string' };
      return attachDesc({ ...inner, nullable: true });
    }

    case 'ZodString': {
      const out: JsonSchema = { type: 'string' };
      for (const check of def.checks ?? []) {
        if (check.kind === 'min' && check.value !== undefined) out.minLength = check.value;
        else if (check.kind === 'max' && check.value !== undefined) out.maxLength = check.value;
        else if (check.kind === 'regex' && check.regex) out.pattern = check.regex.source;
        else if (check.kind === 'url') out.format = 'uri';
        else if (check.kind === 'email') out.format = 'email';
      }
      return attachDesc(out);
    }

    case 'ZodNumber': {
      const isInt = (def.checks ?? []).some((c) => c.kind === 'int');
      const out: JsonSchema = { type: isInt ? 'integer' : 'number' };
      for (const check of def.checks ?? []) {
        if (check.kind === 'min' && check.value !== undefined) out.minimum = check.value;
        else if (check.kind === 'max' && check.value !== undefined) out.maximum = check.value;
      }
      return attachDesc(out);
    }

    case 'ZodBoolean':
      return attachDesc({ type: 'boolean' });

    case 'ZodEnum':
      return attachDesc({
        type: 'string',
        enum: def.values ? [...def.values] : [],
      });

    case 'ZodLiteral': {
      const v = def.value;
      const t =
        typeof v === 'number'
          ? Number.isInteger(v)
            ? 'integer'
            : 'number'
          : typeof v === 'boolean'
            ? 'boolean'
            : 'string';
      return attachDesc({ type: t, enum: [v] });
    }

    case 'ZodArray': {
      const itemSchema = def.type ? zodToJsonSchema(def.type) : { type: 'string' };
      return attachDesc({
        type: 'array',
        items: itemSchema,
      });
    }

    case 'ZodRecord': {
      const valSchema = def.valueType ? zodToJsonSchema(def.valueType) : { type: 'string' };
      return attachDesc({
        type: 'object',
        additionalProperties: valSchema,
      });
    }

    case 'ZodObject': {
      const shape = def.shape ? def.shape() : {};
      const properties: Record<string, JsonSchema> = {};
      const required: string[] = [];

      for (const [key, fieldSchema] of Object.entries(shape)) {
        const fieldDef = getDef(fieldSchema);
        const isOptional =
          fieldDef.typeName === 'ZodOptional' || fieldDef.typeName === 'ZodDefault';
        properties[key] = zodToJsonSchema(fieldSchema);
        if (!isOptional) {
          required.push(key);
        }
      }

      const out: JsonSchema = {
        type: 'object',
        properties,
      };
      if (required.length > 0) {
        out.required = required;
      }
      return attachDesc(out);
    }

    case 'ZodUnion':
    case 'ZodDiscriminatedUnion': {
      const opts = Array.isArray(def.options)
        ? def.options
        : def.options instanceof Map
          ? Array.from(def.options.values())
          : [];
      return attachDesc({
        oneOf: opts.map((o) => zodToJsonSchema(o)),
      });
    }

    case 'ZodUnknown':
    case 'ZodAny':
    default:
      return attachDesc({ type: 'object', properties: {} });
  }
}

const FORBIDDEN_OPENAPI_KEYWORDS = new Set([
  '$schema',
  '$id',
  '$comment',
  '$defs',
  'definitions',
  'additionalProperties',
  'propertyNames',
  'patternProperties',
  'dependentRequired',
  'dependentSchemas',
  'if',
  'then',
  'else',
  'not',
  'examples',
  'minContains',
  'maxContains',
  'uniqueItems',
  'contentEncoding',
  'contentMediaType',
]);

function resolveRefTarget(
  ref: string,
  defs: Record<string, JsonSchema>
): JsonSchema | null {
  const match = ref.match(/^#\/(?:\$defs|definitions)\/(.+)$/);
  if (!match) return null;
  const key = match[1]!;
  return defs[key] ?? null;
}

/**
 * 7-step OpenAPI-subset JSON Schema cleaner guaranteeing zero Vertex / Gemini / Antigravity rejections.
 */
export function cleanSchemaForOpenApiSubset(
  rawSchema: JsonSchema,
  options: { flattenObjectUnions?: boolean; ensureTopLevelObject?: boolean } = {}
): OpenApiSubsetSchema {
  const flattenObjectUnions = options.flattenObjectUnions !== false;
  const cloned = deepClone(rawSchema);

  const rootDefs: Record<string, JsonSchema> = {
    ...((cloned.$defs as Record<string, JsonSchema> | undefined) ?? {}),
    ...((cloned.definitions as Record<string, JsonSchema> | undefined) ?? {}),
  };

  const cleanNode = (node: unknown, visitedRefs: Set<string>): JsonSchema => {
    if (node === null || typeof node !== 'object' || Array.isArray(node)) {
      return { type: 'object', properties: {} };
    }

    let current = { ...(node as JsonSchema) };

    // Step 1: Resolve & inline $ref with cycle guard
    if (typeof current.$ref === 'string') {
      const refStr = current.$ref;
      if (visitedRefs.has(refStr)) {
        const refName = refStr.split('/').pop() ?? 'object';
        return {
          type: 'object',
          description: `Recursive reference (${refName})`,
          properties: {},
        };
      }
      const target = resolveRefTarget(refStr, rootDefs);
      const nextVisited = new Set(visitedRefs);
      nextVisited.add(refStr);
      if (target) {
        const cleanedTarget = cleanNode(target, nextVisited);
        if (typeof current.description === 'string' && !cleanedTarget.description) {
          cleanedTarget.description = current.description;
        }
        return cleanedTarget;
      }
      delete current.$ref;
    }

    // Step 2: Strip forbidden keywords & normalize exclusiveMinimum/Maximum
    if (typeof current.exclusiveMinimum === 'number') {
      current.minimum = current.exclusiveMinimum;
      delete current.exclusiveMinimum;
    }
    if (typeof current.exclusiveMaximum === 'number') {
      current.maximum = current.exclusiveMaximum;
      delete current.exclusiveMaximum;
    }
    for (const key of FORBIDDEN_OPENAPI_KEYWORDS) {
      delete current[key];
    }

    // Step 3: Convert const -> type + enum
    if ('const' in current) {
      const val = current.const;
      delete current.const;
      const t =
        typeof val === 'number'
          ? Number.isInteger(val)
            ? 'integer'
            : 'number'
          : typeof val === 'boolean'
            ? 'boolean'
            : 'string';
      current.type = t;
      current.enum = [val];
    }

    // Step 4: Normalize array `type` (e.g. ["string", "null"] -> type: "string", nullable: true)
    if (Array.isArray(current.type)) {
      const types = current.type as string[];
      const hasNull = types.includes('null');
      const nonNull = types.filter((t) => t !== 'null');
      current.type = nonNull[0] ?? 'string';
      if (hasNull) current.nullable = true;
      if (nonNull.length > 1) {
        const note = `Accepts types: ${nonNull.join(' | ')}.`;
        current.description = current.description
          ? `${String(current.description)} ${note}`
          : note;
      }
    }

    // Step 5: Normalize oneOf / anyOf
    const unionKey = Array.isArray(current.oneOf)
      ? 'oneOf'
      : Array.isArray(current.anyOf)
        ? 'anyOf'
        : null;

    if (unionKey) {
      const rawBranches = current[unionKey] as unknown[];
      const branches = rawBranches.map((b) => cleanNode(b, visitedRefs));
      const nonNullBranches = branches.filter((b) => b.type !== 'null');
      const hadNullBranch = nonNullBranches.length < branches.length;
      let collapsed = false;

      if (nonNullBranches.length === 1) {
        const single = { ...nonNullBranches[0]! };
        if (hadNullBranch) single.nullable = true;
        if (current.description && !single.description) {
          single.description = current.description;
        }
        current = single;
        collapsed = true;
      } else if (
        nonNullBranches.length > 1 &&
        nonNullBranches.every(
          (b) =>
            (b.type === 'string' || b.type === 'number' || b.type === 'integer') &&
            b.type === nonNullBranches[0]!.type &&
            Array.isArray(b.enum)
        )
      ) {
        const mergedEnum = Array.from(
          new Set(nonNullBranches.flatMap((b) => (b.enum as unknown[]) ?? []))
        );
        current = {
          type: nonNullBranches[0]!.type,
          enum: mergedEnum,
          ...(hadNullBranch ? { nullable: true } : {}),
          ...(current.description ? { description: current.description } : {}),
        };
        collapsed = true;
      } else if (
        flattenObjectUnions &&
        nonNullBranches.length > 1 &&
        nonNullBranches.every((b) => b.type === 'object')
      ) {
        const mergedProps: Record<string, JsonSchema> = {};
        let commonRequired: Set<string> | null = null;
        for (const branch of nonNullBranches) {
          const props = (branch.properties as Record<string, JsonSchema> | undefined) ?? {};
          for (const [k, v] of Object.entries(props)) {
            if (!mergedProps[k]) mergedProps[k] = v;
          }
          const reqSet = new Set(
            Array.isArray(branch.required) ? (branch.required as string[]) : []
          );
          if (commonRequired === null) {
            commonRequired = reqSet;
          } else {
            const intersection = new Set<string>();
            for (const r of commonRequired) {
              if (reqSet.has(r)) intersection.add(r);
            }
            commonRequired = intersection;
          }
        }
        const reqArr = commonRequired ? Array.from(commonRequired) : [];
        current = {
          type: 'object',
          properties: mergedProps,
          ...(reqArr.length > 0 ? { required: reqArr } : {}),
          ...(hadNullBranch ? { nullable: true } : {}),
          ...(current.description ? { description: current.description } : {}),
        };
        collapsed = true;
      } else if (flattenObjectUnions && nonNullBranches.length > 0) {
        // Mixed primitive/object union fallback: pick primary branch and document alternatives
        const primary = { ...nonNullBranches[0]! };
        const altTypes = nonNullBranches.map((b) => String(b.type ?? 'any')).join(' | ');
        const note = `Union of (${altTypes}).`;
        primary.description = current.description
          ? `${String(current.description)} ${note}`
          : note;
        if (hadNullBranch) primary.nullable = true;
        current = primary;
        collapsed = true;
      } else if (!flattenObjectUnions && nonNullBranches.length > 1) {
        // Preserve cleaned union branches for platforms that support oneOf/anyOf (Anthropic, OpenAI, Kimi, MCP)
        delete current.oneOf;
        delete current.anyOf;
        current[unionKey] = nonNullBranches;
        if (hadNullBranch) {
          current.nullable = true;
        }
      }

      if (collapsed || nonNullBranches.length === 0) {
        delete current.oneOf;
        delete current.anyOf;
      }
    }

    // Step 6: Recursively clean properties & items
    if (current.properties && typeof current.properties === 'object' && !Array.isArray(current.properties)) {
      const cleanedProps: Record<string, JsonSchema> = {};
      for (const [k, v] of Object.entries(current.properties as Record<string, unknown>)) {
        cleanedProps[k] = cleanNode(v, visitedRefs);
      }
      current.properties = cleanedProps;
      if (!current.type) current.type = 'object';
    } else if (current.type === 'object') {
      current.properties = {};
    }

    if (current.items !== undefined) {
      current.items = cleanNode(current.items, visitedRefs);
    }

    // Step 7: Clean required array against actual properties
    if (Array.isArray(current.required)) {
      const propKeys =
        current.properties && typeof current.properties === 'object'
          ? new Set(Object.keys(current.properties as Record<string, unknown>))
          : new Set<string>();
      const validReq = (current.required as string[]).filter((k) => propKeys.has(k));
      if (validReq.length > 0) {
        current.required = validReq;
      } else {
        delete current.required;
      }
    }

    return current;
  };

  const cleanedRoot = cleanNode(cloned, new Set());
  if (options.ensureTopLevelObject !== false) {
    cleanedRoot.type = 'object';
    if (!cleanedRoot.properties || typeof cleanedRoot.properties !== 'object') {
      cleanedRoot.properties = {};
    }
  }
  return cleanedRoot;
}

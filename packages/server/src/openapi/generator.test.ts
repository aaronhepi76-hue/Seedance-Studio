import { describe, expect, it } from 'vitest';
import YAML from 'yaml';
import {
  buildOpenApiDocument,
  countOpenApiOperations,
  serializeOpenApiYaml,
} from './generator.js';

describe('OpenAPI 3.1.0 Generator', () => {
  it('generates a valid OpenAPI 3.1.0 spec with exact 28 ops (<= 30), unique operationIds, x-openai-isConsequential, and zero clientSecret', () => {
    const doc = buildOpenApiDocument({ serverUrl: 'https://studio.example.com' });
    expect(doc.openapi).toBe('3.1.0');
    expect(doc.servers).toEqual([
      {
        url: 'https://studio.example.com',
        description: 'Seedance Director Studio Server',
      },
    ]);

    const opCount = countOpenApiOperations(doc);
    expect(opCount).toBe(28);
    expect(opCount).toBeLessThanOrEqual(30);

    const seenOpIds = new Set<string>();
    for (const [pathKey, pathItem] of Object.entries(doc.paths)) {
      const pathParams = Array.from(pathKey.matchAll(/\{([a-zA-Z0-9_]+)\}/g)).map((m) => m[1]!);
      for (const [method, op] of Object.entries(pathItem)) {
        expect(seenOpIds.has(op.operationId)).toBe(false);
        seenOpIds.add(op.operationId);
        expect(typeof op['x-openai-isConsequential']).toBe('boolean');

        if (method === 'get') {
          expect(op.requestBody).toBeUndefined();
        }
        for (const pName of pathParams) {
          const found = op.parameters?.find(
            (param) => param.in === 'path' && param.name === pName && param.required === true
          );
          expect(found).toBeDefined();
        }
      }
    }

    const jsonText = JSON.stringify(doc);
    expect(jsonText).not.toContain('clientSecret');
    expect(jsonText).not.toContain('client_secret');

    const yamlText = serializeOpenApiYaml(doc);
    expect(yamlText).not.toContain('clientSecret');
    const reparsed = YAML.parse(yamlText) as typeof doc;
    expect(reparsed.openapi).toBe('3.1.0');
    expect(countOpenApiOperations(reparsed)).toBe(28);
  });
});

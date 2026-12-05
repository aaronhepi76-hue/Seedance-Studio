import { badRequest } from '../errors.js';

export function parseOptionalQueryString(value: unknown, fieldName: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw badRequest(`Query parameter '${fieldName}' must be a single string`, 'VALIDATION_ERROR');
  }
  return value;
}

export function parseOptionalBodyString(
  obj: Record<string, unknown>,
  fieldName: string
): string | undefined {
  const value = obj[fieldName];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw badRequest(`Field '${fieldName}' must be a string`, 'VALIDATION_ERROR');
  }
  return value;
}

export function isPlainObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import { parse } from 'yaml';

function normalizeNullable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeNullable);
  if (!value || typeof value !== 'object') return value;
  const schema = value as Record<string, unknown>;
  const normalized = Object.fromEntries(Object.entries(schema).map(([key, item]) => [key, normalizeNullable(item)]));
  if (schema.nullable === true && Array.isArray(schema.enum)) normalized.enum = [...schema.enum, null];
  return normalized;
}

const document = normalizeNullable(parse(readFileSync(join(__dirname, '../contracts/openapi.yaml'), 'utf8'))) as { components: object };
const ajv = new Ajv({ strict: false, allErrors: true });
addFormats(ajv);
const validators = new Map<string, ReturnType<typeof ajv.compile>>();

export function expectHttpContract(name: string, body: unknown): void {
  let validate = validators.get(name);
  if (!validate) {
    validate = ajv.compile({ components: document.components, $ref: `#/components/schemas/${name}` });
    validators.set(name, validate);
  }
  if (!validate(body)) throw new Error(`Response violates ${name}: ${JSON.stringify(validate.errors)}`);
}

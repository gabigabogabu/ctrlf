import { z } from 'zod';

export type FieldSchema =
  | { type: 'string'; optional?: boolean }
  | { type: 'number'; optional?: boolean }
  | { type: 'boolean'; optional?: boolean }
  | { type: 'date'; optional?: boolean }
  | { type: 'null'; optional?: boolean }
  | { type: 'object'; optional?: boolean; schema?: Record<string, FieldSchema> }
  | { type: 'array'; optional?: boolean; items?: FieldSchema };

export type TableSchema<T> = Record<keyof T & string, FieldSchema>;

function buildZod(field: FieldSchema): z.ZodTypeAny {
  let s: z.ZodTypeAny;
  switch (field.type) {
    case 'string':
      s = z.string();
      break;
    case 'number':
      s = z.number();
      break;
    case 'boolean':
      s = z.boolean();
      break;
    case 'date':
      s = z.date();
      break;
    case 'null':
      s = z.null();
      break;
    case 'array':
      s = field.items ? z.array(buildZod(field.items)) : z.array(z.any());
      break;
    case 'object':
      s = field.schema ? z.object(Object.fromEntries(Object.entries(field.schema).map(([k, v]) => [k, buildZod(v)]))) : z.object({}).passthrough();
      break;
  }
  return field.optional ? s.optional() : s;
}

function compileTableSchema<T>(schema: TableSchema<T>): z.ZodTypeAny {
  const shape: Record<string, z.ZodTypeAny> = {};
  for (const [k, v] of Object.entries(schema)) {
    shape[k] = buildZod(v as FieldSchema);
  }
  // Strict: no extra keys
  return z.object(shape).strict();
}

export function validateRowAgainstTableSchema<T extends Record<string, any>>(row: T, schema: TableSchema<T>): void {
  const zodSchema = compileTableSchema(schema);
  zodSchema.parse(row);
}



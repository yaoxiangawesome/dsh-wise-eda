/**
 * Local, dependency-free implementation of the small `defineTool` subset this
 * bundle uses.  DSH plugins are loaded from the profile's node_modules, where
 * the app-private `@deepseek-ai/dsh-tools` package is not resolvable.  The
 * registry only needs a plain definition containing JSON Schema and execute,
 * so no runtime package outside this directory is required.
 *
 * The schema syntax follows DSH's author-facing DSL: `required: true` lives on
 * a property, array items use a nested `items` schema, and `enum` is copied.
 */
function compileNode(node, allowRequired) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) {
    throw new TypeError('defineTool: schema node must be an object');
  }
  const allowed = new Set(['type', 'description', 'title', 'default', 'examples', 'enum', 'const', 'items', 'oneOf']);
  if (allowRequired) allowed.add('required');
  for (const key of Object.keys(node)) {
    if (!allowed.has(key)) throw new TypeError(`defineTool: unsupported schema key ${key}`);
  }
  if (node.required !== undefined && node.required !== true) {
    throw new TypeError('defineTool: required must be true when present');
  }
  if (node.oneOf !== undefined) {
    if (node.type !== undefined || !Array.isArray(node.oneOf) || node.oneOf.length < 2) {
      throw new TypeError('defineTool: oneOf must contain at least two branches and no sibling type');
    }
    return { ...pickAnnotations(node), oneOf: node.oneOf.map((part) => compileNode(part, false)) };
  }
  const type = node.type;
  const valid = new Set(['string', 'number', 'integer', 'boolean', 'null', 'array', 'object', 'json']);
  if (!valid.has(type)) throw new TypeError(`defineTool: unsupported type ${String(type)}`);
  const out = { type: type === 'json' ? undefined : type, ...pickAnnotations(node) };
  if (out.type === undefined) delete out.type;
  if (node.enum !== undefined) {
    if (!Array.isArray(node.enum) || node.enum.length === 0) throw new TypeError('defineTool: enum must be a nonempty array');
    out.enum = [...node.enum];
  }
  if (Object.hasOwn(node, 'const')) out.const = node.const;
  if (type === 'array') {
    if (!node.items) throw new TypeError('defineTool: array requires items');
    out.items = compileNode(node.items, false);
  } else if (node.items !== undefined) {
    throw new TypeError('defineTool: items is only valid on arrays');
  }
  return out;
}

function pickAnnotations(node) {
  const out = {};
  for (const key of ['description', 'title', 'default', 'examples']) {
    if (Object.hasOwn(node, key)) out[key] = node[key];
  }
  return out;
}

export function defineTool(options) {
  if (options.timeoutMs !== undefined && (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)) {
    throw new TypeError(`defineTool(${options.name}): timeoutMs must be a positive finite number`);
  }
  const properties = {};
  const required = [];
  for (const [name, spec] of Object.entries(options.parameters || {})) {
    properties[name] = compileNode(spec, true);
    if (spec.required === true) required.push(name);
  }
  const parameters = { type: 'object', properties, ...(required.length ? { required } : {}) };
  const outputSchema = compileNode(options.output.schema, false);
  if (typeof options.output.render !== 'function') throw new TypeError(`defineTool(${options.name}): output.render is required`);
  return {
    name: options.name,
    description: options.description,
    parameters,
    output: { schema: outputSchema, render: options.output.render },
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    execute: options.execute,
  };
}

/**
 * Compact TypeScript `.d.ts` compiler for JSON Schema MCP tool definitions
 * and built-in `workspace.*` / `kv.*` Code Mode namespaces.
 */

const VALID_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const RESERVED_WORDS = new Set([
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "function",
  "if",
  "import",
  "in",
  "instanceof",
  "new",
  "null",
  "return",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "typeof",
  "var",
  "void",
  "while",
  "with",
  "yield",
  "let",
  "static",
  "implements",
  "interface",
  "package",
  "private",
  "protected",
  "public",
  "await",
]);

export function isValidIdentifier(name) {
  return typeof name === "string" && VALID_IDENT_RE.test(name) && !RESERVED_WORDS.has(name);
}

export function sanitizeIdentifier(name) {
  const raw = String(name ?? "").trim();
  if (!raw) return "_";
  let cleaned = raw.replace(/[^A-Za-z0-9_$]/g, "_");
  if (/^[0-9]/.test(cleaned)) {
    cleaned = `_${cleaned}`;
  }
  if (RESERVED_WORDS.has(cleaned)) {
    cleaned = `${cleaned}_`;
  }
  return cleaned;
}

export function formatPropName(key) {
  const str = String(key);
  if (VALID_IDENT_RE.test(str)) {
    return str;
  }
  return JSON.stringify(str);
}

function formatLiteral(val) {
  if (val === null) return "null";
  if (typeof val === "string") return JSON.stringify(val);
  if (typeof val === "number" || typeof val === "boolean") return String(val);
  return "unknown";
}

function wrapIfComplex(tsType) {
  if (tsType.includes(" | ") || tsType.includes(" & ")) {
    return `(${tsType})`;
  }
  return tsType;
}

function dedupeTypes(types) {
  const seen = new Set();
  const out = [];
  for (const t of types) {
    if (!t || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
  }
  return out;
}

/**
 * Compile a JSON Schema fragment to a compact inline TypeScript type string.
 * @param {unknown} schema
 * @param {{ depth?: number, maxDepth?: number }} [opts]
 * @returns {string}
 */
export function jsonSchemaToTs(schema, opts = {}) {
  const depth = opts.depth ?? 0;
  const maxDepth = opts.maxDepth ?? 6;

  if (!schema || typeof schema !== "object") {
    return "unknown";
  }
  if (depth > maxDepth) {
    return "unknown";
  }

  const nextOpts = { depth: depth + 1, maxDepth };

  if (Object.hasOwn(schema, "const")) {
    return formatLiteral(schema.const);
  }

  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    const members = dedupeTypes(schema.enum.map((v) => formatLiteral(v)));
    return members.join(" | ");
  }

  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    const members = dedupeTypes(schema.anyOf.map((s) => jsonSchemaToTs(s, nextOpts)));
    return members.length > 0 ? members.join(" | ") : "unknown";
  }

  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    const members = dedupeTypes(schema.oneOf.map((s) => jsonSchemaToTs(s, nextOpts)));
    return members.length > 0 ? members.join(" | ") : "unknown";
  }

  if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
    const members = dedupeTypes(schema.allOf.map((s) => wrapIfComplex(jsonSchemaToTs(s, nextOpts))));
    return members.length > 0 ? members.join(" & ") : "unknown";
  }

  if (Array.isArray(schema.type)) {
    const members = dedupeTypes(
      schema.type.map((t) => jsonSchemaToTs({ ...schema, type: t }, nextOpts)),
    );
    return members.length > 0 ? members.join(" | ") : "unknown";
  }

  const schemaType = schema.type;

  if (schemaType === "string") return "string";
  if (schemaType === "number" || schemaType === "integer") return "number";
  if (schemaType === "boolean") return "boolean";
  if (schemaType === "null") return "null";

  if (schemaType === "array" || schema.items !== undefined || Array.isArray(schema.prefixItems)) {
    if (Array.isArray(schema.prefixItems) && schema.prefixItems.length > 0) {
      const tuple = schema.prefixItems.map((s) => jsonSchemaToTs(s, nextOpts));
      return `[${tuple.join(", ")}]`;
    }
    if (Array.isArray(schema.items)) {
      const tuple = schema.items.map((s) => jsonSchemaToTs(s, nextOpts));
      return `[${tuple.join(", ")}]`;
    }
    if (schema.items && typeof schema.items === "object") {
      const itemTs = jsonSchemaToTs(schema.items, nextOpts);
      return `${wrapIfComplex(itemTs)}[]`;
    }
    return "unknown[]";
  }

  if (
    schemaType === "object" ||
    (schema.properties && typeof schema.properties === "object") ||
    schema.additionalProperties !== undefined
  ) {
    const props = schema.properties && typeof schema.properties === "object" ? schema.properties : null;
    const propKeys = props ? Object.keys(props) : [];
    const requiredSet = new Set(Array.isArray(schema.required) ? schema.required : []);

    if (propKeys.length === 0) {
      if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
        const valTs = jsonSchemaToTs(schema.additionalProperties, nextOpts);
        return `Record<string, ${valTs}>`;
      }
      return "Record<string, unknown>";
    }

    const parts = [];
    for (const key of propKeys) {
      const optMark = requiredSet.has(key) ? "" : "?";
      const valTs = jsonSchemaToTs(props[key], nextOpts);
      parts.push(`${formatPropName(key)}${optMark}: ${valTs}`);
    }
    if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
      parts.push(`[key: string]: ${jsonSchemaToTs(schema.additionalProperties, nextOpts)}`);
    }
    return `{ ${parts.join("; ")} }`;
  }

  // Empty schema `{}` or untyped schema
  if (Object.keys(schema).length === 0) {
    return "Record<string, unknown>";
  }

  return "unknown";
}

function sanitizeDocComment(description, maxLen = 120) {
  if (typeof description !== "string") return "";
  const oneLine = description.replace(/\s+/g, " ").replace(/\*\//g, "* /").trim();
  if (!oneLine) return "";
  if (oneLine.length <= maxLen) return oneLine;
  return `${oneLine.slice(0, maxLen - 3)}...`;
}

/**
 * Compile a single indexed tool entry into a compact TypeScript function signature line.
 * @param {{
 *   kind?: "mcp" | "workspace" | "kv",
 *   server: string,
 *   tool: string,
 *   description?: string,
 *   inputSchema?: Record<string, unknown>,
 *   signature?: string,
 * }} entry
 * @returns {string}
 */
export function compileToolSignature(entry) {
  const doc = sanitizeDocComment(entry.description);
  const docPrefix = doc ? `/** ${doc} */\n` : "";

  if (typeof entry.signature === "string" && entry.signature.trim().length > 0) {
    return `${docPrefix}${entry.signature.trim()}`;
  }

  const schema = entry.inputSchema && typeof entry.inputSchema === "object" ? entry.inputSchema : {};
  const hasRequired = Array.isArray(schema.required) && schema.required.length > 0;
  const props = schema.properties && typeof schema.properties === "object" ? schema.properties : null;
  const hasProps = Boolean(props && Object.keys(props).length > 0);

  let argDecl;
  if (!hasProps && Object.keys(schema).length === 0) {
    argDecl = "args?: Record<string, unknown>";
  } else {
    const argsTs = jsonSchemaToTs(schema);
    argDecl = hasRequired ? `args: ${argsTs}` : `args?: ${argsTs}`;
  }

  const fnName = isValidIdentifier(entry.tool) ? entry.tool : sanitizeIdentifier(entry.tool);
  return `${docPrefix}function ${fnName}(${argDecl}): Promise<any>;`;
}

function indentBlock(text, spaces) {
  const pad = " ".repeat(spaces);
  return text
    .split("\n")
    .map((line) => `${pad}${line}`)
    .join("\n");
}

/**
 * Compile a list of matched tool entries into compact `declare namespace` `.d.ts` blocks.
 * Returns `""` when `tools` is empty.
 * @param {Array<{
 *   kind?: "mcp" | "workspace" | "kv",
 *   server: string,
 *   tool: string,
 *   description?: string,
 *   inputSchema?: Record<string, unknown>,
 *   signature?: string,
 * }>} tools
 * @returns {string}
 */
export function compileNamespaceDts(tools) {
  if (!Array.isArray(tools) || tools.length === 0) {
    return "";
  }

  const workspaceTools = [];
  const kvTools = [];
  const mcpByServer = new Map();

  for (const t of tools) {
    if (!t || !t.tool) continue;
    const kind = t.kind || (t.server === "workspace" ? "workspace" : t.server === "kv" ? "kv" : "mcp");
    if (kind === "workspace") {
      workspaceTools.push(t);
    } else if (kind === "kv") {
      kvTools.push(t);
    } else {
      const srv = t.server || "default";
      if (!mcpByServer.has(srv)) {
        mcpByServer.set(srv, []);
      }
      mcpByServer.get(srv).push(t);
    }
  }

  const blocks = [];

  if (workspaceTools.length > 0) {
    const body = workspaceTools.map((t) => indentBlock(compileToolSignature(t), 2)).join("\n");
    blocks.push(`declare namespace workspace {\n${body}\n}`);
  }

  if (kvTools.length > 0) {
    const body = kvTools.map((t) => indentBlock(compileToolSignature(t), 2)).join("\n");
    blocks.push(`declare namespace kv {\n${body}\n}`);
  }

  if (mcpByServer.size > 0) {
    const serverBlocks = [];
    for (const [serverName, srvTools] of mcpByServer.entries()) {
      const nsIdent = isValidIdentifier(serverName) ? serverName : sanitizeIdentifier(serverName);
      const comment = nsIdent !== serverName ? `  // access via mcp[${JSON.stringify(serverName)}]\n` : "";
      const body = srvTools.map((t) => indentBlock(compileToolSignature(t), 4)).join("\n");
      serverBlocks.push(`${comment}  namespace ${nsIdent} {\n${body}\n  }`);
    }
    blocks.push(`declare namespace mcp {\n${serverBlocks.join("\n")}\n}`);
  }

  return blocks.join("\n\n");
}

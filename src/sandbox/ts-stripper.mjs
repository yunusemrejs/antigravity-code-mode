import module from "node:module";

function runNodeStrip(source) {
  try {
    const stripped = module.stripTypeScriptTypes(source, { mode: "strip" });
    return {
      code: stripped,
      engine: "node-strip",
      changed: stripped !== source,
    };
  } catch (err) {
    if (err?.code === "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX") {
      const transformed = module.stripTypeScriptTypes(source, { mode: "transform" });
      return {
        code: transformed,
        engine: "node-transform",
        changed: transformed !== source,
      };
    }
    throw err;
  }
}

/**
 * Strip TypeScript type annotations (preserving line numbers where possible).
 * Primary: `node:module.stripTypeScriptTypes` (Node >= 22.6), retrying with
 * `{ mode: "transform" }` on `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX` (enums, parameter properties),
 * and retrying wrapped in `(async () => { ... })()` if bare code uses top-level `return`.
 * Fallback: `sucrase` for Node 20.0 - 22.5.
 * @param {string} code
 * @param {{ forceSucrase?: boolean }} [options]
 * @returns {Promise<{ code: string, engine: "node-strip" | "node-transform" | "sucrase", changed: boolean, alreadyWrapped?: boolean }>}
 */
export async function stripTypeScript(code, options = {}) {
  if (typeof code !== "string") {
    throw new TypeError("stripTypeScript expected a string");
  }

  if (!options.forceSucrase && typeof module.stripTypeScriptTypes === "function") {
    try {
      return runNodeStrip(code);
    } catch (err) {
      if (err?.code === "ERR_INVALID_TYPESCRIPT_SYNTAX" || err?.name === "SyntaxError") {
        const withoutTypeImports = code.replace(/^\s*import\s+type\b[^;\n]*;?\s*$/gm, "");
        try {
          const wrapped = `(async () => {\n${withoutTypeImports}\n})()`;
          const res = runNodeStrip(wrapped);
          return { ...res, alreadyWrapped: true };
        } catch {
          try {
            const { transform } = await import("sucrase");
            const result = transform(withoutTypeImports, { transforms: ["typescript"] });
            return {
              code: result.code,
              engine: "sucrase",
              changed: result.code !== code,
            };
          } catch {
            throw err;
          }
        }
      }
      throw err;
    }
  }

  const { transform } = await import("sucrase");
  const result = transform(code, { transforms: ["typescript"] });
  return {
    code: result.code,
    engine: "sucrase",
    changed: result.code !== code,
  };
}

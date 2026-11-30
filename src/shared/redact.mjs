const ANSI_CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_ESC2_RE = /\x1b[@-Z\\-_]/g;
// Preserve \t (\x09), \n (\x0a), \r (\x0d)
const UNSAFE_CONTROL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;

const SENSITIVE_ENV_KEY_RE =
  /(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|CREDENTIAL|AUTH)/i;

const SENSITIVE_PROP_KEY_RE =
  /^(?:authorization|password|passwd|secret|token|apiKey|api_key|privateKey|private_key|csrfToken|csrf_token|accessToken|access_token|refreshToken|refresh_token|clientSecret|client_secret|aws_secret_access_key|ANTIGRAVITY_CSRF_TOKEN)$/i;
const SENSITIVE_PROP_SUFFIX_RE =
  /_(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|ACCESS_KEY|CSRF_TOKEN)$/i;

const AUTH_SCHEME_RE = /\b(Bearer|Basic|Token)\s+([A-Za-z0-9._~+/=-]{6,})/gi;
const HEADER_SECRET_RE =
  /(x-(?:antigravity|codeium)-csrf-token|x-agm-internal-secret|authorization|x-api-key)\s*[:=]\s*(?!\[REDACTED)(?:"[^"\n]{4,}"|'[^'\n]{4,}'|[^\s,;'"}\]]{4,})/gi;
const JWT_RE =
  /\beyJ[A-Za-z0-9_-]{4,}\.eyJ[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]{4,})?\b/g;
const PEM_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const GITHUB_TOKEN_RE = /\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{12,}\b/g;
const SK_KEY_RE =
  /\bsk-(?:proj-|ant-|svcacct-|live-|test-)?[A-Za-z0-9_-]{12,}\b/g;
const SK_UNDERSCORE_RE = /\bsk_[A-Za-z0-9_-]{12,}\b/g;
const NPM_TOKEN_RE = /\bnpm_[A-Za-z0-9_-]{12,}\b/g;
const SLACK_TOKEN_RE = /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g;
const GOOGLE_API_KEY_RE = /\bAIza[0-9A-Za-z_-]{20,}\b/g;
const AWS_KEY_RE = /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g;
const AGM_TOKEN_RE = /\bagm_[A-Za-z0-9_-]{8,}\b/g;
const URL_CREDS_RE = /(https?:\/\/)([^:\s/@]+:[^@\s/]+)@/gi;
const QUERY_SECRET_RE =
  /([?&](?:token|access_token|api_key|apikey|secret|password|csrf|code|auth)=)(?!\[REDACTED)[^&\s#'"]+/gi;
const KV_ASSIGN_SECRET_RE =
  /(\b[A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|ACCESS_KEY|CSRF_TOKEN)\b\s*[:=]\s*)(?!\[REDACTED)(?:"[^"\n]{4,}"|'[^'\n]{4,}'|[^\s'"`;,}{)\]]{4,})/gi;

const HIGH_ENTROPY_CANDIDATE_RE =
  /(^|[\s'"`=:,({[])([A-Za-z0-9+/=_-]{32,})(?=$|[\s'"`,;)}\]])/g;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOWER_HEX_OR_KEBAB_RE = /^[a-z0-9_-]+$/;
const FILE_EXT_RE =
  /\.(?:mjs|cjs|js|ts|jsx|tsx|json|md|txt|html|css|svg|png|wasm|yml|yaml|lock|sh)$/i;

/**
 * Strip ANSI CSI/OSC/ESC sequences and unsafe C0/C1 control characters.
 * Preserves tab, LF, and CR.
 * @param {string} str
 * @returns {string}
 */
export function stripAnsiAndControl(str) {
  if (typeof str !== "string") return "";
  return str
    .replace(ANSI_OSC_RE, "")
    .replace(ANSI_CSI_RE, "")
    .replace(ANSI_ESC2_RE, "")
    .replace(UNSAFE_CONTROL_RE, "");
}

function shannonEntropy(str) {
  const counts = new Map();
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    counts.set(ch, (counts.get(ch) || 0) + 1);
  }
  let entropy = 0;
  const len = str.length;
  for (const count of counts.values()) {
    const p = count / len;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

function isLikelyHighEntropySecret(token, prefixContext) {
  if (token.startsWith("[REDACTED")) return false;
  if (UUID_RE.test(token)) return false;
  if (LOWER_HEX_OR_KEBAB_RE.test(token)) return false;
  if (FILE_EXT_RE.test(token)) return false;
  if (prefixContext.endsWith("://") || prefixContext.endsWith("/")) return false;
  if (token.startsWith("/Users/") || token.startsWith("/private/") || token.startsWith("https://")) {
    return false;
  }
  let classes = 0;
  if (/[a-z]/.test(token)) classes += 1;
  if (/[A-Z]/.test(token)) classes += 1;
  if (/[0-9]/.test(token)) classes += 1;
  if (/[+/=]/.test(token)) classes += 1;
  if (classes < 3) return false;
  return shannonEntropy(token) >= 4.2;
}

/**
 * Scrub ANSI/control characters, live host secret env values, and secret token patterns.
 * @param {string} str
 * @param {{ stripAnsi?: boolean, scrubHostEnv?: boolean }} [options]
 * @returns {string}
 */
export function redactString(str, options = {}) {
  if (typeof str !== "string") return "";
  let out = options.stripAnsi === false ? str : stripAnsiAndControl(str);

  if (options.scrubHostEnv !== false) {
    const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
    if (typeof csrf === "string" && csrf.length >= 6 && out.includes(csrf)) {
      out = out.split(csrf).join("[REDACTED:CSRF]");
    }
    for (const [key, val] of Object.entries(process.env)) {
      if (
        typeof val === "string" &&
        val.length >= 10 &&
        SENSITIVE_ENV_KEY_RE.test(key) &&
        out.includes(val)
      ) {
        out = out.split(val).join("[REDACTED:ENV]");
      }
    }
  }

  out = out
    .replace(PEM_KEY_RE, "[REDACTED:PRIVATE_KEY]")
    .replace(JWT_RE, "[REDACTED:JWT]")
    .replace(GITHUB_TOKEN_RE, "[REDACTED:GITHUB_TOKEN]")
    .replace(SK_KEY_RE, "[REDACTED:SK_KEY]")
    .replace(SK_UNDERSCORE_RE, "[REDACTED:SK_KEY]")
    .replace(NPM_TOKEN_RE, "[REDACTED:NPM_TOKEN]")
    .replace(SLACK_TOKEN_RE, "[REDACTED:SLACK_TOKEN]")
    .replace(GOOGLE_API_KEY_RE, "[REDACTED:GOOGLE_API_KEY]")
    .replace(AWS_KEY_RE, "[REDACTED:AWS_KEY]")
    .replace(AGM_TOKEN_RE, "[REDACTED:AGM_TOKEN]")
    .replace(URL_CREDS_RE, "$1[REDACTED]@")
    .replace(QUERY_SECRET_RE, "$1[REDACTED]")
    .replace(AUTH_SCHEME_RE, (full, scheme, cred, offset, whole) => {
      const before = whole.slice(Math.max(0, offset - 20), offset);
      const inAuthHeader = /(?:authorization|auth)\s*[:=]\s*['"]?$/i.test(before);
      const isPlainProseWord = /^[a-z]+$/i.test(cred) && cred.length < 16;
      if (isPlainProseWord && !inAuthHeader) {
        return full;
      }
      return `${scheme} [REDACTED]`;
    })
    .replace(HEADER_SECRET_RE, "$1=[REDACTED]")
    .replace(KV_ASSIGN_SECRET_RE, "$1[REDACTED]");

  out = out.replace(HIGH_ENTROPY_CANDIDATE_RE, (full, lead, token, offset, whole) => {
    const before = whole.slice(Math.max(0, offset - 12), offset + lead.length);
    if (isLikelyHighEntropySecret(token, before)) {
      return `${lead}[REDACTED:HIGH_ENTROPY]`;
    }
    return full;
  });

  return out;
}

/**
 * Recursively redact strings and sensitive object fields safely (handles circular refs and __proto__).
 * @param {unknown} value
 * @param {{ maxDepth?: number, maxNodes?: number, stripAnsi?: boolean, scrubHostEnv?: boolean }} [options]
 * @returns {unknown}
 */
export function redactSecrets(value, options = {}) {
  const maxDepth = typeof options.maxDepth === "number" ? options.maxDepth : 16;
  const maxNodes = typeof options.maxNodes === "number" ? options.maxNodes : 10000;
  const seen = new WeakSet();
  let nodeCount = 0;

  function walk(val, depth) {
    if (typeof val === "string") {
      return redactString(val, options);
    }
    if (
      val === null ||
      val === undefined ||
      typeof val === "number" ||
      typeof val === "boolean"
    ) {
      return val;
    }
    if (typeof val === "bigint") {
      return val.toString();
    }
    if (typeof val === "function" || typeof val === "symbol") {
      return `[${typeof val}]`;
    }

    if (Buffer.isBuffer(val) || val instanceof Uint8Array) {
      return `[Binary Uint8Array(${val.byteLength})]`;
    }
    if (val instanceof Date) {
      return Number.isNaN(val.getTime()) ? "Invalid Date" : val.toISOString();
    }
    if (val instanceof RegExp) {
      return String(val);
    }
    if (val instanceof Error) {
      return {
        name: val.name,
        message: redactString(val.message || "", options),
        ...(val.code !== undefined ? { code: val.code } : {}),
        ...(val.stack ? { stack: redactString(val.stack, options) } : {}),
      };
    }

    if (depth >= maxDepth) {
      return "[MaxDepth]";
    }
    if (nodeCount >= maxNodes) {
      return "[Truncated]";
    }
    if (typeof val === "object") {
      if (seen.has(val)) {
        return "[Circular]";
      }
      seen.add(val);
      nodeCount += 1;
    }

    if (Array.isArray(val)) {
      const out = [];
      for (let i = 0; i < val.length; i += 1) {
        if (nodeCount >= maxNodes) {
          out.push("[Truncated]");
          break;
        }
        out.push(walk(val[i], depth + 1));
      }
      return out;
    }

    if (val instanceof Map) {
      const out = {};
      for (const [k, v] of val.entries()) {
        if (nodeCount >= maxNodes) break;
        const keyStr = redactString(String(k), options);
        const masked =
          (SENSITIVE_PROP_KEY_RE.test(keyStr) || SENSITIVE_PROP_SUFFIX_RE.test(keyStr)) &&
          typeof v === "string" &&
          v.length > 0 &&
          !v.startsWith("[REDACTED")
            ? "[REDACTED]"
            : walk(v, depth + 1);
        Object.defineProperty(out, keyStr, {
          value: masked,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return out;
    }

    if (val instanceof Set) {
      const out = [];
      for (const item of val.values()) {
        if (nodeCount >= maxNodes) {
          out.push("[Truncated]");
          break;
        }
        out.push(walk(item, depth + 1));
      }
      return out;
    }

    const out = {};
    for (const key of Object.keys(val)) {
      if (nodeCount >= maxNodes) {
        Object.defineProperty(out, "_truncated", {
          value: true,
          enumerable: true,
          writable: true,
          configurable: true,
        });
        break;
      }
      const rawProp = val[key];
      let nextVal;
      if (
        (SENSITIVE_PROP_KEY_RE.test(key) || SENSITIVE_PROP_SUFFIX_RE.test(key)) &&
        typeof rawProp === "string" &&
        rawProp.length > 0 &&
        !rawProp.startsWith("[REDACTED")
      ) {
        nextVal = "[REDACTED]";
      } else {
        nextVal = walk(rawProp, depth + 1);
      }
      Object.defineProperty(out, key, {
        value: nextVal,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  }

  return walk(value, 0);
}

/**
 * @typedef {"readonly" | "readwrite"} SandboxMode
 */

/**
 * @typedef {Object} SandboxBudgets
 * @property {number} memoryBytes
 * @property {number} timeoutMs
 * @property {number} maxToolCalls
 */

/**
 * @typedef {Object} AvailableToolRef
 * @property {"workspace" | "mcp" | "kv"} ns
 * @property {string} [server]
 * @property {string} tool
 */

/**
 * @typedef {Object} WorkerRunRequest
 * @property {"run"} [type]
 * @property {string} id
 * @property {string} code
 * @property {SandboxBudgets} budgets
 * @property {AvailableToolRef[]} availableTools
 */

/**
 * @typedef {Object} WorkerToolCall
 * @property {"call"} [type]
 * @property {string} callId
 * @property {"workspace" | "mcp" | "kv"} ns
 * @property {string} [server]
 * @property {string} tool
 * @property {unknown} args
 */

/**
 * @typedef {Object} WorkerToolResult
 * @property {"call_result"} [type]
 * @property {string} callId
 * @property {boolean} ok
 * @property {unknown} [result]
 * @property {{ code: string, message: string }} [error]
 * @property {number} durationMs
 */

/**
 * @typedef {Object} ToolCallRecord
 * @property {"workspace" | "mcp" | "kv"} ns
 * @property {string} [server]
 * @property {string} tool
 * @property {boolean} ok
 * @property {number} durationMs
 * @property {"allow" | "deny"} decision
 * @property {string} [reason]
 */

/**
 * @typedef {Object} WorkerDoneResponse
 * @property {"done"} [type]
 * @property {string} id
 * @property {boolean} ok
 * @property {string} stdout
 * @property {unknown} [returnValue]
 * @property {{ name: string, message: string, stack?: string }} [error]
 * @property {ToolCallRecord[]} toolCalls
 * @property {{ durationMs: number, memoryUsedBytes: number }} stats
 */

/**
 * @typedef {Object} PolicyAuthorizeInput
 * @property {SandboxMode} [mode]
 * @property {"workspace" | "mcp" | "kv"} namespace
 * @property {string} [server]
 * @property {string} tool
 * @property {Record<string, unknown>} [args]
 * @property {string} [workspaceRoot]
 * @property {number} [callCount]
 * @property {number} [maxToolCalls]
 * @property {{ readOnlyHint?: boolean, destructiveHint?: boolean }} [toolMeta]
 */

/**
 * @typedef {Object} PolicyDecision
 * @property {boolean} allowed
 * @property {"allow" | "deny"} decision
 * @property {string} [reason]
 * @property {string} [resolvedPath]
 * @property {string} [realRoot]
 */

/**
 * @typedef {Object} WorkspaceReadArgs
 * @property {string} path
 * @property {number} [startLine]
 * @property {number} [endLine]
 * @property {number} [maxBytes]
 */

/**
 * @typedef {Object} WorkspaceReadResult
 * @property {string} path
 * @property {string} content
 * @property {number} totalLines
 * @property {boolean} truncated
 */

/**
 * @typedef {Object} WorkspaceGlobArgs
 * @property {string} pattern
 * @property {string} [cwd]
 * @property {number} [maxResults]
 */

/**
 * @typedef {Object} WorkspaceGlobResult
 * @property {string[]} matches
 * @property {boolean} truncated
 */

/**
 * @typedef {Object} WorkspaceGrepArgs
 * @property {string} pattern
 * @property {string} [path]
 * @property {string} [glob]
 * @property {number} [maxResults]
 * @property {boolean} [ignoreCase]
 */

/**
 * @typedef {Object} WorkspaceGrepResult
 * @property {Array<{ path: string, line: number, text: string }>} matches
 * @property {boolean} truncated
 */

/**
 * @typedef {Object} WorkspaceEditArgs
 * @property {string} path
 * @property {string} [target]
 * @property {string} [replacement]
 * @property {string} [content]
 * @property {boolean} [create]
 */

/**
 * @typedef {Object} WorkspaceEditResult
 * @property {string} path
 * @property {boolean} changed
 * @property {number} bytesWritten
 */

/**
 * @typedef {Object} WorkspaceExecArgs
 * @property {string} command
 * @property {string[]} [args]
 * @property {string} [cwd]
 * @property {number} [timeoutMs]
 */

/**
 * @typedef {Object} WorkspaceExecResult
 * @property {number} exitCode
 * @property {string} stdout
 * @property {string} stderr
 * @property {boolean} timedOut
 */

/**
 * @typedef {Object} SpillSummary
 * @property {string} kind
 * @property {number} totalBytes
 * @property {number} totalLines
 * @property {number} [length]
 * @property {string[]} [keys]
 */

/**
 * @typedef {Object} SpillRecord
 * @property {string} handleId
 * @property {string} text
 * @property {unknown} rawValue
 * @property {number} totalBytes
 * @property {SpillSummary} shapeSummary
 * @property {string} preview
 * @property {number} createdAt
 * @property {number} expiresAt
 * @property {Record<string, unknown>} meta
 */

/**
 * @typedef {Object} SpillInspectArgs
 * @property {string} handleId
 * @property {number} [offset]
 * @property {number} [limit]
 * @property {string} [jqPath]
 */

/**
 * @typedef {Object} SpillInspectResult
 * @property {string} handleId
 * @property {number} offset
 * @property {number} limit
 * @property {number} totalLength
 * @property {string} slice
 * @property {boolean} truncated
 * @property {SpillSummary} shapeSummary
 * @property {number} expiresAt
 */

/**
 * @typedef {Object} KvEntry
 * @property {string} serialized
 * @property {number} bytes
 * @property {number} expiresAt
 */

export {};

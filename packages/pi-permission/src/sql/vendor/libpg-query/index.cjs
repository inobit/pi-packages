"use strict";
/**
 * DO NOT MODIFY MANUALLY — this is generated from the templates dir
 *
 * To make changes, edit the files in the templates/ directory and run:
 * npm run copy:templates
 */
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __exportStar = (this && this.__exportStar) || function(m, exports) {
    for (var p in m) if (p !== "default" && !Object.prototype.hasOwnProperty.call(exports, p)) __createBinding(exports, m, p);
};
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.scan = exports.normalize = exports.fingerprint = exports.parsePlPgSQL = exports.parse = exports.SqlError = void 0;
exports.hasSqlDetails = hasSqlDetails;
exports.formatSqlError = formatSqlError;
exports.loadModule = loadModule;
exports.parseSync = parseSync;
exports.parsePlPgSQLSync = parsePlPgSQLSync;
exports.fingerprintSync = fingerprintSync;
exports.normalizeSync = normalizeSync;
exports.scanSync = scanSync;
class SqlError extends Error {
    sqlDetails;
    constructor(message, details) {
        super(message);
        this.name = 'SqlError';
        this.sqlDetails = details;
    }
}
exports.SqlError = SqlError;
function hasSqlDetails(error) {
    return error instanceof SqlError && error.sqlDetails !== undefined;
}
function formatSqlError(error, query, options = {}) {
    const { showPosition = true, showQuery = true, color = false, maxQueryLength } = options;
    const lines = [];
    // ANSI color codes
    const red = color ? '\x1b[31m' : '';
    const yellow = color ? '\x1b[33m' : '';
    const reset = color ? '\x1b[0m' : '';
    // Add error message
    lines.push(`${red}Error: ${error.message}${reset}`);
    // Add SQL details if available
    if (error.sqlDetails) {
        const { cursorPosition, fileName, functionName, lineNumber } = error.sqlDetails;
        if (cursorPosition !== undefined && cursorPosition >= 0) {
            lines.push(`Position: ${cursorPosition}`);
        }
        if (fileName || functionName || lineNumber) {
            const details = [];
            if (fileName)
                details.push(`file: ${fileName}`);
            if (functionName)
                details.push(`function: ${functionName}`);
            if (lineNumber)
                details.push(`line: ${lineNumber}`);
            lines.push(`Source: ${details.join(', ')}`);
        }
        // Show query with position marker
        if (showQuery && showPosition && cursorPosition !== undefined && cursorPosition >= 0) {
            let displayQuery = query;
            let adjustedPosition = cursorPosition;
            // Truncate if needed
            if (maxQueryLength && query.length > maxQueryLength) {
                const start = Math.max(0, cursorPosition - Math.floor(maxQueryLength / 2));
                const end = Math.min(query.length, start + maxQueryLength);
                displayQuery = (start > 0 ? '...' : '') +
                    query.substring(start, end) +
                    (end < query.length ? '...' : '');
                // Adjust cursor position for truncation
                adjustedPosition = cursorPosition - start + (start > 0 ? 3 : 0);
            }
            lines.push(displayQuery);
            lines.push(' '.repeat(adjustedPosition) + `${yellow}^${reset}`);
        }
    }
    else if (showQuery) {
        // No SQL details, just show the query if requested
        let displayQuery = query;
        if (maxQueryLength && query.length > maxQueryLength) {
            displayQuery = query.substring(0, maxQueryLength) + '...';
        }
        lines.push(`Query: ${displayQuery}`);
    }
    return lines.join('\n');
}
// @ts-ignore
const libpg_query_js_1 = __importDefault(require("./libpg-query.js"));
let wasmModule;
// After a WASM call throws, the instance is stale: async calls wait for its
// replacement, while sync calls, which cannot wait, keep using it until the
// replacement is ready. One replacement loads at a time; the next call retries
// a failed load.
let stale = false;
let loading;
// Counts WASM calls that threw, so cleanup skips an instance that threw mid-call.
let failures = 0;
// Sync calls stop using a stale instance after this many failures on it: past
// about 45, a stack overflow can make the next one spin forever.
const MAX_STALE_FAILURES = 10;
let staleFailures = 0;
// Set by loadModule({ wasm }); instances are then created from it instead of the file.
let provided;
function createModule() {
    const module = provided;
    if (!module)
        return (0, libpg_query_js_1.default)();
    return new Promise((resolve, reject) => {
        (0, libpg_query_js_1.default)({
            instantiateWasm(imports, receive) {
                WebAssembly.instantiate(module, imports).then(receive, reject);
                return {};
            },
        }).then(resolve, reject);
    });
}
function instantiate() {
    if (loading)
        return loading;
    const promise = createModule().then((module) => {
        wasmModule = module;
        stale = false;
        staleFailures = 0;
        loading = undefined;
    }, (error) => {
        loading = undefined;
        throw error;
    });
    loading = promise;
    // Rejects only for the callers awaiting it.
    promise.catch(() => { });
    return promise;
}
instantiate();
// An exception out of a WASM call (V8 stack overflow on deeply nested SQL, a
// trap, or exit() once the heap limit is hit) skips libpg_query's cleanup and
// leaves the instance corrupt, so replace it with a fresh one.
function callWasm(fn) {
    const proc = globalThis.process;
    const exitCode = proc?.exitCode;
    try {
        return fn();
    }
    catch (error) {
        failures++;
        stale = true;
        if (++staleFailures >= MAX_STALE_FAILURES)
            wasmModule = undefined;
        instantiate();
        if (proc)
            proc.exitCode = exitCode;
        if (error instanceof Error)
            throw error;
        const reason = typeof error === 'object' && error !== null
            ? (error.message ?? error.constructor?.name)
            : error;
        throw new Error(`libpg_query terminated (${reason}), most likely out of WASM memory; parse large inputs in smaller pieces`, { cause: error });
    }
}
function ensureLoaded() {
    if (!wasmModule)
        throw new Error("WASM module not initialized. Call `loadModule()` first.");
}
// A rest parameter keeps loadModule.length at 0, so `before(loadModule)` is not
// mistaken for a callback-style hook by test runners.
async function loadModule(...args) {
    const wasm = args[0]?.wasm;
    if (wasm !== undefined) {
        provided = wasm instanceof WebAssembly.Module
            ? wasm
            : await WebAssembly.compile(wasm);
        // An instance loaded from the file, or still loading, is replaced by one from `wasm`.
        await loading?.catch(() => { });
        stale = true;
    }
    while (!wasmModule || stale)
        await instantiate();
}
function awaitInit(fn) {
    return (async (...args) => {
        // Re-checked after every await: another call may have failed in between.
        while (!wasmModule || stale)
            await instantiate();
        return fn(...args);
    });
}
const SURROGATE = /[\uD800-\uDBFF][\uDC00-\uDFFF]|[\uD800-\uDFFF]/g;
function stringToPtr(str) {
    ensureLoaded();
    if (typeof str !== 'string') {
        throw new TypeError(`Expected a string, got ${typeof str}`);
    }
    // libpg_query takes a NUL-terminated C string: an embedded NUL would end the
    // parse early and silently drop everything after it.
    if (str.includes('\0')) {
        throw new Error('Query must not contain a NUL (U+0000) character');
    }
    // lengthBytesUTF8 and stringToUTF8 disagree on unpaired surrogates, which cut
    // the query short. Write each as U+FFFD, the same bytes a Postgres driver sends.
    const wellFormed = str.replace(SURROGATE, (s) => (s.length === 2 ? s : '\uFFFD'));
    const size = wasmModule.lengthBytesUTF8(wellFormed) + 1;
    const ptr = wasmModule._malloc(size);
    if (!ptr) {
        throw new Error('Failed to allocate memory for query');
    }
    wasmModule.stringToUTF8(wellFormed, ptr, size);
    return ptr;
}
function ptrToString(ptr) {
    ensureLoaded();
    if (typeof ptr !== 'number') {
        throw new TypeError(`Expected a number, got ${typeof ptr}`);
    }
    return wasmModule.UTF8ToString(ptr);
}
exports.parse = awaitInit(async (query) => {
    // Input validation
    if (query === null || query === undefined) {
        throw new Error('Query cannot be null or undefined');
    }
    if (query === '') {
        throw new Error('Query cannot be empty');
    }
    const queryPtr = stringToPtr(query);
    const failuresBefore = failures;
    let resultPtr = 0;
    try {
        resultPtr = callWasm(() => wasmModule._wasm_parse_query_raw(queryPtr));
        if (!resultPtr) {
            throw new Error('Failed to parse query: memory allocation failed');
        }
        // Read the PgQueryParseResult struct
        const parseTreePtr = wasmModule.getValue(resultPtr, 'i32');
        const stderrBufferPtr = wasmModule.getValue(resultPtr + 4, 'i32');
        const errorPtr = wasmModule.getValue(resultPtr + 8, 'i32');
        if (errorPtr) {
            // Read PgQueryError struct
            const messagePtr = wasmModule.getValue(errorPtr, 'i32');
            const funcnamePtr = wasmModule.getValue(errorPtr + 4, 'i32');
            const filenamePtr = wasmModule.getValue(errorPtr + 8, 'i32');
            const lineno = wasmModule.getValue(errorPtr + 12, 'i32');
            const cursorpos = wasmModule.getValue(errorPtr + 16, 'i32');
            const message = messagePtr ? wasmModule.UTF8ToString(messagePtr) : 'Unknown error';
            const funcname = funcnamePtr ? wasmModule.UTF8ToString(funcnamePtr) : undefined;
            const filename = filenamePtr ? wasmModule.UTF8ToString(filenamePtr) : undefined;
            throw new SqlError(message, {
                message,
                cursorPosition: cursorpos > 0 ? cursorpos - 1 : 0, // Convert to 0-based
                fileName: filename,
                functionName: funcname,
                lineNumber: lineno > 0 ? lineno : undefined
            });
        }
        if (!parseTreePtr) {
            throw new Error('libpg_query returned no parse tree: out of WASM memory (heap limit is WASM_MAXIMUM_MEMORY, 1 GiB); parse large inputs in smaller pieces');
        }
        const parseTreeStr = wasmModule.UTF8ToString(parseTreePtr);
        return JSON.parse(parseTreeStr);
    }
    finally {
        if (failures === failuresBefore) {
            wasmModule._free(queryPtr);
            if (resultPtr) {
                wasmModule._wasm_free_parse_result(resultPtr);
            }
        }
    }
});
exports.parsePlPgSQL = awaitInit(async (query) => {
    const queryPtr = stringToPtr(query);
    const failuresBefore = failures;
    let resultPtr = 0;
    try {
        resultPtr = callWasm(() => wasmModule._wasm_parse_plpgsql(queryPtr));
        const resultStr = ptrToString(resultPtr);
        // Success is always a JSON object; anything else is an error message
        if (!resultStr.startsWith('{')) {
            throw new Error(resultStr);
        }
        return JSON.parse(resultStr);
    }
    finally {
        if (failures === failuresBefore) {
            wasmModule._free(queryPtr);
            if (resultPtr) {
                wasmModule._wasm_free_string(resultPtr);
            }
        }
    }
});
exports.fingerprint = awaitInit(async (query) => {
    const queryPtr = stringToPtr(query);
    const failuresBefore = failures;
    let resultPtr = 0;
    try {
        resultPtr = callWasm(() => wasmModule._wasm_fingerprint(queryPtr));
        const resultStr = ptrToString(resultPtr);
        if (resultStr.startsWith('syntax error') || resultStr.startsWith('deparse error') || resultStr.startsWith('ERROR')) {
            throw new Error(resultStr);
        }
        return resultStr;
    }
    finally {
        if (failures === failuresBefore) {
            wasmModule._free(queryPtr);
            if (resultPtr) {
                wasmModule._wasm_free_string(resultPtr);
            }
        }
    }
});
exports.normalize = awaitInit(async (query) => {
    const queryPtr = stringToPtr(query);
    const failuresBefore = failures;
    let resultPtr = 0;
    try {
        resultPtr = callWasm(() => wasmModule._wasm_normalize_query(queryPtr));
        const resultStr = ptrToString(resultPtr);
        if (resultStr.startsWith('syntax error') || resultStr.startsWith('deparse error') || resultStr.startsWith('ERROR')) {
            throw new Error(resultStr);
        }
        return resultStr;
    }
    finally {
        if (failures === failuresBefore) {
            wasmModule._free(queryPtr);
            if (resultPtr) {
                wasmModule._wasm_free_string(resultPtr);
            }
        }
    }
});
// Sync versions
function parseSync(query) {
    if (!wasmModule) {
        throw new Error('WASM module not initialized. Call loadModule() first.');
    }
    // Input validation
    if (query === null || query === undefined) {
        throw new Error('Query cannot be null or undefined');
    }
    if (query === '') {
        throw new Error('Query cannot be empty');
    }
    const queryPtr = stringToPtr(query);
    const failuresBefore = failures;
    let resultPtr = 0;
    try {
        resultPtr = callWasm(() => wasmModule._wasm_parse_query_raw(queryPtr));
        if (!resultPtr) {
            throw new Error('Failed to parse query: memory allocation failed');
        }
        // Read the PgQueryParseResult struct
        const parseTreePtr = wasmModule.getValue(resultPtr, 'i32');
        const stderrBufferPtr = wasmModule.getValue(resultPtr + 4, 'i32');
        const errorPtr = wasmModule.getValue(resultPtr + 8, 'i32');
        if (errorPtr) {
            // Read PgQueryError struct
            const messagePtr = wasmModule.getValue(errorPtr, 'i32');
            const funcnamePtr = wasmModule.getValue(errorPtr + 4, 'i32');
            const filenamePtr = wasmModule.getValue(errorPtr + 8, 'i32');
            const lineno = wasmModule.getValue(errorPtr + 12, 'i32');
            const cursorpos = wasmModule.getValue(errorPtr + 16, 'i32');
            const message = messagePtr ? wasmModule.UTF8ToString(messagePtr) : 'Unknown error';
            const funcname = funcnamePtr ? wasmModule.UTF8ToString(funcnamePtr) : undefined;
            const filename = filenamePtr ? wasmModule.UTF8ToString(filenamePtr) : undefined;
            throw new SqlError(message, {
                message,
                cursorPosition: cursorpos > 0 ? cursorpos - 1 : 0, // Convert to 0-based
                fileName: filename,
                functionName: funcname,
                lineNumber: lineno > 0 ? lineno : undefined
            });
        }
        if (!parseTreePtr) {
            throw new Error('libpg_query returned no parse tree: out of WASM memory (heap limit is WASM_MAXIMUM_MEMORY, 1 GiB); parse large inputs in smaller pieces');
        }
        const parseTreeStr = wasmModule.UTF8ToString(parseTreePtr);
        return JSON.parse(parseTreeStr);
    }
    finally {
        if (failures === failuresBefore) {
            wasmModule._free(queryPtr);
            if (resultPtr) {
                wasmModule._wasm_free_parse_result(resultPtr);
            }
        }
    }
}
function parsePlPgSQLSync(query) {
    if (!wasmModule) {
        throw new Error('WASM module not initialized. Call loadModule() first.');
    }
    const queryPtr = stringToPtr(query);
    const failuresBefore = failures;
    let resultPtr = 0;
    try {
        resultPtr = callWasm(() => wasmModule._wasm_parse_plpgsql(queryPtr));
        const resultStr = ptrToString(resultPtr);
        // Success is always a JSON object; anything else is an error message
        if (!resultStr.startsWith('{')) {
            throw new Error(resultStr);
        }
        return JSON.parse(resultStr);
    }
    finally {
        if (failures === failuresBefore) {
            wasmModule._free(queryPtr);
            if (resultPtr) {
                wasmModule._wasm_free_string(resultPtr);
            }
        }
    }
}
function fingerprintSync(query) {
    if (!wasmModule) {
        throw new Error('WASM module not initialized. Call loadModule() first.');
    }
    const queryPtr = stringToPtr(query);
    const failuresBefore = failures;
    let resultPtr = 0;
    try {
        resultPtr = callWasm(() => wasmModule._wasm_fingerprint(queryPtr));
        const resultStr = ptrToString(resultPtr);
        if (resultStr.startsWith('syntax error') || resultStr.startsWith('deparse error') || resultStr.startsWith('ERROR')) {
            throw new Error(resultStr);
        }
        return resultStr;
    }
    finally {
        if (failures === failuresBefore) {
            wasmModule._free(queryPtr);
            if (resultPtr) {
                wasmModule._wasm_free_string(resultPtr);
            }
        }
    }
}
function normalizeSync(query) {
    if (!wasmModule) {
        throw new Error('WASM module not initialized. Call loadModule() first.');
    }
    const queryPtr = stringToPtr(query);
    const failuresBefore = failures;
    let resultPtr = 0;
    try {
        resultPtr = callWasm(() => wasmModule._wasm_normalize_query(queryPtr));
        const resultStr = ptrToString(resultPtr);
        if (resultStr.startsWith('syntax error') || resultStr.startsWith('deparse error') || resultStr.startsWith('ERROR')) {
            throw new Error(resultStr);
        }
        return resultStr;
    }
    finally {
        if (failures === failuresBefore) {
            wasmModule._free(queryPtr);
            if (resultPtr) {
                wasmModule._wasm_free_string(resultPtr);
            }
        }
    }
}
exports.scan = awaitInit(async (query) => {
    const queryPtr = stringToPtr(query);
    const failuresBefore = failures;
    let resultPtr = 0;
    try {
        resultPtr = callWasm(() => wasmModule._wasm_scan(queryPtr));
        const resultStr = ptrToString(resultPtr);
        if (resultStr.startsWith('syntax error') || resultStr.startsWith('deparse error') || resultStr.startsWith('ERROR')) {
            throw new Error(resultStr);
        }
        return JSON.parse(resultStr);
    }
    finally {
        if (failures === failuresBefore) {
            wasmModule._free(queryPtr);
            if (resultPtr) {
                wasmModule._wasm_free_string(resultPtr);
            }
        }
    }
});
function scanSync(query) {
    if (!wasmModule) {
        throw new Error('WASM module not initialized. Call loadModule() first.');
    }
    const queryPtr = stringToPtr(query);
    const failuresBefore = failures;
    let resultPtr = 0;
    try {
        resultPtr = callWasm(() => wasmModule._wasm_scan(queryPtr));
        const resultStr = ptrToString(resultPtr);
        if (resultStr.startsWith('syntax error') || resultStr.startsWith('deparse error') || resultStr.startsWith('ERROR')) {
            throw new Error(resultStr);
        }
        return JSON.parse(resultStr);
    }
    finally {
        if (failures === failuresBefore) {
            wasmModule._free(queryPtr);
            if (resultPtr) {
                wasmModule._wasm_free_string(resultPtr);
            }
        }
    }
}

export class SqlError extends Error {
  sqlDetails?: {
    message: string;
    cursorPosition?: number;
    fileName?: string;
    functionName?: string;
    lineNumber?: number;
    context?: string;
  };
  constructor(message: string, details?: SqlError["sqlDetails"]);
}

export interface ParseResult {
  version?: number;
  stmts?: Array<{ stmt?: Record<string, any>; stmt_location?: number; stmt_len?: number }>;
}

export function loadModule(options?: { wasm?: ArrayBuffer | ArrayBufferView | WebAssembly.Module }): Promise<void>;
export function parseSync(query: string): ParseResult;

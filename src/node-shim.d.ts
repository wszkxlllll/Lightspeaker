declare const process: {
  versions: { node: string };
  env: Record<string, string | undefined>;
  cwd(): string;
  argv: string[];
  exitCode?: number;
};

declare function structuredClone<T>(value: T): T;

declare module "node:crypto" {
  export function randomUUID(): string;
  export function createHash(algorithm: string): {
    update(value: string, encoding?: string): { digest(encoding: "hex"): string };
  };
}

declare module "node:fs" {
  export function mkdirSync(path: string, options?: { recursive?: boolean }): void;
  export function mkdtempSync(path: string): string;
  export function rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void;
}

declare module "node:os" {
  export function tmpdir(): string;
}

declare module "node:path" {
  export function dirname(path: string): string;
  export function resolve(...paths: string[]): string;
  export function join(...paths: string[]): string;
}

declare module "node:sqlite" {
  export class DatabaseSync {
    constructor(path: string);
    exec(sql: string): void;
    close(): void;
    prepare(sql: string): {
      get(...parameters: unknown[]): Record<string, unknown> | undefined;
      all(...parameters: unknown[]): Record<string, unknown>[];
      run(...parameters: unknown[]): { changes?: number; lastInsertRowid?: number | bigint };
    };
  }
}

declare module "node:test" {
  export function test(name: string, callback: () => void | Promise<void>): void;
}

declare module "node:assert/strict" {
  const assert: {
    equal(actual: unknown, expected: unknown, message?: string): void;
    deepEqual(actual: unknown, expected: unknown, message?: string): void;
    notEqual(actual: unknown, expected: unknown, message?: string): void;
    ok(value: unknown, message?: string): void;
    rejects(block: () => unknown, error?: unknown): Promise<void>;
    throws(block: () => unknown, error?: unknown): void;
  };
  export default assert;
}

import { realpath } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import type { CuaSdkModule, CuaSdkToolResult } from "./types.js";

/** Load the SDK only after Host has selected a CUA backend. */
export async function loadCuaSdkModule(entryPath: string): Promise<CuaSdkModule> {
  if (typeof entryPath !== "string" || entryPath.trim() === "") throw new Error("CUA_SDK_ENTRY_REQUIRED");
  const canonicalPath = await realpath(entryPath);
  const loaded = await import(pathToFileURL(canonicalPath).href) as unknown;
  if (!isSdkModule(loaded)) throw new Error("CUA_SDK_MODULE_INVALID");
  return loaded;
}

export function createSdkInput(
  factory: { readonly new?: (value: Record<string, unknown>) => unknown; readonly create?: (value: Record<string, unknown>) => unknown } | undefined,
  value: Record<string, unknown>,
): unknown {
  if (factory === undefined) return value;
  if (typeof factory.new === "function") return factory.new(value);
  if (typeof factory.create === "function") return factory.create(value);
  return value;
}

export function parseStructuredJson(result: CuaSdkToolResult): Record<string, unknown> | undefined {
  if (typeof result.structuredJson !== "string" || result.structuredJson.length === 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(result.structuredJson);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function resultErrorMessage(result: CuaSdkToolResult): string {
  return result.errorCode ?? result.text ?? "CUA driver refused the operation";
}

export function isSdkModule(value: unknown): value is CuaSdkModule {
  if (!isRecord(value) || (typeof value.CuaDriver !== "function" && !isRecord(value.CuaDriver)) || typeof (value.CuaDriver as { readonly connect?: unknown }).connect !== "function") return false;
  return true;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

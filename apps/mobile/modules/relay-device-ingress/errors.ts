import { AppError } from "@relay/observability";

export const DEVICE_STORAGE_FULL_CODE = "DEVICE_STORAGE_FULL";

function nativeErrorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

/** True for the typed failure the module wrapper throws and for the native code it translates. */
export function isStorageFullError(error: unknown): boolean {
  if (error instanceof AppError) return error.code === DEVICE_STORAGE_FULL_CODE;
  return nativeErrorCode(error) === "ERR_STORAGE_FULL";
}

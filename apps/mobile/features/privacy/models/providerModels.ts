/**
 * The providers the model sheet can set up, and the model names each really offers.
 *
 * Model names are never bundled: OpenRouter and local servers answer `/models`, and the list is
 * mapped into one searchable shape. Jev's hosted endpoint has one published model, so its entry
 * names that one. Every request is a plain GET to the address the reader chose, refuses redirects,
 * and is bounded in time.
 */

import { parseSemanticBaseUrl } from "@relay/domain";
import { semanticModelSchema } from "@relay/contracts";

import type { DeviceSemanticConfig, SemanticProtocol } from "@relay/contracts";

import { modelHttpFailure } from "@/lib/model-http-failure";

export type DeviceModelProviderId = "openrouter" | "jev" | "ollama" | "lmstudio" | "other";

export type DeviceModelProviderField = "key" | "address";

export type DeviceModelProvider = {
  field: DeviceModelProviderField | "other";
  glyph: string;
  id: DeviceModelProviderId;
  name: string;
  tone: "butter" | "mint" | "sky" | "lilac" | "neutral";
};

export const DEVICE_MODEL_PROVIDERS: readonly DeviceModelProvider[] = [
  {
    field: "key",
    glyph: "OR",
    id: "openrouter",
    name: "OpenRouter",
    tone: "butter",
  },
  { field: "key", glyph: "J", id: "jev", name: "Jev", tone: "lilac" },
  { field: "address", glyph: "O", id: "ollama", name: "Ollama", tone: "mint" },
  { field: "address", glyph: "LM", id: "lmstudio", name: "LM Studio", tone: "sky" },
  { field: "other", glyph: "…", id: "other", name: "Other", tone: "neutral" },
];

export type DeviceModelOption = {
  id: string;
  kind: "chat" | "decision";
  name: string;
};

export type DeviceModelKind = DeviceModelOption["kind"];

export type ProviderModelsErrorReason = "bad-key" | "invalid-list" | "rejected" | "unreachable";

export class ProviderModelsError extends Error {
  readonly reason: ProviderModelsErrorReason;

  constructor(reason: ProviderModelsErrorReason, cause?: unknown) {
    super(`Provider models request failed: ${reason}`, cause === undefined ? undefined : { cause });
    this.name = "ProviderModelsError";
    this.reason = reason;
  }
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const PROVIDER_TIMEOUT_MS = 10_000;

export const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
export const JEV_BASE_URL = "https://thejevai.com/v1";

export function providerById(id: DeviceModelProviderId): DeviceModelProvider {
  const found = DEVICE_MODEL_PROVIDERS.find((provider) => provider.id === id);
  if (found === undefined) throw new RangeError(`Unknown provider: ${id}`);
  return found;
}

export function modelKindLabel(kind: DeviceModelKind): string {
  return kind === "decision" ? "Decision engine" : "Chat model";
}

/**
 * Turns a local-server address into the base URL requests append `/models` and `/chat/completions`
 * to. Ollama and LM Studio are commonly typed without `/v1`; adding it keeps the saved address
 * compatible with the evaluator, which appends routes directly.
 */
export function normalizeLocalBaseUrl(address: string): string | undefined {
  const trimmed = address.trim();
  if (trimmed.length === 0) return undefined;
  const parsed = parseSemanticBaseUrl(trimmed, { allowLocalNetwork: true });
  if (parsed === undefined) return undefined;
  const url = new URL(parsed.baseUrl);
  if (url.pathname === "" || url.pathname === "/") {
    return `${url.origin}/v1`;
  }
  return parsed.baseUrl;
}

async function fetchJson(
  fetcher: FetchLike,
  url: string,
  apiKey: string | undefined,
): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROVIDER_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetcher(url, {
      headers: {
        accept: "application/json",
        ...(apiKey === undefined || apiKey.length === 0
          ? {}
          : { authorization: `Bearer ${apiKey}` }),
      },
      method: "GET",
      redirect: "error",
      signal: controller.signal,
    });
  } catch (error: unknown) {
    clearTimeout(timer);
    throw new ProviderModelsError("unreachable", error);
  }
  try {
    if (!response.ok) {
      const failure = modelHttpFailure(response.status);
      throw new ProviderModelsError(
        failure === "bad-key" || failure === "forbidden" ? "bad-key" : "rejected",
      );
    }
    return await response.json();
  } catch (error: unknown) {
    if (error instanceof ProviderModelsError) throw error;
    throw new ProviderModelsError("invalid-list", error);
  } finally {
    clearTimeout(timer);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function optionFromOpenRouter(entry: unknown): DeviceModelOption | undefined {
  if (!isRecord(entry)) return undefined;
  const id = entry.id;
  if (typeof id !== "string" || !semanticModelSchema.safeParse(id).success) {
    // Leading-tilde aliases cannot be stored by the device config schema; the versioned entries
    // beside them are listed instead.
    return undefined;
  }
  const name = typeof entry.name === "string" && entry.name.length > 0 ? entry.name : id;
  const architecture = isRecord(entry.architecture) ? entry.architecture : undefined;
  const outputs = architecture?.output_modalities;
  const decision = Array.isArray(outputs) && outputs.some((modality) => modality === "decisions");
  return { id, kind: decision ? "decision" : "chat", name };
}

/** OpenRouter's full public list, decision engines first and the rest by name. */
export async function loadOpenRouterModels(
  fetcher: FetchLike = fetch,
): Promise<DeviceModelOption[]> {
  const payload = await fetchJson(
    fetcher,
    `${OPENROUTER_BASE_URL}/models?output_modalities=all`,
    undefined,
  );
  if (!isRecord(payload) || !Array.isArray(payload.data)) {
    throw new ProviderModelsError("invalid-list");
  }
  const options: DeviceModelOption[] = [];
  for (const entry of payload.data) {
    const option = optionFromOpenRouter(entry);
    if (option !== undefined) options.push(option);
  }
  if (options.length === 0) throw new ProviderModelsError("invalid-list");
  return options.sort((left, right) => {
    if (left.kind !== right.kind) return left.kind === "decision" ? -1 : 1;
    return left.name.localeCompare(right.name);
  });
}

function optionFromLocal(entry: unknown): DeviceModelOption | undefined {
  if (typeof entry === "string" && entry.length > 0) {
    return { id: entry, kind: "chat", name: entry };
  }
  if (!isRecord(entry)) return undefined;
  const id = entry.id ?? entry.name ?? entry.model;
  if (typeof id !== "string" || !semanticModelSchema.safeParse(id).success) return undefined;
  const name = typeof entry.name === "string" && entry.name.length > 0 ? entry.name : id;
  return { id, kind: "chat", name };
}

/** Ollama or LM Studio's OpenAI-compatible model list at the address the reader typed. */
export async function loadLocalModels(
  address: string,
  fetcher: FetchLike = fetch,
): Promise<DeviceModelOption[]> {
  const baseUrl = normalizeLocalBaseUrl(address);
  if (baseUrl === undefined) throw new ProviderModelsError("rejected");
  const payload = await fetchJson(fetcher, `${baseUrl}/models`, undefined);
  if (!isRecord(payload)) throw new ProviderModelsError("invalid-list");
  const list = Array.isArray(payload.data)
    ? payload.data
    : Array.isArray(payload.models)
      ? payload.models
      : undefined;
  if (list === undefined) throw new ProviderModelsError("invalid-list");
  const options: DeviceModelOption[] = [];
  for (const entry of list) {
    const option = optionFromLocal(entry);
    if (option !== undefined) options.push(option);
  }
  if (options.length === 0) throw new ProviderModelsError("invalid-list");
  return options.sort((left, right) => left.name.localeCompare(right.name));
}

export function jevModels(): DeviceModelOption[] {
  return [{ id: "jev-latest", kind: "decision", name: "Jev" }];
}

/** Loads the model options for one provider from its real list. */
export async function loadProviderModels(
  provider: DeviceModelProviderId,
  address: string,
  fetcher: FetchLike = fetch,
): Promise<DeviceModelOption[]> {
  if (provider === "openrouter") return loadOpenRouterModels(fetcher);
  if (provider === "jev") return jevModels();
  if (provider === "ollama" || provider === "lmstudio") {
    return loadLocalModels(address, fetcher);
  }
  return [];
}

export type ProviderFormValues = {
  address: string;
  apiKey: string;
  format: "jev" | "ollama" | "openai";
  modelId: string;
  modelText: string;
  type: DeviceModelKind;
};

export function emptyProviderForm(): ProviderFormValues {
  return {
    address: "",
    apiKey: "",
    format: "openai",
    modelId: "",
    modelText: "",
    type: "decision",
  };
}

export function protocolForFormat(
  type: DeviceModelKind,
  format: ProviderFormValues["format"],
): SemanticProtocol {
  return type === "decision" || format === "jev" ? "system-one" : "openai";
}

/** Builds the stored config from the sheet's fields for one provider. */
export function providerConfigFromForm(
  provider: DeviceModelProviderId,
  form: ProviderFormValues,
  option?: DeviceModelOption,
): DeviceSemanticConfig {
  const key = form.apiKey.trim();
  const keyPart = key.length === 0 ? {} : { apiKey: key };
  if (provider === "openrouter") {
    if (option === undefined) throw new RangeError("Choose a model.");
    return {
      ...keyPart,
      baseUrl: OPENROUTER_BASE_URL,
      model: option.id,
      protocol: option.kind === "decision" ? "system-one" : "openai",
      responseFormat: "json-object",
    };
  }
  if (provider === "jev") {
    return {
      ...keyPart,
      baseUrl: JEV_BASE_URL,
      model: option?.id ?? "jev-latest",
      protocol: "system-one",
      responseFormat: "json-object",
    };
  }
  if (provider === "ollama" || provider === "lmstudio") {
    const baseUrl = normalizeLocalBaseUrl(form.address);
    if (baseUrl === undefined) throw new RangeError("That address cannot be used.");
    if (option === undefined) throw new RangeError("Choose a model.");
    return {
      baseUrl,
      model: option.id,
      protocol: "openai",
      responseFormat: "json-object",
    };
  }
  const baseUrl = form.address.trim();
  const model = form.modelText.trim();
  if (baseUrl.length === 0) throw new RangeError("Add an address.");
  if (model.length === 0) throw new RangeError("Add a model name.");
  return {
    ...keyPart,
    baseUrl,
    model,
    protocol: protocolForFormat(form.type, form.format),
    responseFormat: form.format === "openai" ? "json-schema" : "json-object",
  };
}

/** Replaces the saved key on the same endpoint, keeping its model, protocol and boundaries. */
export function configWithReplacedKey(
  config: DeviceSemanticConfig,
  apiKey: string,
): DeviceSemanticConfig {
  return { ...config, apiKey: apiKey.trim() };
}

export function providerForConfig(
  config: DeviceSemanticConfig | undefined,
): DeviceModelProvider | undefined {
  if (config === undefined) return undefined;
  try {
    const url = new URL(config.baseUrl);
    const host = url.hostname.toLowerCase();
    if (host === "openrouter.ai") return providerById("openrouter");
    if (host === "thejevai.com" || host.endsWith(".thejevai.com")) return providerById("jev");
    if (url.port === "11434") return providerById("ollama");
    if (url.port === "1234") return providerById("lmstudio");
  } catch {
    return providerById("other");
  }
  return providerById("other");
}

export function modelHostLabel(config: DeviceSemanticConfig): string {
  try {
    return new URL(config.baseUrl).host;
  } catch {
    return config.baseUrl;
  }
}

export function configKind(config: DeviceSemanticConfig): DeviceModelKind {
  return config.protocol === "system-one" ? "decision" : "chat";
}

/** Connected card title derived from the stored endpoint. */
export function configTitle(config: DeviceSemanticConfig): string {
  const provider = providerForConfig(config);
  if (provider?.id === "openrouter") {
    return config.model.toLowerCase().includes("jev") ? "Jev via OpenRouter" : "OpenRouter";
  }
  if (provider?.id === "jev") return "Jev (thejevai.com)";
  if (provider?.id === "ollama") return "Ollama";
  if (provider?.id === "lmstudio") return "LM Studio";
  return config.model;
}

/** A field-level message for a provider list lookup failure. */
export function providerModelsErrorMessage(
  error: unknown,
  provider: DeviceModelProviderId,
): { field: "address" | "key"; message: string } {
  const reason = error instanceof ProviderModelsError ? error.reason : "unreachable";
  const field: "address" | "key" =
    provider === "openrouter" || provider === "jev" ? "key" : "address";
  if (reason === "invalid-list") return { field, message: "No models were listed." };
  if (reason === "rejected") {
    return {
      field,
      message:
        provider === "openrouter" || provider === "jev"
          ? "That key was refused."
          : "Could not reach that address.",
    };
  }
  if (reason === "bad-key") return { field: "key", message: "Wrong key. Check it and try again." };
  return {
    field,
    message: field === "key" ? "Could not reach the provider." : "Could not reach that address.",
  };
}

/** The inline error shown when a synthetic connect test fails. */
export function connectFailureMessage(
  reason:
    | "bad-key"
    | "forbidden"
    | "invalid-config"
    | "invalid-response"
    | "no-credit"
    | "rate-limited"
    | "rejected"
    | "timed-out"
    | "unreachable"
    | "wrong-address-or-model",
  provider: DeviceModelProviderId,
): { field: "address" | "key" | "model"; message: string } {
  const keyProvider = provider === "openrouter" || provider === "jev" || provider === "other";
  switch (reason) {
    case "bad-key":
      return { field: "key", message: "Wrong key. Check it and try again." };
    case "forbidden":
      return { field: "key", message: "That key is not allowed to use this model." };
    case "no-credit":
      return { field: "key", message: "This account has no credit." };
    case "rate-limited":
      return { field: "key", message: "Rate limited. Try again shortly." };
    case "wrong-address-or-model":
      return {
        field: "model",
        message: "That model didn't answer. Check the address and model.",
      };
    case "timed-out":
    case "unreachable":
      return {
        field: keyProvider ? "key" : "address",
        message:
          provider === "openrouter" || provider === "jev"
            ? "Could not reach the provider."
            : "Could not reach that address.",
      };
    case "invalid-config":
      return {
        field: keyProvider ? "model" : "address",
        message: "Check the address and model.",
      };
    case "invalid-response":
      return { field: "model", message: "That model didn't answer with a decision." };
    default:
      return { field: "key", message: "Could not connect. Check the fields." };
  }
}

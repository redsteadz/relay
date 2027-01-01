import { describe, expect, it, vi } from "vitest";

import {
  configWithReplacedKey,
  connectFailureMessage,
  loadOpenRouterModels,
  loadProviderModels,
  normalizeLocalBaseUrl,
  providerConfigFromForm,
  providerForConfig,
  ProviderModelsError,
} from "./providerModels";

describe("provider model lists", () => {
  it("adds /v1 to a local server address typed without a path", () => {
    expect(normalizeLocalBaseUrl("http://192.168.1.20:11434")).toBe("http://192.168.1.20:11434/v1");
    expect(normalizeLocalBaseUrl("http://192.168.1.20:11434/v1")).toBe(
      "http://192.168.1.20:11434/v1",
    );
    expect(normalizeLocalBaseUrl("not an address")).toBeUndefined();
  });

  it("loads OpenRouter's real names and puts decision engines first", async () => {
    const fetcher = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          data: [
            {
              architecture: { output_modalities: ["text"] },
              id: "openai/gpt-4o-mini",
              name: "OpenAI: GPT-4o mini",
            },
            {
              architecture: { output_modalities: ["decisions"] },
              id: "typesafe/jev-1.16",
              name: "TypeSafe: Jev 1.16",
            },
            {
              architecture: { output_modalities: ["decisions"] },
              id: "~typesafe/jev-latest",
              name: "TypeSafe: Jev Latest",
            },
          ],
        }),
        { status: 200 },
      ),
    );
    const options = await loadOpenRouterModels(fetcher);
    expect(options).toStrictEqual([
      { id: "typesafe/jev-1.16", kind: "decision", name: "TypeSafe: Jev 1.16" },
      { id: "openai/gpt-4o-mini", kind: "chat", name: "OpenAI: GPT-4o mini" },
    ]);
    expect(fetcher.mock.calls[0]?.[0]).toContain("/models?output_modalities=all");
    expect((fetcher.mock.calls[0]?.[1] as RequestInit).redirect).toBe("error");
  });

  it("loads local models from the normalized address", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ data: [{ id: "llama3.2" }] }), { status: 200 }),
      );
    const options = await loadProviderModels("ollama", "http://192.168.1.20:11434", fetcher);
    expect(options).toStrictEqual([{ id: "llama3.2", kind: "chat", name: "llama3.2" }]);
    expect(fetcher.mock.calls[0]?.[0]).toBe("http://192.168.1.20:11434/v1/models");
  });

  it("reports a refused key separately from an unreachable host", async () => {
    const refused = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ error: "no" }), { status: 401 }));
    await expect(loadProviderModels("openrouter", "", refused)).rejects.toMatchObject({
      reason: "bad-key",
    });

    const unreachable = vi.fn().mockRejectedValue(new TypeError("Network request failed"));
    await expect(
      loadProviderModels("lmstudio", "http://192.168.1.20:1234", unreachable),
    ).rejects.toBeInstanceOf(ProviderModelsError);
  });

  it("builds provider configs for decision and chat models", () => {
    expect(
      providerConfigFromForm(
        "openrouter",
        {
          address: "",
          apiKey: "sk-or-test",
          format: "openai",
          modelId: "typesafe/jev-1.16",
          modelText: "",
          type: "decision",
        },
        { id: "typesafe/jev-1.16", kind: "decision", name: "TypeSafe: Jev 1.16" },
      ),
    ).toMatchObject({
      apiKey: "sk-or-test",
      baseUrl: "https://openrouter.ai/api/v1",
      model: "typesafe/jev-1.16",
      protocol: "system-one",
    });

    expect(
      providerConfigFromForm(
        "ollama",
        {
          address: "http://192.168.1.20:11434",
          apiKey: "",
          format: "ollama",
          modelId: "llama3.2",
          modelText: "",
          type: "chat",
        },
        { id: "llama3.2", kind: "chat", name: "llama3.2" },
      ),
    ).toMatchObject({
      baseUrl: "http://192.168.1.20:11434/v1",
      model: "llama3.2",
      protocol: "openai",
    });
  });

  it("skips OpenRouter model aliases the stored config cannot accept", async () => {
    const fetcher = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          data: [
            {
              architecture: { output_modalities: ["decisions"] },
              id: "~typesafe/jev-latest",
              name: "TypeSafe: Jev Latest",
            },
            {
              architecture: { output_modalities: ["decisions"] },
              id: "typesafe/jev-1.16",
              name: "TypeSafe: Jev 1.16",
            },
          ],
        }),
        { status: 200 },
      ),
    );
    const options = await loadOpenRouterModels(fetcher);
    expect(options.map((option) => option.id)).toStrictEqual(["typesafe/jev-1.16"]);
  });

  it("replaces a saved key without changing the model or older-messages choice", () => {
    const replaced = configWithReplacedKey(
      {
        allowExisting: true,
        apiKey: "old-key",
        baseUrl: "https://openrouter.ai/api/v1",
        model: "typesafe/jev-1.16",
        protocol: "system-one",
        responseFormat: "json-object",
      },
      " new-key ",
    );
    expect(replaced).toStrictEqual({
      allowExisting: true,
      apiKey: "new-key",
      baseUrl: "https://openrouter.ai/api/v1",
      model: "typesafe/jev-1.16",
      protocol: "system-one",
      responseFormat: "json-object",
    });
  });

  it("identifies the provider of a saved config and explains connect failures", () => {
    expect(
      providerForConfig({
        baseUrl: "https://openrouter.ai/api/v1",
        model: "jev-latest",
        protocol: "system-one",
        responseFormat: "json-object",
      })?.id,
    ).toBe("openrouter");
    expect(connectFailureMessage("bad-key", "openrouter")).toMatchObject({ field: "key" });
    expect(connectFailureMessage("unreachable", "ollama")).toMatchObject({ field: "address" });
  });
});

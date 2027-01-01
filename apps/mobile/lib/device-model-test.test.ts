import { describe, expect, it, vi } from "vitest";

import {
  deviceModelTestFailureExplanation,
  testDeviceSemanticModel,
  type DeviceModelTestFailure,
} from "./device-model-test";

const CHAT_CONFIG = {
  baseUrl: "https://openrouter.ai/api/v1",
  model: "openai/gpt-4o-mini",
  protocol: "openai" as const,
  responseFormat: "json-object" as const,
};

const DECISION_CONFIG = {
  baseUrl: "https://api.typesafe.ai/v1",
  model: "jev-latest",
  protocol: "system-one" as const,
};

function chatReply(decision = "match", confidence = 0.9): Response {
  return new Response(
    JSON.stringify({
      choices: [
        {
          finish_reason: "stop",
          message: {
            content: JSON.stringify({ confidence, decision, rationale: "test reply" }),
          },
        },
      ],
    }),
    { status: 200 },
  );
}

function decisionReply(noul = 0.9): Response {
  return new Response(JSON.stringify({ answers: { relayFilterMatch: { noul, type: "noul" } } }), {
    status: 200,
  });
}

describe("testing a configured model", () => {
  it("sends a synthetic chat request and accepts a valid decision", async () => {
    const fetcher = vi.fn().mockResolvedValue(chatReply());
    const result = await testDeviceSemanticModel(CHAT_CONFIG, { fetcher });
    expect(result.status).toBe("ready");
    expect(fetcher.mock.calls[0]?.[0]).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect((fetcher.mock.calls[0]?.[1] as RequestInit).redirect).toBe("error");
    const body = JSON.parse((fetcher.mock.calls[0]?.[1] as RequestInit).body as string) as {
      messages: unknown[];
      model: string;
    };
    expect(body.messages).toHaveLength(2);
    expect(body.model).toBe("openai/gpt-4o-mini");
  });

  it("sends a synthetic decision-engine request and accepts a valid answer", async () => {
    const fetcher = vi.fn().mockResolvedValue(decisionReply());
    const result = await testDeviceSemanticModel(DECISION_CONFIG, { fetcher });
    expect(result.status).toBe("ready");
    expect(fetcher.mock.calls[0]?.[0]).toBe("https://api.typesafe.ai/v1/systemone");
    const body = JSON.parse((fetcher.mock.calls[0]?.[1] as RequestInit).body as string) as {
      messages?: unknown;
      questions: Record<string, { type: string }>;
    };
    expect(body.questions.relayFilterMatch?.type).toBe("noul");
    expect(body.messages).toBeUndefined();
  });

  it("sends the key only when configured", async () => {
    const fetcher = vi.fn().mockResolvedValue(chatReply());
    await testDeviceSemanticModel({ ...CHAT_CONFIG, apiKey: "test-key" }, { fetcher });
    const headers = (fetcher.mock.calls[0]?.[1] as RequestInit).headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer test-key");

    const noKey = vi.fn().mockResolvedValue(decisionReply());
    await testDeviceSemanticModel(DECISION_CONFIG, { fetcher: noKey });
    const noKeyHeaders = (noKey.mock.calls[0]?.[1] as RequestInit).headers as Record<
      string,
      string
    >;
    expect(noKeyHeaders.authorization).toBeUndefined();
  });

  it.each<[number, DeviceModelTestFailure]>([
    [401, "bad-key"],
    [403, "forbidden"],
    [402, "no-credit"],
    [404, "wrong-address-or-model"],
    [400, "wrong-address-or-model"],
    [429, "rate-limited"],
    [500, "rejected"],
  ])("reports HTTP %i as %s for both protocols", async (status, reason) => {
    for (const config of [CHAT_CONFIG, DECISION_CONFIG]) {
      const result = await testDeviceSemanticModel(config, {
        fetcher: () => Promise.resolve(new Response("denied", { status })),
      });
      expect(result).toMatchObject({ httpStatusCode: status, reason, status: "failed" });
    }
  });

  it("refuses a redirect to another address as a failure", async () => {
    for (const config of [CHAT_CONFIG, DECISION_CONFIG]) {
      const fetcher = vi.fn().mockRejectedValue(new TypeError("unexpected redirect"));
      const result = await testDeviceSemanticModel(config, { fetcher });
      expect((fetcher.mock.calls[0]?.[1] as RequestInit).redirect).toBe("error");
      expect(result).toMatchObject({ reason: "unreachable", status: "failed" });
    }
  });

  it("reports a timeout separately from an unreachable address", async () => {
    const timedOut = await testDeviceSemanticModel(CHAT_CONFIG, {
      fetcher: (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        }),
      timeoutMs: 10,
    });
    expect(timedOut).toMatchObject({ reason: "timed-out", status: "failed" });

    const unreachable = await testDeviceSemanticModel(DECISION_CONFIG, {
      fetcher: () => Promise.reject(new TypeError("Network request failed")),
    });
    expect(unreachable).toMatchObject({ reason: "unreachable", status: "failed" });
  });

  it("keeps the timeout running until the whole reply arrives", async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const slowBody = new Response(
      new ReadableStream({
        start(controller) {
          timer = setTimeout(() => {
            controller.enqueue(new TextEncoder().encode("{}"));
            controller.close();
          }, 500);
        },
        cancel() {
          if (timer !== undefined) clearTimeout(timer);
        },
      }),
      { status: 200 },
    );
    const started = Date.now();
    const result = await testDeviceSemanticModel(CHAT_CONFIG, {
      fetcher: () => Promise.resolve(slowBody),
      timeoutMs: 25,
    });
    expect(result).toMatchObject({ reason: "timed-out", status: "failed" });
    expect(Date.now() - started).toBeLessThan(400);
  });

  it.each([
    ["both protocols", CHAT_CONFIG],
    ["decision engines", DECISION_CONFIG],
  ])("reports an unreadable success as invalid-response for %s", async (_label, config) => {
    const plain = await testDeviceSemanticModel(config, {
      fetcher: () => Promise.resolve(new Response("not json", { status: 200 })),
    });
    expect(plain).toMatchObject({ reason: "invalid-response", status: "failed" });

    const wrongShape = await testDeviceSemanticModel(config, {
      fetcher: () =>
        Promise.resolve(new Response(JSON.stringify({ answers: {} }), { status: 200 })),
    });
    expect(wrongShape).toMatchObject({ reason: "invalid-response", status: "failed" });
  });

  it("refuses an unusable address before calling anything", async () => {
    const fetcher = vi.fn();
    const result = await testDeviceSemanticModel(
      { ...CHAT_CONFIG, baseUrl: "http://api.openai.com/v1" },
      { fetcher },
    );
    expect(result).toMatchObject({ reason: "invalid-config", status: "failed" });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("explains every failure without returning raw endpoint text", () => {
    for (const reason of [
      "bad-key",
      "forbidden",
      "invalid-config",
      "invalid-response",
      "no-credit",
      "rate-limited",
      "rejected",
      "timed-out",
      "unreachable",
      "wrong-address-or-model",
    ] as const) {
      expect(deviceModelTestFailureExplanation(reason).length).toBeGreaterThan(10);
    }
  });
});

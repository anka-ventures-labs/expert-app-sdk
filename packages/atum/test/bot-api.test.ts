import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createAtumBotClient,
  readAtumChipDismiss,
  readAtumChipRefresh,
  readAtumStartParam,
  renderAtumLinkStatusPage,
} from "../src/bot-api.js";

const protocolPkgDir = resolve(import.meta.dirname, "../../../release/app-protocol/package");
const exchangeVector = JSON.parse(
  readFileSync(resolve(protocolPkgDir, "vectors/app-launch-v2-exchange.json"), "utf8"),
) as {
  redeem: { request: { raw_body_utf8: string; request_digest_sha256: string; body: { code: string; idempotency_key: string; app_version_id: string; audience: string } }; response: { status: number; raw_body_utf8: string; body: { ok: true; result: { outcome: "redeemed"; replay: false; wire: Record<string, string> } } } };
  redeem_replay: { request: { raw_body_utf8: string; request_digest_sha256: string; body: { code: string; idempotency_key: string; app_version_id: string; audience: string } }; response: { status: number; raw_body_utf8: string; body: { ok: true; result: { outcome: "redeemed"; replay: true; wire: Record<string, string> } } } };
  redeem_changed_request: { request: { raw_body_utf8: string; request_digest_sha256: string; body: { code: string; idempotency_key: string; app_version_id: string; audience: string; route_id: string } }; response: { status: number; raw_body_utf8: string; body: { ok: true; result: { outcome: "invalid" } } } };
  redeem_with_route: { request: { raw_body_utf8: string; request_digest_sha256: string; body: { code: string; idempotency_key: string; app_version_id: string; audience: string; route_id: string } }; response: { status: number; raw_body_utf8: string; body: { ok: true; result: { outcome: "redeemed"; replay: false; wire: Record<string, string> } } } };
  authorize_true: { request: { raw_body_utf8: string; request_digest_sha256: string; body: { launch_id: string } }; response: { status: number; raw_body_utf8: string; body: { ok: true; result: true } } };
  authorize_false: { request: { raw_body_utf8: string; request_digest_sha256: string; body: { launch_id: string } }; response: { status: number; raw_body_utf8: string; body: { ok: true; result: false } } };
};
const protocolCjsPath = resolve(protocolPkgDir, "dist/cjs/index.js");
const protocolSchemas = existsSync(protocolCjsPath)
  ? (createRequire(resolve(protocolPkgDir, "package.json"))(protocolCjsPath) as {
      BotApiMethodRequestSchemas: {
        redeemLaunch: { parse(v: unknown): unknown };
        authorizeLaunch: { parse(v: unknown): unknown };
        setWebhook: { parse(v: unknown): unknown };
        reportBinding: { parse(v: unknown): unknown };
      };
      BotApiMethodResponseSchemas: {
        redeemLaunch: { parse(v: unknown): unknown };
        authorizeLaunch: { parse(v: unknown): unknown };
        reportBinding: { parse(v: unknown): unknown };
      };
    })
  : null;

function wireFixture(name: string): Record<string, unknown> {
  return JSON.parse(
    readFileSync(resolve(protocolPkgDir, "test/fixtures/bot-api-v1.6", name), "utf8"),
  ) as Record<string, unknown>;
}

const receipt = { ok: true, result: { message_id: 7, chat: { type: "private", id: 32 }, from: { is_bot: true } } };
const snapshot = {
  expected_revision: 2,
  expected_binding_revision: 4,
  chips: [{ id: "resume", text: "Continue", atum_reply: {}, route_id: "workspace", lang: "en" }],
} as const;
function setup(body: unknown, status = 200) {
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json(body, { status }));
  return { fetch, bot: createAtumBotClient({ token: "fixture", fetch }) };
}

describe("private Bot API", () => {
  afterEach(() => vi.useRealTimers());

  it("negotiates features and sends a rich reply with a stable operation key", async () => {
    const { bot, fetch } = setup(receipt);
    fetch.mockResolvedValueOnce(Response.json({ ok: true, result: { spec_level: "atum.bot-api/1.3", features: ["rich", "chat_chips"] } }));
    expect(await bot.getCapabilities()).toEqual({ status: "accepted", value: ["rich", "chat_chips"] });
    const message = {
      text: "<b>Saved</b>", parse_mode: "HTML",
      atum: { cards: [{ title: "Summary", buttons: [{ text: "Open", url: "https://example.org/view", atum_route: { route_id: "view" } }] }], push_preview: "Update" },
      disable_notification: true,
    } as const;
    expect(await bot.sendMessage(32, message, "turn:1")).toEqual({ status: "accepted", value: { messageId: 7 } });
    const [url, init] = fetch.mock.calls[1]!;
    expect(url).toBe("https://api.atumplatform.com/botfixture/sendMessage");
    expect(init).toMatchObject({ redirect: "error", method: "POST", headers: { "X-Atum-Idempotency-Key": "turn:1" } });
    expect(JSON.parse(String(init?.body))).toEqual({ ...message, chat_id: 32 });
  });

  it("sends a photo with its own idempotency key and push preview", async () => {
    const { bot, fetch } = setup(receipt);
    const photo = { photo: "https://example.org/image.jpg", caption: "Preview", atum: { push_preview: "New image" } };
    expect(await bot.sendPhoto(32, photo, "asset:1")).toEqual({ status: "accepted", value: { messageId: 7 } });
    expect(fetch.mock.calls[0]?.[0]).toBe("https://api.atumplatform.com/botfixture/sendPhoto");
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({ ...photo, chat_id: 32 });
  });

  it.each([
    [200, { ok: true, result: {} }], [502, {}], [400, {}], [408, { ok: false, error_code: 408 }],
    [409, { ok: false, error_code: 409 }], [200, { ...receipt, result: { ...receipt.result, chat: { type: "private", id: 33 } } }],
  ])("keeps ambiguous sends unknown (%i)", async (status, body) => {
    const { bot, fetch } = setup(body, Number(status));
    expect(await bot.sendMessage(32, { text: "Hello" }, "turn:1")).toEqual({ status: "unknown" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("preserves a definite refusal and rate limit without automatic retry", async () => {
    const { bot, fetch } = setup({ ok: false, error_code: 429, description: "Rate limit", parameters: { retry_after: 4 } }, 429);
    expect(await bot.sendMessage(32, { text: "Hello" }, "turn:1")).toEqual({ status: "rejected", code: 429, retryAfterSeconds: 4 });
    fetch.mockRejectedValueOnce(new Error("connection lost"));
    expect(await bot.sendMessage(32, { text: "Hello" }, "turn:2")).toEqual({ status: "unknown" });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("sends both revisions on publish and clear, and returns a conflict without retry", async () => {
    const { bot, fetch } = setup({ ok: true, result: { revision: 3, unchanged: false } });
    expect(await bot.setChatChips(32, snapshot)).toEqual({ status: "accepted", value: { revision: 3, unchanged: false } });
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({ chat_id: 32, ...snapshot });
    fetch.mockResolvedValueOnce(Response.json({ ok: false, error_code: 409, parameters: { current_binding_revision: 5 } }, { status: 409 }));
    expect(await bot.setChatChips(32, { ...snapshot, chips: [] })).toEqual({ status: "conflict", currentBindingRevision: 5 });
    expect(JSON.parse(String(fetch.mock.calls[1]?.[1]?.body))).toEqual({ chat_id: 32, ...snapshot, chips: [] });
    await expect(bot.setChatChips(32, { ...snapshot, expected_binding_revision: NaN })).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("exposes revision attribution only on a positive same-binding revision mismatch", async () => {
    const conflict = (source: string, current = 3, binding: number | null = 4, reason = "revision_mismatch") =>
      setup({ ok: false, error_code: 409, description: `Conflict: ${reason}`,
        parameters: { current_revision: current, current_revision_source: source,
          ...(binding !== null && { current_binding_revision: binding }) } }, 409).bot.setChatChips(32, snapshot);
    for (const source of ["set", "dismiss"]) {
      expect(await conflict(source)).toEqual({
        status: "conflict", currentRevision: 3, currentBindingRevision: 4, currentRevisionSource: source,
      });
    }
    for (const result of await Promise.all([conflict("bogus"), conflict("set", 0), conflict("set", 3, null),
      conflict("set", 3, 5), conflict("set", 3, 4, "binding_revision_mismatch")])) {
      expect(result).not.toHaveProperty("currentRevisionSource");
    }
  });

  it("renews typing once per interval, drains an in-flight action, and stops", async () => {
    vi.useFakeTimers();
    const { bot, fetch } = setup({ ok: true, result: true });
    let release!: (value: Response) => void;
    fetch.mockResolvedValueOnce(Response.json({ ok: true, result: true }))
      .mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const typing = bot.startTyping(32);
    await vi.advanceTimersByTimeAsync(12000);
    expect(fetch).toHaveBeenCalledTimes(2);
    let done = false;
    const stopped = typing.stop().then(() => { done = true; });
    await Promise.resolve();
    expect(done).toBe(false);
    release(Response.json({ ok: true, result: true }));
    await stopped;
    await vi.advanceTimersByTimeAsync(12000);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("decodes an authenticated private dismissal with its exact instance and revision", () => {
    const event = { chat: { id: 32, type: "private" }, from: { id: 32, is_bot: false }, date: 1,
      chip_id: "resume", instance_id: "chip_0123456789abcdef", revision: 3 };
    expect(readAtumChipDismiss({ update_id: 5, chip_dismiss: event })).toEqual({
      updateId: 5, chatId: 32, chipId: "resume", instanceId: "chip_0123456789abcdef", revision: 3,
    });
    expect(readAtumChipDismiss({ update_id: 5, chip_dismiss: { ...event, from: { ...event.from, id: 33 } } })).toBeNull();
  });

  it("reads a single bounded navigation hint", () => {
    expect(readAtumStartParam("#atum_start_param=view_123")).toBe("view_123");
    for (const value of ["", "a&other=b", "../a", "%2F", "x".repeat(65), "abc\n"]) {
      expect(readAtumStartParam("#atum_start_param=" + value)).toBeNull();
    }
  });

  it("replays captured app-launch-v2-exchange.json vectors for redeemLaunch and authorizeLaunch", async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>();
    const bot = createAtumBotClient({ token: "fixture", fetch: fetchMock });

    const queueJson = (rawUtf8: string, status = 200) => {
      fetchMock.mockResolvedValueOnce(
        new Response(rawUtf8, { status, headers: { "Content-Type": "application/json" } }),
      );
    };

    // 1. Primary redeemLaunch
    queueJson(exchangeVector.redeem.response.raw_body_utf8, exchangeVector.redeem.response.status);
    const r1 = await bot.redeemLaunch(exchangeVector.redeem.request.body);
    expect(r1).toEqual({ status: "accepted", value: exchangeVector.redeem.response.body.result });
    const [url1, init1] = fetchMock.mock.calls[0]!;
    expect(url1).toBe("https://api.atumplatform.com/botfixture/redeemLaunch");
    expect(String(init1?.body)).toBe(exchangeVector.redeem.request.raw_body_utf8);
    expect(createHash("sha256").update(String(init1?.body)).digest("hex"))
      .toBe(exchangeVector.redeem.request.request_digest_sha256);
    protocolSchemas?.BotApiMethodRequestSchemas.redeemLaunch.parse(JSON.parse(String(init1?.body)));
    protocolSchemas?.BotApiMethodResponseSchemas.redeemLaunch.parse(exchangeVector.redeem.response.body);

    // 2. Identical replay (replay: true, byte-identical wire)
    queueJson(exchangeVector.redeem_replay.response.raw_body_utf8, exchangeVector.redeem_replay.response.status);
    const r2 = await bot.redeemLaunch(exchangeVector.redeem_replay.request.body);
    expect(r2).toEqual({ status: "accepted", value: exchangeVector.redeem_replay.response.body.result });
    expect(String(fetchMock.mock.calls[1]?.[1]?.body)).toBe(exchangeVector.redeem_replay.request.raw_body_utf8);

    // 3. Changed request under same idempotency_key -> outcome: "invalid"
    queueJson(
      exchangeVector.redeem_changed_request.response.raw_body_utf8,
      exchangeVector.redeem_changed_request.response.status,
    );
    const r3 = await bot.redeemLaunch(exchangeVector.redeem_changed_request.request.body);
    expect(r3).toEqual({ status: "accepted", value: { outcome: "invalid" } });
    expect(String(fetchMock.mock.calls[2]?.[1]?.body)).toBe(exchangeVector.redeem_changed_request.request.raw_body_utf8);

    // 4. Separate launch with explicit route_id
    queueJson(exchangeVector.redeem_with_route.response.raw_body_utf8, exchangeVector.redeem_with_route.response.status);
    const r4 = await bot.redeemLaunch(exchangeVector.redeem_with_route.request.body);
    expect(r4).toEqual({ status: "accepted", value: exchangeVector.redeem_with_route.response.body.result });
    expect(String(fetchMock.mock.calls[3]?.[1]?.body)).toBe(exchangeVector.redeem_with_route.request.raw_body_utf8);
    protocolSchemas?.BotApiMethodRequestSchemas.redeemLaunch.parse(JSON.parse(String(fetchMock.mock.calls[3]?.[1]?.body)));

    // 5. authorizeLaunch true
    queueJson(exchangeVector.authorize_true.response.raw_body_utf8, exchangeVector.authorize_true.response.status);
    const a1 = await bot.authorizeLaunch(exchangeVector.authorize_true.request.body.launch_id);
    expect(a1).toEqual({ status: "accepted", value: true });
    expect(fetchMock.mock.calls[4]?.[0]).toBe("https://api.atumplatform.com/botfixture/authorizeLaunch");
    expect(String(fetchMock.mock.calls[4]?.[1]?.body)).toBe(exchangeVector.authorize_true.request.raw_body_utf8);
    protocolSchemas?.BotApiMethodRequestSchemas.authorizeLaunch.parse(JSON.parse(String(fetchMock.mock.calls[4]?.[1]?.body)));
    protocolSchemas?.BotApiMethodResponseSchemas.authorizeLaunch.parse(exchangeVector.authorize_true.response.body);

    // 6. authorizeLaunch false (revoked consent)
    queueJson(exchangeVector.authorize_false.response.raw_body_utf8, exchangeVector.authorize_false.response.status);
    const a2 = await bot.authorizeLaunch(exchangeVector.authorize_false.request.body.launch_id);
    expect(a2).toEqual({ status: "accepted", value: false });
  });

  it("preserves 503 pending-signature retry_after metadata before generic failure handling", async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>();
    const bot = createAtumBotClient({ token: "fixture", fetch: fetchMock });

    // JSON Bot API 503 with parameters.retry_after
    fetchMock.mockResolvedValueOnce(
      Response.json(
        {
          ok: false,
          error_code: 503,
          description: "Service Unavailable: launch signature pending",
          parameters: { retry_after: 2 },
        },
        { status: 503, headers: { "Retry-After": "5" } },
      ),
    );
    const pendingBody = await bot.redeemLaunch(exchangeVector.redeem.request.body);
    expect(pendingBody).toEqual({
      status: "pending",
      code: 503,
      retryAfterSeconds: 2,
      description: "Service Unavailable: launch signature pending",
    });

    // Non-JSON 503 with HTTP Retry-After header fallback
    fetchMock.mockResolvedValueOnce(
      new Response("Service Unavailable", { status: 503, headers: { "Retry-After": "3" } }),
    );
    const pendingHeader = await bot.redeemLaunch(exchangeVector.redeem.request.body);
    expect(pendingHeader).toEqual({
      status: "pending",
      code: 503,
      retryAfterSeconds: 3,
    });

    // authorizeLaunch 503 stays unknown (fail-closed)
    fetchMock.mockResolvedValueOnce(
      Response.json({ ok: false, error_code: 503, description: "Unavailable" }, { status: 503 }),
    );
    expect(await bot.authorizeLaunch(exchangeVector.authorize_true.request.body.launch_id)).toEqual({
      status: "unknown",
    });

    // Rejects malformed client inputs without issuing HTTP calls
    const callCountBefore = fetchMock.mock.calls.length;
    await expect(bot.redeemLaunch({ ...exchangeVector.redeem.request.body, code: "short" })).rejects.toThrow(TypeError);
    await expect(bot.redeemLaunch({ ...exchangeVector.redeem.request.body, audience: "http://insecure.example" })).rejects.toThrow(TypeError);
    await expect(bot.authorizeLaunch("not-a-uuid")).rejects.toThrow(TypeError);
    expect(fetchMock.mock.calls.length).toBe(callCountBefore);
  });

  it("aligns UUID grammar, strict response envelope, and Retry-After edge cases with P4", async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>();
    const bot = createAtumBotClient({ token: "fixture", fetch: fetchMock });

    // Differential UUID grammar check against P4 authorizeLaunch schema (Zod 4 RFC 9562)
    const uuidCases: readonly [string, boolean][] = [
      ["00000000-0000-0000-0000-000000000000", true],
      ["ffffffff-ffff-ffff-ffff-ffffffffffff", true],
      ["55555555-5555-4555-8555-555555555555", true],
      ["55555555-5555-1555-9555-555555555555", true],
      ["55555555-5555-0555-8555-555555555555", false], // invalid version 0
      ["55555555-5555-9555-8555-555555555555", false], // invalid version 9
      ["55555555-5555-4555-c555-555555555555", false], // invalid variant c
      ["55555555-5555-4555-0555-555555555555", false], // invalid variant 0
    ];
    for (const [candidate, expectedValid] of uuidCases) {
      if (protocolSchemas) {
        const p4Ok = (
          protocolSchemas.BotApiMethodRequestSchemas.authorizeLaunch as {
            safeParse?: (v: unknown) => { success: boolean };
          }
        ).safeParse?.({ launch_id: candidate }).success;
        if (p4Ok !== undefined) expect(p4Ok).toBe(expectedValid);
      }
      if (expectedValid) {
        fetchMock.mockResolvedValueOnce(Response.json({ ok: true, result: true }));
        expect(await bot.authorizeLaunch(candidate)).toEqual({ status: "accepted", value: true });
      } else {
        await expect(bot.authorizeLaunch(candidate)).rejects.toThrow(TypeError);
      }
    }

    // Strict 2-key success envelope: extra top-level keys must NOT be accepted
    fetchMock.mockResolvedValueOnce(Response.json({ ok: true, result: true, extra: "unexpected" }));
    expect(await bot.authorizeLaunch(exchangeVector.authorize_true.request.body.launch_id)).toEqual({
      status: "unknown",
    });
    fetchMock.mockResolvedValueOnce(
      Response.json({ ...exchangeVector.redeem.response.body, extra: 1 }),
    );
    expect(await bot.redeemLaunch(exchangeVector.redeem.request.body)).toEqual({
      status: "unknown",
    });

    // Retry-After edge cases: 0, leading zeros, HTTP-date fallback, negative/non-finite fallback
    fetchMock.mockResolvedValueOnce(
      Response.json(
        { ok: false, error_code: 503, description: "Pending", parameters: { retry_after: 0 } },
        { status: 503 },
      ),
    );
    expect(await bot.redeemLaunch(exchangeVector.redeem.request.body)).toEqual({
      status: "pending",
      code: 503,
      retryAfterSeconds: 0,
      description: "Pending",
    });

    fetchMock.mockResolvedValueOnce(
      new Response("Service Unavailable", { status: 503, headers: { "Retry-After": "003" } }),
    );
    expect(await bot.redeemLaunch(exchangeVector.redeem.request.body)).toEqual({
      status: "pending",
      code: 503,
      retryAfterSeconds: 3,
    });

    fetchMock.mockResolvedValueOnce(
      new Response("Service Unavailable", { status: 503, headers: { "Retry-After": "0" } }),
    );
    expect(await bot.redeemLaunch(exchangeVector.redeem.request.body)).toEqual({
      status: "pending",
      code: 503,
      retryAfterSeconds: 0,
    });

    const futureDate = new Date(Date.now() + 5_000).toUTCString();
    fetchMock.mockResolvedValueOnce(
      new Response("Service Unavailable", { status: 503, headers: { "Retry-After": futureDate } }),
    );
    const httpDateRes = await bot.redeemLaunch(exchangeVector.redeem.request.body);
    expect(httpDateRes.status).toBe("pending");
    if (httpDateRes.status === "pending") {
      expect(httpDateRes.retryAfterSeconds).toBeGreaterThanOrEqual(1);
      expect(httpDateRes.retryAfterSeconds).toBeLessThanOrEqual(10);
    }

    // Negative JSON retry_after falls back to valid positive header; invalid negative header is dropped
    fetchMock.mockResolvedValueOnce(
      Response.json(
        { ok: false, error_code: 503, description: "Pending", parameters: { retry_after: -5 } },
        { status: 503, headers: { "Retry-After": "4" } },
      ),
    );
    expect(await bot.redeemLaunch(exchangeVector.redeem.request.body)).toEqual({
      status: "pending",
      code: 503,
      retryAfterSeconds: 4,
      description: "Pending",
    });

    fetchMock.mockResolvedValueOnce(
      new Response("Service Unavailable", { status: 503, headers: { "Retry-After": "-2" } }),
    );
    expect(await bot.redeemLaunch(exchangeVector.redeem.request.body)).toEqual({
      status: "pending",
      code: 503,
    });
  });

  it("bounds redeemLaunch and authorizeLaunch by caller timeoutMs and AbortSignal", async () => {
    const slowFetch = vi.fn((_input: unknown, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        const sig = init?.signal;
        if (sig?.aborted) {
          reject(sig.reason ?? new Error("aborted"));
          return;
        }
        sig?.addEventListener("abort", () => reject(sig.reason ?? new Error("aborted")), { once: true });
      });
    });
    const bot = createAtumBotClient({ token: "test_token_123", fetch: slowFetch as unknown as typeof fetch });

    const t0 = Date.now();
    const resTimeout = await bot.redeemLaunch(exchangeVector.redeem.request.body, { timeoutMs: 60 });
    expect(resTimeout).toEqual({ status: "unknown" });
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(slowFetch).toHaveBeenCalledTimes(1);

    // Exhausted budget (<= 0) returns unknown immediately without starting a transport call
    const resZero = await bot.redeemLaunch(exchangeVector.redeem.request.body, { timeoutMs: 0 });
    expect(resZero).toEqual({ status: "unknown" });
    expect(slowFetch).toHaveBeenCalledTimes(1);

    // Pre-aborted or external AbortController cancels authorizeLaunch promptly
    const ac = new AbortController();
    setTimeout(() => ac.abort(new Error("caller_cancelled")), 40);
    const t1 = Date.now();
    const authRes = await bot.authorizeLaunch(exchangeVector.authorize_true.request.body.launch_id, {
      timeoutMs: 5_000,
      signal: ac.signal,
    });
    expect(authRes).toEqual({ status: "unknown" });
    expect(Date.now() - t1).toBeLessThan(1_000);
  });

  it("withTyping renews during work, drains before returning, and cleans up on rejection", async () => {
    vi.useFakeTimers();
    const { bot, fetch } = setup({ ok: true, result: true });
    let releaseTyping!: (value: Response) => void;
    fetch
      .mockResolvedValueOnce(Response.json({ ok: true, result: true }))
      .mockImplementationOnce(() => new Promise((resolve) => { releaseTyping = resolve; }));

    const order: string[] = [];
    let releaseWork!: (value: string) => void;
    const resultPromise = bot.withTyping(32, async () => {
      order.push("work:start");
      const value = await new Promise<string>((resolve) => { releaseWork = resolve; });
      order.push("work:end");
      return value;
    }).then((value) => {
      order.push("withTyping:resolved");
      return value;
    });

    await Promise.resolve();
    expect(fetch).toHaveBeenCalledTimes(1);

    // Advance into the second typing pulse (which stays in flight).
    await vi.advanceTimersByTimeAsync(4_000);
    expect(fetch).toHaveBeenCalledTimes(2);

    // Work completes while pulse #2 is still in flight; withTyping must wait to drain it.
    releaseWork("answer");
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
    expect(order).toEqual(["work:start", "work:end"]);

    releaseTyping(Response.json({ ok: true, result: true }));
    await expect(resultPromise).resolves.toBe("answer");
    expect(order).toEqual(["work:start", "work:end", "withTyping:resolved"]);

    // No further typing renewals fire after withTyping settles.
    await vi.advanceTimersByTimeAsync(12_000);
    expect(fetch).toHaveBeenCalledTimes(2);

    // Rejecting work still stops the renewal interval cleanly.
    fetch.mockResolvedValue(Response.json({ ok: true, result: true }));
    await expect(bot.withTyping(32, async () => { throw new Error("turn failed"); })).rejects.toThrow("turn failed");
    const callsAfterReject = fetch.mock.calls.length;
    await vi.advanceTimersByTimeAsync(12_000);
    expect(fetch).toHaveBeenCalledTimes(callsAfterReject);
  });

  it("renderAtumLinkStatusPage produces dark-mode-safe, escaped, non-cacheable HTML pages", () => {
    const okPage = renderAtumLinkStatusPage({
      title: "Account connected",
      message: "You can close this tab and continue chatting in Atum.",
      tone: "success",
      lang: "vi",
    });
    expect(okPage.status).toBe(200);
    expect(okPage.headers).toEqual({
      "content-type": "text/html; charset=utf-8",
      "cache-control": "private, no-store",
      "referrer-policy": "no-referrer",
    });
    expect(okPage.html).toContain('<html lang="vi">');
    expect(okPage.html).toContain('name="color-scheme" content="light dark"');
    expect(okPage.html).toContain('name="robots" content="noindex"');
    expect(okPage.html).toContain('class="badge"');
    expect(okPage.html).toContain("Account connected");

    const errPage = renderAtumLinkStatusPage({
      title: 'Bad <script> & "link"',
      message: "Try again's <now>",
      errorCode: "invalid_login_link",
    });
    expect(errPage.status).toBe(409);
    expect(errPage.headers["atum-bot-link-error"]).toBe("invalid_login_link");
    expect(errPage.html).not.toContain("<script>");
    expect(errPage.html).toContain("Bad &lt;script&gt; &amp; &quot;link&quot;");
    expect(errPage.html).toContain("Try again&#39;s &lt;now&gt;");
    expect(errPage.html).not.toContain('class="badge"');

    // Unsafe diagnostic codes clamp to link_failed; invalid statuses throw.
    const clamped = renderAtumLinkStatusPage({
      title: "Error",
      message: "Retry",
      errorCode: "contains spaces\r\nheader-injection",
    });
    expect(clamped.headers["atum-bot-link-error"]).toBe("link_failed");
    expect(() => renderAtumLinkStatusPage({ title: "Bad", message: "Bad", status: 999 })).toThrow(RangeError);
  });

  it("decodes the three pinned chip_refresh reasons and rejects every pinned bad envelope", () => {
    expect(readAtumChipRefresh(wireFixture("expired.json"))).toMatchObject({ reason: "expired", chatId: 3141592653 });
    expect(readAtumChipRefresh(wireFixture("empty.json"))).toMatchObject({ reason: "empty" });
    expect(readAtumChipRefresh(wireFixture("never_set.json"))).toEqual({
      updateId: 48211, chatId: 3141592653, reason: "never_set", revision: 0,
    });
    for (const name of ["reject-identity.json", "reject-mixed.json", "reject-reason.json", "reject-zero.json"]) {
      expect(readAtumChipRefresh(wireFixture(name)), name).toBeNull();
    }
    const good = wireFixture("expired.json");
    const event = good.chip_refresh as Record<string, unknown>;
    const dismiss = { chat: { id: 32, type: "private" }, from: { id: 32, is_bot: false }, date: 1,
      chip_id: "resume", instance_id: "chip_0123456789abcdef", revision: 3 };
    // A mixed envelope is nobody's update: neither reader accepts it.
    expect(readAtumChipRefresh({ ...good, chip_dismiss: dismiss })).toBeNull();
    expect(readAtumChipRefresh({ ...good, message: { text: "hi" } })).toBeNull();
    expect(readAtumChipDismiss({ update_id: 5, chip_dismiss: dismiss, chip_refresh: event })).toBeNull();
    expect(readAtumChipDismiss({ update_id: 5, chip_dismiss: dismiss })).not.toBeNull();
    // never_set and revision 0 only ever travel together.
    expect(readAtumChipRefresh({ ...good, chip_refresh: { ...event, revision: 0 } })).toBeNull();
    expect(readAtumChipRefresh({ ...good, chip_refresh: { ...event, reason: "never_set" } })).toBeNull();
    expect(readAtumChipRefresh({ ...good, chip_refresh: { ...event, reason: "refresh_now" } })).toBeNull();
    expect(readAtumChipRefresh(null)).toBeNull();
  });

  it("rejects hints outside the strict public identity shape", () => {
    const good = wireFixture("expired.json");
    const hint = good.chip_refresh as { chat: object; from: object };
    for (const invalid of [
      { ...good, extra: true },
      { ...good, chip_refresh: { ...hint, room_id: "extra" } },
      { ...good, chip_refresh: { ...hint, from: { ...hint.from, first_name: "" } } },
      { ...good, chip_refresh: { ...hint, chat: { ...hint.chat, first_name: "a".repeat(129) } } },
      { ...good, chip_refresh: { ...hint, from: { ...hint.from, username: "extra" } } },
    ]) expect(readAtumChipRefresh(invalid)).toBeNull();
  });

  it("registers a webhook with one request and returns the canonical granted subscription", async () => {
    const { bot, fetch } = setup({ ok: true, result: true });
    expect(await bot.setWebhook("https://app.example/atum/webhook", {
      secretToken: "s3cret_token", allowedUpdates: ["chip_refresh", "message"], maxConnections: 2,
    })).toEqual({ status: "accepted", value: { allowedUpdates: ["message", "chip_refresh"] } });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("https://api.atumplatform.com/botfixture/setWebhook");
    const body = JSON.parse(String(init?.body)) as unknown;
    expect(body).toEqual({
      url: "https://app.example/atum/webhook", secret_token: "s3cret_token",
      allowed_updates: ["message", "chip_refresh"], max_connections: 2,
    });
    protocolSchemas?.BotApiMethodRequestSchemas.setWebhook.parse(body);

    fetch.mockClear();
    expect(await bot.setWebhook("https://app.example/atum/webhook", { secretToken: "s3cret_token" }))
      .toEqual({ status: "accepted", value: { allowedUpdates: ["message"] } });
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({
      url: "https://app.example/atum/webhook", secret_token: "s3cret_token", allowed_updates: ["message"],
    });
  });

  it("retries setWebhook once without chip_refresh only on the exact refusal", async () => {
    const refusal = { ok: false, error_code: 400, description: "Bad Request: invalid parameters" };
    const options = { secretToken: "s3cret_token", allowedUpdates: ["message", "chip_dismiss", "chip_refresh"], maxConnections: 4 } as const;
    const { bot, fetch } = setup({ ok: true, result: true });
    fetch.mockResolvedValueOnce(Response.json(refusal, { status: 400 }));
    expect(await bot.setWebhook("https://app.example/hook", options))
      .toEqual({ status: "accepted", value: { allowedUpdates: ["message", "chip_dismiss"] } });
    expect(fetch).toHaveBeenCalledTimes(2);
    const [first, second] = fetch.mock.calls.map(call => JSON.parse(String(call[1]?.body)) as Record<string, unknown>);
    expect(first).toEqual({ url: "https://app.example/hook", secret_token: "s3cret_token",
      allowed_updates: ["message", "chip_dismiss", "chip_refresh"], max_connections: 4 });
    expect(second).toEqual({ ...first, allowed_updates: ["message", "chip_dismiss"] });

    // The same refusal twice is a rejection, never a third request.
    const refused = setup(refusal, 400);
    expect(await refused.bot.setWebhook("https://app.example/hook", options)).toEqual({ status: "rejected", code: 400 });
    expect(refused.fetch).toHaveBeenCalledTimes(2);

    // Without chip_refresh in the request there is nothing to fall back to.
    const plain = setup(refusal, 400);
    expect(await plain.bot.setWebhook("https://app.example/hook", { secretToken: "s3cret_token", allowedUpdates: ["message", "chip_dismiss"] }))
      .toEqual({ status: "rejected", code: 400 });
    expect(plain.fetch).toHaveBeenCalledTimes(1);

    // Any other answer, including another 400, is returned from the first request.
    const uncertain: [unknown, number, unknown][] = [
      [{ ok: false, error_code: 400, description: "Bad Request: webhook url is not allowed" }, 400, { status: "rejected", code: 400 }],
      [{ ok: false, error_code: 409, description: "Conflict: webhook busy" }, 409, { status: "unknown" }],
      [{ ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 3 } }, 429, { status: "rejected", code: 429, retryAfterSeconds: 3 }],
      [{ ok: false, error_code: 503, description: "Service Unavailable" }, 503, { status: "unknown" }],
      [{ ok: true, result: false }, 200, { status: "unknown" }],
    ];
    for (const [body, status, expected] of uncertain) {
      const once = setup(body, status);
      expect(await once.bot.setWebhook("https://app.example/hook", options), String(status)).toEqual(expected);
      expect(once.fetch).toHaveBeenCalledTimes(1);
    }
    const timedOut = setup({});
    timedOut.fetch.mockRejectedValue(new Error("timeout"));
    expect(await timedOut.bot.setWebhook("https://app.example/hook", options)).toEqual({ status: "unknown" });
    expect(timedOut.fetch).toHaveBeenCalledTimes(1);
  });

  it("validates a webhook registration before any request", async () => {
    const { bot, fetch } = setup({ ok: true, result: true });
    const good = { secretToken: "s3cret_token" };
    for (const url of ["", "http://app.example/hook", "https://app.example:8443/hook", "https://user:pw@app.example/hook", "https://app.example/hook#x", "nope"]) {
      await expect(bot.setWebhook(url, good), url).rejects.toThrow(TypeError);
    }
    await expect(bot.setWebhook("https://app.example/hook", { secretToken: "" })).rejects.toThrow(TypeError);
    await expect(bot.setWebhook("https://app.example/hook", { secretToken: "has space" })).rejects.toThrow(TypeError);
    for (const allowedUpdates of [[], ["chip_refresh"], ["message", "message"], ["message", "edited_message"]]) {
      await expect(bot.setWebhook("https://app.example/hook", { ...good, allowedUpdates: allowedUpdates as never }))
        .rejects.toThrow(TypeError);
    }
    for (const maxConnections of [0, 9, 1.5]) {
      await expect(bot.setWebhook("https://app.example/hook", { ...good, maxConnections })).rejects.toThrow(RangeError);
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("reports a binding with the pinned wire shape and decodes every ordered outcome", async () => {
    const linked = wireFixture("report-linked.json");
    const applied = { applied: true, stale: false, duplicate: false, binding_revision: 7, linked: true, link_confirmed: true };
    const { bot, fetch } = setup({ ok: true, result: applied });
    expect(await bot.reportBinding({ userId: 3141592653, state: "linked", reportId: "test-report-000001", reportSeq: 10 })).toEqual({
      status: "accepted",
      value: { applied: true, stale: false, duplicate: false, bindingRevision: 7, linked: true, linkConfirmed: true },
    });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("https://api.atumplatform.com/botfixture/reportBinding");
    expect(JSON.parse(String(init?.body))).toEqual(linked);
    expect(new Headers(init?.headers).has("X-Atum-Idempotency-Key")).toBe(false);
    protocolSchemas?.BotApiMethodRequestSchemas.reportBinding.parse(JSON.parse(String(init?.body)));
    protocolSchemas?.BotApiMethodResponseSchemas.reportBinding.parse({ ok: true, result: applied });

    const stale = setup({ ok: true, result: { ...applied, applied: false, stale: true, link_confirmed: false } });
    expect(await stale.bot.reportBinding({ userId: 32, state: "unlinked", reportId: "report_0123456789", reportSeq: 4 }))
      .toMatchObject({ status: "accepted", value: { stale: true, applied: false, linkConfirmed: false } });

    const conflict = setup({ ok: false, error_code: 409, description: "Conflict: report_seq_conflict" }, 409);
    expect(await conflict.bot.reportBinding({ userId: 32, state: "linked", reportId: "report_0123456789", reportSeq: 4 }))
      .toEqual({ status: "conflict" });
    const otherConflict = setup({ ok: false, error_code: 409, description: "Conflict: busy" }, 409);
    expect(await otherConflict.bot.reportBinding({ userId: 32, state: "linked", reportId: "report_0123456789", reportSeq: 4 }))
      .toEqual({ status: "unknown" });

    // A result that breaks the platform's own invariants is an uncertain outcome, not an accepted one.
    for (const bad of [
      { ...applied, stale: true },
      { ...applied, applied: false },
      { ...applied, linked: false },
      { ...applied, binding_revision: -1 },
    ]) {
      const broken = setup({ ok: true, result: bad });
      expect(await broken.bot.reportBinding({ userId: 32, state: "linked", reportId: "report_0123456789", reportSeq: 4 }))
        .toEqual({ status: "unknown" });
    }
  });

  it("refuses a malformed binding report before any request", async () => {
    const { bot, fetch } = setup({ ok: true, result: {} });
    const good = { userId: 32, state: "linked", reportId: "report_0123456789", reportSeq: 1 } as const;
    await expect(bot.reportBinding({ ...good, userId: 0 })).rejects.toThrow(RangeError);
    await expect(bot.reportBinding({ ...good, userId: 2 ** 52 })).rejects.toThrow(RangeError);
    await expect(bot.reportBinding({ ...good, state: "disconnected" as never })).rejects.toThrow(TypeError);
    await expect(bot.reportBinding({ ...good, reportId: "short" })).rejects.toThrow(TypeError);
    await expect(bot.reportBinding({ ...good, reportSeq: 0 })).rejects.toThrow(RangeError);
    await expect(bot.reportBinding({ ...good, reportSeq: 1.5 })).rejects.toThrow(RangeError);
    const zeroSeq = wireFixture("report-reject-sequence.json");
    await expect(bot.reportBinding({
      userId: zeroSeq.user_id as number, state: zeroSeq.state as "linked",
      reportId: zeroSeq.report_id as string, reportSeq: zeroSeq.report_seq as number,
    })).rejects.toThrow(RangeError);
    expect(fetch).not.toHaveBeenCalled();

    // The app never names a revision: the wire body is built from the four fields only.
    const extra = wireFixture("report-reject-revision.json");
    await bot.reportBinding({ ...good, ...{ binding_revision: extra.binding_revision } });
    expect(Object.keys(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body)) as object).sort())
      .toEqual(["report_id", "report_seq", "state", "user_id"]);
    if (protocolSchemas) {
      expect(() => protocolSchemas.BotApiMethodRequestSchemas.reportBinding.parse(extra)).toThrow();
    }
  });
});

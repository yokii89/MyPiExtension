import { describe, expect, it } from "vitest";
import {
	isModelBusyError,
	isRetryableModelError,
	isThrottled403,
	MODEL_BUSY_CODE,
	parseBusyQueueHint,
	parseRetryAfterMs,
} from "../busyError.ts";
import { assistantMessage, GATEWAY_CONCURRENCY_ERROR } from "./support.ts";

const QUEUED =
	"Qoder model is busy: request queued (10605 CALL_COUNT_LIMIT (premium), 4 ahead, ~30s wait, rate limit, retry-after-ms=30000)";
const ATTEMPTS_EXHAUSTED = "Qoder server error: model is busy (10605 RESOURCE_LIMIT, retryAfterSeconds=30, attempts=3)";
const DELAY_OVER_CAP =
	"Qoder server error: model is busy (10605 RESOURCE_LIMIT, requested delay 30000ms exceeds local cap 5000ms)";
const RAW_ENVELOPE = 'Upstream status 429: {"code":"10605","message":"{\\"isQueued\\":true,\\"waitTime\\":12.5}"}';
const LONG_QUEUED =
	"Qoder model is busy: request queued (10605 CALL_COUNT_LIMIT (p3), 15254 ahead, ~205s wait, rate limit, retry-after-ms=205000)";

describe("parseRetryAfterMs", () => {
	it("reads the wait from every shape the provider prints", () => {
		expect(parseRetryAfterMs(QUEUED)).toBe(30_000);
		expect(parseRetryAfterMs(ATTEMPTS_EXHAUSTED)).toBe(30_000);
		expect(parseRetryAfterMs(DELAY_OVER_CAP)).toBe(30_000);
		expect(parseRetryAfterMs(RAW_ENVELOPE)).toBe(12_500);
	});

	it("prefers an explicit millisecond value over the rounded seconds it also prints", () => {
		expect(parseRetryAfterMs("request queued 10605, ~30s wait, retry-after-ms=45000")).toBe(45_000);
	});

	it("keeps fractional seconds", () => {
		expect(parseRetryAfterMs('model is busy 10605 "retryAfterSeconds":2.5')).toBe(2500);
	});

	it("reads standard Retry-After and snake_case hints", () => {
		expect(parseRetryAfterMs("Qoder API request failed: 503 Service Unavailable, Retry-After: 20")).toBe(20_000);
		expect(parseRetryAfterMs('{"retry_after":"1.5"}')).toBe(1500);
		expect(parseRetryAfterMs("retry_after_ms=2500")).toBe(2500);
		expect(parseRetryAfterMs("7 seconds between messages, Retry-After: 12")).toBe(12_000);
	});

	it("ignores a zero or unparsable wait", () => {
		expect(parseRetryAfterMs("retry-after-ms=0")).toBeUndefined();
		expect(parseRetryAfterMs("model is busy 10605")).toBeUndefined();
		expect(parseRetryAfterMs(undefined)).toBeUndefined();
	});
});

describe("isThrottled403", () => {
	it.each([
		["newapi API error (403): Hourly rate limit exceeded for free models", true],
		["newapi API error (403): Rate limit exceeded for your tier (7 seconds between messages).", true],
		["403: Too many concurrent requests", true],
		[`newapi API error (403): ${GATEWAY_CONCURRENCY_ERROR}`, true],
		["403: gateway_concurrency_limit", true],
		["403: Concurrency limit exceeded for account, please retry later", true],
		[`403: ${GATEWAY_CONCURRENCY_ERROR}; billing error`, false],
		["newapi API error (403): Forbidden", false],
		["403: insufficient_quota (rate limit exceeded)", false],
		["newapi API error (429): Rate limit exceeded", false],
		["newapi API error (503): Service unavailable", false],
	])("classifies %s", (errorMessage, expected) => {
		const message = assistantMessage({ provider: "newapi", stopReason: "error", errorMessage });
		expect(isThrottled403(message)).toBe(expected);
	});
});

describe("isRetryableModelError", () => {
	const failed = (errorMessage: string, stopReason: "error" | "aborted" = "error") =>
		assistantMessage({ stopReason, errorMessage });

	it("recognizes HTTP 503 and related transient provider failures", () => {
		for (const message of [
			"Qoder API request failed: 503 Service Unavailable. Response: upstream busy",
			"Qoder API request failed: 502 Bad Gateway",
			"Upstream status 500: internal error",
			"500 Internal Server Error, retry-after-ms=400",
			"Qoder model is busy: request queued (10605, 403 ahead, ~30s wait)",
			"Upstream status 504: gateway timeout",
			"upstream_error: Upstream request failed",
			"Qoder API request failed: 429 Too Many Requests",
			"overloaded_error: model is overloaded",
			"The service is temporarily unavailable",
			"fetch failed",
			"socket hang up",
			"10605 RESOURCE_LIMIT",
		]) {
			expect(isRetryableModelError(failed(message)), message).toBe(true);
		}
	});

	it.each([
		GATEWAY_CONCURRENCY_ERROR,
		`模型调用失败${GATEWAY_CONCURRENCY_ERROR}`,
		"gateway_concurrency_limit",
		"Concurrency limit exceeded for account, please retry later",
		'{"error":{"code":"gateway_concurrency_limit","message":"Please retry later"}}',
	])("retries gateway concurrency limits with or without an HTTP status: %s", (errorMessage) => {
		const message = failed(errorMessage);
		for (const status of [undefined, 403, 429, 503]) {
			expect(isRetryableModelError(message, status), `status ${status}`).toBe(true);
		}
		expect(message.errorMessage).toBe(errorMessage);
	});

	it.each([
		"invalid API key",
		"insufficient_quota",
		"billing error",
		"out of budget",
		"quota exceeded",
		"context_length_exceeded",
	])("keeps permanent failure exclusions for concurrency errors: %s", (denial) => {
		for (const status of [undefined, 403, 503]) {
			expect(isRetryableModelError(failed(`${GATEWAY_CONCURRENCY_ERROR}; ${denial}`), status)).toBe(false);
		}
	});

	it.each([400, 401])("keeps HTTP %s denials terminal even with concurrency wording", (status) => {
		expect(isRetryableModelError(failed(GATEWAY_CONCURRENCY_ERROR), status)).toBe(false);
		expect(isRetryableModelError(failed(`HTTP ${status}: ${GATEWAY_CONCURRENCY_ERROR}`))).toBe(false);
	});

	it("leaves deterministic failures alone", () => {
		for (const message of [
			"Qoder API request failed: 400 Bad Request",
			"Qoder API request failed: 401 Unauthorized",
			"Qoder API request failed: 400 Bad Request: upstream_error: Upstream request failed",
			"HTTP 401: Upstream request failed",
			"403: Forbidden: Upstream request failed",
			"500: context_length_exceeded",
			"500: check your billing plan",
			"newapi API error (403): [Upstream service] Forbidden",
			"newapi API error (403): invalid API key",
			"403: insufficient_quota (rate limit exceeded)",
			"insufficient_quota: check your billing plan",
			"context_length_exceeded: 128000 max",
			"Unknown Qoder model id: not-a-model",
		]) {
			expect(isRetryableModelError(failed(message)), message).toBe(false);
		}
	});

	it("preserves a leading Qoder code when a transport status is available", () => {
		expect(isRetryableModelError(failed("10605 RESOURCE_LIMIT"), 409)).toBe(true);
	});

	it.each(["2026110610605789abc", "req-10605-abc", "req.10605.abc", "10605"])(
		"does not treat NewAPI request ID %s as a queued request",
		(id) => {
			const errorMessage = `newapi API error (404): Model not found (request id: ${id})`;
			expect(isModelBusyError(errorMessage)).toBe(false);
			expect(
				isRetryableModelError(assistantMessage({ provider: "newapi", stopReason: "error", errorMessage })),
			).toBe(false);
		},
	);

	it("never retries an aborted response, even when its text looks transient", () => {
		expect(isRetryableModelError(failed(GATEWAY_CONCURRENCY_ERROR, "aborted"))).toBe(false);
		expect(isRetryableModelError(failed("403: Too many concurrent requests", "aborted"))).toBe(false);
		expect(isRetryableModelError(failed("Qoder API request failed: 503 Service Unavailable", "aborted"))).toBe(false);
	});
});

describe("parseBusyQueueHint", () => {
	it("reads the announced wait and the queue position together", () => {
		expect(parseBusyQueueHint(QUEUED)).toEqual({ waitMs: 30_000, ahead: 4 });
		expect(parseBusyQueueHint(LONG_QUEUED)).toEqual({ waitMs: 205_000, ahead: 15_254 });
	});

	it("leaves the position out when the failure does not report one", () => {
		expect(parseBusyQueueHint(ATTEMPTS_EXHAUSTED)).toEqual({ waitMs: 30_000, ahead: undefined });
		expect(parseBusyQueueHint(RAW_ENVELOPE)).toEqual({ waitMs: 12_500, ahead: undefined });
	});

	it("keeps a position that is only worth waiting for when it is a number", () => {
		expect(parseBusyQueueHint("request queued, 1,024 ahead, retry-after-ms=9000")).toEqual({
			waitMs: 9_000,
			ahead: 1_024,
		});
		expect(parseBusyQueueHint(undefined)).toEqual({ waitMs: undefined, ahead: undefined });
	});
});

describe("isModelBusyError", () => {
	it("recognizes the saturated-model failures worth waiting for", () => {
		for (const message of [QUEUED, ATTEMPTS_EXHAUSTED, DELAY_OVER_CAP, RAW_ENVELOPE]) {
			expect(isModelBusyError(message), message).toBe(true);
		}
	});

	it.each([
		"10605",
		"10605 RESOURCE_LIMIT",
		"Qoder error code 10605",
		'{"code":"10605"}',
		'{"code":10605}',
		String.raw`{"message":"{\"code\":\"10605\"}"}`,
	])("accepts a Qoder code without a wait hint in %s", (message) => {
		expect(isModelBusyError(message)).toBe(true);
	});

	it.each(["10605-abc", "code=10605.abc", '{"request_id":"10605"}', "10605abc", "106050"])(
		"ignores unrelated fields and longer tokens in %s",
		(message) => {
			expect(isModelBusyError(message)).toBe(false);
		},
	);

	it("recognizes a busy sentence that only carries a wait hint", () => {
		expect(isModelBusyError("Server is request queued, retry-after-ms=8000")).toBe(true);
	});

	it("leaves failures a wait cannot fix alone", () => {
		expect(isModelBusyError("Qoder API request failed: 502 Bad Gateway")).toBe(false);
		expect(isModelBusyError("insufficient_quota: check your billing plan")).toBe(false);
		expect(isModelBusyError("context_length_exceeded: 128000 max")).toBe(false);
		expect(isModelBusyError("request queued")).toBe(false);
		expect(isModelBusyError(undefined)).toBe(false);
		expect(isModelBusyError("")).toBe(false);
	});

	it("still classifies a rejection that arrived after partial output", () => {
		// Not retryable in practice — the caller never asks, because content already committed.
		expect(
			isModelBusyError(`Qoder model rejected the request after partial output (${MODEL_BUSY_CODE} RESOURCE_LIMIT)`),
		).toBe(true);
	});
});

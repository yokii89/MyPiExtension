import { getApiProvider } from "@earendil-works/pi-ai/compat";
import { describe, expect, it, vi } from "vitest";
import { createBusyRetryPlanner } from "../policy.ts";
import { createBusyRetryStreamFn, type ProviderStreamSimple } from "../retryStream.ts";
import { collect, eventTypes, GATEWAY_CONCURRENCY_ERROR, rejectedStream, streamArgs, textStream } from "./support.ts";

function withPlanner(delegate: ProviderStreamSimple) {
	const planner = createBusyRetryPlanner();
	const waits: number[] = [];
	const stream = createBusyRetryStreamFn({
		delegate,
		plan: planner.plan,
		wait: async (ms) => {
			waits.push(ms);
		},
	});
	return { stream, waits };
}

describe("provider response handling", () => {
	it.each(["openai-completions", "openai-responses"])("reads real NewAPI %s failure headers offline", async (api) => {
		const adapter = getApiProvider(api);
		if (!adapter) throw new Error(`Missing ${api} adapter`);
		const model = {
			...streamArgs[0],
			api,
			provider: "newapi",
			baseUrl: "https://test.invalid/v1",
			contextWindow: 8192,
			maxTokens: 1024,
			reasoning: false,
			input: ["text" as const],
		};
		const fetch = vi
			.fn<typeof globalThis.fetch>()
			.mockResolvedValueOnce(
				Response.json({ error: { message: "Busy" } }, { status: 429, headers: { "Retry-After": "12" } }),
			)
			.mockResolvedValueOnce(Response.json({ error: { message: "Internal Server Error" } }, { status: 500 }))
			.mockResolvedValueOnce(
				Response.json(
					{ error: { code: "gateway_concurrency_limit", message: GATEWAY_CONCURRENCY_ERROR } },
					{ status: 403, headers: { "Retry-After": "15" } },
				),
			)
			.mockResolvedValueOnce(
				Response.json({ error: { message: "Forbidden" } }, { status: 403, headers: { "Retry-After": "10" } }),
			);
		const { stream, waits } = withPlanner(adapter.streamSimple);
		const { events, message } = await collect(stream(model, streamArgs[1], { fetch, apiKey: "mock", maxRetries: 0 }));
		expect(fetch).toHaveBeenCalledTimes(4);
		expect(waits).toEqual([12_000, 60_000, 15_000]);
		expect(eventTypes(events)).toEqual(["error"]);
		expect(message.errorMessage).toContain("Forbidden");
	});

	it("preserves the response callback and prioritizes the latest Qoder response headers", async () => {
		const onResponse = vi.fn();
		const response = { status: 503, headers: { "Retry-After": "18", "Retry-After-Ms": "12500" } };
		let attempts = 0;
		const { stream, waits } = withPlanner((model, _context, options) => {
			if (attempts++ > 0) return textStream();
			options?.onResponse?.(response, model);
			return rejectedStream("Qoder API request failed: 503, Retry-After: 10");
		});
		const { message } = await collect(stream(streamArgs[0], streamArgs[1], { onResponse }));
		expect(onResponse).toHaveBeenCalledExactlyOnceWith(response, streamArgs[0]);
		expect(waits).toEqual([12_500]);
		expect(message.stopReason).toBe("stop");
	});

	it("uses a thrown HTTP status and headers even without a status in the message", async () => {
		let attempts = 0;
		const { stream, waits } = withPlanner(() => {
			if (attempts++ === 0) {
				throw Object.assign(new Error("Busy"), { status: 503, headers: new Headers({ "Retry-After": "90" }) });
			}
			throw Object.assign(new Error("Upstream request failed"), { status: 401 });
		});
		const { message } = await collect(stream(...streamArgs));
		expect(waits).toEqual([90_000]);
		expect(message.errorMessage).toBe("Upstream request failed");
	});

	it("declines a server minimum that exceeds the run budget", async () => {
		const { stream, waits } = withPlanner((model, _context, options) => {
			options?.onResponse?.({ status: 429, headers: { "retry-after": "300" } }, model);
			return rejectedStream("429 Too Many Requests");
		});
		const { message } = await collect(stream(...streamArgs));
		expect(waits).toEqual([]);
		expect(message.errorMessage).toBe("429 Too Many Requests");
	});
});

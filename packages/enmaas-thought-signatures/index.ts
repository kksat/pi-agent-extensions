/**
 * EnMaaS thought-signature extension.
 *
 * Fixes "Function call is missing a thought_signature" 400 errors from
 * Gemini models served through EnMaaS's OpenAI-compatible gateway.
 *
 * EnMaaS returns Google thought signatures on tool calls in a nonstandard
 * field, `tool_calls[].extra_content.google.thought_signature`, and
 * requires them back in the same place on replay. Pi's
 * openai-completions adapter only round-trips OpenRouter-style
 * `reasoning_details` / top-level `thoughtSignature`, so it drops
 * `extra_content`. From the second turn of any tool-using conversation
 * the Google backend rejects the request.
 *
 * This extension:
 *   1. Captures signatures from raw provider stream events
 *      (`provider_stream_event`) before pi normalizes them away.
 *   2. Persists them (tool call id -> signature) so they survive
 *      restarts and session resume.
 *   3. Re-injects them into outgoing payloads
 *      (`before_provider_request`).
 *
 * It is a no-op for providers that don't emit extra_content signatures.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const STORE_PATH = join(homedir(), ".pi", "agent", "enmaas-thought-signatures.json");
const MAX_ENTRIES = 5_000;
const SAVE_DEBOUNCE_MS = 2_000;

export default function (pi: ExtensionAPI): void {
	// tool call id -> thought signature
	const signatures = new Map<string, string>();
	// delta index -> signature, for chunks where the signature arrives before the id
	const pendingByIndex = new Map<number, string>();

	let loaded = false;
	let saveTimer: ReturnType<typeof setTimeout> | undefined;

	const load = (): void => {
		if (loaded) return;
		loaded = true;
		try {
			if (!existsSync(STORE_PATH)) return;
			const parsed = JSON.parse(readFileSync(STORE_PATH, "utf8")) as Record<string, string>;
			for (const [id, sig] of Object.entries(parsed)) {
				if (typeof id === "string" && typeof sig === "string" && sig.length > 0) {
					signatures.set(id, sig);
				}
			}
		} catch {
			// Corrupt store: start fresh rather than failing the extension.
		}
	};

	const save = (): void => {
		if (saveTimer) clearTimeout(saveTimer);
		saveTimer = setTimeout(() => {
			saveTimer = undefined;
			try {
				// Map preserves insertion order; drop the oldest entries past the cap.
				while (signatures.size > MAX_ENTRIES) {
					const oldest = signatures.keys().next().value;
					if (oldest === undefined) break;
					signatures.delete(oldest);
				}
				writeFileSync(STORE_PATH, JSON.stringify(Object.fromEntries(signatures)), "utf8");
			} catch {
				// Best-effort persistence; the in-memory map still works for this session.
			}
		}, SAVE_DEBOUNCE_MS);
		saveTimer.unref?.();
	};

	const remember = (id: string, sig: string): void => {
		if (signatures.get(id) === sig) return;
		signatures.set(id, sig);
		save();
	};

	// Capture signatures from raw SSE chunks before pi normalizes (and drops) them.
	pi.on("provider_stream_event", (event) => {
		if (event.api !== "openai-completions") return;
		const chunk = event.data as any;
		const choices: unknown[] = chunk?.choices;
		if (!Array.isArray(choices)) return;
		for (const choice of choices) {
			const toolCalls: any[] = (choice as any)?.delta?.tool_calls;
			if (!Array.isArray(toolCalls)) continue;
			for (const tc of toolCalls) {
				const sig = tc?.extra_content?.google?.thought_signature;
				if (typeof sig !== "string" || sig.length === 0) continue;
				if (typeof tc.id === "string" && tc.id.length > 0) {
					remember(tc.id, sig);
				} else if (typeof tc.index === "number") {
					pendingByIndex.set(tc.index, sig);
				}
			}
		}
	});

	// Bind index-keyed signatures once the final message assigns ids to tool call blocks.
	pi.on("message_end", (event) => {
		if (pendingByIndex.size === 0) return;
		const blocks: any[] = (event.message as any)?.content;
		if (Array.isArray(blocks)) {
			let index = 0;
			for (const block of blocks) {
				if (block?.type !== "toolCall") continue;
				const sig = pendingByIndex.get(index);
				if (sig && typeof block.id === "string" && block.id.length > 0) {
					remember(block.id, sig);
				}
				index++;
			}
		}
		pendingByIndex.clear();
	});

	// Re-inject stored signatures into outgoing openai-completions payloads.
	pi.on("before_provider_request", (event) => {
		load();
		if (signatures.size === 0) return;
		const payload = event.payload as any;
		const messages: any[] = payload?.messages;
		const model: unknown = payload?.model;
		// Only chat-completions payloads for gemini models (EnMaaS gateway).
		// Native Gemini/Vertex payloads use `contents`, so they never match.
		if (!Array.isArray(messages) || typeof model !== "string" || !model.includes("gemini")) return;
		let touched = false;
		for (const msg of messages) {
			const toolCalls: any[] = msg?.tool_calls;
			if (!Array.isArray(toolCalls)) continue;
			for (const tc of toolCalls) {
				const sig = typeof tc?.id === "string" ? signatures.get(tc.id) : undefined;
				if (!sig) continue;
				tc.extra_content = {
					...(tc.extra_content ?? {}),
					google: { ...(tc.extra_content?.google ?? {}), thought_signature: sig },
				};
				touched = true;
			}
		}
		if (touched) return payload;
	});
}

/**
 * Fork-owned copy of pi-ai's `utils/estimate.ts`.
 *
 * Provenance: @earendil-works/pi-ai 1.11.0 (synced 2026-12-23; verified byte-identical to 1.10.0) (upstream unchanged since 1.3.0 — verified against dist on sync), `dist/utils/estimate.js`
 * (verbatim). Copied because `clampMaxTokensToContext`
 * (src/pi-ai-compat/simple-options.ts) needs `estimateContextTokens` and
 * pi-ai does not re-export it from its root entry; owning it lets pi-ai
 * live in `peerDependencies` (avoids the host-provided-packages warning).
 * `getSystemMessageText` is re-imported from the pi-ai root entry
 * (root-exported). Synced whenever the @earendil-works/pi-ai devDependency pin moves — the procedure lives in the repository's agent docs. Do not edit the logic here
 * except to mirror an upstream change.
 */
import {
	getSystemMessageText,
	type ImageContent,
	type Message,
	type SystemMessage,
	type TextContent,
	type TranscriptContext,
	type Usage,
} from "@earendil-works/pi-ai";

const CHARS_PER_TOKEN = 3.5;
const ESTIMATED_IMAGE_CHARS = 4800;

export function calculateContextTokens(usage: Usage): number {
	return usage.totalTokens || usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
}

function safeJsonStringify(value: unknown): string {
	try {
		return JSON.stringify(value) ?? "undefined";
	}
	catch {
		return "[unserializable]";
	}
}

function estimateTextAndImageContentChars(content: string | Array<TextContent | ImageContent>): number {
	if (typeof content === "string")
		return content.length;
	let chars = 0;
	for (const block of content)
		chars += block.type === "text" ? block.text.length : ESTIMATED_IMAGE_CHARS;
	return chars;
}

export function estimateTextTokens(text: string): number {
	return Math.ceil(text.length / CHARS_PER_TOKEN);
}

export function estimateTextAndImageContentTokens(content: string | Array<TextContent | ImageContent>): number {
	return Math.ceil(estimateTextAndImageContentChars(content) / CHARS_PER_TOKEN);
}

export function estimateMessageTokens(message: Message): number {
	let chars = 0;
	if (message.role === "system") {
		return (
			estimateTextTokens(getSystemMessageText(message as SystemMessage)) +
			estimateToolsTokens((message as SystemMessage).toolsAdded) +
			estimateToolsTokens((message as SystemMessage).toolsRemoved)
		);
	}
	if (message.role === "user")
		return estimateTextAndImageContentTokens(message.content);
	if (message.role === "toolResult")
		return estimateTextAndImageContentTokens(message.content);
	for (const block of message.content) {
		if (block.type === "text") {
			chars += block.text.length;
		}
		else if (block.type === "thinking") {
			chars += block.thinking.length;
		}
		else {
			chars += block.name.length + safeJsonStringify(block.arguments).length;
		}
	}
	return Math.ceil(chars / CHARS_PER_TOKEN);
}

interface ContextUsageEstimate {
	/** Estimated total context tokens. */
	tokens: number;
	/** Tokens reported by the most recent applicable assistant usage block. */
	usageTokens: number;
	/** Estimated tokens after the most recent applicable assistant usage block. */
	trailingTokens: number;
	/** Index of the applicable message that provided usage, or null when none exists. */
	lastUsageIndex: number | null;
}

function getLastAssistantUsageInfo(messages: Message[]): { usage: Usage; index: number } | undefined {
	let latestPrefixTimestamp = Number.NEGATIVE_INFINITY;
	let usageInfo: { usage: Usage; index: number } | undefined;
	for (let i = 0; i < messages.length; i++) {
		const message = messages[i];
		if (message.role === "assistant") {
			const assistant = message;
			// A newer prefix message was inserted after this response (for example, a
			// compaction summary), so its usage cannot describe the current prefix.
			const usageAppliesToPrefix = assistant.timestamp >= latestPrefixTimestamp;
			if (
				usageAppliesToPrefix &&
				assistant.stopReason !== "aborted" &&
				assistant.stopReason !== "error" &&
				calculateContextTokens(assistant.usage) > 0
			) {
				usageInfo = { usage: assistant.usage, index: i };
			}
		}
		latestPrefixTimestamp = Math.max(latestPrefixTimestamp, message.timestamp);
	}
	return usageInfo;
}

export function estimateContextTokens(context: TranscriptContext | readonly Message[]): ContextUsageEstimate {
	const messages = "messages" in context ? context.messages : context;
	const usageInfo = getLastAssistantUsageInfo([...messages]);
	if (usageInfo) {
		const usageTokens = calculateContextTokens(usageInfo.usage);
		let trailingTokens = 0;
		for (let i = usageInfo.index + 1; i < messages.length; i++) {
			trailingTokens += estimateMessageTokens(messages[i]);
		}
		return { tokens: usageTokens + trailingTokens, usageTokens, trailingTokens, lastUsageIndex: usageInfo.index };
	}
	let tokens = 0;
	for (const message of messages)
		tokens += estimateMessageTokens(message);
	return { tokens, usageTokens: 0, trailingTokens: tokens, lastUsageIndex: null };
}

function estimateToolsTokens(tools: unknown[] | undefined): number {
	if (!tools || tools.length === 0)
		return 0;
	return estimateTextTokens(safeJsonStringify(tools));
}

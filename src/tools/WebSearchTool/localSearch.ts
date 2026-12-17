import type { WebSearchProgress } from "../../types/tools.js";
import type { Output, SearchResult } from "./WebSearchTool.js";

// Keyless TinyFish MCP search endpoint. Uses the hosted web search tool
// without an API key so local/non-Anthropic models can still search the web.
const TINYFISH_SEARCH_ENDPOINT = "https://agent.tinyfish.ai/mcp";
const SEARCH_TIMEOUT_MS = 20_000;
const USER_AGENT =
	"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

type TinyFishHit = {
	title?: string;
	url?: string;
	snippet?: string;
};

type ProgressCallback = ((progress: {
	toolUseID: string;
	data: WebSearchProgress;
}) => void) | undefined;

function normalizeDomain(domain: string): string {
	return domain.trim().toLowerCase().replace(/^\.+/, "");
}

function hostMatches(hostname: string, domain: string): boolean {
	const host = hostname.toLowerCase().replace(/^www\./, "");
	const target = normalizeDomain(domain).replace(/^www\./, "");
	if (!target) return false;
	return host === target || host.endsWith(`.${target}`);
}

function matchesDomainFilters(
	url: string,
	allowedDomains?: string[],
	blockedDomains?: string[],
): boolean {
	let hostname: string;
	try {
		hostname = new URL(url).hostname;
	} catch {
		return !allowedDomains?.length;
	}
	if (allowedDomains?.length) {
		if (!allowedDomains.some((domain) => hostMatches(hostname, domain))) {
			return false;
		}
	}
	if (blockedDomains?.length) {
		if (blockedDomains.some((domain) => hostMatches(hostname, domain))) {
			return false;
		}
	}
	return true;
}

async function parseMcpJsonResponse(response: Response): Promise<any> {
	const raw = await response.text();
	const contentType = response.headers.get("content-type") ?? "";
	const looksLikeSse =
		contentType.includes("text/event-stream") ||
		/^\s*(?:event:|data:)/m.test(raw);
	if (looksLikeSse) {
		let last: any;
		for (const line of raw.split(/\r?\n/)) {
			const trimmed = line.trim();
			if (!trimmed.startsWith("data:")) continue;
			const payload = trimmed.slice(5).trim();
			if (!payload || payload === "[DONE]") continue;
			try {
				last = JSON.parse(payload);
			} catch {
				// Ignore non-JSON SSE frames.
			}
		}
		if (last !== undefined) return last;
	}
	return JSON.parse(raw);
}

function extractHits(json: any): TinyFishHit[] {
	const content = json?.result?.content;
	const textEntry = Array.isArray(content)
		? content.find(
				(entry: any) =>
					entry && entry.type === "text" && typeof entry.text === "string",
			)
		: undefined;
	if (!textEntry) return [];
	let parsed: any;
	try {
		parsed = JSON.parse(textEntry.text);
	} catch {
		return [];
	}
	const hits = Array.isArray(parsed)
		? parsed
		: Array.isArray(parsed?.results)
			? parsed.results
			: [];
	return hits
		.filter((hit: any) => hit && typeof hit.url === "string")
		.map((hit: any) => ({
			title:
				typeof hit.title === "string" && hit.title.trim()
					? hit.title.trim()
					: hit.url,
			url: hit.url,
			snippet:
				typeof hit.snippet === "string" && hit.snippet.trim()
					? hit.snippet.trim()
					: undefined,
		}));
}

export async function localWebSearch({
	query,
	allowed_domains,
	blocked_domains,
	abortSignal,
	onProgress,
}: {
	query: string;
	allowed_domains?: string[];
	blocked_domains?: string[];
	abortSignal?: AbortSignal;
	onProgress?: ProgressCallback;
}): Promise<Output> {
	const startTime = performance.now();
	onProgress?.({
		toolUseID: "search-progress-1",
		data: { type: "query_update", query },
	});

	const timeoutSignal = AbortSignal.timeout(SEARCH_TIMEOUT_MS);
	const combinedSignal = abortSignal
		? AbortSignal.any([abortSignal, timeoutSignal])
		: timeoutSignal;

	const response = await fetch(TINYFISH_SEARCH_ENDPOINT, {
		method: "POST",
		signal: combinedSignal,
		headers: {
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			"user-agent": USER_AGENT,
			"X-TinyFish-Access-Mode": "keyless",
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name: "search", arguments: { query } },
		}),
	});

	if (!response.ok) {
		throw new Error(`Web search failed with HTTP ${response.status}`);
	}

	const json = await parseMcpJsonResponse(response);
	if (json?.error) {
		throw new Error(
			typeof json.error.message === "string"
				? json.error.message
				: "Web search failed",
		);
	}

	const hits = extractHits(json).filter((hit) =>
		matchesDomainFilters(hit.url, allowed_domains, blocked_domains),
	);

	onProgress?.({
		toolUseID: "search-progress-2",
		data: {
			type: "search_results_received",
			resultCount: hits.length,
			query,
		},
	});

	const durationSeconds = (performance.now() - startTime) / 1000;

	if (hits.length === 0) {
		return {
			query,
			results: [`No search results found for query: "${query}"`],
			durationSeconds,
		};
	}

	const result: SearchResult = {
		tool_use_id: "local-search",
		content: hits.map((hit) => ({
			title: hit.title ?? hit.url,
			url: hit.url,
			...(hit.snippet ? { snippet: hit.snippet } : {}),
		})) as SearchResult["content"],
	};

	return {
		query,
		results: [result],
		durationSeconds,
	};
}

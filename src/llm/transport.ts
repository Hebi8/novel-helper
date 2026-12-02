// Pluggable HTTP streaming transport for LLM requests.
// Node/Electron uses global `fetch`; iOS WKWebView supplies a native URLSession
// transport over the JS-Swift bridge so SSE calls bypass WebView CORS limits.

export interface HttpStreamRequest {
	url: string;
	method?: string;
	headers: Record<string, string>;
	body: string;
	signal: AbortSignal;
}

export interface HttpStreamResponse {
	status: number;
	body: ReadableStream<Uint8Array>;
	text(): Promise<string>;
}

export type HttpStreamTransport = (request: HttpStreamRequest) => Promise<HttpStreamResponse>;

export const fetchStreamTransport: HttpStreamTransport = async (request) => {
	const response = await fetch(request.url, {
		method: request.method ?? 'POST',
		headers: request.headers,
		body: request.body,
		signal: request.signal,
	});
	const body =
		response.body ??
		new ReadableStream<Uint8Array>({
			start(controller) {
				controller.close();
			},
		});
	return {
		status: response.status,
		body,
		text: () => response.text(),
	};
};

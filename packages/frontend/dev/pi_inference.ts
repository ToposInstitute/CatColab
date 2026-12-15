import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Api, Context, Message, Model } from "@earendil-works/pi-ai";
import type { ChatCompletionCreateParamsStreaming } from "openai/resources/chat/completions";
import type { Plugin } from "vite";

const provider = "openai-codex";
const endpoint = "/__local_pi/chat/completions";

/** Adapts the text and function-call transcript used by CatColab to Pi's model API. */
export function piContext(
    request: ChatCompletionCreateParamsStreaming,
    model: Pick<Model<Api>, "api" | "provider" | "id">,
): Context {
    if (request.stream !== true || !Array.isArray(request.messages)) {
        throw new Error("Expected a streaming chat request.");
    }
    const timestamp = Date.now();
    const messages = request.messages.map((message): Message => {
        const content = message.content ?? "";
        if (typeof content !== "string") {
            throw new Error("Local Pi inference supports only text messages.");
        }
        switch (message.role) {
            case "system":
            case "user":
                return { role: message.role, content, timestamp };
            case "assistant":
                return {
                    role: "assistant",
                    content: [
                        ...(content ? [{ type: "text" as const, text: content }] : []),
                        ...(message.tool_calls ?? []).map((call) => {
                            if (call.type !== "function" || call.function.name !== "contextExec") {
                                throw new Error("Unexpected tool in transcript.");
                            }
                            return {
                                type: "toolCall" as const,
                                id: call.id,
                                name: call.function.name,
                                arguments: JSON.parse(call.function.arguments),
                            };
                        }),
                    ],
                    api: model.api,
                    provider: model.provider,
                    model: model.id,
                    usage: {
                        input: 0,
                        output: 0,
                        cacheRead: 0,
                        cacheWrite: 0,
                        totalTokens: 0,
                        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                    },
                    stopReason: message.tool_calls?.length ? "toolUse" : "stop",
                    timestamp,
                };
            case "tool":
                return {
                    role: "toolResult",
                    toolCallId: message.tool_call_id,
                    toolName: "contextExec",
                    content: [{ type: "text", text: content }],
                    isError: false,
                    timestamp,
                };
            default:
                throw new Error("Unexpected role in transcript.");
        }
    });
    const tools = request.tools?.map((tool) => {
        if (tool.type !== "function" || tool.function.name !== "contextExec") {
            throw new Error("Unexpected tool declaration.");
        }
        return {
            name: tool.function.name,
            description: tool.function.description ?? "",
            parameters: tool.function.parameters ?? {},
        };
    });
    return { messages, tools };
}

function sendError(res: ServerResponse, status: number, message: string) {
    if (res.destroyed) {
        return;
    }
    if (res.headersSent) {
        res.end(`data: ${JSON.stringify({ error: { message } })}\n\n`);
    } else {
        res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify({ error: { message } }));
    }
}

async function readChatRequest(req: IncomingMessage): Promise<ChatCompletionCreateParamsStreaming> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > 8 * 1024 * 1024) {
            throw new Error("Request too large.");
        }
        chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

/** Single-user development route. Uses Pi's model runtime, not its agent or tools. */
export function localPiInference(): Plugin {
    return {
        name: "catcolab-local-pi-inference",
        apply: "serve",
        async configureServer(server) {
            if (server.config.server.host !== "127.0.0.1" || server.config.server.https) {
                throw new Error("Local Pi inference requires Vite --host 127.0.0.1 over HTTP.");
            }
            const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
            const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
            const modelId = process.env.CATCOLAB_PI_MODEL ?? "gpt-5.6-luna";
            const model = runtime.getPhysicalModel(provider, modelId);
            if (!model || model.api !== "openai-codex-responses") {
                throw new Error(
                    `No Pi ${provider} model named ${modelId}. Check CATCOLAB_PI_MODEL.`,
                );
            }

            server.config.logger.info(`Local Pi inference enabled (${provider}/${model.id}).`);
            server.middlewares.use(async (req, res, next) => {
                if (req.url !== endpoint) {
                    return next();
                }
                const port = req.socket.localPort;
                const host = req.headers.host;
                const loopbackUrl = `http://127.0.0.1:${port}`;
                if (
                    req.socket.remoteAddress !== "127.0.0.1" ||
                    (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`)
                ) {
                    return sendError(
                        res,
                        403,
                        `Open CatColab directly at ${loopbackUrl} to use local Pi.`,
                    );
                }
                if (
                    req.headers.origin !== `http://${host}` ||
                    req.headers["sec-fetch-site"] === "cross-site"
                ) {
                    return sendError(
                        res,
                        403,
                        `Local Pi requires a same-origin request. Open ${loopbackUrl} in its own tab.`,
                    );
                }
                if (
                    req.method !== "POST" ||
                    req.headers["content-type"]?.split(";")[0] !== "application/json"
                ) {
                    return sendError(res, 400, "Local Pi expects a JSON POST request.");
                }

                const abort = new AbortController();
                res.once("close", () => abort.abort());
                let context: Context;
                try {
                    context = piContext(await readChatRequest(req), model);
                } catch {
                    return sendError(res, 400, "Invalid local Pi chat request.");
                }
                try {
                    if (
                        (await runtime.checkAuth(provider, { signal: abort.signal }))?.type !==
                        "oauth"
                    ) {
                        return sendError(
                            res,
                            503,
                            "Sign into OpenAI Codex using Pi's /login first.",
                        );
                    }
                    const events = runtime.streamSimple(model, context, {
                        signal: abort.signal,
                        transport: "sse",
                        onPayload: (payload) => ({
                            ...(payload as object),
                            parallel_tool_calls: false,
                        }),
                    });
                    const id = `chatcmpl-${randomUUID()}`;
                    const created = Math.floor(Date.now() / 1000);
                    const chunk = (delta: object, finish_reason: string | null = null) => {
                        res.write(
                            `data: ${JSON.stringify({
                                id,
                                created,
                                model: model.id,
                                object: "chat.completion.chunk",
                                choices: [{ index: 0, delta, finish_reason }],
                            })}\n\n`,
                        );
                    };
                    let toolIndex = 0;
                    for await (const event of events) {
                        if (abort.signal.aborted) {
                            break;
                        }
                        switch (event.type) {
                            case "start":
                                res.writeHead(200, {
                                    "Content-Type": "text/event-stream",
                                    "Cache-Control": "no-store",
                                });
                                chunk({ role: "assistant" });
                                break;
                            case "text_delta":
                                chunk({ content: event.delta });
                                break;
                            case "thinking_delta":
                                chunk({ reasoning: event.delta });
                                break;
                            case "toolcall_end": {
                                const call = event.toolCall;
                                chunk({
                                    tool_calls: [
                                        {
                                            index: toolIndex++,
                                            id: call.id,
                                            type: "function",
                                            function: {
                                                name: call.name,
                                                arguments: JSON.stringify(call.arguments),
                                            },
                                        },
                                    ],
                                });
                                break;
                            }
                            case "done":
                                chunk({}, event.reason === "toolUse" ? "tool_calls" : event.reason);
                                res.end("data: [DONE]\n\n");
                                return;
                            case "error":
                                throw new Error("Pi inference stream failed.");
                        }
                    }
                    if (!abort.signal.aborted) {
                        throw new Error("Pi inference stream ended unexpectedly.");
                    }
                } catch {
                    sendError(
                        res,
                        502,
                        "Pi OpenAI inference failed. Check your Pi login, model, and subscription limits.",
                    );
                }
            });
        },
    };
}

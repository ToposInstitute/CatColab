import OpenAI from "openai";
import type {
    ChatCompletionAssistantMessageParam,
    ChatCompletionMessageParam,
    ChatCompletionSystemMessageParam,
    ChatCompletionToolMessageParam,
    ChatCompletionUserMessageParam,
} from "openai/resources/chat/completions";

import { type ContextExecScope, type EvalResult, contextExec } from "./context_exec";
import { SYSTEM_PROMPT } from "./system_prompt";

const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";

export type InferenceClient = OpenAI;
/** Default LLM used for newly created CatColab conversations. */
export const DEFAULT_LLM_MODEL = "z-ai/glm-5.3";

/** Maximum provider requests made while resolving one inference attempt. */
const MAX_PROVIDER_REQUESTS_PER_ATTEMPT = 32;

const EMPTY_FILES = Object.freeze(Object.create(null)) as Readonly<Record<string, string>>;

/** Message in the transcript sent for an inference request. */
export type ChatTranscriptMessage =
    | ChatCompletionSystemMessageParam
    | ChatCompletionUserMessageParam
    | ChatCompletionAssistantMessageParam
    | ChatCompletionToolMessageParam;

/** Ephemeral transcript sent for an inference request. */
export type ChatTranscript = ChatTranscriptMessage[];

/** Assistant or tool message newly generated during one inference attempt. */
export type GeneratedChatMessage =
    | ChatCompletionAssistantMessageParam
    | ChatCompletionToolMessageParam;

/** Why an inference attempt stopped producing provider responses. */
export type ChatTurnTermination =
    | { tag: "FinalResponse" }
    | { tag: "ProviderRequestLimit" }
    | { tag: "IncompleteResponse"; reason: string };

/** Completed inference output, not including the request transcript. */
export type ChatTurnResult = {
    content: string;
    generatedMessageDelta: GeneratedChatMessage[];
    termination: ChatTurnTermination;
};

/** Event emitted while an inference attempt runs. */
export type ChatTurnEvent =
    | { tag: "Streaming"; snapshot: string }
    | { tag: "Reasoning"; snapshot: string }
    | { tag: "RunTool"; code: string }
    | { tag: "ToolResult"; code: string; result: EvalResult };

/** Create an inference client, defaulting to OpenRouter. */
export function createInferenceClient(
    apiKey: string,
    baseURL = OPENROUTER_BASE_URL,
): InferenceClient {
    return new OpenAI({
        baseURL,
        apiKey,
        dangerouslyAllowBrowser: true,
    });
}

/** Inputs for running one inference attempt. */
export type ChatTurnArgs = {
    /** Client used to send inference requests. */
    client: InferenceClient;
    /** Complete, ephemeral conversation history sent to the model. */
    transcript: readonly ChatTranscriptMessage[];
    /** Local bindings, read before each contextExec call. */
    scope: ContextExecScope;
    /** Receives streaming content, reasoning, and tool execution events. */
    onEvent?: (event: ChatTurnEvent) => void;
    /** Model identifier; defaults to DEFAULT_LLM_MODEL. */
    model?: string;
    /** Additional system prompt appended after the transcript. */
    systemPromptSuffix?: string;
    /** Runs after each successful tool execution; errors become tool feedback. */
    onSuccessHook?: () => Promise<void>;
    /** Cancels the inference attempt and suppresses subsequent events. */
    abortSignal?: AbortSignal;
};

/**
 * Run one inference attempt against a complete, ephemeral transcript.
 * The provider request budget includes any continuations after tool calls.
 */
export async function runChatTurn(turn: ChatTurnArgs): Promise<ChatTurnResult> {
    const {
        client,
        transcript,
        onEvent,
        model = DEFAULT_LLM_MODEL,
        systemPromptSuffix,
        onSuccessHook,
        abortSignal,
    } = turn;
    abortSignal?.throwIfAborted();
    const emitEvent = onEvent
        ? (event: ChatTurnEvent) => {
              if (!abortSignal?.aborted) {
                  onEvent(event);
              }
          }
        : undefined;
    // The prompt ordering is as follows:
    // [fixed system prompt] u1 a1 ... uN [dynamic system prompt] aN
    // so we're not 100% cache friendly but if you look at the rollouts:

    // turn 1: [giant] u1 [scope1]
    // turn 2: [giant] u1 a1 u2 [scope2]
    // turn 3: [giant] u1 a1 u2 a2 u3 [scope3]

    // then we're only thrashing the [scope n] part which is an acceptible
    // trade-off until we decide to persist the system messages in the document.
    const suffix = systemPromptSuffix ?? "";
    const messages: ChatCompletionMessageParam[] = [];
    messages.push({ role: "system", content: SYSTEM_PROMPT });
    messages.push(...transcript);
    if (suffix.length > 0) {
        messages.push({ role: "system", content: suffix });
    }

    // Snapshot of the current reasoning text: everything the model has reasoned
    // since it last spoke or called a tool.
    let reasoningSnapshot = "";

    const runner = client.chat.completions.runTools(
        {
            model,
            messages,
            stream: true,
            parallel_tool_calls: false,
            tools: [
                {
                    type: "function",
                    function: {
                        name: "contextExec",
                        description:
                            "Execute JavaScript with the available CatColab context values as local bindings.",
                        parameters: {
                            type: "object",
                            properties: {
                                code: {
                                    type: "string",
                                    description:
                                        "JavaScript to execute. Use return to provide a result; await can be used directly.",
                                },
                            },
                            required: ["code"],
                            additionalProperties: false,
                        },
                        function: async (rawArgs: string): Promise<EvalResult> => {
                            abortSignal?.throwIfAborted();
                            const args = parseContextExecArguments(rawArgs);
                            if (!args) {
                                return { tag: "Err", error: "Invalid contextExec arguments" };
                            }
                            emitEvent?.({ tag: "RunTool", code: args.code });
                            const result = await contextExec(
                                args.code,
                                { files: EMPTY_FILES, ...turn.scope },
                                onSuccessHook,
                            );
                            abortSignal?.throwIfAborted();
                            emitEvent?.({ tag: "ToolResult", code: args.code, result });
                            reasoningSnapshot = "";
                            return result;
                        },
                    },
                },
            ],
        },
        { maxChatCompletions: MAX_PROVIDER_REQUESTS_PER_ATTEMPT, signal: abortSignal },
    );

    if (emitEvent) {
        runner.on("content", (_delta, snapshot) => emitEvent({ tag: "Streaming", snapshot }));
        runner.on("chunk", (chunk) => {
            // Reasoning is an OpenRouter extension absent from the SDK types.
            const delta = chunk.choices[0]?.delta as
                | { reasoning?: unknown; content?: unknown }
                | undefined;
            if (typeof delta?.content === "string" && delta.content.length > 0) {
                reasoningSnapshot = "";
            }
            const reasoning = delta?.reasoning;
            if (typeof reasoning === "string" && reasoning.length > 0) {
                reasoningSnapshot += reasoning;
                emitEvent({ tag: "Reasoning", snapshot: reasoningSnapshot });
            }
        });
    }

    let rejectOnAbort: (() => void) | undefined;
    const interrupted = new Promise<never>((_resolve, reject) => {
        rejectOnAbort = () => reject(abortSignal?.reason);
        abortSignal?.addEventListener("abort", rejectOnAbort, { once: true });
        if (abortSignal?.aborted) {
            rejectOnAbort();
        }
    });
    let content: string;
    try {
        content = (await Promise.race([runner.finalContent(), interrupted])) ?? "";
    } finally {
        if (rejectOnAbort) {
            abortSignal?.removeEventListener("abort", rejectOnAbort);
        }
    }
    // Cancellation may arrive just after finalContent wins the race.
    abortSignal?.throwIfAborted();
    const generatedMessageDelta: GeneratedChatMessage[] = [];
    for (const message of runner.messages.slice(messages.length)) {
        if (message.role !== "assistant" && message.role !== "tool") {
            throw new Error(`Unexpected generated message role: ${message.role}`);
        }
        generatedMessageDelta.push(message);
    }

    const finishReason = (await runner.finalChatCompletion()).choices[0]?.finish_reason;
    const termination: ChatTurnTermination =
        finishReason === "stop"
            ? { tag: "FinalResponse" }
            : finishReason === "tool_calls"
              ? { tag: "ProviderRequestLimit" }
              : { tag: "IncompleteResponse", reason: finishReason ?? "unknown" };

    return { content, generatedMessageDelta, termination };
}

/** Parse the arguments of a `contextExec` function call. */
export function parseContextExecArguments(rawArgs: string): { code: string } | undefined {
    try {
        const value = JSON.parse(rawArgs) as { code?: unknown } | null;
        return typeof value?.code === "string" ? { code: value.code } : undefined;
    } catch {
        return undefined;
    }
}

/** Parse the SDK-generated result of a `contextExec` tool call. */
export function parseContextExecResult(content: string): EvalResult {
    return JSON.parse(content) as EvalResult;
}

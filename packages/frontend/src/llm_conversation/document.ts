import { LLMConversation } from "catcolab-document-methods";
import type { InlineFile, LLMInteraction } from "catcolab-document-types";
import type {
    Binder,
    DeepReadonly,
    LLMConversation as LLMConversationAPI,
    LLMConversationReader,
    Shape,
    SupportedDocument,
} from "catcolab-documents";
import type { JsResult } from "catlog-wasm";
import {
    createInferenceClient,
    type ChatTurnEvent,
    parseContextExecArguments,
    parseContextExecResult,
    runChatTurn,
    type GeneratedChatMessage,
} from "../inference/chat.ts";
import * as LLMConversationAdapter from "../inference/llm_conversation_adapter.ts";
import type { InferenceKeyResult } from "../user/inference_key_context.tsx";
import { errorMessage } from "../util/error.ts";
import {
    type ConversationAttachmentMetadata,
    validateConversationAttachments,
} from "./conversation_attachment_policy.ts";
import {
    createLLMConversationExecutionScope,
    type LLMConversationExecutionScope,
} from "./execution_scope.ts";

/** Input for a user message submitted to an LLM conversation. */
export type LLMConversationUserInput = {
    content: string;
    files: InlineFile[];
};

/** Project a persisted inline file into attachment policy metadata. */
export function inlineFileMetadata(file: DeepReadonly<InlineFile>): ConversationAttachmentMetadata {
    return {
        filename: file.filename,
        mediaType: file.mediaType,
        byteLength: file.content.length,
    };
}

/** Project all persisted conversation attachments into attachment policy metadata. */
export function conversationAttachmentMetadata(
    interactions: DeepReadonly<LLMInteraction[]>,
): ConversationAttachmentMetadata[] {
    const result: ConversationAttachmentMetadata[] = [];
    for (const interaction of interactions) {
        if (interaction.tag === "user-message") {
            result.push(...interaction.files.map(inlineFileMetadata));
        }
    }
    return result;
}

/** Outcome of attempting one LLM conversation turn. */
export type LLMConversationTurnResult =
    | { tag: "Completed"; content: string }
    | { tag: "Interrupted" }
    | { tag: "Incomplete"; reason: string }
    | { tag: "Failed"; error: string }
    | {
          tag: "Retryable";
          error: string;
          attempts: readonly LLMInteraction[];
      };

/** Persist a user message, run one model turn, and apply its valid document edits. */
export async function runLLMConversationTurn<
    Handle,
    Version,
    Attachment extends SupportedDocument<Shape, Handle, Version>,
>(
    conversation: LLMConversationReader<Attachment> | LLMConversationAPI<Attachment>,
    binder: Binder<Handle, Version>,
    inferenceKey: InferenceKeyResult,
    userInput: LLMConversationUserInput,
    onEvent?: (event: ChatTurnEvent) => void,
    abortSignal?: AbortSignal,
): Promise<LLMConversationTurnResult> {
    if (inferenceKey.tag !== "Ready") {
        return { tag: "Failed", error: "Inference is unavailable." };
    }

    if (conversation.access !== "writable") {
        return { tag: "Failed", error: "Conversation is read-only." };
    }

    const inputValidation = validateUserInput(conversation.interactions(), userInput);
    if (inputValidation.tag === "Err") {
        return { tag: "Failed", error: inputValidation.content };
    }

    try {
        conversation.rejectPendingFeedbackRequests();
        conversation.appendInteraction(
            LLMConversation.newUserMessage(userInput.content, userInput.files),
        );
        return generateLLMConversationResponse(
            conversation,
            binder,
            inferenceKey,
            onEvent,
            abortSignal,
        );
    } catch (error) {
        return { tag: "Failed", error: errorMessage(error) };
    }
}

export function canRetryLLMConversationResponse(
    interactions: DeepReadonly<LLMInteraction[]>,
): boolean {
    return interactions.at(-1)?.tag === "user-message";
}

/** Retry the latest persisted user message without adding it again. */
export async function retryLastLLMConversationResponse<
    Handle,
    Version,
    Attachment extends SupportedDocument<Shape, Handle, Version>,
>(
    conversation: LLMConversationReader<Attachment> | LLMConversationAPI<Attachment>,
    binder: Binder<Handle, Version>,
    inferenceKey: InferenceKeyResult,
    onEvent?: (event: ChatTurnEvent) => void,
    abortSignal?: AbortSignal,
): Promise<LLMConversationTurnResult> {
    if (inferenceKey.tag !== "Ready") {
        return { tag: "Failed", error: "Inference is unavailable." };
    }

    if (conversation.access !== "writable") {
        return { tag: "Failed", error: "Conversation is read-only." };
    }

    if (!canRetryLLMConversationResponse(conversation.interactions())) {
        return { tag: "Failed", error: "The latest interaction is not a user message." };
    }

    return generateLLMConversationResponse(
        conversation,
        binder,
        inferenceKey,
        onEvent,
        abortSignal,
    );
}

async function generateLLMConversationResponse<
    Handle,
    Version,
    Attachment extends SupportedDocument<Shape, Handle, Version>,
>(
    conversation: LLMConversationAPI<Attachment>,
    binder: Binder<Handle, Version>,
    inferenceKey: Extract<InferenceKeyResult, { tag: "Ready" }>,
    onEvent?: (event: ChatTurnEvent) => void,
    abortSignal?: AbortSignal,
): Promise<LLMConversationTurnResult> {
    let createdScope: LLMConversationExecutionScope | undefined;
    try {
        abortSignal?.throwIfAborted();
        const executionScope = await createLLMConversationExecutionScope(conversation, binder);
        createdScope = executionScope;
        abortSignal?.throwIfAborted();
        const context = LLMConversationAdapter.prepareLLMConversationInference(conversation.dump());
        const client = createInferenceClient(inferenceKey.key);
        const result = await runChatTurn({
            client,
            transcript: context.transcript,
            get scope() {
                return { ...executionScope.bindings, files: context.files };
            },
            onEvent,
            model: conversation.data().llmModel,
            systemPromptSuffix: executionScope.systemPromptSuffix,
            onSuccessHook: async () => {
                abortSignal?.throwIfAborted();
                const problems = await executionScope.validate();
                if (problems.length > 0) {
                    throw new Error(validationFeedback(problems));
                }
            },
            abortSignal,
        });
        abortSignal?.throwIfAborted();
        const problems = await executionScope.validate();
        abortSignal?.throwIfAborted();
        const generated = generatedChatMessageDeltaToLLMInteractions(result.generatedMessageDelta);
        if (generated.tag === "Err") {
            executionScope.abort();
            return { tag: "Retryable", error: generated.content, attempts: [] };
        }
        if (problems.length > 0) {
            executionScope.abort();
            return {
                tag: "Retryable",
                error: validationFeedback(problems),
                attempts: generated.content,
            };
        }
        if (
            result.termination.tag === "FinalResponse" &&
            generated.content.length === 0 &&
            result.content.trim().length === 0
        ) {
            executionScope.abort();
            return {
                tag: "Retryable",
                error: "The model produced no usable output.",
                attempts: [],
            };
        }

        const interactions = [...generated.content];
        if (
            !interactions.some((interaction) => interaction.tag === "llm-message") &&
            result.content.trim().length > 0
        ) {
            interactions.push(LLMConversation.newLLMMessage(result.content));
        }
        conversation.appendInteractions(interactions);
        executionScope.commit();

        if (result.termination.tag === "ProviderRequestLimit") {
            return {
                tag: "Incomplete",
                reason: "The model exhausted the provider request budget before producing a final response.",
            };
        }
        if (result.termination.tag === "IncompleteResponse") {
            return {
                tag: "Incomplete",
                reason: `The provider stopped before producing a complete response: ${result.termination.reason}.`,
            };
        }
        return { tag: "Completed", content: result.content };
    } catch (error) {
        createdScope?.abort();
        if (abortSignal?.aborted) {
            return { tag: "Interrupted" };
        }
        return { tag: "Retryable", error: errorMessage(error), attempts: [] };
    }
}

function validationFeedback(problems: ReadonlyArray<string>): string {
    return `The documents have validation problems:\n${problems.map((problem) => `- ${problem}`).join("\n")}\nFix all problems before completing the turn.`;
}

/** Convert generated assistant/tool messages to persisted LLM interactions. */
function generatedChatMessageDeltaToLLMInteractions(
    messages: readonly GeneratedChatMessage[],
): JsResult<LLMInteraction[], string> {
    const interactions: LLMInteraction[] = [];

    for (let index = 0; index < messages.length; index += 1) {
        const message = messages[index]!;
        if (message.role !== "assistant") {
            return { tag: "Err", content: `Expected an assistant message, got ${message.role}` };
        }

        const toolCalls = message.tool_calls ?? [];
        if (toolCalls.length === 0) {
            // Some providers emit an empty assistant message between tool-use
            // continuations. It has no user-visible content to persist.
            if (message.content === null || message.content === undefined) {
                continue;
            }
            if (typeof message.content !== "string") {
                return { tag: "Err", content: "Expected assistant content to be a string" };
            }
            if (message.content.trim().length > 0) {
                interactions.push(LLMConversation.newLLMMessage(message.content));
            }
            continue;
        }

        if (typeof message.content === "string" && message.content.trim().length > 0) {
            // sometimes we have narration and tools calls together, persist the text
            interactions.push(LLMConversation.newLLMMessage(message.content));
        }

        // A provider may batch several calls into one assistant message. The
        // runner executes them serially, so their tool results follow the
        // assistant message in call order.
        let resultIndex = index + 1;
        for (const toolCall of toolCalls) {
            if (toolCall.type !== "function" || toolCall.function.name !== "contextExec") {
                return { tag: "Err", content: "Expected a contextExec function call" };
            }
            const args = parseContextExecArguments(toolCall.function.arguments);
            if (!args) {
                return { tag: "Err", content: "Invalid contextExec arguments" };
            }

            const toolResult = messages[resultIndex];
            if (toolResult?.role !== "tool" || toolResult.tool_call_id !== toolCall.id) {
                return {
                    tag: "Err",
                    content: "Expected the matching contextExec result immediately after its call",
                };
            }
            if (typeof toolResult.content !== "string") {
                return { tag: "Err", content: "Expected the contextExec result to be a string" };
            }
            const result = parseContextExecResult(toolResult.content);
            interactions.push(LLMConversation.newLLMCodeExecution(toolCall.id, args.code, result));
            resultIndex += 1;
        }
        index = resultIndex - 1;
    }

    return { tag: "Ok", content: interactions };
}

function validateUserInput(
    interactions: DeepReadonly<LLMInteraction[]>,
    input: LLMConversationUserInput,
): JsResult<void, string> {
    if (!input.content.trim() && input.files.length === 0) {
        return { tag: "Err", content: "A message or attachment is required." };
    }
    return validateConversationAttachments([
        ...conversationAttachmentMetadata(interactions),
        ...input.files.map(inlineFileMetadata),
    ]);
}

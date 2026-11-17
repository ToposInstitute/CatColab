import { SimpleOlog, Type } from "catcolab-logics/simple-olog";
import { describe, expect, test } from "vitest";

import { LLMConversation as LLMConversationMethods } from "catcolab-document-methods";
import type { Document } from "catcolab-document-types";
import {
    type Binder,
    type DocumentAccess,
    assertWritableDocument,
    createBinder,
    createInMemoryStore,
} from "catcolab-documents";

async function createConversation(binder: Binder<Document, Document>, title: string) {
    const model = await binder.createNotebook(SimpleOlog, { title: "Attached model" });
    return binder.createLLMConversation(model, "test-model", { title });
}

describe("LLM conversation documents", () => {
    test("read-only documents expose inspection APIs and preserve independent attachment access", async () => {
        const memory = createInMemoryStore();
        const accesses = new Map<string, DocumentAccess>();
        const store = {
            ...memory,
            getDocumentAccess: (handle: Document): DocumentAccess =>
                accesses.get(memory.getDocumentRef(handle).id) ?? memory.getDocumentAccess(handle),
        };
        const binder = createBinder(store);
        const original = await binder.createNotebook(SimpleOlog, { title: "Schema" });
        original.add(Type, { label: "Thing" });
        const originalRef = original.ref;
        accesses.set(originalRef.id, "readonly");
        const loaded = await binder.loadNotebookFromRef(SimpleOlog, originalRef);
        if (loaded.tag === "Err") {
            throw new Error("Expected schema to load");
        }
        const schema = loaded.content;
        expect(schema.access).toBe("readonly");
        expect(schema.cellsOf(Type)).toHaveLength(1);
        expect(() => assertWritableDocument(schema)).toThrow("Document is read-only");
        const instanceResult = await binder.createInstance(schema, { title: "Data" });
        if (instanceResult.tag === "Err") {
            throw new Error("Expected instance to be created");
        }
        const instance = instanceResult.content;
        expect(instance.access).toBe("writable");
        const instanceRef = instance.ref;
        accesses.set(instanceRef.id, "readonly");
        const readonlyInstanceResult = await binder.loadInstanceFromRef(schema, instanceRef);
        if (readonlyInstanceResult.tag === "Err") {
            throw new Error("Expected instance to load");
        }
        const readonlyInstance = readonlyInstanceResult.content;
        expect(readonlyInstance.access).toBe("readonly");

        const conversation = await binder.createLLMConversation(schema, "test", {
            title: "Conversation",
        });
        expect(conversation.access).toBe("writable");
        expect(conversation.attachment).toBe(schema);
        conversation.appendInteraction(LLMConversationMethods.newUserMessage("Hello", []));
        const conversationRef = conversation.ref;
        accesses.set(conversationRef.id, "readonly");
        const readonlyConversationResult = await binder.loadLLMConversationFromRef(
            schema,
            conversationRef,
        );
        if (readonlyConversationResult.tag === "Err") {
            throw new Error("Expected conversation to load");
        }
        const readonlyConversation = readonlyConversationResult.content;
        expect(readonlyConversation.access).toBe("readonly");
        expect(readonlyConversation.attachment).toBe(schema);
        expect(readonlyConversation.interactions()).toHaveLength(1);
        readonlyConversation.dispose();
        conversation.dispose();
        readonlyInstance.dispose();
        instance.dispose();
        schema.dispose();
        original.dispose();
    });

    test("conversation data is cached and retains earlier interactions after edits", async () => {
        const binder = createBinder();
        const conversation = await createConversation(binder, "Original");
        conversation.appendInteraction(LLMConversationMethods.newUserMessage("Hello.", []));
        const before = conversation.data();
        expect(conversation.data()).toBe(before);
        expect(structuredClone(before)).toEqual(before);
        conversation.update({ title: "Renamed" });
        conversation.appendInteraction(LLMConversationMethods.newLLMMessage("Hi."));
        expect(before.name).toBe("Original");
        expect(before.interactions).toHaveLength(1);
        expect(conversation.data().name).toBe("Renamed");
        expect(conversation.data().interactions).toHaveLength(2);
    });

    test("createLLMConversation links the conversation to its attachment", async () => {
        const binder = createBinder(createInMemoryStore(), {
            shapeForTheory: (theory) => (theory === SimpleOlog.theory ? SimpleOlog : undefined),
        });
        const model = await binder.createNotebook(SimpleOlog, { title: "Attached model" });
        const conversation = await binder.createLLMConversation(model, "test-model", {
            title: "A conversation",
        });

        expect(conversation.title).toBe("A conversation");
        expect(conversation.attachment).toBe(model);
        expect(conversation.data().type).toBe("llmconversation");
        expect(conversation.data().llmModel).toBe("test-model");

        const modelRef = model.ref;
        expect(conversation.data().llmConversationOf).toMatchObject({
            _id: modelRef.id,
            _version: modelRef.version,
            type: "llmconversation-of",
        });
        expect(conversation.interactions()).toHaveLength(0);

        const { _id, _version, _server } = conversation.data().llmConversationOf;
        const resolved = await binder.resolveSupportedDocument({
            id: _id,
            version: _version,
            server: _server,
        });
        if (resolved.tag === "Err") {
            throw new Error(resolved.content.map((issue) => issue.message).join("\n"));
        }
        expect(resolved.content.dump()).toEqual(model.dump());
    });

    test("interactions are appended in order and readable from conversation data", async () => {
        const binder = createBinder();
        const conversation = await createConversation(binder, "A conversation");

        const userMessage = LLMConversationMethods.newUserMessage("Hello.", []);
        const llmMessage = LLMConversationMethods.newLLMMessage("Hi there.");
        conversation.appendInteraction(userMessage);
        conversation.appendInteraction(llmMessage);

        expect(conversation.interactions().map((interaction) => interaction.tag)).toEqual([
            "user-message",
            "llm-message",
        ]);
        expect(conversation.data().interactions[0]).toMatchObject({
            tag: "user-message",
            content: "Hello.",
        });
    });

    test("a new user message rejects pending feedback requests", async () => {
        const binder = createBinder();
        const conversation = await createConversation(binder, "A conversation");

        conversation.appendInteraction({
            tag: "user-feedback-request",
            id: "feedback-request",
            timestamp: new Date().toISOString(),
            codeExecution: "code-execution",
            content: "Apply the proposed changes?",
            resolution: "unresolved",
        });
        conversation.rejectPendingFeedbackRequests();

        const request = conversation.interactions()[0];
        expect(request?.tag).toBe("user-feedback-request");
        if (request?.tag !== "user-feedback-request") {
            return;
        }
        expect(request.resolution).toBe("rejected");
    });

    test("feedback requests are resolved by id", async () => {
        const binder = createBinder();
        const conversation = await createConversation(binder, "A conversation");

        conversation.appendInteraction({
            tag: "user-feedback-request",
            id: "feedback-request",
            timestamp: new Date().toISOString(),
            codeExecution: "code-execution",
            content: "Apply the proposed changes?",
            resolution: "unresolved",
        });

        expect(conversation.resolveFeedbackRequest("feedback-request", "approved")).toBe(true);
        expect(conversation.resolveFeedbackRequest("feedback-request", "rejected")).toBe(false);
        expect(conversation.resolveFeedbackRequest("no-such-request", "approved")).toBe(false);

        const request = conversation.interactions()[0];
        expect(request?.tag).toBe("user-feedback-request");
        if (request?.tag !== "user-feedback-request") {
            return;
        }
        expect(request.resolution).toBe("approved");
    });

    test("update renames the conversation", async () => {
        const binder = createBinder();
        const conversation = await createConversation(binder, "Old title");

        conversation.update({ title: "New title" });
        expect(conversation.title).toBe("New title");

        conversation.update({});
        expect(conversation.title).toBe("New title");
    });

    test("dump returns a plain copy detached from the store", async () => {
        const binder = createBinder();
        const conversation = await createConversation(binder, "A conversation");
        conversation.appendInteraction(LLMConversationMethods.newUserMessage("Hello.", []));

        const dump = conversation.dump();
        expect(dump).toMatchObject({ interactions: [expect.anything()] });

        conversation.appendInteraction(LLMConversationMethods.newLLMMessage("Hi there."));
        expect(dump).toMatchObject({ interactions: [expect.anything()] });
        expect(conversation.interactions()).toHaveLength(2);
    });

    test("onChange notifies on mutations and unsubscribes", async () => {
        const binder = createBinder();
        const conversation = await createConversation(binder, "A conversation");

        let notifications = 0;
        const unsubscribe = conversation.onChange(() => {
            notifications += 1;
        });

        conversation.appendInteraction(LLMConversationMethods.newUserMessage("Hello.", []));
        conversation.update({ title: "Renamed" });
        expect(notifications).toBe(2);

        unsubscribe();
        conversation.appendInteraction(LLMConversationMethods.newLLMMessage("Hi there."));
        expect(notifications).toBe(2);
    });

    test("loadLLMConversationFromRef wraps an existing conversation", async () => {
        const binder = createBinder();
        const created = await createConversation(binder, "A conversation");

        const result = await binder.loadLLMConversationFromRef(created.attachment, created.ref);
        expect(result.tag).toBe("Ok");
        if (result.tag !== "Ok") {
            throw new Error("Expected the conversation to load");
        }
        const conversation = result.content;
        expect(conversation.title).toBe("A conversation");
        expect(conversation.data().llmModel).toBe("test-model");
    });

    test("loadLLMConversationFromRef rejects a non-conversation", async () => {
        const binder = createBinder();
        const notebook = await binder.createNotebook(SimpleOlog, { title: "Model" });
        const result = await binder.loadLLMConversationFromRef(notebook, notebook.ref);
        expect(result).toMatchObject({ tag: "Err", content: [{ path: ["type"] }] });
    });

    test("loadLLMConversationFromRef rejects the wrong attachment", async () => {
        const binder = createBinder();
        const conversation = await createConversation(binder, "Conversation");
        const other = await binder.createNotebook(SimpleOlog, { title: "Other model" });
        const result = await binder.loadLLMConversationFromRef(other, conversation.ref);
        expect(result).toMatchObject({
            tag: "Err",
            content: [{ path: ["llmConversationOf"] }],
        });
    });
});

import { SimpleSchema } from "catcolab-logics/simple-schema";
import { expect, test } from "vitest";

import { createBinder, createInMemoryStore, type Result } from "catcolab-documents";

function unwrap<T>(result: Result<T>): T {
    if (result.tag === "Err") {
        throw new Error(result.content.map((issue) => issue.message).join("\n"));
    }
    return result.content;
}

function fixture() {
    const store = createInMemoryStore();
    const binder = createBinder(store, {
        shapeForTheory: (theory) => (theory === SimpleSchema.theory ? SimpleSchema : undefined),
    });
    return { store, binder };
}

test("resolves nested conversations attached to an instance", async () => {
    const { binder } = fixture();
    const model = await binder.createNotebook(SimpleSchema, { title: "Schema" });
    const instance = unwrap(await binder.createInstance(model, { title: "Rows" }));
    const inner = await binder.createLLMConversation(instance, "test", { title: "Inner" });
    const outer = await binder.createLLMConversation(inner, "test", { title: "Outer" });

    const resolved = unwrap(
        await binder.resolveSupportedDocument(binder.getDocumentRef(outer.handle)),
    );
    expect(resolved).toMatchObject({
        handle: outer.handle,
        attachment: {
            handle: inner.handle,
            attachment: { handle: instance.handle, shape: SimpleSchema },
        },
    });
});

test("reports an issue for an unregistered theory", async () => {
    const { binder } = fixture();
    const model = await binder.createNotebook({ theory: "unregistered" }, { title: "Unknown" });
    expect(await binder.resolveSupportedDocument(binder.getDocumentRef(model.handle))).toEqual({
        tag: "Err",
        content: [{ message: 'No supported shape for theory "unregistered".' }],
    });
});

test("passes through lookup issues for a missing ref", async () => {
    const { binder, store } = fixture();
    const missing = { id: "missing", version: null };
    expect(await binder.resolveSupportedDocument(missing)).toEqual(await store.getHandle(missing));
});

test("passes through lookup issues for a broken attachment", async () => {
    const { binder, store } = fixture();
    const model = await binder.createNotebook(SimpleSchema, { title: "Schema" });
    const conversation = await binder.createLLMConversation(model, "test", { title: "Chat" });

    store.changeDocument(conversation.handle, (doc) => {
        if (doc.type === "llmconversation") {
            doc.llmConversationOf._version = "pinned";
        }
    });
    expect(
        await binder.resolveSupportedDocument(binder.getDocumentRef(conversation.handle)),
    ).toMatchObject({
        tag: "Err",
        content: [{ message: expect.stringContaining("Cannot resolve versioned document") }],
    });
});

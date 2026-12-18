import { Empty } from "catcolab-logics/empty";
import { SimpleSchema } from "catcolab-logics/simple-schema";
import { describe, expect, onTestFinished, test, vi } from "vitest";

import type { Document } from "catcolab-document-types";
import {
    createBinder,
    createInMemoryStore,
    defineObject,
    defineShape,
    PathEquation,
    RichText,
    type NotebookReader,
    type Result,
} from "catcolab-documents";
import { contextExec } from "../inference/context_exec";
import { createLLMConversationExecutionScope } from "./execution_scope";
import { documentBinding } from "./scoped_document";

function expectOk<T>(result: Result<T>): T {
    if (result.tag === "Err") {
        throw new Error(result.content.map((issue) => issue.message).join("\n"));
    }
    return result.content;
}

function createAccessStore() {
    const memory = createInMemoryStore();
    const readonly = new WeakSet<Document>();
    const store = {
        ...memory,
        getDocumentAccess: (handle: Document) =>
            readonly.has(handle) ? ("readonly" as const) : memory.getDocumentAccess(handle),
    };
    return { binder: createBinder(store), readonly, store };
}

async function createAccessFixture() {
    const { binder, readonly, store } = createAccessStore();
    const original = await binder.createNotebook(SimpleSchema, { title: "Schema" });
    readonly.add(expectOk(await store.getHandle(original.ref)));
    const schema = expectOk(await binder.loadNotebookFromRef(SimpleSchema, original.ref));
    onTestFinished(() => {
        schema.dispose();
        original.dispose();
    });
    return {
        binder,
        schema,
        readonly,
        store,
        createDraft: vi.spyOn(store, "createDraft"),
        commitDraft: vi.spyOn(store, "commitDraft"),
    };
}

describe("LLM execution scope access", () => {
    test.each(["instance", "conversation"] as const)(
        "stages a writable %s but keeps its read-only schema/attachment in context",
        async (kind) => {
            const { binder, schema, store, createDraft, commitDraft } = await createAccessFixture();
            const editable =
                kind === "instance"
                    ? expectOk(await binder.createInstance(schema, { title: "Editable" }))
                    : await binder.createLLMConversation(schema, "test", { title: "Editable" });
            onTestFinished(() => editable.dispose());
            const scopeConversation = await binder.createLLMConversation(
                kind === "instance" ? editable : schema,
                "test",
                { title: "Running" },
            );
            onTestFinished(() => scopeConversation.dispose());
            const scope = await createLLMConversationExecutionScope(scopeConversation, binder);
            expect(scope.bindings["document_Schema"]).toMatchObject({ access: "readonly" });
            const draft = scope.bindings["document_Editable"] as typeof editable;
            expect(draft).not.toHaveProperty("handle");
            const promptLines = scope.systemPromptSuffix.split("\n");
            const schemaDescription = promptLines.find((line) =>
                line.startsWith("`document_Schema`"),
            );
            const editableDescription = promptLines.find((line) =>
                line.startsWith("`document_Editable`"),
            );
            expect(schemaDescription).toMatch(/\bread-only\b/i);
            expect(editableDescription).toMatch(/\bwritable\b/i);
            expect(editableDescription).toContain("`document_Schema`");
            const editableHandle = expectOk(await store.getHandle(editable.ref));
            expect(createDraft).toHaveBeenCalledExactlyOnceWith(editableHandle);
            draft.update({ title: "Edited" });
            expect(draft.title).toBe("Edited");
            scope.commit();
            expect(commitDraft).toHaveBeenCalledExactlyOnceWith(
                editableHandle,
                createDraft.mock.results[0]!.value,
            );
            expect(editable.title).toBe("Edited");
        },
    );

    test("keeps read-only documents queryable without drafting or validating them", async () => {
        const { binder, schema, createDraft, commitDraft } = await createAccessFixture();
        const conversation = await binder.createLLMConversation(schema, "test", {
            title: "Running",
        });
        onTestFinished(() => conversation.dispose());
        const validate = vi
            .spyOn(schema, "validate")
            .mockRejectedValue(new Error("Existing issue"));
        const scope = await createLLMConversationExecutionScope(conversation, binder);
        const reader = scope.bindings["document_Schema"] as NotebookReader;
        for (const key of ["handle", "dispose", "add", "update", "delete", "revert"]) {
            expect(reader).not.toHaveProperty(key);
        }
        expect(reader.cells()).toEqual([]);
        expect(reader.cellsOf(SimpleSchema)).toEqual([]);
        const dump = reader.dump();
        dump.name = "Detached edit";
        expect(schema.title).toBe("Schema");
        expect(createDraft).not.toHaveBeenCalled();
        expect(await scope.validate()).toEqual([]);
        expect(validate).not.toHaveBeenCalled();
        scope.commit();
        expect(commitDraft).not.toHaveBeenCalled();
    });
});

describe("LLM execution scope linked documents", () => {
    test("stages a writable schema alongside a read-only conversation", async () => {
        const { binder, schema, readonly, store } = await createAccessFixture();
        readonly.delete(expectOk(await store.getHandle(schema.ref)));
        const writableSchema = expectOk(await binder.loadNotebookFromRef(SimpleSchema, schema.ref));
        const neighbor = await binder.createLLMConversation(writableSchema, "test", {
            title: "Neighbor",
        });
        readonly.add(expectOk(await store.getHandle(neighbor.ref)));
        const running = await binder.createLLMConversation(writableSchema, "test", {
            title: "Running",
        });
        onTestFinished(() => {
            writableSchema.dispose();
            neighbor.dispose();
            running.dispose();
        });
        const scope = await createLLMConversationExecutionScope(running, binder);
        const reader = scope.bindings["document_Neighbor"];
        expect(reader).toMatchObject({ access: "readonly" });
        for (const key of [
            "handle",
            "attachment",
            "dispose",
            "appendInteraction",
            "appendInteractions",
            "resolveFeedbackRequest",
            "rejectPendingFeedbackRequests",
            "update",
        ]) {
            expect(reader).not.toHaveProperty(key);
        }
        const draft = scope.bindings["document_Schema"] as typeof writableSchema;
        if (draft.access !== "writable") {
            throw new Error("Expected a writable schema draft");
        }
        draft.update({ title: "Edited" });
        expect(schema.title).toBe("Schema");
        scope.commit();
        expect(schema.title).toBe("Edited");
    });
});

describe("LLM execution scope", () => {
    test("custom shapes supply bindings and prompt descriptions without registration", async () => {
        const Node = defineObject({ tag: "Basic", content: "Object" });
        const shape = defineShape({
            theory: "custom-unregistered-theory",
            objects: { Node },
            informal: { RichText },
            supportsEquations: true,
        });
        const binder = createBinder();
        const notebook = await binder.createNotebook(shape, { title: "Custom" });
        const conversation = await binder.createLLMConversation(notebook, "test", {
            title: "Conversation",
        });
        try {
            const scope = await createLLMConversationExecutionScope(conversation, binder);
            try {
                expect(scope.bindings["custom_unregistered_theory_Node"]).toBe(Node);
                expect(scope.bindings["custom_unregistered_theory_RichText"]).toBe(RichText);
                expect(scope.bindings["custom_unregistered_theory_PathEquation"]).toBe(
                    PathEquation,
                );
                expect(scope.systemPromptSuffix).toContain(
                    "`custom_unregistered_theory_Node` (`object`)",
                );
                expect(scope.systemPromptSuffix).toContain(
                    "`custom_unregistered_theory_RichText` (`rich-text`)",
                );
                expect(scope.systemPromptSuffix).toContain(
                    "`custom_unregistered_theory_PathEquation` (`path-equation`)",
                );
            } finally {
                scope.abort();
            }
        } finally {
            conversation.dispose();
            notebook.dispose();
        }
    });

    test("adds read-only bindings and their vocabulary to an existing scope", async () => {
        const { binder, readonly, store } = createAccessStore();
        const notebook = await binder.createNotebook({ theory: "bare" }, { title: "Bare" });
        const conversation = await binder.createLLMConversation(notebook, "test", {
            title: "Conversation",
        });
        const Node = defineObject({ tag: "Basic", content: "Object" });
        const shape = defineShape({ theory: "reference", objects: { Node } });
        const reference = await binder.createNotebook(shape, { title: "Reference" });
        readonly.add(expectOk(await store.getHandle(reference.ref)));
        const reader = expectOk(await binder.loadNotebookFromRef(shape, reference.ref));
        onTestFinished(() => reader.dispose());
        if (reader.access !== "readonly") {
            throw new Error("Expected a read-only document");
        }
        try {
            const scope = await createLLMConversationExecutionScope(conversation, binder);
            try {
                expect(Object.keys(scope.bindings)).toEqual([
                    "document_Bare",
                    "listRelatedDocuments",
                    "searchDocuments",
                ]);
                expect(scope.systemPromptSuffix).not.toContain("The cell types");

                scope.readonlyDocumentBindings.push({
                    binding: "document_Reference",
                    value: documentBinding(reader),
                    originalRef: reader.ref,
                    description: '`document_Reference` is the read-only document "Reference".',
                });
                expect(scope.systemPromptSuffix).toContain(
                    "Read-only documents:\n`document_Reference`",
                );
                expect(scope.systemPromptSuffix).toContain("`reference_Node` (`object`)");
                expect(
                    await contextExec(
                        "return [document_Reference.title, reference_Node.kind];",
                        scope.bindings,
                    ),
                ).toEqual({ tag: "Ok", value: '["Reference","object"]' });
            } finally {
                scope.abort();
            }
        } finally {
            reference.dispose();
            conversation.dispose();
            notebook.dispose();
        }
    });

    test("follows relations from a non-attached binding through a document summary", async () => {
        const binder = createBinder();
        const notebook = await binder.createNotebook(Empty, { title: "Notebook" });
        const conversation = await binder.createLLMConversation(notebook, "test", {
            title: "Conversation",
        });
        const neighbor = await binder.createLLMConversation(notebook, "test", {
            title: "Neighbor",
        });
        const followup = await binder.createLLMConversation(neighbor, "test", {
            title: "Followup",
        });
        try {
            const scope = await createLLMConversationExecutionScope(conversation, binder);
            try {
                const result = await contextExec(
                    `const [followup] = listRelatedDocuments(document_Neighbor, { direction: "used-by" })["llmconversation-of"];
                    const [parent] = listRelatedDocuments(followup, { direction: "depends-on" })["llmconversation-of"];
                    const hits = searchDocuments("follow");
                    const [parentFromSearch] = listRelatedDocuments(hits[0], { direction: "depends-on" })["llmconversation-of"];
                    return [followup.name, parent.name, hits.map(({ name }) => name), parentFromSearch.name];`,
                    scope.bindings,
                );
                expect(result).toEqual({
                    tag: "Ok",
                    value: '["Followup","Neighbor",["Followup"],"Neighbor"]',
                });
            } finally {
                scope.abort();
            }
        } finally {
            followup.dispose();
            neighbor.dispose();
            conversation.dispose();
            notebook.dispose();
        }
    });

    test("finds documents outside the execution scope by title", async () => {
        const binder = createBinder();
        const notebook = await binder.createNotebook(Empty, { title: "Notebook" });
        const conversation = await binder.createLLMConversation(notebook, "test", {
            title: "Conversation",
        });
        const neighbor = await binder.createLLMConversation(notebook, "test", {
            title: "Neighbor",
        });
        const followup = await binder.createLLMConversation(neighbor, "test", {
            title: "Followup",
        });
        try {
            const scope = await createLLMConversationExecutionScope(conversation, binder);
            try {
                const result = await contextExec(
                    `return searchDocuments("  FOLLOW  ").map(({ name, typeName }) => [name, typeName]);`,
                    scope.bindings,
                );
                expect(result).toEqual({
                    tag: "Ok",
                    value: '[["Followup","llmconversation"]]',
                });
            } finally {
                scope.abort();
            }
        } finally {
            followup.dispose();
            neighbor.dispose();
            conversation.dispose();
            notebook.dispose();
        }
    });
});

import { Empty } from "catcolab-logics/empty";
import { describe, expect, test } from "vitest";

import {
    createBinder,
    defineObject,
    defineShape,
    PathEquation,
    RichText,
} from "catcolab-documents";
import { contextExec } from "../inference/context_exec";
import { createLLMConversationExecutionScope } from "./execution_scope";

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
        const binder = createBinder();
        const notebook = await binder.createNotebook({ theory: "bare" }, { title: "Bare" });
        const conversation = await binder.createLLMConversation(notebook, "test", {
            title: "Conversation",
        });
        const Node = defineObject({ tag: "Basic", content: "Object" });
        const shape = defineShape({ theory: "reference", objects: { Node } });
        const reference = await binder.createNotebook(shape, { title: "Reference" });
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
                    value: reference,
                    originalRef: reference.ref,
                    description: '`document_Reference` is the document "Reference".',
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

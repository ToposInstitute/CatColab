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

    test("shapes without vocabularies still produce a document execution scope", async () => {
        const binder = createBinder();
        const notebook = await binder.createNotebook({ theory: "bare" }, { title: "Bare" });
        const conversation = await binder.createLLMConversation(notebook, "test", {
            title: "Conversation",
        });
        try {
            const scope = await createLLMConversationExecutionScope(conversation, binder);
            try {
                expect(Object.keys(scope.bindings)).toEqual([
                    "document_Bare",
                    "listRelatedDocuments",
                    "searchDocuments",
                ]);
                expect(scope.systemPromptSuffix).not.toContain("The cell types");
            } finally {
                scope.abort();
            }
        } finally {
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
                    const hits = searchDocuments({ titleContains: "follow" });
                    const [parentFromSearch] = listRelatedDocuments(hits[0], { direction: "depends-on" })["llmconversation-of"];
                    return [followup.name, parent.name, hits.map(({ name }) => name), parentFromSearch.name,
                        Object.keys(hits[0]).sort(), Object.keys(parentFromSearch).sort()];`,
                    scope.bindings,
                );
                expect(result).toEqual({
                    tag: "Ok",
                    value: '["Followup","Neighbor",["Followup"],"Neighbor",["createdAt","name","ref","typeName"],["createdAt","name","ref","typeName"]]',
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

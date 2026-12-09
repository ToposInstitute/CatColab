import { Entity, SimpleSchema } from "catcolab-logics/simple-schema";
import { describe, expect, test } from "vitest";

import { Diagram } from "catcolab-document-methods";
import {
    assertWritableDocument,
    createBinder,
    createInMemoryStore,
    getDocumentReader,
    type Result,
} from "catcolab-documents";

function expectOk<T, E>(result: Result<T, E>): T {
    expect(result.tag).toBe("Ok");
    if (result.tag === "Err") {
        throw new Error(`Expected Ok, got ${JSON.stringify(result.content)}`);
    }
    return result.content;
}

describe("in-memory store", () => {
    test("rejects read-only documents when narrowing to writable access", () => {
        expect(() => assertWritableDocument({ access: "readonly" })).toThrow(
            "Document is read-only",
        );
        expect(() => assertWritableDocument({ access: "writable" })).not.toThrow();
    });

    test("retains reader APIs independently of writer composition", async () => {
        const binder = createBinder();
        const schema = await binder.createNotebook(SimpleSchema, { title: "Schema" });
        const instance = expectOk(await binder.createInstance(schema, { title: "Data" }));
        const conversation = await binder.createLLMConversation(schema, "test", {
            title: "Conversation",
        });
        for (const document of [schema, instance, conversation]) {
            const reader = getDocumentReader(document);
            expect(reader).toMatchObject({ access: "readonly" });
            expect(reader).toHaveProperty("ref", document.ref);
            expect(reader).not.toHaveProperty("update");
            expect(getDocumentReader(reader)).toBe(reader);
            document.update({ title: "Renamed" });
            expect(reader).toMatchObject({ title: "Renamed" });
            document.dispose();
        }
        expect(getDocumentReader(schema)).not.toHaveProperty("add");
        expect(getDocumentReader(instance)).not.toHaveProperty("addRow");
        expect(getDocumentReader(conversation)).not.toHaveProperty("appendInteraction");
    });

    test("lists related documents indexed by link type", async () => {
        const store = createInMemoryStore();
        const binder = createBinder(store);

        const schema = await binder.createNotebook(SimpleSchema, { title: "Schema" });
        const other = await binder.createNotebook(SimpleSchema, { title: "Other" });
        const instance = expectOk(await binder.createInstance(schema, { title: "Data" }));
        expectOk(await binder.createInstance(other, { title: "Other data" }));
        const conversation = await binder.createLLMConversation(schema, "test-model", {
            title: "Conversation",
        });
        for (const document of [schema, other, instance, conversation]) {
            expect(document.access).toBe("writable");
            const handle = expectOk(await store.getHandle(document.ref));
            expect(store.getDocumentAccess(handle)).toBe("writable");
            expect(binder.getDocumentAccess(handle)).toBe("writable");
        }
        const schemaRef = schema.ref;
        const otherRef = other.ref;
        const instanceRef = instance.ref;
        const conversationRef = conversation.ref;
        const diagram = await store.createHandle(
            Diagram.newDiagramDocument({ _id: schemaRef.id, _version: null, _server: "" }),
        );
        schema.add(Entity, { label: "Person" });

        const usedBy = binder.listRelatedDocuments(schemaRef, { direction: "used-by" });
        expect(usedBy).toEqual({
            "analysis-of": [],
            "diagram-in": [expect.objectContaining({ ref: store.getDocumentRef(diagram) })],
            "instance-of": [expect.objectContaining({ ref: instanceRef, name: "Data" })],
            "llmconversation-of": [expect.objectContaining({ ref: conversationRef })],
            instantiation: [],
        });
        expect(
            binder.listRelatedDocuments(store.getDocumentRef(diagram), { direction: "depends-on" })[
                "diagram-in"
            ],
        ).toEqual([expect.objectContaining({ ref: schemaRef })]);
        expect(
            binder.listRelatedDocuments(otherRef, { direction: "used-by" })["instance-of"],
        ).toHaveLength(1);
        expect(binder.listRelatedDocuments(instanceRef, { direction: "depends-on" })).toEqual({
            "analysis-of": [],
            "diagram-in": [],
            "instance-of": [expect.objectContaining({ ref: schemaRef })],
            "llmconversation-of": [],
            instantiation: [],
        });
        expect(
            binder.listRelatedDocuments(conversationRef, { direction: "depends-on" })[
                "llmconversation-of"
            ],
        ).toEqual([expect.objectContaining({ ref: schemaRef })]);

        // The schema depends on no document, and nothing depends on the
        // instance.
        const empty = {
            "analysis-of": [],
            "diagram-in": [],
            "instance-of": [],
            "llmconversation-of": [],
            instantiation: [],
        };
        expect(binder.listRelatedDocuments(schemaRef, { direction: "depends-on" })).toEqual(empty);
        expect(binder.listRelatedDocuments(instanceRef, { direction: "used-by" })).toEqual(empty);

        // Drafts are invisible to the query: staging a draft of the instance
        // does not make it (or its clone) appear twice.
        const draft = store.createDraft(expectOk(await store.getHandle(instance.ref)));
        expect(binder.getDocumentAccess(draft)).toBe("writable");
        store.changeDocument(draft, (doc) => {
            if (doc.type === "instance") {
                doc.instanceOf._id = otherRef.id;
            }
        });
        expect(binder.listRelatedDocuments(schemaRef, { direction: "used-by" })).toEqual(usedBy);
        expect(
            binder.listRelatedDocuments(otherRef, { direction: "used-by" })["instance-of"],
        ).toHaveLength(1);
        store.discardDraft(draft);
        expect(binder.listRelatedDocuments(schemaRef, { direction: "used-by" })).toEqual(usedBy);
    });
});

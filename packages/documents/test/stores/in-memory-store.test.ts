import { Entity, SimpleSchema } from "catcolab-logics/simple-schema";
import { describe, expect, test } from "vitest";

import { Diagram } from "catcolab-document-methods";
import { createBinder, createInMemoryStore, type Result } from "catcolab-documents";

function expectOk<T, E>(result: Result<T, E>): T {
    expect(result.tag).toBe("Ok");
    if (result.tag === "Err") {
        throw new Error(`Expected Ok, got ${JSON.stringify(result.content)}`);
    }
    return result.content;
}

describe("in-memory store", () => {
    test("searches related documents with matching link types", async () => {
        const store = createInMemoryStore();
        const binder = createBinder(store);

        const schema = await binder.createNotebook(SimpleSchema, { title: "Schema" });
        const other = await binder.createNotebook(SimpleSchema, { title: "Other" });
        const instance = expectOk(await binder.createInstance(schema, { title: "Data" }));
        expectOk(await binder.createInstance(other, { title: "Other data" }));
        const conversation = await binder.createLLMConversation(schema, "test-model", {
            title: "Conversation",
        });
        const schemaRef = schema.ref;
        const otherRef = other.ref;
        const instanceRef = instance.ref;
        const conversationRef = conversation.ref;
        const diagram = await store.createHandle(
            Diagram.newDiagramDocument({ _id: schemaRef.id, _version: null, _server: "" }),
        );
        schema.add(Entity, { label: "Person" });

        const searchUsedBySchema = () =>
            binder.searchDocuments({ relatedTo: { docRef: schemaRef, direction: "used-by" } });
        const searchOtherInstances = () =>
            binder.searchDocuments({
                relatedTo: { docRef: otherRef, direction: "used-by", linkTypes: ["instance-of"] },
            });
        const usedBy = searchUsedBySchema();
        expect(usedBy).toHaveLength(3);
        expect(usedBy).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    ref: store.getDocumentRef(diagram),
                    matchedLinkTypes: ["diagram-in"],
                }),
                expect.objectContaining({
                    ref: instanceRef,
                    name: "Data",
                    matchedLinkTypes: ["instance-of"],
                }),
                expect.objectContaining({
                    ref: conversationRef,
                    matchedLinkTypes: ["llmconversation-of"],
                }),
            ]),
        );
        for (const ref of [store.getDocumentRef(diagram), instanceRef, conversationRef]) {
            expect(
                binder.searchDocuments({ relatedTo: { docRef: ref, direction: "depends-on" } }),
            ).toEqual([expect.objectContaining({ ref: schemaRef })]);
        }
        expect(searchOtherInstances()).toHaveLength(1);
        expect(
            binder.searchDocuments({ relatedTo: { docRef: schemaRef, direction: "depends-on" } }),
        ).toEqual([]);
        expect(
            binder.searchDocuments({ relatedTo: { docRef: instanceRef, direction: "used-by" } }),
        ).toEqual([]);

        // Drafts are invisible to the query: staging a draft of the instance
        // does not make it (or its clone) appear twice.
        const draft = store.createDraft(expectOk(await store.getHandle(instance.ref)));
        store.changeDocument(draft, (doc) => {
            if (doc.type === "instance") {
                doc.instanceOf._id = otherRef.id;
            }
        });
        expect(searchUsedBySchema()).toEqual(usedBy);
        expect(searchOtherInstances()).toHaveLength(1);
        store.discardDraft(draft);
        expect(searchUsedBySchema()).toEqual(usedBy);
    });
});

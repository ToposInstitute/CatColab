import {
    Instance as InstanceMethods,
    LLMConversation as LLMConversationMethods,
    Model,
} from "catcolab-document-methods";
import type { Document } from "catcolab-document-types";
import { assertWritableDocument, type WritableDoc } from "./access";
import {
    createInMemoryStore,
    type DocumentAccess,
    type DocumentChange,
    type DocumentRef,
    type DocumentStore,
} from "./document-store";
import { getBoundHandle } from "./document/handle_registry";
import {
    collectRelatedDocuments,
    type RelatedDocuments,
    type RelatedDocumentsOptions,
} from "./document/meta_info";
import { parseInstanceData } from "./instance/data";
import { instanceFromStore, type Instance } from "./instance/document";
import { type LLMConversation, llmConversationFromStore } from "./llm-conversation";
import type { MetaDocument } from "./meta_document";
import { parseNotebookData } from "./model/data";
import type { ModelDocument } from "./model/document";
import { modelNotebookFromStore, type Notebook } from "./model/document";
import type { Result } from "./result";
import type { Shape } from "./shape";
import type { SupportedDocument } from "./supported-document";
import type { Commit, Transaction } from "./transaction";
import { assertExhaustive } from "./util/assert_exhaustive";
import type { DeepReadonly } from "./util/deep-readonly";

export type BinderOptions = {
    /* Optionally map theories to shapes to use for
     * `Binder.resolveSupportedDocument` */
    shapeForTheory?: (
        theory: string | undefined,
    ) => (Shape & { readonly theory: string }) | undefined;
};

export interface Binder<Handle, Version> {
    readonly meta: MetaDocument;

    //TODO: We shouldn't be exposing this but it is needed for resolving linked documents in frontend LLM execution scopes.
    getDocumentSnapshotFromRef(ref: DocumentRef): Promise<Result<DeepReadonly<Document>>>;

    listRelatedDocuments(
        ref: DocumentRef,
        options: RelatedDocumentsOptions,
    ): DeepReadonly<RelatedDocuments>;

    getDocumentAccess(handle: Handle): DocumentAccess;

    resolveSupportedDocument(
        ref: DocumentRef,
    ): Promise<Result<SupportedDocument<Shape, Handle, Version>>>;

    createNotebook<S extends Shape & { readonly theory: string }>(
        shape: S,
        options: { title: string },
    ): Promise<WritableDoc<Notebook<S, ModelDocument, Handle, Version>>>;

    loadNotebookFromRef<S extends Shape & { readonly theory: string }>(
        shape: S,
        ref: DocumentRef,
    ): Promise<Result<Notebook<S, ModelDocument, Handle, Version>>>;

    createInstance<S extends Shape>(
        schema: Notebook<S, ModelDocument, Handle, Version>,
        options: { title: string },
    ): Promise<Result<WritableDoc<Instance<S, Handle, Version>>>>;

    createLLMConversation<Attachment extends SupportedDocument<Shape, Handle, Version>>(
        attachment: Attachment,
        llmModel: string,
        options: { title: string },
    ): Promise<WritableDoc<LLMConversation<Attachment>>>;

    loadLLMConversationFromRef<Attachment extends SupportedDocument<Shape, Handle, Version>>(
        attachment: Attachment,
        ref: DocumentRef,
    ): Promise<Result<LLMConversation<Attachment>>>;

    loadInstanceFromRef<S extends Shape>(
        schema: Notebook<S, ModelDocument, Handle, Version>,
        ref: DocumentRef,
    ): Promise<Result<Instance<S, Handle, Version>>>;

    beginTransaction<Docs extends Record<string, SupportedDocument<Shape, Handle, Version>>>(
        docs: Docs,
    ): Promise<{ tx: Transaction<Handle, Version>; draftDocs: Docs }>;
}

/* Overloads rather than a single signature `createBinder<Handle, Version>(store?:
   DocumentStore<Handle, Version>)`: a single optional-parameter signature would
   allow the nonsensical pattern `createBinder<S>()` for some concrete S, which
   the implementation would have to ignore. With overloads, an explicit type
   argument requires the store argument, the zero-argument form takes no type
   arguments, and the zero-argument form's return type is specific to the
   in-memory store's handle and version types.
 */
export function createBinder(): Binder<Document, Document>;
export function createBinder<Handle, Version>(
    store: DocumentStore<Handle, Version>,
    options?: BinderOptions,
): Binder<Handle, Version>;
export function createBinder<Handle, Version>(
    store?: DocumentStore<Handle, Version>,
    options: BinderOptions = {},
): Binder<Document, Document> | Binder<Handle, Version> {
    return store === undefined
        ? binderFromStore(createInMemoryStore(), options)
        : binderFromStore(store, options);
}

function binderFromStore<Handle, Version>(
    store: DocumentStore<Handle, Version>,
    { shapeForTheory }: BinderOptions,
): Binder<Handle, Version> {
    const handleOf = (document: SupportedDocument<Shape, Handle, Version>): Handle =>
        getBoundHandle(store, document);


    async function resolveSupportedDocument(
        ref: DocumentRef,
    ): Promise<Result<SupportedDocument<Shape, Handle, Version>>> {
        const result = await store.getHandle(ref);
        if (result.tag === "Err") {
            return result;
        }

        const snapshot = store.getDocumentSnapshot(result.content);
        switch (snapshot.type) {
            case "model": {
                const shape = shapeForTheory?.(snapshot.theory);
                return shape === undefined
                    ? resolutionIssue(`No supported shape for theory "${snapshot.theory}".`)
                    : binder.loadNotebookFromRef(shape, ref);
            }
            case "instance": {
                const schemaRef = refForLink(snapshot.instanceOf);
                const schemaHandle = await store.getHandle(schemaRef);
                if (schemaHandle.tag === "Err") {
                    return schemaHandle;
                }
                const schema = store.getDocumentSnapshot(schemaHandle.content);
                if (schema.type !== "model") {
                    return resolutionIssue(
                        `Expected a model for the instance schema, got "${schema.type}".`,
                    );
                }
                const shape = shapeForTheory?.(schema.theory);
                if (shape === undefined) {
                    return resolutionIssue(`No supported shape for theory "${schema.theory}".`);
                }
                const notebook = await binder.loadNotebookFromRef(shape, schemaRef);
                return notebook.tag === "Err"
                    ? notebook
                    : binder.loadInstanceFromRef(notebook.content, ref);
            }
            case "llmconversation": {
                const attachment = await resolveSupportedDocument(
                    refForLink(snapshot.llmConversationOf),
                );
                return attachment.tag === "Err"
                    ? attachment
                    : binder.loadLLMConversationFromRef(attachment.content, ref);
            }
            case "diagram":
            case "analysis":
                return resolutionIssue(
                    `Cannot resolve a "${snapshot.type}" document to a supported view.`,
                );
            default:
                return assertExhaustive(snapshot["type"]);
        }
    }

    const binder: Binder<Handle, Version> = {
        meta: store.meta,
        async getDocumentSnapshotFromRef(ref) {
            const result = await store.getHandle(ref);
            return result.tag === "Err"
                ? result
                : { tag: "Ok", content: store.getDocumentSnapshot(result.content) };
        },
        listRelatedDocuments: (ref, options) => collectRelatedDocuments(store.meta, ref, options),
        resolveSupportedDocument,
        getDocumentAccess: (handle) => store.getDocumentAccess(handle),
        async createNotebook<S extends Shape & { readonly theory: string }>(
            shape: S,
            options: { title: string },
        ) {
            const document = Model.newModelDocument({
                theory: shape.theory,
            });
            document.name = options.title;

            const handle = await store.createHandle(document);

            const notebook = modelNotebookFromStore(shape, store, handle);
            assertWritableDocument(notebook);
            return notebook;
        },
        async loadNotebookFromRef<S extends Shape & { readonly theory: string }>(
            shape: S,
            ref: DocumentRef,
        ) {
            const result = await store.getHandle(ref);
            if (result.tag === "Err") {
                return result;
            }

            const parsed = parseNotebookData(store.getDocumentSnapshot(result.content));
            if (parsed.tag === "Err") {
                return parsed;
            }
            const document = parsed.content.value;
            if (document.theory !== shape.theory) {
                return {
                    tag: "Err",
                    content: [
                        {
                            message:
                                `Cannot load document with theory "${document.theory}"` +
                                `using shape "${shape.theory}".`,
                            path: ["theory"],
                        },
                    ],
                };
            }

            return {
                tag: "Ok",
                content: modelNotebookFromStore(shape, store, result.content),
            };
        },
        async createInstance<S extends Shape>(
            schema: Notebook<S, ModelDocument, Handle, Version>,
            options: { title: string },
        ) {
            const shape = schema.shape;
            if (!shape.supportsInstances) {
                return {
                    tag: "Err",
                    content: [
                        {
                            message: `Shape \`${shape.theory ?? "unnamed"}\` does not support instances`,
                        },
                    ],
                };
            }

            const schemaRef = store.getDocumentRef(handleOf(schema));
            const document = InstanceMethods.newInstanceDocument({
                _id: schemaRef.id,
                _version: schemaRef.version,
                _server: schemaRef.server ?? "",
            });
            document.name = options.title;

            const handle = await store.createHandle(document);
            const instance = instanceFromStore(schema, store, handle);
            assertWritableDocument(instance);
            return {
                tag: "Ok",
                content: instance,
            };
        },
        async createLLMConversation<Attachment extends SupportedDocument<Shape, Handle, Version>>(
            attachment: Attachment,
            llmModel: string,
            options: { title: string },
        ) {
            const attachmentRef = store.getDocumentRef(handleOf(attachment));
            const document = LLMConversationMethods.newLLMConversationDocument(
                {
                    _id: attachmentRef.id,
                    _version: attachmentRef.version,
                    _server: attachmentRef.server ?? "",
                },
                llmModel,
            );
            document.name = options.title;

            const handle = await store.createHandle(document);
            const conversation = llmConversationFromStore(store, handle, attachment);
            assertWritableDocument(conversation);
            return conversation;
        },
        async loadLLMConversationFromRef<
            Attachment extends SupportedDocument<Shape, Handle, Version>,
        >(attachment: Attachment, ref: DocumentRef) {
            const result = await store.getHandle(ref);
            if (result.tag === "Err") {
                return result;
            }
            const document = store.getDocumentSnapshot(result.content);
            if (document.type !== "llmconversation") {
                return {
                    tag: "Err",
                    content: [
                        {
                            message: `Cannot load document of type "${document.type}" as an LLM conversation.`,
                            path: ["type"],
                        },
                    ],
                };
            }
            const attachmentRef = store.getDocumentRef(handleOf(attachment));
            if (
                document.llmConversationOf._id !== attachmentRef.id ||
                document.llmConversationOf._version !== attachmentRef.version ||
                document.llmConversationOf._server !== (attachmentRef.server ?? "")
            ) {
                return {
                    tag: "Err",
                    content: [
                        {
                            message: `Cannot load conversation attached to "${document.llmConversationOf._id}" using attachment "${attachmentRef.id}".`,
                            path: ["llmConversationOf"],
                        },
                    ],
                };
            }
            return {
                tag: "Ok",
                content: llmConversationFromStore(store, result.content, attachment),
            };
        },
        async loadInstanceFromRef<S extends Shape>(
            schema: Notebook<S, ModelDocument, Handle, Version>,
            ref: DocumentRef,
        ) {
            if (!schema.shape.supportsInstances) {
                return {
                    tag: "Err",
                    content: [
                        {
                            message: `Shape${schema.shape.theory ? ' "' + schema.shape.theory + '"' : ""} does not support instances`,
                        },
                    ],
                };
            }

            const result = await store.getHandle(ref);
            if (result.tag === "Err") {
                return result;
            }

            const parseResult = parseInstanceData(store.getDocumentSnapshot(result.content));
            if (parseResult.tag === "Err") {
                return { tag: "Err" as const, content: parseResult.content };
            }
            const parsedDocument = parseResult.content.value;

            const schemaRef = store.getDocumentRef(handleOf(schema));
            if (
                parsedDocument.instanceOf._id !== schemaRef.id ||
                parsedDocument.instanceOf._version !== schemaRef.version ||
                parsedDocument.instanceOf._server !== (schemaRef.server ?? "")
            ) {
                return {
                    tag: "Err",
                    content: [
                        {
                            message:
                                `Cannot load instance of schema "${parsedDocument.instanceOf._id}" ` +
                                `using schema "${schemaRef.id}".`,
                            path: ["instanceOf"],
                        },
                    ],
                };
            }

            return {
                tag: "Ok",
                content: instanceFromStore(schema, store, result.content),
            };
        },
        async beginTransaction<
            Docs extends Record<string, SupportedDocument<Shape, Handle, Version>>,
        >(docs: Docs): Promise<{ tx: Transaction<Handle, Version>; draftDocs: Docs }> {
            const sources = Object.values(docs) as Array<SupportedDocument<Shape, Handle, Version>>;

            for (const doc of sources) {
                if (sources.some((other) => other !== doc && handleOf(other) === handleOf(doc))) {
                    throw new Error("A document appears more than once in the transaction.");
                }
            }

            // Stage a draft of each document. Drafts are ordinary documents
            // as far as resolution is concerned: a draft's own ref resolves to
            // the draft, while a source's ref keeps resolving to the committed
            // document.
            const draftHandleBySource = new Map<Handle, Handle>();
            const draftHandleBySourceRefId = new Map<string, Handle>();
            for (const doc of sources) {
                const draftHandle = store.createDraft(handleOf(doc));
                draftHandleBySource.set(handleOf(doc), draftHandle);
                draftHandleBySourceRefId.set(store.getDocumentRef(handleOf(doc)).id, draftHandle);
            }

            const drafts = new Map<Handle, SupportedDocument<Shape, Handle, Version>>();

            /** Discard a staged draft: automatically release the bound draft
             * document and stop tracking the draft in the store. */
            const discardStagedDraft = (draftHandle: Handle): void => {
                drafts.get(draftHandle)?.dispose();
                drafts.delete(draftHandle);
                store.discardDraft(draftHandle);
            };

            /** Construct the draft counterpart of a staged document, or
             * undefined when it cannot be drafted yet because it binds to the
             * draft of another staged document that has not been drafted. */
            async function draftDoc(
                doc: SupportedDocument<Shape, Handle, Version>,
            ): Promise<SupportedDocument<Shape, Handle, Version> | undefined> {
                const draftHandle = draftHandleBySource.get(handleOf(doc))!;
                const document = doc.data();
                switch (document.type) {
                    case "model": {
                        return modelNotebookFromStore(
                            (doc as Notebook<Shape, ModelDocument, Handle, Version>).shape,
                            store,
                            draftHandle,
                        );
                    }
                    case "instance": {
                        //  bind it to the schema's own draft when the schema is
                        // also staged in the transaction, and otherwise to the
                        // real schema resolved through the store.
                        const instanceOf = document.instanceOf;
                        let schemaHandle = draftHandleBySourceRefId.get(instanceOf._id);
                        if (schemaHandle === undefined) {
                            const result = await store.getHandle({
                                id: instanceOf._id,
                                version: instanceOf._version,
                                server: instanceOf._server,
                            });
                            if (result.tag === "Err") {
                                throw new Error(
                                    `Cannot resolve the schema of instance "${doc.title}": ` +
                                        result.content.map((issue) => issue.message).join("\n"),
                                );
                            }
                            schemaHandle = result.content;
                        }
                        if (
                            parseNotebookData(store.getDocumentSnapshot(schemaHandle)).tag === "Err"
                        ) {
                            throw new Error(
                                `The schema of instance "${doc.title}" is not a model document.`,
                            );
                        }
                        const schema = modelNotebookFromStore(
                            (doc as Notebook<Shape, ModelDocument, Handle, Version>).shape,
                            store,
                            schemaHandle,
                        );
                        return instanceFromStore(schema, store, draftHandle);
                    }
                    case "llmconversation": {
                        // binds to the draft of the document it is attached to
                        // when that document is also staged in the transaction,
                        // and otherwise to the real document.
                        const attachment = (
                            doc as LLMConversation<SupportedDocument<Shape, Handle, Version>>
                        ).attachment;
                        if (draftHandleBySource.has(handleOf(attachment))) {
                            const attachmentDraft = drafts.get(
                                draftHandleBySource.get(handleOf(attachment))!,
                            );
                            if (attachmentDraft === undefined) {
                                return undefined;
                            }
                            return llmConversationFromStore(store, draftHandle, attachmentDraft);
                        }
                        return llmConversationFromStore(store, draftHandle, attachment);
                    }
                    default:
                        return assertExhaustive(document["type"]);
                }
            }

            // Draft the staged documents in dependency order
            const pending = [...sources];
            try {
                while (pending.length > 0) {
                    // Wait for all constructions, even if one fails, so every
                    // instance owner can be released by the failure cleanup.
                    const results = await Promise.allSettled(pending.map((doc) => draftDoc(doc)));
                    for (const [index, result] of results.entries()) {
                        if (result.status === "fulfilled" && result.value !== undefined) {
                            drafts.set(
                                draftHandleBySource.get(handleOf(pending[index]!))!,
                                result.value,
                            );
                        }
                    }
                    const drafted = results.map((result) => {
                        if (result.status === "rejected") {
                            throw result.reason;
                        }
                        return result.value;
                    });
                    const remaining = pending.filter((_, index) => drafted[index] === undefined);
                    if (remaining.length === pending.length) {
                        throw new Error(
                            "The staged conversations are attached in a cycle, " +
                                "so no draft order exists.",
                        );
                    }
                    pending.splice(0, pending.length, ...remaining);
                }
            } catch (error) {
                for (const draftHandle of draftHandleBySource.values()) {
                    discardStagedDraft(draftHandle);
                }
                throw error;
            }

            const draftDocs = Object.fromEntries(
                Object.entries(docs).map(([key, doc]) => [
                    key,
                    drafts.get(draftHandleBySource.get(handleOf(doc))!),
                ]),
            ) as Docs;

            const staged = sources.map((doc) => ({
                source: doc,
                sourceHandle: handleOf(doc),
                draftHandle: draftHandleBySource.get(handleOf(doc))!,
            }));

            let state: "open" | "committed" | "aborted" = "open";
            const tx: Transaction<Handle, Version> = {
                commit(): Commit<Handle, Version> {
                    if (state !== "open") {
                        throw new Error(`The transaction has already been ${state}.`);
                    }
                    state = "committed";
                    for (const draft of drafts.values()) {
                        draft.dispose();
                    }

                    const documents = new Map<
                        SupportedDocument<Shape, Handle, Version>,
                        DocumentChange<Version>
                    >();
                    for (const { source, sourceHandle, draftHandle } of staged) {
                        documents.set(source, store.commitDraft(sourceHandle, draftHandle));
                    }
                    return { documents };
                },
                abort(): void {
                    if (state !== "open") {
                        throw new Error(`The transaction has already been ${state}.`);
                    }
                    state = "aborted";
                    for (const { draftHandle } of staged) {
                        discardStagedDraft(draftHandle);
                    }
                },
            };

            return { tx, draftDocs };
        },
    };
    return binder;
}

function refForLink(link: { _id: string; _version: string | null; _server: string }): DocumentRef {
    return { id: link._id, version: link._version, server: link._server };
}

function resolutionIssue(message: string): Result<never> {
    return { tag: "Err", content: [{ message }] };
}

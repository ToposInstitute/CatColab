import type { LinkType } from "catcolab-document-types";
import {
    type AnyCellType,
    type Binder,
    type DocumentRef,
    type DocumentSearchResult,
    documentLinkTypes,
    type LLMConversation,
    type RelatedDocumentsParams,
    type Shape,
    type SupportedDocument,
    type Transaction,
    type WritableDoc,
} from "catcolab-documents";
import type { ContextExecScope } from "../inference/context_exec";
import { resolveSupportedDocument } from "./document_resolution";
import {
    type BaseScopeEntry,
    type DocumentBinding,
    documentBinding,
    type ReadOnlyScopedDocument,
    type StagedScopedDocument,
    uniqueBinding,
    validateDraft,
} from "./scoped_document";

type ScopeEntry =
    | { kind: "dependency"; link: LinkType; ref: DocumentRef }
    | { kind: "attachment" }
    | { kind: "dependent"; link: LinkType; ref: DocumentRef };

export type LLMConversationExecutionScope = {
    readonly bindings: ContextExecScope;
    readonly readonlyDocumentBindings: ReadOnlyScopedDocument[];
    readonly systemPromptSuffix: string;
    validate(): Promise<ReadonlyArray<string>>;
    commit(): void;
    abort(): void;
};

export async function createLLMConversationExecutionScope<
    Handle,
    Version,
    Attachment extends SupportedDocument<Shape, Handle, Version>,
>(
    conversation: LLMConversation<Attachment>,
    binder: Binder<Handle, Version>,
): Promise<LLMConversationExecutionScope> {
    const { stagedDocuments, readonlyDocumentBindings, tx } = await createScopedDocuments(
        conversation,
        binder,
    );
    const searchDocuments = createSearchDocuments(binder);
    const documentsInScope = () => [...stagedDocuments, ...readonlyDocumentBindings];

    return {
        readonlyDocumentBindings,
        get bindings() {
            const documents = documentsInScope();
            return Object.freeze({
                ...Object.fromEntries(documents.map(({ binding, value }) => [binding, value])),
                ...collectVocabularies(documents),
                listRelatedDocuments: createListRelatedDocuments(binder, documents),
                searchDocuments,
            });
        },
        get systemPromptSuffix() {
            const descriptions: string[] = [];
            if (stagedDocuments.length > 0) {
                descriptions.push(describeDocuments("Working copies", stagedDocuments));
            }
            if (readonlyDocumentBindings.length > 0) {
                descriptions.push(
                    describeDocuments("Read-only documents", readonlyDocumentBindings),
                );
            }
            descriptions.push(
                "Read-only documents may be queried but not changed. Only writable documents are editable drafts.",
            );
            const cellTypes = Object.entries(collectVocabularies(documentsInScope()));
            if (cellTypes.length > 0) {
                const names = cellTypes.map(([name, type]) => `\`${name}\` (\`${type.kind}\`)`);
                descriptions.push(
                    `The cell types for querying notebooks and for use with writable notebooks' \`add\` method are: ${names.join(", ")}.`,
                );
            }
            return descriptions.join("\n\n");
        },
        async validate() {
            const problems: string[] = [];
            for (const document of stagedDocuments) {
                problems.push(...(await document.validate()));
            }
            return problems;
        },
        commit() {
            void tx.commit();
        },
        abort() {
            tx.abort();
        },
    };
}

type DocumentSummary = Pick<DocumentSearchResult, "name" | "typeName" | "createdAt" | "ref">;

function createSearchDocuments(
    binder: Pick<Binder<unknown, unknown>, "searchDocuments">,
): (query: string) => DocumentSummary[] {
    return (query) => binder.searchDocuments({ titleContains: query }).map(summarizeDocument);
}

function summarizeDocument({
    ref,
    name,
    typeName,
    createdAt,
}: DocumentSearchResult): DocumentSummary {
    return { ref, name, typeName, createdAt };
}

function createListRelatedDocuments(
    binder: Pick<Binder<unknown, unknown>, "searchDocuments">,
    documents: readonly BaseScopeEntry<DocumentBinding<SupportedDocument>>[],
) {
    return (
        document: DocumentBinding<SupportedDocument> | DocumentSummary,
        options: Omit<RelatedDocumentsParams, "docRef">,
    ) => {
        const entry = documents.find(({ value }) => value === document);
        const docRef = entry?.originalRef ?? document.ref;
        if (docRef === undefined) {
            throw new Error("Pass a document binding or a summary returned by document lookup.");
        }

        const related = Object.fromEntries<DocumentSummary[]>(
            documentLinkTypes.map((link) => [link, []]),
        ) as Record<LinkType, DocumentSummary[]>;
        for (const result of binder.searchDocuments({ relatedTo: { ...options, docRef } })) {
            const summary = summarizeDocument(result);
            for (const link of result.matchedLinkTypes ?? []) {
                related[link].push(summary);
            }
        }
        return related;
    };
}

async function createScopedDocuments<
    Handle,
    Version,
    Attachment extends SupportedDocument<Shape, Handle, Version>,
>(
    conversation: LLMConversation<Attachment>,
    binder: Binder<Handle, Version>,
): Promise<{
    stagedDocuments: StagedScopedDocument[];
    readonlyDocumentBindings: ReadOnlyScopedDocument[];
    tx: Transaction<Handle, Version>;
}> {
    const origin = conversation.attachment;

    const originRef = origin.ref;
    const dependsOn = binder.searchDocuments({
        relatedTo: { docRef: originRef, direction: "depends-on" },
    });
    const usedBy = binder.searchDocuments({
        relatedTo: { docRef: originRef, direction: "used-by" },
    });

    // Include the origin together with every document it depends on and every
    // document that depends on it. The running conversation is the one
    // exception: we don't put it into the scope.
    const conversationRefId = conversation.ref.id;
    const entries: Array<ScopeEntry> = [];
    for (const { ref, matchedLinkTypes } of dependsOn) {
        for (const link of matchedLinkTypes ?? []) {
            entries.push({ kind: "dependency", link, ref });
        }
    }
    entries.push({ kind: "attachment" });
    for (const { ref, matchedLinkTypes } of usedBy) {
        if (ref.id === conversationRefId) {
            continue;
        }
        for (const link of matchedLinkTypes ?? []) {
            entries.push({ kind: "dependent", link, ref });
        }
    }

    // Resolve the entries into API objects and stage only writable documents
    // in a single transaction. The origin is an API object already; linked
    // documents resolve through the store, and those that resolve to no API
    // object are omitted. Read-only documents stay in scope without drafts.
    const resolved: Record<string, SupportedDocument<Shape, Handle, Version>> = {};
    const staged: Record<string, WritableDoc<SupportedDocument<Shape, Handle, Version>>> = {};
    const dependencies: Array<{ link: LinkType; key: string }> = [];
    const dependents: Array<{ link: LinkType; key: string }> = [];
    let attachmentKey: string | undefined;
    for (const [index, entry] of entries.entries()) {
        const document =
            entry.kind === "attachment"
                ? origin
                : (await resolveSupportedDocument(binder, entry.ref))?.document;
        if (document === undefined) {
            continue;
        }
        const key = `document${index}`;
        resolved[key] = document;
        if (document.access === "writable") {
            staged[key] = document;
        }
        switch (entry.kind) {
            case "dependency":
                dependencies.push({ link: entry.link, key });
                break;
            case "attachment":
                attachmentKey = key;
                break;
            case "dependent":
                dependents.push({ link: entry.link, key });
                break;
        }
    }
    if (attachmentKey === undefined) {
        throw new Error("The attached document is not in the scope.");
    }
    const { tx, draftDocs } = await binder.beginTransaction(staged);
    // Name the in-scope documents in the order they are presented: repeated
    // titles get distinct bindings, and the descriptions below refer to
    // other documents by these names. Writable sources are replaced by drafts.
    const scopeDocs = { ...resolved, ...draftDocs };
    const usedBindings = new Set<string>();
    const bindingOfKey = new Map<string, string>();
    for (const key of [
        attachmentKey,
        ...dependencies.map((dependency) => dependency.key),
        ...dependents.map((dependent) => dependent.key),
    ]) {
        bindingOfKey.set(key, uniqueBinding(scopeDocs[key]!.title, usedBindings));
    }

    /** The sentence introducing an in-scope document. */
    const introduces = (key: string, kind: "attached document" | "document") => {
        const document = scopeDocs[key]!;
        const access = document.access === "writable" ? "writable" : "read-only";
        return `\`${bindingOfKey.get(key)}\` is the ${access} ${kind} ${JSON.stringify(document.title)}.`;
    };

    /** The clause describing one outgoing link of a document. */
    const pointsTo = (name: LinkType, target: string) =>
        ` Its \`${name}\` link points to \`${target}\`.`;

    const stagedDocuments: StagedScopedDocument[] = [];
    const readonlyDocumentBindings: ReadOnlyScopedDocument[] = [];
    const addScopedDocument = (key: string, description: string) => {
        const binding = bindingOfKey.get(key)!;
        const document = scopeDocs[key]!;
        const entry = { binding, originalRef: resolved[key]!.ref, description };
        if (document.access === "readonly") {
            readonlyDocumentBindings.push({ ...entry, value: documentBinding(document) });
        } else {
            stagedDocuments.push({
                ...entry,
                value: documentBinding(document),
                validate: () => validateDraft(document, binding),
            });
        }
    };

    // Write one sentence per in-scope document: the attached document describes
    // the links out to its dependencies, and each dependent describes the link
    // through which it points at the attached document.
    addScopedDocument(
        attachmentKey,
        introduces(attachmentKey, "attached document") +
            dependencies.map(({ link, key }) => pointsTo(link, bindingOfKey.get(key)!)).join(""),
    );
    for (const { key } of dependencies) {
        addScopedDocument(key, introduces(key, "document"));
    }
    for (const { link, key } of dependents) {
        addScopedDocument(
            key,
            introduces(key, "document") + pointsTo(link, bindingOfKey.get(attachmentKey)!),
        );
    }

    return { stagedDocuments, readonlyDocumentBindings, tx };
}

function describeDocuments(
    heading: string,
    documents: readonly BaseScopeEntry<DocumentBinding<SupportedDocument>>[],
) {
    return `${heading}:\n${documents.map(({ description }) => description).join("\n")}`;
}

function collectVocabularies(
    documents: readonly BaseScopeEntry<DocumentBinding<SupportedDocument>>[],
) {
    const vocabularies: Record<string, AnyCellType> = {};
    const seen = new Set<NonNullable<Shape["cellTypes"]>>();
    for (const { value } of documents) {
        if (!("shape" in value)) {
            continue;
        }
        const { shape } = value;
        const { cellTypes } = shape;
        if (cellTypes === undefined || seen.has(cellTypes)) {
            continue;
        }
        seen.add(cellTypes);
        const theory =
            shape.theory
                ?.normalize("NFKD")
                .replace(/[^A-Za-z0-9_$]+/g, "_")
                .replace(/^_+|_+$/g, "") || "unnamed";
        for (const [name, type] of Object.entries(cellTypes)) {
            vocabularies[`${theory}_${name}`] = type;
        }
    }
    return vocabularies;
}

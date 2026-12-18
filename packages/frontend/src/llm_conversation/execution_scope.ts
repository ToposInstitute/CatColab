import type { LinkType } from "catcolab-document-types";
import {
    type AnyCellType,
    type Binder,
    type DocumentRef,
    type DocumentSearchResult,
    documentLinkTypes,
    type LLMConversation,
    type LLMConversationReader,
    type RelatedDocumentsParams,
    type Shape,
    type SupportedDocument,
    type Transaction,
} from "catcolab-documents";
import type { ContextExecScope } from "../inference/context_exec";
import { resolveSupportedDocument } from "./document_resolution";
import {
    type BaseScopeEntry,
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
    conversation: LLMConversationReader<Attachment> | LLMConversation<Attachment>,
    binder: Binder<Handle, Version>,
): Promise<LLMConversationExecutionScope> {
    const { stagedDocuments, tx } = await createScopedDocuments(conversation, binder);
    const readonlyDocumentBindings: ReadOnlyScopedDocument[] = [];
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
            const descriptions = [describeDocuments("Working copies", stagedDocuments)];
            if (readonlyDocumentBindings.length > 0) {
                descriptions.push(
                    describeDocuments("Read-only documents", readonlyDocumentBindings),
                );
            }
            const cellTypes = Object.entries(collectVocabularies(documentsInScope()));
            if (cellTypes.length > 0) {
                const names = cellTypes.map(([name, type]) => `\`${name}\` (\`${type.kind}\`)`);
                descriptions.push(
                    `The cell types for querying notebooks and for \`add\` on working copies are: ${names.join(", ")}.`,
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
    documents: readonly BaseScopeEntry<SupportedDocument>[],
) {
    return (
        document: SupportedDocument | DocumentSummary,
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
    conversation: LLMConversationReader<Attachment> | LLMConversation<Attachment>,
    binder: Binder<Handle, Version>,
): Promise<{
    stagedDocuments: ReadonlyArray<StagedScopedDocument>;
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

    // Stage the origin together with every document it depends on and every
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

    // Resolve the entries into API objects and stage their drafts in a single
    // transaction. The origin is an API object already; the linked documents
    // resolve through the store, and those that resolve to no API object are
    // omitted.
    const staged: Record<string, SupportedDocument<Shape, Handle, Version>> = {};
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
        staged[key] = document;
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

    // Name the staged documents in the order they are presented: repeated
    // titles get distinct bindings, and the descriptions below refer to
    // other documents by these names.
    const usedBindings = new Set<string>();
    const bindingOfKey = new Map<string, string>();
    for (const key of [
        attachmentKey,
        ...dependencies.map((dependency) => dependency.key),
        ...dependents.map((dependent) => dependent.key),
    ]) {
        bindingOfKey.set(key, uniqueBinding(draftDocs[key]!.title, usedBindings));
    }

    /** The sentence introducing a staged document. */
    const introduces = (key: string, kind: "attached document" | "document") =>
        `\`${bindingOfKey.get(key)}\` is the ${kind} ${JSON.stringify(draftDocs[key]!.title)}.`;

    /** The clause describing one outgoing link of a document. */
    const pointsTo = (name: LinkType, target: string) =>
        ` Its \`${name}\` link points to \`${target}\`.`;

    /** The execution-scope representation of a staged draft. */
    const scopedDocument = (key: string, description: string): StagedScopedDocument => ({
        binding: bindingOfKey.get(key)!,
        value: draftDocs[key]!,
        originalRef: staged[key]!.ref,
        description,
        validate: () => validateDraft(draftDocs[key]!, bindingOfKey.get(key)!),
    });

    // Write one sentence per staged document: the attached document describes
    // the links out to its dependencies, and each dependent describes the link
    // through which it points at the attached document.
    const attachedDocument = scopedDocument(
        attachmentKey,
        introduces(attachmentKey, "attached document") +
            dependencies.map(({ link, key }) => pointsTo(link, bindingOfKey.get(key)!)).join(""),
    );
    const dependencyDocuments = dependencies.map(({ key }) =>
        scopedDocument(key, introduces(key, "document")),
    );
    const dependentDocuments = dependents.map(({ link, key }) =>
        scopedDocument(
            key,
            introduces(key, "document") + pointsTo(link, bindingOfKey.get(attachmentKey)!),
        ),
    );

    return {
        stagedDocuments: [attachedDocument, ...dependencyDocuments, ...dependentDocuments],
        tx,
    };
}

function describeDocuments(
    heading: string,
    documents: readonly BaseScopeEntry<SupportedDocument>[],
) {
    return `${heading}:\n${documents.map(({ description }) => description).join("\n")}`;
}

function collectVocabularies(documents: readonly BaseScopeEntry<SupportedDocument>[]) {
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

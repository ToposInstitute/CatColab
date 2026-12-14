import type { LinkType } from "catcolab-document-types";
import {
    type AnyCellType,
    type Binder,
    type DocumentRef,
    type DocumentSummary,
    type LLMConversation,
    matchingDocuments,
    type MetaDocument,
    type RelatedDocumentsOptions,
    type Shape,
    type SupportedDocument,
    type Transaction,
} from "catcolab-documents";
import type { ContextExecScope } from "../inference/context_exec";
import { resolveSupportedDocument } from "./document_resolution";
import { type ScopedDocument, uniqueBinding, validateDraft } from "./scoped_document";

type ScopeEntry =
    | { kind: "dependency"; link: LinkType; ref: DocumentRef }
    | { kind: "attachment" }
    | { kind: "dependent"; link: LinkType; ref: DocumentRef };

export type LLMConversationExecutionScope = {
    bindings: ContextExecScope;
    systemPromptSuffix: string;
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
    const { documents, vocabularies, tx } = await createScopedDocuments(conversation, binder);

    // Every staged document brings its shape's cell types with it: both as
    // bindings for the code the LLM runs and as a description of what the
    // `add` method of the notebook documents accepts.
    const vocabularyDescription =
        Object.keys(vocabularies).length === 0
            ? undefined
            : `The cell types of the notebook documents, for use with their \`add\` method, are: ${Object.entries(
                  vocabularies,
              )
                  .map(([name, type]) => `\`${name}\` (\`${type.kind}\`)`)
                  .join(", ")}.`;

    const descriptions = documents.map((document) => document.description);
    return {
        bindings: Object.freeze({
            ...Object.fromEntries(documents.map(({ binding, value }) => [binding, value])),
            ...vocabularies,
            listRelatedDocuments: createListRelatedDocuments(binder, documents),
            searchDocuments: createSearchDocuments(binder.meta),
        }),
        systemPromptSuffix: [
            `The following documents are in scope:\n${descriptions.join("\n")}`,
            ...(vocabularyDescription === undefined ? [] : [vocabularyDescription]),
        ].join("\n\n"),
        async validate() {
            const problems: string[] = [];
            for (const document of documents) {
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

function createSearchDocuments(meta: MetaDocument): (query: string) => DocumentSummary[] {
    return (query) =>
        matchingDocuments(meta.data().documents, { query, deleted: false }).map(
            ([id, { name, typeName, createdAt }]) => ({
                name,
                typeName,
                createdAt,
                ref: { id, version: null },
            }),
        );
}

function createListRelatedDocuments(
    binder: Pick<Binder<unknown, unknown>, "listRelatedDocuments">,
    documents: readonly ScopedDocument[],
) {
    return (document: SupportedDocument | DocumentSummary, options: RelatedDocumentsOptions) => {
        const scopedDocument = documents.find(({ value }) => value === document);
        if (scopedDocument !== undefined) {
            return binder.listRelatedDocuments(scopedDocument.originalRef, options);
        }

        const ref = document.ref;
        if (ref === undefined) {
            throw new Error("Pass a document binding or a summary returned by document lookup.");
        }
        return binder.listRelatedDocuments(ref, options);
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
    documents: ReadonlyArray<ScopedDocument>;
    vocabularies: Readonly<Record<string, AnyCellType>>;
    tx: Transaction<Handle, Version>;
}> {
    const origin = conversation.attachment;

    const originRef = origin.ref;
    const dependsOn = binder.listRelatedDocuments(originRef, { direction: "depends-on" });
    const usedBy = binder.listRelatedDocuments(originRef, { direction: "used-by" });

    // Stage the origin together with every document it depends on and every
    // document that depends on it. The running conversation is the one
    // exception: we don't put it into the scope.
    const conversationRefId = conversation.ref.id;
    const entries: Array<ScopeEntry> = [];
    for (const link of Object.keys(dependsOn) as LinkType[]) {
        for (const { ref } of dependsOn[link]) {
            entries.push({ kind: "dependency", link, ref });
        }
    }
    entries.push({ kind: "attachment" });
    for (const link of Object.keys(usedBy) as LinkType[]) {
        for (const { ref } of usedBy[link]) {
            if (ref.id === conversationRefId) {
                continue;
            }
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
    const scopedDocument = (key: string, description: string): ScopedDocument => ({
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

    // Every staged document contributes its shape's cell types qualified by the
    // theory name. We do the same kind of normalisation as elsewhere to
    // generate valid bindings.
    const vocabularies: Record<string, AnyCellType> = {};
    const shapes = new Set<NonNullable<Shape["cellTypes"]>>();
    for (const draft of Object.values(draftDocs)) {
        if ("shape" in draft && draft.shape.cellTypes !== undefined) {
            if (shapes.has(draft.shape.cellTypes)) {
                continue;
            }
            shapes.add(draft.shape.cellTypes);
            const theory =
                draft.shape.theory
                    ?.normalize("NFKD")
                    .replace(/[^A-Za-z0-9_$]+/g, "_")
                    .replace(/^_+|_+$/g, "") || "unnamed";
            for (const [name, type] of Object.entries(draft.shape.cellTypes)) {
                vocabularies[`${theory}_${name}`] = type;
            }
        }
    }

    return {
        documents: [attachedDocument, ...dependencyDocuments, ...dependentDocuments],
        vocabularies,
        tx,
    };
}

import type { LinkType } from "catcolab-document-types";
import {
    type AnyCellType,
    type Binder,
    type DocumentRef,
    type LLMConversation,
    type Shape,
    type SupportedDocument,
    type Transaction,
    type WritableDoc,
} from "catcolab-documents";
import type { ContextExecScope } from "../inference/context_exec";
import {
    documentBinding,
    type ScopedDocument,
    uniqueBinding,
    validateDraft,
} from "./scoped_document";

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

    // Every in-scope document brings its shape's cell types with it: both as
    // bindings for querying cells and as a description of what writable
    // notebook documents accept through their `add` method.
    const vocabularyDescription =
        Object.keys(vocabularies).length === 0
            ? undefined
            : `The cell types for querying notebooks, and for use with writable notebooks' \`add\` method, are: ${Object.entries(
                  vocabularies,
              )
                  .map(([name, type]) => `\`${name}\` (\`${type.kind}\`)`)
                  .join(", ")}.`;

    const descriptions = documents.map((document) => document.description);
    return {
        bindings: Object.freeze({
            ...Object.fromEntries(documents.map(({ binding, value }) => [binding, value])),
            ...vocabularies,
        }),
        systemPromptSuffix: [
            `The following documents are in scope:\n${descriptions.join("\n")}`,
            "Read-only documents may be queried but not changed. Only writable documents are editable drafts.",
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

    // Include the origin together with every document it depends on and every
    // document that depends on it. The running conversation is the one
    // exception: we don't put it into the scope.
    const conversationRefId = conversation.ref.id;
    const entries: Array<ScopeEntry> = [];
    for (const [link, documents] of Object.entries(dependsOn)) {
        for (const { ref } of documents) {
            entries.push({ kind: "dependency", link: link as LinkType, ref });
        }
    }
    entries.push({ kind: "attachment" });
    for (const [link, documents] of Object.entries(usedBy)) {
        for (const { ref } of documents) {
            if (ref.id === conversationRefId) {
                continue;
            }
            entries.push({ kind: "dependent", link: link as LinkType, ref });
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
        const key = `document${index}`;
        let document: SupportedDocument<Shape, Handle, Version>;
        if (entry.kind === "attachment") {
            document = origin;
        } else {
            const result = await binder.resolveSupportedDocument(entry.ref);
            if (result.tag === "Err") {
                // TODO: Surface these errors somewhere.
                continue;
            }
            document = result.content;
        }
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
    const introduces = (key: string, kind: "attached document" | "document") =>
        `\`${bindingOfKey.get(key)}\` is the ${scopeDocs[key]!.access === "writable" ? "writable" : "read-only"} ${kind} ${JSON.stringify(scopeDocs[key]!.title)}.`;

    /** The clause describing one outgoing link of a document. */
    const pointsTo = (name: LinkType, target: string) =>
        ` Its \`${name}\` link points to \`${target}\`.`;

    /** The execution-scope representation of a source or draft document. */
    const scopedDocument = (key: string, description: string): ScopedDocument => ({
        binding: bindingOfKey.get(key)!,
        value: documentBinding(scopeDocs[key]!),
        description,
        validate: () =>
            draftDocs[key] === undefined
                ? Promise.resolve([])
                : validateDraft(draftDocs[key], bindingOfKey.get(key)!),
    });

    // Write one sentence per in-scope document: the attached document describes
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

    // Every in-scope document contributes its shape's cell types qualified by the
    // theory name. We do the same kind of normalisation as elsewhere to
    // generate valid bindings.
    const vocabularies: Record<string, AnyCellType> = {};
    const shapes = new Set<NonNullable<Shape["cellTypes"]>>();
    for (const draft of Object.values(scopeDocs)) {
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

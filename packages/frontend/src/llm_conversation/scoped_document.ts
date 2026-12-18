import type {
    DocumentRef,
    InstanceValidation,
    Issue,
    ModelValidation,
    ReadonlyDoc,
    SupportedDocument,
    WritableDoc,
} from "catcolab-documents";

type DocumentValidation = ModelValidation | InstanceValidation;

/**
 * A draft document staged in the execution scope of an LLM conversation.
 * Conversation drafts have nothing to validate, so they omit `validate`.
 */
export type DocumentDraft = {
    readonly title: string;
    validate?(): Promise<DocumentValidation>;
};

/**
 * A document exposed to LLM code with its read-only or writable API,
 * but without the `attachment` or `dispose` members.
 */
export type DocumentBinding<D> = D extends SupportedDocument
    ? Omit<D, "attachment" | "dispose">
    : never;

export type BaseScopeEntry<Value> = {
    binding: string;
    value: Value;
    originalRef: DocumentRef;
    description: string;
};

export type ReadOnlyScopedDocument = BaseScopeEntry<
    DocumentBinding<ReadonlyDoc<SupportedDocument>>
>;
export type StagedScopedDocument = BaseScopeEntry<
    DocumentBinding<WritableDoc<SupportedDocument>>
> & {
    validate(): Promise<ReadonlyArray<string>>;
};

export function documentBinding<D extends SupportedDocument>(document: D): DocumentBinding<D> {
    const descriptors: PropertyDescriptorMap = Object.getOwnPropertyDescriptors(document);
    delete descriptors.attachment;
    delete descriptors.dispose;
    const binding = Object.defineProperties({} as DocumentBinding<D>, descriptors);
    Object.freeze(binding);
    return binding;
}

/** A binding name for a document, unique among the bindings already used. */
export function uniqueBinding(title: string, used: Set<string>): string {
    const stem = title
        .normalize("NFKD")
        .replace(/[^A-Za-z0-9_$]+/g, "_")
        .replace(/^_+|_+$/g, "");
    const base = `document_${stem || "untitled"}`;
    let binding = base;
    for (let suffix = 2; used.has(binding); suffix += 1) {
        binding = `${base}_${suffix}`;
    }
    used.add(binding);
    return binding;
}

/** Validate a staged draft, reporting its issues under its binding name. */
export async function validateDraft(
    document: DocumentDraft,
    binding: string,
): Promise<ReadonlyArray<string>> {
    if (document.validate === undefined) {
        return [];
    }
    const validation = await document.validate();
    const issues = validationIssues(validation);
    if (issues.length > 0) {
        return [`${binding}: ${JSON.stringify(issues)}`];
    }
    return [];
}

function validationIssues(validation: DocumentValidation): ReadonlyArray<Issue> {
    if ("modelValidation" in validation) {
        return [...validation.modelValidation.issues, ...validation.issues];
    }
    return validation.issues;
}

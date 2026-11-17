import type {
    DocumentRef,
    InstanceValidation,
    Issue,
    ModelValidation,
    Shape,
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

export type ScopedDocumentValue = {
    readonly ref: DocumentRef;
    readonly shape?: Shape;
};

export type ReadOnlyScopedDocument = {
    binding: string;
    value: ScopedDocumentValue;
    originalRef: DocumentRef;
    description: string;
};

export type StagedScopedDocument = ReadOnlyScopedDocument & {
    validate(): Promise<ReadonlyArray<string>>;
};

export function documentBinding(document: ScopedDocumentValue): ScopedDocumentValue {
    const descriptors: PropertyDescriptorMap = Object.getOwnPropertyDescriptors(document);
    delete descriptors.attachment;
    delete descriptors.dispose;
    return Object.freeze(Object.defineProperties({} as ScopedDocumentValue, descriptors));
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

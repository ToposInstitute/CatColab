import type { DocumentAccess } from "./document-store";

export function assertWritableDocument<T extends { readonly access: DocumentAccess }>(
    document: T,
): asserts document is Extract<T, { readonly access: "writable" }> {
    if (document.access !== "writable") {
        throw new Error("Document is read-only");
    }
}

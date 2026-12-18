import { describe, expect, test } from "vitest";

import { assertWritableDocument } from "catcolab-documents";

describe("document access", () => {
    test("rejects read-only documents when narrowing to writable access", () => {
        expect(() => assertWritableDocument({ access: "readonly" })).toThrow(
            "Document is read-only",
        );
        expect(() => assertWritableDocument({ access: "writable" })).not.toThrow();
    });
});

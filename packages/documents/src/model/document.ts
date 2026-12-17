import { Model, Nb, type ModelDocument } from "catcolab-document-methods";
import type { ModelJudgment } from "catcolab-document-types";
import { documentLink, type DocumentRef, type DocumentStore } from "../document-store";
import { registerDocument } from "../document/handle_registry";
import {
    findObjectType,
    type AnyCellType,
    type CellTypeOf,
    type EquationType,
    type InstantiationType,
    type MorphismEndpointValue,
    type MorphismType,
    type MorphismTypesOf,
    type ObjectType,
    type RichTextType,
    type Shape,
} from "../shape";
import type { Commit } from "../transaction";
import { assertExhaustive } from "../util/assert_exhaustive";
import { createSubscriptionScope } from "../util/subscription-scope";
import { obFromMorphismEndpoint } from "./cell";
import {
    parseNotebookData,
    getNotebookData,
    shapeHasCell,
    type CellData,
    type EquationCellData,
    type EquationSideData,
    type InstantiationCellData,
    type MorphismCellData,
    type MorphismEndpointCellData,
    type ModelNotebookData,
    type ObjectCellData,
    type RichTextCellData,
} from "./data";
import { deleteNotebookCell } from "./delete-cell";
import { subscribeToModelChanges } from "./dependencies";
import { duplicateNotebookCell } from "./duplicate-cell";
import type { ModelValidation } from "./elaborated-model";
import { morphismEndpointsEqual } from "./endpoint";
import { morphismTypesEqual, objectTypesEqual } from "./equality";
import { morFromSide } from "./equation-translate";
import { moveNotebookCellDown, moveNotebookCellTo, moveNotebookCellUp } from "./move-cell";
import type { NotebookDocument } from "./notebook-document";
import {
    encodeSpecializations,
    isCellRef,
    updateNotebookCell,
    type AnyCellPatch,
    type CellPatchOf,
    type CellRef,
    type InstantiationCellPatch,
} from "./update";
import { createNotebookValidator } from "./validation";

export type { ModelDocument } from "catcolab-document-methods";

/**
 * The value given to [`Notebook.add`].
 */
type CellValuesOf<S extends Shape, T extends CellTypeOf<S>> = T extends RichTextType
    ? { content: string }
    : T extends ObjectType
      ? { label: string | null }
      : T extends MorphismType
        ? {
              label: string | null;
              from: MorphismEndpointValue<
                  T,
                  "domain",
                  MorphismEndpointCellData<S, T, "domain">
              > | null;
              to: MorphismEndpointValue<
                  T,
                  "codomain",
                  MorphismEndpointCellData<S, T, "codomain">
              > | null;
          }
        : T extends EquationType
          ? { label: string | null; lhs?: EquationSideData; rhs?: EquationSideData }
          : T extends InstantiationType
            ? { label: string | null; model: Notebook<S, ModelDocument> | null } & Pick<
                  InstantiationCellPatch<S>,
                  "specializations"
              >
            : never;

/** The data of a cell added to a notebook, by the cell type passed to [`Notebook.add`]. */
export type AddedCellOf<S extends Shape, T extends CellTypeOf<S>> = T extends RichTextType
    ? RichTextCellData
    : T extends ObjectType
      ? ObjectCellData<T>
      : T extends MorphismType
        ? MorphismCellData<T>
        : T extends EquationType
          ? EquationCellData
          : T extends InstantiationType
            ? InstantiationCellData
            : never;

function isCellType(value: AnyCellType | Shape): value is AnyCellType {
    return "kind" in value;
}

function shapeSupportsCell(shape: Shape, type: AnyCellType): boolean {
    switch (type.kind) {
        case "instantiation":
        case "rich-text":
            return true;
        case "object":
            return findObjectType(shape, type.obType) !== undefined;
        case "morphism": {
            const required = type.endpoints;
            return (
                Object.values(shape.morphisms ?? {}).some((candidate) => {
                    if (!morphismTypesEqual(candidate.morType, type.morType)) {
                        return false;
                    }
                    if (required === undefined) {
                        return true;
                    }
                    const endpoints = candidate.endpoints;
                    return (
                        endpoints !== undefined &&
                        morphismEndpointsEqual(endpoints.domain, required.domain) &&
                        morphismEndpointsEqual(endpoints.codomain, required.codomain)
                    );
                }) ?? false
            );
        }
        case "path-equation":
            return shape.supportsEquations === true;
        default:
            return assertExhaustive(type["kind"]);
    }
}

function shapeSupportsShape(shape: Shape, required: Shape): boolean {
    if (required.objects !== undefined) {
        for (const type of Object.values(required.objects)) {
            if (!shapeSupportsCell(shape, type)) {
                return false;
            }
        }
    }

    if (required.morphisms !== undefined) {
        for (const type of Object.values(required.morphisms)) {
            if (!shapeSupportsCell(shape, type)) {
                return false;
            }
        }
    }

    if (required.informal !== undefined) {
        for (const type of Object.values(required.informal)) {
            if (!shapeSupportsCell(shape, type)) {
                return false;
            }
        }
    }

    return true;
}

export function cellMatchesFilter(cell: CellData, filter: AnyCellType | Shape): boolean {
    if (isCellType(filter)) {
        switch (filter.kind) {
            case "instantiation":
            case "rich-text":
                return cell.kind === filter.kind;
            case "object":
                if (cell.kind !== "object") {
                    return false;
                }
                return objectTypesEqual(filter.obType, cell.type.obType);
            case "morphism":
                if (cell.kind !== "morphism") {
                    return false;
                }
                return morphismTypesEqual(filter.morType, cell.type.morType);
            case "path-equation":
                return cell.kind === "path-equation";
            default:
                return assertExhaustive(filter["kind"]);
        }
    }

    return shapeHasCell(filter, cell);
}

export interface Notebook<
    S extends Shape = Shape,
    D extends NotebookDocument = NotebookDocument,
    H = unknown,
    V = unknown,
> {
    readonly ref: Readonly<DocumentRef>;
    readonly shape: S;
    readonly title: string;

    add<T extends CellTypeOf<S>>(type: T, values: CellValuesOf<S, T>): AddedCellOf<S, T>;
    cells(): readonly CellData[];
    cellsOf(typeOrShape: AnyCellType | Shape): readonly CellData[];
    supports(typeOrShape: AnyCellType | Shape): boolean;
    /** A read-only view of the document data, a nicer presentation than what `dump()` returns. */
    data(): ModelNotebookData;
    update(patch: Partial<{ title: string }>): void;
    /** Patch a cell. */
    update<C extends CellData>(cell: C, patch: CellPatchOf<S, C>): void;
    delete(cell: CellRef): void;
    /** Move a cell one position up, if possible. */
    moveUp(cell: CellRef): void;
    /** Move a cell one position down, if possible. */
    moveDown(cell: CellRef): void;
    /** Move a cell to an index in the cell order, clamped to the ends. */
    moveTo(cell: CellRef, index: number): void;
    /** Duplicate a cell, inserting the copy after it in the cell order. */
    duplicate(cell: CellRef): CellData | undefined;
    /** Dump the underlying document object. */
    dump(): D;
    /** Subscribe to changes to the notebook or any resolved instantiation dependency. */
    onChange(callback: () => void): () => void;
    validate(): Promise<ModelValidation<S>>;
    onValidate(callback: (result: ModelValidation<S>) => void): () => void;
    /** Release subscriptions owned by this notebook. Idempotent. */
    dispose(): void;

    /** Undo the changes this notebook's document received in a commit. */
    revert(commit: Commit<H, V>): void;
}

export function modelNotebookFromStore<Handle, S extends Shape, Version>(
    shape: S,
    store: DocumentStore<Handle, Version>,
    handle: Handle,
): Notebook<S, ModelDocument, Handle, Version> {
    const scope = createSubscriptionScope();
    const validator = createNotebookValidator(shape, store, handle, onChange);

    function onChange(callback: () => void): () => void {
        return scope.track(subscribeToModelChanges(store, handle, callback));
    }

    function appendCell(
        cell: ReturnType<typeof Nb.newRichTextCell> | Nb.FormalCell<ModelJudgment>,
    ): CellData {
        store.changeDocument(handle, (document) => {
            Nb.appendCell((document as ModelDocument).notebook, cell);
        });
        const added = getNotebookData(store, handle).cells.find(
            (candidate) => candidate.id === cell.id,
        );
        if (!added) {
            throw new Error(`Cell ${cell.id} was not added.`);
        }
        return added;
    }

    const notebook: Notebook<S, ModelDocument, Handle, Version> = {
        ref: Object.freeze({ ...store.getDocumentRef(handle) }),
        shape,
        get title() {
            const parsed = parseNotebookData(store.getDocumentSnapshot(handle));
            return parsed.tag === "Ok" ? parsed.content.value.name : "";
        },
        add<T extends CellTypeOf<S>>(type: T, values: CellValuesOf<S, T>) {
            switch (type.kind) {
                case "rich-text": {
                    const richText = values as { content: string };
                    return appendCell(Nb.newRichTextCell(richText.content)) as AddedCellOf<S, T>;
                }
                case "instantiation": {
                    const { label, model, specializations } = values as CellValuesOf<
                        S,
                        InstantiationType
                    >;
                    const judgment = Model.newInstantiatedModel();
                    if (model !== null) {
                        judgment.model = documentLink(store, model, "instantiation");
                    }
                    if (specializations !== undefined) {
                        judgment.specializations = encodeSpecializations(
                            getNotebookData(store, handle),
                            specializations,
                        );
                    }
                    judgment.name = label ?? "";
                    return appendCell(Nb.newFormalCell<ModelJudgment>(judgment)) as AddedCellOf<
                        S,
                        T
                    >;
                }
                case "object": {
                    const object = values as { label: string | null };
                    const judgment = Model.newObjectDecl(type.obType);
                    judgment.name = object.label ?? "";
                    return appendCell(Nb.newFormalCell<ModelJudgment>(judgment)) as AddedCellOf<
                        S,
                        T
                    >;
                }
                case "path-equation": {
                    if (!shape.supportsEquations) {
                        throw new Error(
                            `Shape \`${shape.theory ?? "unnamed"}\` does not support path equations`,
                        );
                    }
                    const equation = values as CellValuesOf<S, EquationType>;
                    const decl = Model.newEquationDecl();
                    decl.name = equation.label ?? "";
                    const data = getNotebookData(store, handle);
                    decl.lhs = morFromSide(data, equation.lhs ?? []);
                    decl.rhs = morFromSide(data, equation.rhs ?? []);
                    return appendCell(Nb.newFormalCell<ModelJudgment>(decl)) as AddedCellOf<S, T>;
                }
                case "morphism": {
                    const morphism = values as CellValuesOf<S, MorphismTypesOf<S>>;
                    const judgment = Model.newMorphismDecl(type.morType);
                    judgment.name = morphism.label ?? "";
                    const data = getNotebookData(store, handle);
                    const endpoints = type.endpoints;
                    judgment.dom = obFromMorphismEndpoint(data, endpoints?.domain, morphism.from);
                    judgment.cod = obFromMorphismEndpoint(data, endpoints?.codomain, morphism.to);
                    return appendCell(Nb.newFormalCell<ModelJudgment>(judgment)) as AddedCellOf<
                        S,
                        T
                    >;
                }
                default:
                    return assertExhaustive(type);
            }
        },
        cells() {
            return getNotebookData(store, handle).cells.filter((cell) => shapeHasCell(shape, cell));
        },
        cellsOf(filter) {
            return this.cells().filter((cell) => cellMatchesFilter(cell, filter));
        },
        supports(filter) {
            if (isCellType(filter)) {
                return shapeSupportsCell(shape, filter);
            }
            return shapeSupportsShape(shape, filter);
        },
        data() {
            return getNotebookData(store, handle);
        },
        update(target: Partial<{ title: string }> | CellRef, patch?: AnyCellPatch) {
            if (isCellRef(target)) {
                updateNotebookCell(store, handle, shape, target, patch ?? {});
                return;
            }
            if (target.title !== undefined) {
                store.changeDocument(handle, (document) => {
                    (document as ModelDocument).name = target.title as string;
                });
            }
        },
        delete(cell) {
            deleteNotebookCell(store, handle, cell.id);
        },
        moveUp(cell) {
            moveNotebookCellUp(store, handle, cell.id);
        },
        moveDown(cell) {
            moveNotebookCellDown(store, handle, cell.id);
        },
        moveTo(cell, index) {
            moveNotebookCellTo(store, handle, cell.id, index);
        },
        duplicate(cell) {
            return duplicateNotebookCell(store, handle, cell.id);
        },
        dump() {
            return structuredClone(store.getDocumentSnapshot(handle)) as ModelDocument;
        },
        onChange,
        validate: validator.validate,
        onValidate: (callback) => scope.track(validator.onValidate(callback)),
        dispose: scope.dispose,
        revert(commit) {
            const change = commit.documents.get(notebook);
            if (change === undefined) {
                throw new Error("The notebook's document was not part of the commit.");
            }
            store.revertCommit(handle, change);
        },
    };

    return registerDocument(store, handle, notebook);
}

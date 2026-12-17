import type { FormalCell, ModelDocument } from "catcolab-document-methods";
import type { Document, ModelJudgment, Notebook } from "catcolab-document-types";
import type {
    DblModel,
    DblModelMap,
    DblTheory,
    InvalidDblModel,
    InvalidModelEqn,
    ModelPresentation,
} from "catlog-wasm";
import { documentRefsEqual, type DocumentRef, type DocumentStore } from "../document-store";
import type { Issue, Result } from "../result";
import { findMorphismType, type Shape } from "../shape";
import { assertExhaustive } from "../util/assert_exhaustive";
import type { DeepReadonly } from "../util/deep-readonly";
import { getModelDependencySnapshotsFromRef } from "./dependencies";
import { elaboratedModelFromPresentation, type ModelValidation } from "./elaborated-model";
import { getMorphismEndpoints, validateEndpoint, type EndpointMismatch } from "./endpoint";

function expectedEndpoint(mismatch: EndpointMismatch): string {
    switch (mismatch.kind) {
        case "single-object":
            return "a single object";
        case "tabulated-morphism":
            return "a tabulated morphism";
        case "list": {
            const { endpoint } = mismatch;
            let typeName: string;
            switch (endpoint.kind) {
                case "operation-list":
                    typeName = endpoint.apply.content;
                    break;
                case "object-list":
                    typeName = String(endpoint.obType.content);
                    break;
                default:
                    return assertExhaustive(endpoint);
            }
            return `a ${endpoint.modality} of \`${typeName}\` containing single objects`;
        }
        default:
            return assertExhaustive(mismatch);
    }
}

function endpointShapeIssues(document: DeepReadonly<ModelDocument>, shape: Shape): Issue[] {
    const issues: Issue[] = [];
    for (const cellId of document.notebook.cellOrder) {
        const cell = document.notebook.cellContents[cellId];
        if (cell?.tag !== "formal" || cell.content.tag !== "morphism") {
            continue;
        }
        const decl = cell.content;
        const type = findMorphismType(shape, decl.morType);
        const endpoints = getMorphismEndpoints(type);
        for (const [property, side] of [
            ["dom", "domain"],
            ["cod", "codomain"],
        ] as const) {
            const mismatch = validateEndpoint(decl[property], endpoints?.[side]);
            if (mismatch) {
                const name = decl.name || decl.id;
                const message = `Morphism \`${name}\` has a ${side} that is not ${expectedEndpoint(mismatch)}`;
                issues.push({
                    message,
                    path: ["notebook", "cellContents", cellId, "content", property],
                });
            }
        }
    }
    return issues;
}

function formalCellForGenerator(
    notebook: DeepReadonly<Notebook<ModelJudgment>>,
    generatorId: string,
): DeepReadonly<FormalCell<ModelJudgment>> | undefined {
    for (const cellId of notebook.cellOrder) {
        const cell = notebook.cellContents[cellId];
        if (cell?.tag === "formal" && cell.content.id === generatorId) {
            return cell;
        }
    }
    return undefined;
}

function generatorName(
    notebook: DeepReadonly<Notebook<ModelJudgment>>,
    generatorId: string,
): string {
    const cell = formalCellForGenerator(notebook, generatorId);
    if (!cell || !cell.content.name) {
        return generatorId;
    }
    return cell.content.name;
}

function generatorPath(
    notebook: DeepReadonly<Notebook<ModelJudgment>>,
    generatorId: string,
    property?: string,
): PropertyKey[] | undefined {
    const cell = formalCellForGenerator(notebook, generatorId);
    if (!cell) {
        return undefined;
    }
    const path: PropertyKey[] = ["notebook", "cellContents", cell.id, "content"];
    if (property) {
        path.push(property);
    }
    return path;
}

/** A failure of an equation in a model of a double theory to be well defined. */
function eqnErrorMessage(error: InvalidModelEqn): string {
    switch (error.tag) {
        case "Lhs":
            return "left-hand side fails to synthesize";
        case "Rhs":
            return "right-hand side fails to synthesize";
        case "Src":
            return "sources of the sides don't coincide";
        case "Tgt":
            return "targets of the sides don't coincide";
        case "MorType":
            return "sides have different types";
    }
}

function invalidModelIssue(
    notebook: DeepReadonly<Notebook<ModelJudgment>>,
    error: InvalidDblModel,
): Issue {
    switch (error.tag) {
        case "Dom":
            return {
                message: `Morphism \`${generatorName(notebook, error.content)}\` has no domain`,
                path: generatorPath(notebook, error.content, "dom"),
            };
        case "Cod":
            return {
                message: `Morphism \`${generatorName(notebook, error.content)}\` has no codomain`,
                path: generatorPath(notebook, error.content, "cod"),
            };
        case "ObType":
            return {
                message: `Object \`${generatorName(notebook, error.content)}\` has an invalid type`,
                path: generatorPath(notebook, error.content, "obType"),
            };
        case "MorType":
            return {
                message: `Morphism \`${generatorName(notebook, error.content)}\` has an invalid type`,
                path: generatorPath(notebook, error.content, "morType"),
            };
        case "DomType":
            return {
                message: `Morphism \`${generatorName(notebook, error.content)}\` has a mistyped domain`,
                path: generatorPath(notebook, error.content, "dom"),
            };
        case "CodType":
            return {
                message: `Morphism \`${generatorName(notebook, error.content)}\` has a mistyped codomain`,
                path: generatorPath(notebook, error.content, "cod"),
            };
        case "Eqn": {
            const [name, errors] = error.content;
            const details = (errors ?? []).map(eqnErrorMessage).join("; ");
            return {
                message: `Equation \`${generatorName(notebook, name)}\` is invalid: ${details}`,
                path: generatorPath(notebook, name),
            };
        }
        case "UnsupportedFeature": {
            if (error.content.tag === "PartialEquation") {
                return { message: "An equation in the model is missing a side" };
            }
            return { message: `The model uses an unsupported feature: ${error.content.tag}` };
        }
        case "InvalidLink":
            return {
                message: `Instantiation \`${generatorName(notebook, error.content)}\` is invalid`,
                path: generatorPath(notebook, error.content),
            };
    }
}

/** The outcome of elaborating and then validating a model document. */
type ModelValidationState = {
    /** Presentation of the root model when elaboration succeeds, even if validation fails. */
    readonly presentation?: ModelPresentation;
    /** Validation issues; empty when the document is valid. */
    readonly issues: ReadonlyArray<Issue>;
};

/** Elaborate and validate one document. The caller frees the model if returned. */
async function validateModelDocument(
    document: DeepReadonly<ModelDocument>,
    theory: DblTheory,
    refId: string,
    instantiatedModels: DblModelMap,
): Promise<{ model?: DblModel; issues: Issue[] }> {
    let model: DblModel | undefined;
    try {
        const { elaborateModel } = await import("catlog-wasm");
        // The WASM binding deserializes this value without mutating it.
        const notebook = document.notebook as Notebook<ModelJudgment>;
        model = elaborateModel(notebook, instantiatedModels, theory, refId);
        const validation = model.validate();
        const issues: Issue[] = [];
        if (validation.tag === "Err") {
            for (const error of validation.content) {
                issues.push(invalidModelIssue(notebook, error));
            }
        }
        return { model, issues };
    } catch (error) {
        model?.free();
        return { issues: [{ message: `Failed to elaborate model: ${String(error)}` }] };
    }
}

/** Elaborate in dependency order. Only the root needs a presentation. */
async function validateModels(
    documents: readonly {
        readonly ref: DocumentRef;
        readonly document: DeepReadonly<ModelDocument>;
    }[],
    shape: Shape,
    theory: DblTheory,
): Promise<ModelValidationState> {
    const { DblModelMap } = await import("catlog-wasm");
    const instantiated = new DblModelMap();
    const issues: Issue[] = [];
    try {
        for (const [index, { ref, document }] of documents.entries()) {
            const isRoot = index === documents.length - 1;
            if (!isRoot && shape.theory && document.theory !== shape.theory) {
                issues.push({
                    message: `Cannot instantiate "${document.name}" of theory "${document.theory}" in "${shape.theory}"`,
                });
                return { issues };
            }
            // Catlog looks up imports by `_id` alone. Supporting version and server
            // in import lookup requires Catlog to use the full reference.
            const refId = ref.id;
            if (instantiated.has(refId)) {
                issues.push({
                    message: `Cannot elaborate references with the same document ID (${refId}) but different servers or versions`,
                });
                return { issues };
            }
            const { model, issues: modelIssues } = await validateModelDocument(
                document,
                theory,
                refId,
                instantiated,
            );
            try {
                if (isRoot) {
                    issues.push(...endpointShapeIssues(document, shape), ...modelIssues);
                } else {
                    for (const { message } of modelIssues) {
                        issues.push({ message: `In "${document.name}": ${message}` });
                    }
                }
                if (!model) {
                    return { issues };
                }
                if (isRoot) {
                    return { presentation: model.presentation(), issues };
                }
                instantiated.set(refId, model);
            } finally {
                model?.free();
            }
        }
        throw new Error("Missing root model");
    } finally {
        instantiated.free();
    }
}

/** One-shot validation and change callbacks for a notebook. */
export interface NotebookValidator<S extends Shape = Shape> {
    validate(): Promise<ModelValidation<S>>;
    onValidate(callback: (result: ModelValidation<S>) => void): () => void;
}

/** Create a validator for a notebook and its transitive instantiation dependencies.
 *
 * Callers and listeners share one run. If a watched document changes during
 * validation, retry before delivering the result. Watch changes while a run
 * is pending or at least one validation listener is subscribed.
 */
export function createNotebookValidator<Handle, S extends Shape>(
    shape: S,
    store: DocumentStore<Handle>,
    handle: Handle,
    onChange: (callback: () => void) => () => void,
): NotebookValidator<S> {
    let coreTheory: Promise<DblTheory> | undefined;

    async function elaborateAndValidate(): Promise<ModelValidationState> {
        if (!shape.getCoreTheory) {
            const shapeName = shape.theory ?? "unnamed";
            return {
                issues: [{ message: `Shape \`${shapeName}\` has no core theory` }],
            };
        }
        let theory: DblTheory;
        try {
            coreTheory ??= shape.getCoreTheory();
            theory = await coreTheory;
        } catch (error) {
            return {
                issues: [{ message: `Failed to load core theory: ${String(error)}` }],
            };
        }

        const root = store.getDocumentRef(handle);

        async function loadDocument(ref: DocumentRef): Promise<Result<DeepReadonly<Document>>> {
            if (documentRefsEqual(ref, root)) {
                return { tag: "Ok", content: store.getDocumentSnapshot(handle) };
            }
            const result = await store.getHandle(ref);
            if (result.tag === "Err") {
                return result;
            }
            return { tag: "Ok", content: store.getDocumentSnapshot(result.content) };
        }

        const { documents, issues } = await getModelDependencySnapshotsFromRef(root, loadDocument);
        if (issues.length > 0) {
            return { issues };
        }
        return validateModels(documents, shape, theory);
    }

    /** Convert internal validation state into the public snapshot. */
    function modelValidationFromState({
        presentation,
        issues,
    }: ModelValidationState): ModelValidation<S> {
        return {
            model: elaboratedModelFromPresentation(shape, () => presentation),
            issues,
        };
    }

    const validationStateListeners = new Set<(state: ModelValidationState) => void>();
    let unsubscribeChanges: (() => void) | undefined;
    let pending: Promise<ModelValidationState> | undefined;
    let dirty = false;

    function stopWatchingIfIdle(): void {
        if (pending === undefined && validationStateListeners.size === 0) {
            unsubscribeChanges?.();
            unsubscribeChanges = undefined;
        }
    }

    function invalidate(): void {
        dirty = true;
        void revalidate();
    }

    function revalidate(): Promise<ModelValidationState> {
        pending ??= Promise.resolve().then(validateUntilCurrent);
        return pending;
    }

    async function validateUntilCurrent(): Promise<ModelValidationState> {
        try {
            let state: ModelValidationState;
            do {
                dirty = false;
                try {
                    unsubscribeChanges ??= onChange(invalidate);
                    state = await elaborateAndValidate();
                } catch (error) {
                    state = {
                        issues: [{ message: `Failed to elaborate model: ${String(error)}` }],
                    };
                }
                for (const listener of validationStateListeners) {
                    if (dirty) {
                        break;
                    }
                    listener(state);
                }
            } while (dirty);
            return state;
        } finally {
            pending = undefined;
            stopWatchingIfIdle();
        }
    }

    /** Subscribe to validation state, revalidating on every document change.
    The listener receives an initial publish once revalidation completes. */
    function subscribeToValidationState(
        listener: (state: ModelValidationState) => void,
    ): () => void {
        validationStateListeners.add(listener);
        void revalidate();

        return function unsubscribe(): void {
            validationStateListeners.delete(listener);
            stopWatchingIfIdle();
        };
    }

    return {
        async validate() {
            return modelValidationFromState(await revalidate());
        },
        onValidate(callback) {
            return subscribeToValidationState((state) => {
                callback(modelValidationFromState(state));
            });
        },
    };
}

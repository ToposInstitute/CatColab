import { type Accessor, createSignal, getOwner, onCleanup } from "solid-js";

import type {
    Instance,
    InstanceReader,
    InstanceValidation,
    ModelValidation,
    Notebook,
    NotebookReader,
    Shape,
} from "catcolab-documents";

function createValidationAccessor<T>(
    subscribe: (callback: (value: T) => void) => () => void,
): Accessor<T | undefined> {
    if (!getOwner()) {
        throw new Error("Validation accessors must be created within a Solid owner.");
    }
    const [validation, setValidation] = createSignal<T>();
    const unsubscribe = subscribe((value) => setValidation(() => value));
    onCleanup(unsubscribe);
    return validation;
}

export function createNotebookValidationView<S extends Shape>(
    notebook: NotebookReader<S> | Notebook<S>,
): Accessor<ModelValidation<S> | undefined> {
    return createValidationAccessor((callback) => notebook.onValidate(callback));
}

export function createInstanceValidationView<H, S extends Shape, V>(
    instance: InstanceReader<S> | Instance<S, H, V>,
): Accessor<InstanceValidation<S> | undefined> {
    return createValidationAccessor((callback) => instance.onValidate(callback));
}

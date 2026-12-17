import { Aspect, SimpleOlog, Type } from "catcolab-logics/simple-olog";
import { describe, expect, test } from "vitest";

import {
    createBinder,
    createInMemoryStore,
    documentLinks,
    Instantiation,
    modelNotebookFromStore,
    type ModelValidation,
} from "catcolab-documents";

describe("instantiation", { timeout: 20_000 }, () => {
    test("editable imports elaborate separately and stay local as cells", async () => {
        const binder = createBinder();
        const source = await binder.createNotebook(SimpleOlog, { title: "Source" });
        source.add(Type, { label: "Thing" });
        const notebook = await binder.createNotebook(SimpleOlog, { title: "Notebook" });
        const first = notebook.add(Instantiation, { label: "First", model: null });
        notebook.update(first, { model: source });
        notebook.add(Instantiation, { label: "Second", model: source });

        expect(notebook.cellsOf(Instantiation)).toMatchObject([
            { label: "First", model: source.ref },
            { label: "Second", model: source.ref },
        ]);
        expect(notebook.cells()).toEqual(notebook.cellsOf(Instantiation));
        const { model, issues } = await notebook.validate();
        expect(issues).toEqual([]);
        expect(model.judgmentsOf(Type).map((object) => object.label.join("."))).toEqual([
            "First.Thing",
            "Second.Thing",
        ]);
        notebook.update(first, { model: null });
        expect(documentLinks(notebook.dump())).toHaveLength(1);
    });

    async function collectValidationIssues() {
        const binder = createBinder();
        const first = await binder.createNotebook(SimpleOlog, { title: "First" });
        first.add(Type, { label: "A" });
        first.add(Instantiation, { label: "Unlinked first", model: null });
        const second = await binder.createNotebook(SimpleOlog, { title: "Second" });
        second.add(Type, { label: "B" });
        second.add(Instantiation, { label: "Unlinked second", model: null });
        const root = await binder.createNotebook(SimpleOlog, { title: "Root" });
        root.add(Instantiation, { label: "First", model: first });
        root.add(Instantiation, { label: "Second", model: second });
        const unlinked = root.add(Instantiation, { label: "Unlinked root", model: null });

        const { model, issues } = await root.validate();
        expect(issues).toEqual([
            { message: 'In "First": Instantiation `Unlinked first` is invalid' },
            { message: 'In "Second": Instantiation `Unlinked second` is invalid' },
            {
                message: "Instantiation `Unlinked root` is invalid",
                path: ["notebook", "cellContents", unlinked.id, "content"],
            },
        ]);
        expect(model.judgmentsOf(Type)).toMatchObject([
            { label: ["First", "A"] },
            { label: ["Second", "B"] },
        ]);
    }

    test("validation reports issues from each elaborated notebook", collectValidationIssues);

    async function stopAfterElaborationFailure() {
        const store = createInMemoryStore();
        const binder = createBinder(store);
        const first = await binder.createNotebook(SimpleOlog, { title: "First" });
        first.add(Instantiation, { label: "Unlinked first", model: null });
        const second = await binder.createNotebook(SimpleOlog, { title: "Second" });
        const document = second.dump();
        document.notebook.cellOrder.push("not-a-uuid");
        const malformed = modelNotebookFromStore(
            SimpleOlog,
            store,
            await store.createHandle(document),
        );
        const root = await binder.createNotebook(SimpleOlog, { title: "Root" });
        root.add(Type, { label: "Local" });
        root.add(Instantiation, { label: "First", model: first });
        root.add(Instantiation, { label: "Second", model: malformed });
        root.add(Instantiation, { label: "Unlinked root", model: null });

        const { model, issues } = await root.validate();
        expect(issues).toEqual([
            { message: 'In "First": Instantiation `Unlinked first` is invalid' },
            { message: expect.stringContaining('In "Second": Failed to elaborate model:') },
        ]);
        expect(model.judgments()).toEqual([]);
    }

    test(
        "elaboration failure preserves earlier issues and stops validation",
        stopAfterElaborationFailure,
    );

    test("validation recovers when a transitive import breaks a cycle", async () => {
        const binder = createBinder();
        const root = await binder.createNotebook(SimpleOlog, { title: "Root" });
        const middle = await binder.createNotebook(SimpleOlog, { title: "Middle" });
        const leaf = await binder.createNotebook(SimpleOlog, { title: "Leaf" });
        leaf.add(Type, { label: "Thing" });
        root.add(Instantiation, { label: "Outer", model: middle });
        middle.add(Instantiation, { label: "Inner", model: leaf });
        const back = leaf.add(Instantiation, { label: "Back", model: root });

        let latest: ModelValidation<typeof SimpleOlog> | undefined;
        const stop = root.onValidate((validation) => {
            latest = validation;
        });
        await expect
            .poll(() => latest?.issues)
            .toMatchObject([
                {
                    message: expect.stringContaining(
                        'Instantiation cycle detected: "Root" → "Middle" → "Leaf" → "Root"',
                    ),
                },
            ]);
        expect(latest?.model.judgments()).toEqual([]);
        leaf.delete(back);
        await expect.poll(() => latest?.issues).toEqual([]);
        expect(latest?.model.judgmentsOf(Type).map((object) => object.label.join("."))).toEqual([
            "Outer.Inner.Thing",
        ]);
        stop();
    });

    async function editSpecializations() {
        const binder = createBinder();
        const source = await binder.createNotebook(SimpleOlog, { title: "Source" });
        const thing = source.add(Type, { label: "Thing" });
        source.add(Aspect, { label: "Arrow", from: thing, to: thing });
        const notebook = await binder.createNotebook(SimpleOlog, { title: "Notebook" });
        const target = notebook.add(Type, { label: "Target" });
        const cell = notebook.add(Instantiation, {
            label: "Imported",
            model: source,
            specializations: [{ object: thing, as: target }],
        });

        expect(cell.specializations).toEqual([
            { id: thing.generatorId, ob: { tag: "Basic", content: target.generatorId } },
        ]);
        const { model, issues } = await notebook.validate();
        expect(issues).toEqual([]);
        expect(model.judgmentsOf(Aspect)).toMatchObject([{ from: { id: target.generatorId } }]);

        notebook.update(cell, { specializations: [] });
        expect(notebook.cellsOf(Instantiation)[0]).toHaveProperty("specializations", []);
    }

    test("instantiation specializations can be added and cleared", editSpecializations);

    test("renaming a stored instantiation preserves its specializations", async () => {
        const store = createInMemoryStore();
        const binder = createBinder(store);
        const source = await binder.createNotebook(SimpleOlog, { title: "Source" });
        const thing = source.add(Type, { label: "Thing" });
        const notebook = await binder.createNotebook(SimpleOlog, { title: "Notebook" });
        const target = notebook.add(Type, { label: "Target" });
        const cell = notebook.add(Instantiation, { label: "Imported", model: source });
        const document = notebook.dump();
        const stored = document.notebook.cellContents[cell.id];
        if (stored?.tag !== "formal" || stored.content.tag !== "instantiation") {
            throw new Error("Expected an instantiation");
        }
        stored.content.specializations.push({
            id: thing.generatorId,
            ob: { tag: "Basic", content: target.generatorId },
        });

        const loaded = modelNotebookFromStore(
            SimpleOlog,
            store,
            await store.createHandle(document),
        );
        loaded.update(cell, { label: "Renamed" });
        const { model, issues } = await loaded.validate();
        expect(issues).toEqual([]);
        expect(model.judgmentsOf(Type).map((object) => object.label)).toEqual([["Target"]]);
    });
});

import { Attr, AttrType, Entity, Mapping, SimpleSchema } from "catcolab-logics/simple-schema";
import { describe, expect, test, vi } from "vitest";

import {
    atomicTypeOfAttributeType,
    createBinder,
    createInMemoryStore,
    defineShape,
    Instantiation,
    type Result,
} from "catcolab-documents";

function expectOk<T, E>(result: Result<T, E>): T {
    expect(result.tag).toBe("Ok");
    if (result.tag === "Err") {
        throw new Error(`Expected Ok result: ${String(result.content)}`);
    }
    return result.content;
}

function expectErr<T, E>(result: Result<T, E>): E {
    expect(result.tag).toBe("Err");
    if (result.tag === "Ok") {
        throw new Error("Expected Err result");
    }
    return result.content;
}

interface StoredInstanceForTest {
    tables: Record<
        string,
        {
            rows: Record<
                string,
                {
                    fields: Record<
                        string,
                        | "Null"
                        | { Bool: boolean }
                        | { Int: number }
                        | { Float: number }
                        | { String: string }
                        | { RowRef: string }
                    >;
                }
            >;
            rowOrder: string[];
        }
    >;
}

describe("instance document creation", () => {
    test("an instance document is created linked to its schema", { timeout: 20_000 }, async () => {
        const binder = createBinder();

        const schema = await binder.createNotebook(SimpleSchema, { title: "Company schema" });
        const person = schema.add(Entity, { label: "Person" });
        const company = schema.add(Entity, { label: "Company" });
        const str = schema.add(AttrType, { label: "String" });
        schema.add(Mapping, { label: "employer", from: person, to: company });
        schema.add(Attr, { label: "name", from: person, to: str });

        const instance = expectOk(
            await binder.createInstance(schema, { title: "Company instance" }),
        );

        expect(instance.title).toBe("Company instance");
        expect(instance.shape).toBe(SimpleSchema);
        expect(instance.data().type).toBe("instance");
        expect(instance.data().tables).toEqual([]);
        expect(instance.data().instanceOf._id).toBe(schema.ref.id);
        expect(instance.data().instanceOf.type).toBe("instance-of");

        const dumped = instance.dump();
        Object.assign(dumped, { name: "Detached" });
        expect(instance.title).toBe("Company instance");

        instance.update({ title: "Renamed" });
        expect(instance.title).toBe("Renamed");

        let changes = 0;
        const unsubscribe = instance.onChange(() => {
            changes += 1;
        });
        instance.update({ title: "Again" });
        expect(changes).toBe(1);
        unsubscribe();
        instance.update({ title: "Once more" });
        expect(changes).toBe(1);
    });

    test(
        "an instance of a notebook-defined model uses the meta-model's shape",
        { timeout: 20_000 },
        async () => {
            const binder = createBinder();

            const causalLoop = await binder.createNotebook(SimpleSchema, { title: "Causal loop" });
            const string = causalLoop.add(AttrType, { label: "String" });
            const variable = causalLoop.add(Entity, { label: "Variable" });
            causalLoop.add(Attr, { label: "name", from: variable, to: string });
            const positiveLink = causalLoop.add(Entity, { label: "PositiveLink" });
            causalLoop.add(Mapping, { label: "from", from: positiveLink, to: variable });
            causalLoop.add(Mapping, { label: "to", from: positiveLink, to: variable });

            const predatorPrey = expectOk(
                await binder.createInstance(causalLoop, { title: "Predator-prey" }),
            );

            expect(predatorPrey.title).toBe("Predator-prey");
            expect(predatorPrey.shape).toBe(SimpleSchema);
            expect(predatorPrey.data().tables).toEqual([]);
            expect(predatorPrey.data().instanceOf._id).toBe(causalLoop.ref.id);
        },
    );

    test("creating an instance of a shape without instance support fails at runtime", async () => {
        const binder = createBinder();
        const bare = defineShape({ theory: "bare-theory" });
        const notebook = await binder.createNotebook(bare, { title: "Bare" });

        const issues = expectErr(await binder.createInstance(notebook, { title: "Bare instance" }));
        expect(issues[0]?.message).toMatch(/does not support instances/);
    });

    test("an instance can be loaded from a document reference", async () => {
        const binder = createBinder();
        const schema = await binder.createNotebook(SimpleSchema, { title: "Company schema" });
        schema.add(Entity, { label: "Company" });
        const instance = expectOk(
            await binder.createInstance(schema, { title: "Company instance" }),
        );

        const loaded = expectOk(await binder.loadInstanceFromRef(schema, instance.ref));

        expect(loaded.title).toBe("Company instance");
        expect(loaded.shape).toBe(SimpleSchema);
        expect(loaded.ref).toEqual(instance.ref);
    });
});

describe("instance schema validation", () => {
    test(
        "creation validates the schema and returns the table API",
        { timeout: 20_000 },
        async () => {
            const binder = createBinder();
            const schema = await binder.createNotebook(SimpleSchema, {
                title: "Company schema",
            });
            schema.add(Entity, { label: "Person" });
            schema.add(Entity, { label: "Company" });
            schema.add(AttrType, { label: "String" });
            const instance = expectOk(
                await binder.createInstance(schema, { title: "Company instance" }),
            );

            const validation = await instance.validate();
            expect(validation.tables.map((table) => table.label)).toEqual(["Person", "Company"]);
            expect(validation.issues).toEqual([]);
            expect(validation.modelValidation.issues).toEqual([]);
            expect(validation.modelValidation.model.judgmentsOf(Entity)).toHaveLength(2);
        },
    );

    test("an instance can be created from a partially valid schema", async () => {
        const binder = createBinder();
        const schema = await binder.createNotebook(SimpleSchema, { title: "Invalid schema" });
        schema.add(Entity, { label: "Person" });
        schema.add(Mapping, { label: "invalid", from: null, to: null });

        const instance = expectOk(
            await binder.createInstance(schema, { title: "Company instance" }),
        );
        const validation = await instance.validate();

        expect(validation.modelValidation.issues.length).toBeGreaterThan(0);
        expect(validation.tables.map((table) => table.label)).toEqual(["Person"]);
        expect(validation.issues).toEqual([]);
    });

    test("change and validation subscriptions combine the schema and instance", async () => {
        const binder = createBinder();
        const schema = await binder.createNotebook(SimpleSchema, { title: "Company schema" });
        schema.add(Entity, { label: "Person" });
        const instance = expectOk(
            await binder.createInstance(schema, { title: "Company instance" }),
        );

        let changes = 0;
        const unsubscribeChanges = instance.onChange(() => {
            changes += 1;
        });
        const validations: Awaited<ReturnType<typeof instance.validate>>[] = [];
        const unsubscribeValidation = instance.onValidate((validation) => {
            validations.push(validation);
        });

        await expect.poll(() => validations.length).toBe(1);
        const validation = validations[0]!;
        expect(validation.tables.map((table) => table.label)).toEqual(["Person"]);

        schema.add(Mapping, { label: "invalid", from: null, to: null });
        await expect.poll(() => changes).toBe(1);
        await expect.poll(() => validations.length).toBe(2);
        await expect
            .poll(() => validations.at(-1)?.modelValidation.issues.length)
            .toBeGreaterThan(0);
        expect(validations.at(-1)?.issues).toEqual([]);
        expect(validations.at(-1)?.tables.map((table) => table.label)).toEqual(["Person"]);

        instance.update({ title: "Renamed instance" });
        await expect.poll(() => changes).toBe(2);
        await expect.poll(() => validations.length).toBe(3);
        expect(validations.at(-1)?.modelValidation.issues.length).toBeGreaterThan(0);

        unsubscribeChanges();
        unsubscribeValidation();
    });

    async function watchSchemaImports() {
        const store = createInMemoryStore();
        const subscribe = vi.spyOn(store, "subscribe");
        const binder = createBinder(store);
        const schema = await binder.createNotebook(SimpleSchema, { title: "Schema" });
        const middle = await binder.createNotebook(SimpleSchema, { title: "Middle" });
        const first = await binder.createNotebook(SimpleSchema, { title: "First" });
        const second = await binder.createNotebook(SimpleSchema, { title: "Second" });
        const firstHandle = expectOk(await store.getHandle(first.ref));
        const secondHandle = expectOk(await store.getHandle(second.ref));
        const link = middle.add(Instantiation, { label: "Inner", model: first });
        schema.add(Instantiation, { label: "Outer", model: middle });
        const instance = expectOk(await binder.createInstance(schema, { title: "Instance" }));
        const changed = vi.fn<() => void>();
        const stop = instance.onChange(changed);

        function subscriptions() {
            return subscribe.mock.calls;
        }

        await expect.poll(subscriptions).toContainEqual([firstHandle, expect.any(Function)]);
        expect(changed).not.toHaveBeenCalled();
        middle.update(link, { model: second });
        expect(changed).toHaveBeenCalledTimes(1);
        await expect.poll(subscriptions).toContainEqual([secondHandle, expect.any(Function)]);

        first.update({ title: "No longer imported" });
        expect(changed).toHaveBeenCalledTimes(1);
        second.update({ title: "Still imported" });
        expect(changed).toHaveBeenCalledTimes(2);
        stop();
        schema.update({ title: "Unsubscribed" });
        expect(changed).toHaveBeenCalledTimes(2);
    }

    test("instance onChange follows retargeted transitive schema imports", watchSchemaImports);

    test("validation callbacks track schema and instance changes", async () => {
        const store = createInMemoryStore();
        const binder = createBinder(store);
        const schema = await binder.createNotebook(SimpleSchema, { title: "Company schema" });
        schema.add(Entity, { label: "Person" });
        const instance = expectOk(
            await binder.createInstance(schema, { title: "Company instance" }),
        );

        let latest: Awaited<ReturnType<typeof instance.validate>> | undefined;
        const unsubscribe = instance.onValidate((validation) => {
            latest = validation;
        });

        await expect.poll(() => latest?.modelValidation.issues).toEqual([]);
        expect(latest?.tables.map((table) => table.label)).toEqual(["Person"]);

        schema.add(Entity, { label: "Company" });
        await expect
            .poll(() => latest?.tables.map((table) => table.label))
            .toEqual(["Person", "Company"]);

        store.changeDocument(expectOk(await store.getHandle(instance.ref)), (document) => {
            const stored = document as unknown as StoredInstanceForTest;
            stored.tables["ghost-table"] = {
                rows: { "ghost-row": { fields: { mystery: { Int: 3 } } } },
                rowOrder: ["ghost-row"],
            };
        });
        await expect
            .poll(() => latest?.issues.map((issue) => issue.issueType))
            .toEqual(["OrphanedTable"]);
        expect(
            latest?.get(["ghost-table", "rows", "ghost-row", "fields", "mystery"]),
        ).toMatchObject({
            tag: "Ok",
            content: { tag: "Int", content: { value: 3 } },
        });

        unsubscribe();
    });
});

describe("tabular instances", () => {
    test("tables and headers are derived and rows can be edited", { timeout: 20_000 }, async () => {
        const binder = createBinder();
        const schema = await binder.createNotebook(SimpleSchema, {
            title: "Company schema",
        });
        const person = schema.add(Entity, { label: "Person" });
        const company = schema.add(Entity, { label: "Company" });
        const str = schema.add(AttrType, { label: "String" });
        schema.add(Mapping, {
            label: "employer",
            from: person,
            to: company,
        });
        schema.add(Attr, { label: "name", from: person, to: str });
        schema.add(Attr, { label: "companyName", from: company, to: str });
        const instance = expectOk(
            await binder.createInstance(schema, { title: "Company instance" }),
        );

        const validation = await instance.validate();
        expect(validation.issues).toEqual([]);
        const tables = validation.tables;
        const personTable = tables.find((table) => table.label === "Person");
        const companyTable = tables.find((table) => table.label === "Company");
        expect(personTable).toBeDefined();
        expect(companyTable).toBeDefined();
        if (personTable === undefined || companyTable === undefined) {
            return;
        }

        expect(personTable.headers.map((header) => header.label)).toEqual(["employer", "name"]);
        const employerHeader = personTable.headers.find((header) => header.label === "employer");
        const nameHeader = personTable.headers.find((header) => header.label === "name");
        const companyNameHeader = companyTable.headers.find(
            (header) => header.label === "companyName",
        );
        expect(employerHeader).toBeDefined();
        expect(nameHeader).toBeDefined();
        expect(companyNameHeader).toBeDefined();
        if (
            employerHeader === undefined ||
            nameHeader === undefined ||
            companyNameHeader === undefined
        ) {
            return;
        }
        expect(employerHeader.type).toEqual({
            tag: "RowRef",
            content: { id: companyTable.id },
        });
        expect(nameHeader.type).toEqual({ tag: "String" });

        expect(validation.get([personTable.id])).toMatchObject({
            tag: "Ok",
            content: { id: personTable.id },
        });
        const missingIssues = expectErr(validation.get(["missing-table"]));
        expect(missingIssues[0]?.message).toMatch(/does not exist/);

        const acme = expectOk(
            await instance.addRow(companyTable, { values: { companyName: "Acme" } }),
        );
        const alice = expectOk(
            await instance.addRow(personTable, { values: { name: "Alice", employer: acme } }),
        );
        const bob = expectOk(
            await instance.addRow(personTable, { values: { name: "Bob", employer: acme } }),
        );

        expect(personTable.rows).toEqual([]); // The original validation is a snapshot.
        const currentPersonTable = (await instance.validate()).tables.find(
            (table) => table.id === personTable.id,
        )!;
        expect(currentPersonTable.rows.map((row) => row.id)).toEqual([alice.id, bob.id]);
        expect(alice.index).toBe(0);
        expect(alice.fields.map((field) => field.tag)).toEqual(["RowRef", "String"]);

        const nameResult = (await instance.validate()).get([
            personTable.id,
            "rows",
            alice.id,
            "fields",
            nameHeader.id,
        ]);
        expect(nameResult).toEqual({
            tag: "Ok",
            content: {
                tag: "String",
                content: {
                    path: [personTable.id, "rows", alice.id, "fields", nameHeader.id],
                    value: "Alice",
                },
            },
        });

        expectOk(await instance.set(bob, nameHeader, "Robert"));
        expect(bob.fields.find((field) => field.tag === "String")).toMatchObject({
            content: { value: "Bob" },
        });
        expect(
            (await instance.validate()).get([
                personTable.id,
                "rows",
                bob.id,
                "fields",
                nameHeader.id,
            ]),
        ).toMatchObject({ tag: "Ok", content: { content: { value: "Robert" } } });

        let changes = 0;
        const unsubscribe = instance.onChange(() => {
            changes += 1;
        });
        const [initech, carol, dave] = expectOk(
            await instance.addRows([
                { table: companyTable },
                { table: personTable, values: [{ name: "Carol" }, { name: "Dave" }] },
            ]),
        );
        expect(changes).toBe(1);
        expect(initech).toBeDefined();
        expect(carol).toBeDefined();
        expect(dave).toBeDefined();
        if (initech === undefined || carol === undefined || dave === undefined) {
            return;
        }
        expectOk(
            await instance.updateRows([
                { row: initech, values: [{ companyName: "Initech" }] },
                { row: carol, values: [{ employer: acme }, { name: "Caroline" }] },
                { row: dave, values: [{ name: "David" }] },
            ]),
        );
        expect(changes).toBe(2);
        expectOk(await instance.set(initech, companyNameHeader, "Initech LLC"));
        expectOk(await instance.set(carol, employerHeader, acme));
        expectOk(await instance.set(dave, employerHeader, acme));
        expect(changes).toBe(5);
        instance.deleteRows([
            { tableId: companyTable.id, rowId: initech.id },
            { tableId: personTable.id, rowId: carol.id },
            { tableId: personTable.id, rowId: dave.id },
        ]);
        expect(changes).toBe(6);
        unsubscribe();

        expectOk(
            await instance.updateRow(alice, {
                label: "  Alice label  ",
                values: { name: "Alicia" },
            }),
        );
        const readAlice = async () =>
            expectOk((await instance.validate()).get([personTable.id, "rows", alice.id]));
        expect(await readAlice()).toMatchObject({
            label: "Alice label",
            fields: expect.arrayContaining([
                expect.objectContaining({
                    tag: "String",
                    content: expect.objectContaining({ value: "Alicia" }),
                }),
            ]),
        });
        expectOk(await instance.updateRow(alice, { values: { name: "Alice" } }));
        expect(await readAlice()).toMatchObject({ label: "Alice label" });
        expectOk(await instance.updateRow(alice, { label: "   " }));
        expect(await readAlice()).toMatchObject({ label: "" });
        expect(instance.dump().tables[personTable.id]?.rows[alice.id]?.label).toBe("");
        expectOk(await instance.updateRows([{ row: alice, label: "  Bulk label  " }]));
        expect(await readAlice()).toMatchObject({ label: "Bulk label" });
        expectOk(await instance.updateRows([{ row: alice, label: "" }]));
        expect(await readAlice()).toMatchObject({ label: "" });
        const labeledRows = expectOk(
            await instance.addRows([{ table: personTable, label: "  Added label  " }]),
        );
        expect(labeledRows[0]).toMatchObject({ label: "Added label" });
    });

    test("updating row labels resolves string references to the target table", async () => {
        const binder = createBinder();
        const schema = await binder.createNotebook(SimpleSchema, { title: "Schema" });
        const person = schema.add(Entity, { label: "Person" });
        const company = schema.add(Entity, { label: "Company" });
        schema.add(Mapping, { label: "employer", from: person, to: company });
        const instance = expectOk(await binder.createInstance(schema, { title: "Instance" }));
        const tables = (await instance.validate()).tables;
        const personTable = tables.find((table) => table.label === "Person")!;
        const companyTable = tables.find((table) => table.label === "Company")!;
        const employer = personTable.headers.find((header) => header.label === "employer")!;
        const acme = expectOk(await instance.addRow(companyTable));
        const alice = expectOk(
            await instance.addRow(personTable, { values: { employer: "  Acme  " } }),
        );

        expectOk(await instance.updateRow(acme, { label: "  Acme  " }));

        expect(instance.dump().tables[personTable.id]?.rows[alice.id]?.fields[employer.id]).toEqual(
            {
                RowRef: acme.id,
            },
        );
    });

    test(
        "mistyped row references and literals report their field paths",
        { timeout: 20_000 },
        async () => {
            const store = createInMemoryStore();
            const binder = createBinder(store);
            const schema = await binder.createNotebook(SimpleSchema, {
                title: "Company schema",
            });
            const person = schema.add(Entity, { label: "Person" });
            const company = schema.add(Entity, { label: "Company" });
            const string = schema.add(AttrType, { label: "String" });
            schema.add(Mapping, {
                label: "employer",
                from: person,
                to: company,
            });
            schema.add(Attr, { label: "name", from: person, to: string });
            const instance = expectOk(
                await binder.createInstance(schema, { title: "Company instance" }),
            );
            const validation = await instance.validate();
            expect(validation.issues).toEqual([]);
            const personTable = validation.tables.find((table) => table.label === "Person");
            const companyTable = validation.tables.find((table) => table.label === "Company");
            if (personTable === undefined || companyTable === undefined) {
                return;
            }
            const employerHeader = personTable.headers.find(
                (header) => header.label === "employer",
            );
            const nameHeader = personTable.headers.find((header) => header.label === "name");
            if (employerHeader === undefined || nameHeader === undefined) {
                return;
            }

            const acme = expectOk(await instance.addRow(companyTable));
            const alice = expectOk(
                await instance.addRow(personTable, { values: { employer: acme, name: "Alice" } }),
            );
            const bob = expectOk(await instance.addRow(personTable, { values: { name: "Bob" } }));

            store.changeDocument(expectOk(await store.getHandle(instance.ref)), (document) => {
                const stored = document as unknown as StoredInstanceForTest;
                const table = stored.tables[personTable.id];
                if (table === undefined) {
                    throw new Error("Person table is missing from the stored instance");
                }
                const row = table.rows[alice.id];
                if (row === undefined) {
                    throw new Error("Alice row is missing from the stored instance");
                }
                row.fields[employerHeader.id] = { RowRef: bob.id };
                row.fields[nameHeader.id] = { Int: 42 };
            });

            const revalidation = await instance.validate();
            expect(revalidation.issues).toEqual(
                expect.arrayContaining([
                    expect.objectContaining({
                        path: [personTable.id, "rows", alice.id, "fields", employerHeader.id],
                        issueType: "MistypedRowRef",
                    }),
                    expect.objectContaining({
                        path: [personTable.id, "rows", alice.id, "fields", nameHeader.id],
                        issueType: "MistypedLiteral",
                    }),
                ]),
            );
        },
    );

    test("rows can be created with labels separate from field values", async () => {
        const binder = createBinder();
        const schema = await binder.createNotebook(SimpleSchema, { title: "Labels" });
        const person = schema.add(Entity, { label: "Person" });
        const string = schema.add(AttrType, { label: "String" });
        schema.add(Attr, { label: "label", from: person, to: string });
        const instance = expectOk(await binder.createInstance(schema, { title: "Labels" }));
        const table = (await instance.validate()).tables[0];
        if (table === undefined) {
            throw new Error("Person table was not derived");
        }

        const named = expectOk(
            await instance.addRow(table, {
                label: "  Alice  ",
                values: { label: "Field label" },
            }),
        );
        const blank = expectOk(await instance.addRow(table, { label: "   " }));
        const omitted = expectOk(await instance.addRow(table));
        const empty = expectOk(await instance.addRow(table, { label: "" }));

        expect(named.label).toBe("Alice");
        expect(named.fields).toMatchObject([{ tag: "String", content: { value: "Field label" } }]);
        expect(blank.label).toBe("");
        expect(omitted.label).toBe("");
        expect(empty.label).toBe("");
        expect([blank.index, omitted.index, empty.index]).toEqual([1, 2, 3]);
        const rows = instance.dump().tables[table.id]?.rows;
        expect(rows?.[named.id]?.label).toBe("Alice");
        expect(Object.values(rows?.[named.id]?.fields ?? {})).toEqual([{ String: "Field label" }]);
        expect(rows?.[blank.id]?.label).toBe("");
        expect(rows?.[omitted.id]?.label).toBe("");
        expect(rows?.[empty.id]?.label).toBe("");
        expect((await instance.validate()).tables[0]?.rows.map((row) => row.label)).toEqual([
            "Alice",
            "",
            "",
            "",
        ]);
    });

    test("rows can be deleted while the schema is invalid", async () => {
        const binder = createBinder();
        const schema = await binder.createNotebook(SimpleSchema, { title: "Company schema" });
        schema.add(Entity, { label: "Person" });
        const instance = expectOk(
            await binder.createInstance(schema, { title: "Company instance" }),
        );
        const personTable = (await instance.validate()).tables.find(
            (table) => table.label === "Person",
        );
        if (personTable === undefined) {
            throw new Error("Person table was not derived");
        }
        const row = expectOk(await instance.addRow(personTable));

        schema.add(Mapping, { label: "invalid", from: null, to: null });
        const validation = await instance.validate();
        expect(validation.modelValidation.issues.length).toBeGreaterThan(0);
        expect(validation.issues).toEqual([]);
        expect(validation.tables.map((table) => table.label)).toEqual(["Person"]);

        instance.deleteRow(personTable.id, row.id);
        expect(instance.dump().tables[personTable.id]?.rows[row.id]).toBeUndefined();
    });

    test("rows can be added and edited while the schema is partially valid", async () => {
        const binder = createBinder();
        const schema = await binder.createNotebook(SimpleSchema, { title: "Company schema" });
        const person = schema.add(Entity, { label: "Person" });
        const string = schema.add(AttrType, { label: "String" });
        schema.add(Attr, { label: "name", from: person, to: string });
        const instance = expectOk(
            await binder.createInstance(schema, { title: "Company instance" }),
        );

        schema.add(Mapping, { label: "invalid", from: null, to: null });
        const validation = await instance.validate();
        expect(validation.modelValidation.issues.length).toBeGreaterThan(0);
        const personTable = validation.tables.find((table) => table.label === "Person");
        const nameHeader = personTable?.headers.find((header) => header.label === "name");
        if (personTable === undefined || nameHeader === undefined) {
            throw new Error("Person table was not derived");
        }

        const alice = expectOk(await instance.addRow(personTable, { values: { name: "Alice" } }));
        expectOk(await instance.set(alice, nameHeader, "Alicia"));
        expect(
            instance.dump().tables[personTable.id]?.rows[alice.id]?.fields[nameHeader.id],
        ).toEqual({
            String: "Alicia",
        });
    });

    test(
        "deleting a referenced row reports a dangling field path",
        { timeout: 20_000 },
        async () => {
            const binder = createBinder();
            const schema = await binder.createNotebook(SimpleSchema, {
                title: "Company schema",
            });
            const person = schema.add(Entity, { label: "Person" });
            const company = schema.add(Entity, { label: "Company" });
            schema.add(Mapping, {
                label: "employer",
                from: person,
                to: company,
            });
            const instance = expectOk(
                await binder.createInstance(schema, { title: "Company instance" }),
            );
            const validation = await instance.validate();
            expect(validation.issues).toEqual([]);
            const personTable = validation.tables.find((table) => table.label === "Person");
            const companyTable = validation.tables.find((table) => table.label === "Company");
            if (personTable === undefined || companyTable === undefined) {
                return;
            }

            const employerHeader = personTable.headers.find(
                (header) => header.label === "employer",
            );
            if (employerHeader === undefined) {
                return;
            }
            const acme = expectOk(await instance.addRow(companyTable));
            const alice = expectOk(
                await instance.addRow(personTable, { values: { employer: acme } }),
            );
            instance.deleteRow(companyTable.id, acme.id);

            const revalidation = await instance.validate();
            expect(revalidation.issues).toContainEqual({
                message: "`employer` refers to a row that no longer exists",
                path: [personTable.id, "rows", alice.id, "fields", employerHeader.id],
                issueType: "DanglingRowRef",
            });
        },
    );

    test(
        "schema and instance issues are reported with usable partial tables",
        { timeout: 20_000 },
        async () => {
            const store = createInMemoryStore();
            const binder = createBinder(store);
            const schema = await binder.createNotebook(SimpleSchema, {
                title: "Company schema",
            });
            const person = schema.add(Entity, { label: "Person" });
            const string = schema.add(AttrType, { label: "String" });
            schema.add(Attr, { label: "name", from: person, to: string });
            const instance = expectOk(
                await binder.createInstance(schema, { title: "Company instance" }),
            );
            const validation = await instance.validate();
            const personTable = validation.tables.find((table) => table.label === "Person");
            if (personTable === undefined) {
                throw new Error("Person table was not derived");
            }
            const alice = expectOk(
                await instance.addRow(personTable, { values: { name: "Alice" } }),
            );

            store.changeDocument(expectOk(await store.getHandle(instance.ref)), (document) => {
                const stored = document as unknown as StoredInstanceForTest;
                const row = stored.tables[personTable.id]?.rows[alice.id];
                if (row === undefined) {
                    throw new Error("Alice row is missing from the stored instance");
                }
                row.fields["unexpected"] = { String: "stray" };
            });
            schema.add(Mapping, { label: "invalid", from: null, to: null });

            const revalidation = await instance.validate();
            expect(revalidation.modelValidation.issues.length).toBeGreaterThan(0);
            expect(revalidation.modelValidation.model.judgmentsOf(Entity)).toHaveLength(1);
            expect(revalidation.issues).toEqual([
                {
                    message: "Field `unexpected` in table `Person` does not exist in the schema",
                    path: [personTable.id, "rows", alice.id, "fields", "unexpected"],
                    issueType: "OrphanedField",
                },
            ]);

            const augmentedTable = revalidation.tables.find((table) => table.id === personTable.id);
            expect(augmentedTable?.headers.at(-1)).toEqual({
                id: "unexpected",
                label: null,
                type: { tag: "Unknown" },
            });
            expect(
                revalidation.get([personTable.id, "rows", alice.id, "fields", "unexpected"]),
            ).toEqual({
                tag: "Ok",
                content: {
                    tag: "String",
                    content: {
                        path: [personTable.id, "rows", alice.id, "fields", "unexpected"],
                        value: "stray",
                    },
                },
            });
        },
    );

    test(
        "an orphaned stored table is reported and derived from its stored fields",
        { timeout: 20_000 },
        async () => {
            const store = createInMemoryStore();
            const binder = createBinder(store);
            const schema = await binder.createNotebook(SimpleSchema, {
                title: "Company schema",
            });
            schema.add(Entity, { label: "Person" });
            const instance = expectOk(
                await binder.createInstance(schema, { title: "Company instance" }),
            );

            store.changeDocument(expectOk(await store.getHandle(instance.ref)), (document) => {
                const stored = document as unknown as StoredInstanceForTest;
                stored.tables["ghost-table"] = {
                    rows: { "ghost-row": { fields: { mystery: { Int: 3 } } } },
                    rowOrder: ["ghost-row"],
                };
            });

            const validation = await instance.validate();
            expect(validation.issues).toEqual([
                {
                    message: "Table `ghost-table` does not exist in the schema",
                    path: ["ghost-table"],
                    issueType: "OrphanedTable",
                },
            ]);

            const ghostTable = validation.tables.find((table) => table.id === "ghost-table");
            expect(ghostTable).toMatchObject({
                label: null,
                headers: [{ id: "mystery", label: null, type: { tag: "Unknown" } }],
            });
            expect(ghostTable?.rows.map((row) => row.id)).toEqual(["ghost-row"]);
            expect(
                validation.get(["ghost-table", "rows", "ghost-row", "fields", "mystery"]),
            ).toEqual({
                tag: "Ok",
                content: {
                    tag: "Int",
                    content: {
                        path: ["ghost-table", "rows", "ghost-row", "fields", "mystery"],
                        value: 3,
                    },
                },
            });
        },
    );
});

describe("deleting orphaned instance data", () => {
    test("deleteOrphanedTable removes a stored table absent from the schema", async () => {
        const store = createInMemoryStore();
        const binder = createBinder(store);
        const schema = await binder.createNotebook(SimpleSchema, { title: "Company schema" });
        schema.add(Entity, { label: "Person" });
        const instance = expectOk(
            await binder.createInstance(schema, { title: "Company instance" }),
        );

        store.changeDocument(expectOk(await store.getHandle(instance.ref)), (document) => {
            const stored = document as unknown as StoredInstanceForTest;
            stored.tables["ghost-table"] = {
                rows: { "ghost-row": { fields: { mystery: { Int: 3 } } } },
                rowOrder: ["ghost-row"],
            };
        });
        expect((await instance.validate()).issues.map((issue) => issue.issueType)).toEqual([
            "OrphanedTable",
        ]);

        expectOk(await instance.deleteOrphanedTable("ghost-table"));

        const validation = await instance.validate();
        expect(validation.issues).toEqual([]);
        expect(validation.tables.map((table) => table.label)).toEqual(["Person"]);
        expect(instance.dump().tables["ghost-table"]).toBeUndefined();
    });

    test("deleteOrphanedTable refuses schema tables and unknown ids", async () => {
        const binder = createBinder();
        const schema = await binder.createNotebook(SimpleSchema, { title: "Company schema" });
        schema.add(Entity, { label: "Person" });
        const instance = expectOk(
            await binder.createInstance(schema, { title: "Company instance" }),
        );
        const validation = await instance.validate();
        const personTable = validation.tables.find((table) => table.label === "Person");
        if (personTable === undefined) {
            throw new Error("Person table was not derived");
        }
        expectOk(await instance.addRow(personTable));

        const schemaIssues = expectErr(await instance.deleteOrphanedTable(personTable.id));
        expect(schemaIssues[0]?.message).toBe(
            `Table \`${personTable.id}\` exists in the schema and is not orphaned`,
        );
        expect(instance.dump().tables[personTable.id]).toBeDefined();

        const unknownIssues = expectErr(await instance.deleteOrphanedTable("no-such-table"));
        expect(unknownIssues[0]?.message).toBe("Table `no-such-table` does not exist");
    });

    test("deleteOrphanedColumn strips a stored field absent from the schema", async () => {
        const store = createInMemoryStore();
        const binder = createBinder(store);
        const schema = await binder.createNotebook(SimpleSchema, { title: "Company schema" });
        const person = schema.add(Entity, { label: "Person" });
        const string = schema.add(AttrType, { label: "String" });
        schema.add(Attr, { label: "name", from: person, to: string });
        const instance = expectOk(
            await binder.createInstance(schema, { title: "Company instance" }),
        );
        const validation = await instance.validate();
        const personTable = validation.tables.find((table) => table.label === "Person");
        const nameHeader = personTable?.headers.find((header) => header.label === "name");
        if (personTable === undefined || nameHeader === undefined) {
            throw new Error("Person table was not derived");
        }
        const alice = expectOk(await instance.addRow(personTable, { values: { name: "Alice" } }));
        const bob = expectOk(await instance.addRow(personTable, { values: { name: "Bob" } }));

        store.changeDocument(expectOk(await store.getHandle(instance.ref)), (document) => {
            const stored = document as unknown as StoredInstanceForTest;
            const rows = stored.tables[personTable.id]?.rows;
            if (rows === undefined) {
                throw new Error("Person table is missing from the stored instance");
            }
            rows[alice.id]!.fields["unexpected"] = { String: "stray" };
            rows[bob.id]!.fields["unexpected"] = { String: "also stray" };
        });
        expect((await instance.validate()).issues.map((issue) => issue.issueType)).toEqual([
            "OrphanedField",
            "OrphanedField",
        ]);

        expectOk(await instance.deleteOrphanedColumn(personTable.id, "unexpected"));

        const revalidation = await instance.validate();
        expect(revalidation.issues).toEqual([]);
        const table = revalidation.tables.find((table) => table.id === personTable.id);
        expect(table?.headers.map((header) => header.id)).toEqual([nameHeader.id]);
        const storedRows = instance.dump().tables[personTable.id]?.rows;
        expect(storedRows?.[alice.id]?.fields).toEqual({ [nameHeader.id]: { String: "Alice" } });
        expect(storedRows?.[bob.id]?.fields).toEqual({ [nameHeader.id]: { String: "Bob" } });
    });

    test("deleteOrphanedColumn refuses schema headers and orphaned tables", async () => {
        const store = createInMemoryStore();
        const binder = createBinder(store);
        const schema = await binder.createNotebook(SimpleSchema, { title: "Company schema" });
        const person = schema.add(Entity, { label: "Person" });
        const string = schema.add(AttrType, { label: "String" });
        schema.add(Attr, { label: "name", from: person, to: string });
        const instance = expectOk(
            await binder.createInstance(schema, { title: "Company instance" }),
        );
        const validation = await instance.validate();
        const personTable = validation.tables.find((table) => table.label === "Person");
        const nameHeader = personTable?.headers.find((header) => header.label === "name");
        if (personTable === undefined || nameHeader === undefined) {
            throw new Error("Person table was not derived");
        }
        const alice = expectOk(await instance.addRow(personTable, { values: { name: "Alice" } }));

        store.changeDocument(expectOk(await store.getHandle(instance.ref)), (document) => {
            const stored = document as unknown as StoredInstanceForTest;
            stored.tables["ghost-table"] = {
                rows: { "ghost-row": { fields: { mystery: { Int: 3 } } } },
                rowOrder: ["ghost-row"],
            };
        });

        const headerIssues = expectErr(
            await instance.deleteOrphanedColumn(personTable.id, nameHeader.id),
        );
        expect(headerIssues[0]?.message).toBe(
            `Field \`${nameHeader.id}\` in table \`Person\` exists in the schema and is not orphaned`,
        );
        expect(instance.dump().tables[personTable.id]?.rows[alice.id]?.fields).toEqual({
            [nameHeader.id]: { String: "Alice" },
        });

        const tableIssues = expectErr(
            await instance.deleteOrphanedColumn("ghost-table", "mystery"),
        );
        expect(tableIssues[0]?.message).toBe("Table `ghost-table` does not exist in the schema");
        expect(instance.dump().tables["ghost-table"]?.rows["ghost-row"]?.fields).toEqual({
            mystery: { Int: 3 },
        });
    });
});

describe("atomic instance column types", () => {
    test("attribute type labels match exact atomic names", () => {
        expect(atomicTypeOfAttributeType(["Bool"])).toBe("Bool");
        expect(atomicTypeOfAttributeType(["Int"])).toBe("Int");
        expect(atomicTypeOfAttributeType(["Float"])).toBe("Float");
        expect(atomicTypeOfAttributeType(["String"])).toBe("String");
        expect(atomicTypeOfAttributeType(["namespace", "Bool"])).toBe("String");
        expect(atomicTypeOfAttributeType([])).toBe("String");
        expect(atomicTypeOfAttributeType(["string"])).toBe("String");
    });
});

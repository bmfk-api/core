import { test } from "node:test";
import assert from "node:assert/strict";
import { Validator } from "../src/apiServer/helper/Validator";
import { SETUP_MODEL } from "../src/apiServer/deployment/DeployerService";

const model = {
    id: 0,
    name: "", $__name_optional: true,
    status: "", $__status_values: ["new", "paid"],
    amount: 0, $__amount: { min: 1, max: 100 },
    phone: "", $__phone: { regex: "^\\+[0-9]{8,15}$" },
    tags: [""],
    addr: { city: "" },
};
const valid = () => ({ id: 1, status: "new", amount: 5, phone: "+37120000000", tags: ["a"], addr: { city: "Riga" } });
const errors = (o: any) => Validator.validateStructure(model, o);

test("a valid object passes", async () => {
    assert.equal(await errors(valid()), undefined);
});

test("an optional field may be missing", async () => {
    const o: any = valid();
    delete o.name;
    assert.equal(await errors(o), undefined);
});

test("a missing required field is reported by name", async () => {
    const o: any = valid();
    delete o.id;
    assert.deepEqual(await errors(o), ["no field 'id'"]);
});

test("a nested missing field is reported with its path", async () => {
    assert.deepEqual(await errors({ ...valid(), addr: {} }), ["no field 'addr.city'"]);
});

test("a string where a number is expected fails", async () => {
    assert.ok((await errors({ ...valid(), id: "x" }))?.length);
});

test("a value outside $__X_values fails", async () => {
    assert.deepEqual(await errors({ ...valid(), status: "refunded" }), ["wrong value for field 'status'"]);
});

test("min and max bound numbers", async () => {
    assert.ok((await errors({ ...valid(), amount: 0 }))?.[0].includes("too small"));
    assert.ok((await errors({ ...valid(), amount: 101 }))?.[0].includes("too big"));
});

test("regex is enforced", async () => {
    assert.ok((await errors({ ...valid(), phone: "123" }))?.length);
});

test("array items are type-checked", async () => {
    assert.ok((await errors({ ...valid(), tags: [1] }))?.length);
});

test("$__ keys are metadata, not expected fields", async () => {
    const r = await errors(valid());
    assert.equal(r, undefined);
});

test("a bound of 0 is a bound", async () => {
    const m = { n: 0, $__n: { min: 0, max: 10 } };
    assert.ok((await Validator.validateStructure(m, { n: -1 }))?.[0].includes("too small"));
    assert.equal(await Validator.validateStructure(m, { n: 0 }), undefined);
    assert.ok((await Validator.validateStructure({ n: 0, $__n: { max: 0 } }, { n: 3 }))?.[0].includes("too big"));
});

test("min: 0 on a required string still requires a non-empty value", async () => {
    assert.ok((await Validator.validateStructure({ s: "", $__s: { min: 0 } }, { s: "" }))?.length);
});

test("bounds as separate keys: $__x_min / $__x_max", async () => {
    const m = { limit: 0, $__limit_min: 10, $__limit_max: 100, name: "", $__name_min: 3, $__name_max: 5 };
    assert.ok((await Validator.validateStructure(m, { limit: 5, name: "abcd" }))?.[0].includes("too small"));
    assert.ok((await Validator.validateStructure(m, { limit: 500, name: "abcd" }))?.[0].includes("too big"));
    assert.ok((await Validator.validateStructure(m, { limit: 50, name: "ab" }))?.length);
    assert.ok((await Validator.validateStructure(m, { limit: 50, name: "abcdef" }))?.length);
    assert.equal(await Validator.validateStructure(m, { limit: 50, name: "abcd" }), undefined);
});

test("separate-key bound of 0, and the object form wins over separate keys", async () => {
    assert.ok((await Validator.validateStructure({ page: 0, $__page_min: 0 }, { page: -1 }))?.[0].includes("too small"));
    assert.equal(await Validator.validateStructure({ page: 0, $__page_min: 0 }, { page: 0 }), undefined);
    const m = { n: 0, $__n: { min: 1 }, $__n_min: 50 };
    assert.equal(await Validator.validateStructure(m, { n: 2 }), undefined);
});

test("a number sample is only the type, not a bound", async () => {
    assert.equal(await Validator.validateStructure({ amount: 10 }, { amount: 500 }), undefined);
    assert.equal(await Validator.validateStructure({ amount: -5 }, { amount: 1 }), undefined);
    assert.ok((await Validator.validateStructure({ amount: 0, $__amount_max: 10 }, { amount: 11 }))?.[0].includes("too big"));
});

test("numericSamples lists number samples without min/max, nested ones too", () => {
    const m = { a: 10, b: 0, c: 5, $__c_max: 5, d: { e: -3 }, f: [{ g: 7 }], h: "x" };
    assert.deepEqual(Validator.numericSamples(m), ["a (10)", "d.e (-3)", "f.g (7)"]);
});

test("keys found only on Object.prototype are not model fields: filterStructure drops them", async () => {
    const m = { name: "", addr: { city: "" } };
    const body = JSON.parse(`{"name":"bob","constructor":{"value":"x","system":true},"toString":"y","__proto__":{"a":1},"addr":{"city":"c","hasOwnProperty":"z"}}`);
    assert.ok(!(await Validator.validateStructure(m, body)));
    Validator.filterStructure(m, body);
    assert.deepEqual(Object.keys(body), ["name", "addr"]);
    assert.deepEqual(Object.keys(body.addr), ["city"]);
});

test("a boolean field takes \"true\" and \"false\" as strings, and refuses other strings without throwing", async () => {
    for (const [v, want] of [["true", true], [" TRUE ", true], ["false", false], [1, true], [0, false]] as const) {
        const body: any = { paused: v };
        assert.equal(await Validator.validateStructure({ paused: true }, body), undefined, String(v));
        assert.equal(body.paused, want);
    }
    assert.ok(await Validator.validateStructure({ paused: true }, { paused: "yes" }));
});

const check = (m: any, o: any) => Validator.validateStructure(m, o);

test("every element of an array is checked and converted, not only the first", async () => {
    const m = { tags: [""], ids: [0], items: [{ sku: "", qty: 0, $__qty_min: 1, gift: false, $__gift_optional: true }] };
    const good = () => ({ tags: ["a", "b"], ids: [1, "2"], items: [{ sku: "a", qty: 1 }, { sku: "b", qty: "2", gift: "false" }] }) as any;
    const body = good();
    assert.equal(await check(m, body), undefined);
    assert.deepEqual(body.ids, [1, 2]);
    assert.deepEqual(body.items[1], { sku: "b", qty: 2, gift: false }, "\"false\" in the second element is false, not a string that counts as true");

    assert.deepEqual(await check(m, { ...good(), tags: ["a", { $gt: "" }] }), ["wrong datatype for field 'tags.1' expected string got object"]);
    assert.deepEqual(await check(m, { ...good(), ids: [1, 2, "x"] }), ["wrong value for field 'ids.2', expected number got x"]);
    assert.deepEqual(await check(m, { ...good(), ids: [1, null] }), ["no item for 'ids[1]'"]);
    assert.deepEqual(await check(m, { ...good(), items: [{ sku: "a", qty: 1 }, { sku: "b", qty: -5 }] }), ["value for field 'items.1.qty' is too small, expected more than 1 got: -5"]);
    assert.deepEqual(await check(m, { ...good(), items: [{ sku: "a", qty: 1 }, { qty: 1 }] }), ["no field 'items.1.sku'"]);
    assert.deepEqual(await check(m, { ...good(), items: [{ sku: "a", qty: 1 }, "b"] }), ["wrong datatype for field 'items.1' expected object got string"]);
});

test("several samples in an array: each place by its own, the rest by the last one; the filter follows the same rule", async () => {
    const m = { pair: ["", 0], list: [{ a: "" }, { b: "" }] };
    const body: any = { pair: ["x", 1, 2], list: [{ a: "1", b: "?" }, { b: "2", a: "?" }, { b: "3", c: "?" }] };
    assert.equal(await check(m, body), undefined);
    Validator.filterStructure(m, body);
    assert.deepEqual(body.list, [{ a: "1" }, { b: "2" }, { b: "3" }]);
    assert.ok(await check(m, { ...body, pair: ["x", 1, "y"] }));
    assert.ok(await check(m, { ...body, pair: ["x"] }));
});

test("a model that is an array: a body reaches it as { 0: …, 1: … }, and every element counts", async () => {
    const m = [{ id: 0 }];
    assert.equal(await check(m, { 0: { id: 1 }, 1: { id: 2 } }), undefined);
    assert.deepEqual(await check(m, { 0: { id: 1 }, 1: { id: "x" } }), ["wrong value for field '1.id', expected number got x"]);
    const body: any = { 0: { id: 1 }, 1: { id: 2, admin: true } };
    Validator.filterStructure(m, body);
    assert.deepEqual(body, { 0: { id: 1 }, 1: { id: 2 } });
});

test("null, [] and {} samples still take anything", async () => {
    assert.equal(await check({ any: null, list: [], map: {} }, { any: [1], list: [1, "a", {}], map: { x: 1 } }), undefined);
    assert.equal(await check({ rows: [null] }, { rows: [1, "a", { x: 1 }] }), undefined);
});

test("a number as text: a decimal number and nothing else", async () => {
    const num = async (v: any) => { const o: any = { n: v }; const e = await check({ n: 0 }, o); return e ? "refused" : o.n; };
    for (const [text, want] of [["12", 12], [" 12 ", 12], ["-0.5", -0.5], ["12.50", 12.5], [".5", 0.5], ["5.", 5], ["1e3", 1000], ["1e-7", 1e-7], ["+7", 7], ["007", 7], ["9007199254740991", 9007199254740991]] as const)
        assert.equal(await num(text), want, text);
    for (const text of ["", "12abc", "0x10", "1e999", "-1e999", "12,5", "1.2.3", "1_000", "Infinity", "NaN", "--1", "e5", ".", "9007199254740993", "123456789012345678901234567890"])
        assert.equal(await num(text), "refused", text);
    assert.equal(await num(JSON.parse("1e999")), "refused", "1e999 in JSON is Infinity");
    const t = Date.now();
    await num("1".repeat(1_000_000) + "x");
    await num("1.".repeat(500_000));
    assert.ok(Date.now() - t < 5000, "a check that backtracks takes minutes for these");
});

test("an object where the model has an array, or the other way round, is refused", async () => {
    assert.deepEqual(await check({ addr: { city: "", $__city_optional: true } }, { addr: [1] }), ["object expected for addr"]);
    assert.deepEqual(await check({ tags: [""] }, { tags: { 0: "a" } }), ["array expected for tags"]);
});

test("an optional field given as [] or {} of another type is missing: the handler never gets [] for a string", async () => {
    const m = { note: "", $__note_optional: true, limit: 0, $__limit: { optional: true, default: 20 }, tags: [""], $__tags_optional: true, addr: { city: "" }, $__addr_optional: true };
    const body: any = { note: [], limit: {}, tags: {}, addr: [] };
    assert.equal(await check(m, body), undefined);
    assert.deepEqual(body, { limit: 20 });
    const same: any = { tags: [], addr: {} };
    assert.equal(await check(m, same), undefined);
    assert.deepEqual(same, { tags: [], addr: {}, limit: 20 }, "an empty list stays an empty list");
});

test("default: 0, false and \"\" count, and every request gets its own copy", async () => {
    const m = { page: 0, $__page_default: 0, all: true, $__all_default: false, tags: [""], $__tags_default: ["new"] };
    const first: any = {};
    assert.equal(await check(m, first), undefined);
    assert.deepEqual(first, { page: 0, all: false, tags: ["new"] });
    first.tags.push("changed by a handler");
    const second: any = {};
    await check(m, second);
    assert.deepEqual(second.tags, ["new"]);
});

test("email: a plus sign is allowed, in both checks", async () => {
    for (const ok of ["a@example.com", "first.last+tag@mail.example.technology", "A_b-c@sub.example.co"]) {
        assert.equal(await check({ e: "@" }, { e: ok }), undefined, ok);
        assert.equal(Validator.validateValue(ok, { type: "email" }), 1, ok);
    }
    for (const bad of ["a@b", "a b@example.com", "a@example.com\nBcc: x@example.com", "<a@example.com>", "a@@example.com", `${"a".repeat(250)}@example.com`]) {
        assert.ok(await check({ e: "@" }, { e: bad }), bad);
        assert.notEqual(Validator.validateValue(bad, { type: "email" }), 1, bad);
    }
});

test("a long array costs its length, and its problems are listed up to a limit", async () => {
    const m = { ids: [0], items: [{ sku: "", qty: 0, $__qty: { min: 1, max: 9 }, kind: "", $__kind_values: ["a", "b"] }] };
    const items = Array.from({ length: 100_000 }, () => ({ sku: "x", qty: 5, kind: "a" }));
    let t = Date.now();
    assert.equal(await check(m, { ids: new Array(500_000).fill(1), items }), undefined);
    const took = Date.now() - t;
    assert.ok(took < 15_000, `${took} ms: a cost that grows with the square of the length takes minutes`);
    t = Date.now();
    const e = await check(m, { ids: new Array(500_000).fill("x"), items: new Array(500_000).fill(null) });
    assert.equal(e?.length, Validator.MAX_ERRORS);
    assert.ok(Date.now() - t < took, "it stops at the limit, not at the end of the arrays");
});

test("setup.json: the rights of every user are read, not only the first one's", async () => {
    const setup: any = { users: [{ login: "a", can_deploy: true }, { login: "b", can_deploy: "false", can_approve: "0" }] };
    assert.ok(await check(SETUP_MODEL, structuredClone(setup)), "\"0\" is no boolean");
    delete setup.users[1].can_approve;
    assert.equal(await check(SETUP_MODEL, setup), undefined);
    assert.equal(setup.users[1].can_deploy, false);
    assert.ok(await check(SETUP_MODEL, { users: [{ login: "a" }, { login: "b", can_deploy: "no" }] }));
});

test("the report never shows the value of a sensitive field", async () => {
    const model = { newPassword: "", $__newPassword_regex: "^[a-z]+$", pin: 0, $__pin_max: 10, token: "a,b", name: "", $__name_regex: "^[a-z]+$" };
    const report = (await Validator.validateStructure(model, { newPassword: "Hunter-2", pin: 4321, token: "tok-9", name: "Ann1" }))!.join("\n");
    for (const value of ["Hunter", "4321", "tok-9"]) assert.ok(!report.includes(value), report);
    assert.ok(report.includes(">Ann1<"), "other values are shown");
    assert.equal(report.split("<REDACTED>").length - 1, 3);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { UID } from "../src/apiServer/helper/UID";

test("UID: the random part comes from crypto, every digit as often as another", () => {
    const random = Math.random;
    Math.random = () => { throw new Error("predictable"); };
    try {
        assert.match(UID.generate(), /^[A-Za-z0-9]{6,16}$/);
        const digits = UID.generateRandomNumberBase(20_000), count = (d: number) => digits.split(String(d)).length - 1;
        assert.match(digits, /^\d{20000}$/);
        // 2000 each on average; 0 and 9 used to come half as often as the rest.
        for (let d = 0; d < 10; d++) assert.ok(count(d) > 1700 && count(d) < 2300, `${d}: ${count(d)}`);
    } finally { Math.random = random; }
});

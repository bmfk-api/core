import { test } from "node:test";
import assert from "node:assert/strict";
import { Screen, textWidth } from "../src/apiServer/deployment/tui/Screen";
import { parseInput } from "../src/apiServer/deployment/tui/Input";
import { Form, IFormChecks, TFormValue, wrap } from "../src/apiServer/deployment/tui/Form";
import { CLASSIC, IDialog, ListState, LogState, columns, dialogKey, dialogMouse, drawDialog, drawKeyBar, drawMenu } from "../src/apiServer/deployment/tui/Widgets";

test("tui screen: the first flush draws everything, the next only what changed", () => {
    const s = new Screen(10, 3);
    s.put(0, 0, "hello");
    const first = s.flush();
    assert.match(first, /\x1b\[1;1H/);
    assert.ok(first.includes("hello"));
    assert.equal(s.flush(), "", "nothing changed");
    s.put(1, 0, "a");
    const next = s.flush();
    assert.equal(next, "\x1b[1;2H\x1b[0ma\x1b[0m");
    assert.deepEqual(s.text(), ["hallo     ", "          ", "          "]);
    s.resize(10, 3);
    assert.ok(s.flush().length > 30, "a new size draws it all again");
});

test("tui screen: colour codes in text apply on top of the style; anything else that drives the terminal is dropped", () => {
    const s = new Screen(20, 1);
    s.put(0, 0, "a\x1b[91mb\x1b[0mc", { fg: 37, bg: 44 });
    assert.equal(s.styleAt(0, 0), "0;37;44");
    assert.equal(s.styleAt(1, 0), "0;91;44");
    assert.equal(s.styleAt(2, 0), "0;37;44", "a reset goes back to the panel's style, not the terminal's");
    s.put(0, 0, "x\x1b[2J\x07\r\ny");
    const out = s.flush();
    assert.ok(!out.includes("\x1b[2J") && !out.includes("\x07") && !out.includes("\r"), JSON.stringify(out));
    assert.equal(s.text()[0].slice(0, 6), "x[2Jy ");
});

test("tui screen: text is cut at the edge; wide characters take two cells and never half of one is left", () => {
    const s = new Screen(6, 2);
    assert.equal(s.put(0, 0, "abcdefgh"), 6);
    assert.equal(s.text()[0], "abcdef");
    assert.equal(s.put(0, 1, "日本語", {}, 5), 5);
    assert.equal(textWidth("日本語"), 6);
    assert.equal(s.text()[1], "日本  ", "the third doesn't fit in 5 cells: a blank instead");
    s.put(1, 1, "x");
    assert.equal(s.text()[1], " x本  ", "overwriting the right half blanks the left one");
    s.flush();
    assert.equal(s.flush(), "");
    assert.equal(textWidth("\x1b[32m● ok\x1b[0m"), 4);
});

test("tui input: keys, F keys of every terminal, Esc+digit as in mc, Ctrl and Alt", () => {
    const names = (d: string) => parseInput(d).events.map(e => e.type === "key" ? (e.ctrl ? "C-" : "") + (e.alt ? "A-" : "") + (e.shift ? "S-" : "") + e.name : e.type === "mouse" ? e.action : "paste");
    assert.deepEqual(names("\x1b[A\x1b[B\x1bOC\x1b[D"), ["up", "down", "right", "left"]);
    assert.deepEqual(names("\x1bOP\x1b[15~\x1b[21~\x1b[[A\x1b[[E"), ["f1", "f5", "f10", "f1", "f5"]);
    assert.deepEqual(names("\x1b1\x1b0\x1b9"), ["f1", "f10", "f9"]);
    assert.deepEqual(names("\x1b[5~\x1b[6~\x1b[H\x1b[4~\x1b[1;5C\x1b[Z"), ["pageup", "pagedown", "home", "end", "C-right", "S-tab"]);
    assert.deepEqual(names("\x03\r\t\x7fqQ\x1bd"), ["C-c", "enter", "tab", "backspace", "q", "S-q", "A-d"]);
    assert.deepEqual(parseInput("ж🙂").events.map(e => e.type === "key" && e.ch), ["ж", "🙂"]);
    assert.deepEqual(names("\x1b\x1b"), ["escape"]);
});

test("tui input: a sequence split between reads waits for the rest; a lone Esc is left to the caller", () => {
    assert.deepEqual(parseInput("a\x1b[1"), { events: [{ type: "key", name: "a", ch: "a" }], rest: "\x1b[1" });
    assert.equal(parseInput("\x1b[15~").events[0].type === "key" && (parseInput("\x1b[15~").events[0] as any).name, "f5");
    assert.equal(parseInput("\x1b").rest, "\x1b");
    assert.equal(parseInput("\x1bO").rest, "\x1bO");
    assert.equal(parseInput("\x1b[<0;10").rest, "\x1b[<0;10");
    const garbage = parseInput("\x1b[" + "1".repeat(40));
    assert.equal(garbage.rest, "", "a runaway sequence is dropped, not kept forever");
});

test("tui input: SGR mouse — clicks, releases, drags and the wheel, at 0-based cells", () => {
    const ev = parseInput("\x1b[<0;10;5M\x1b[<0;10;5m\x1b[<32;11;5M\x1b[<64;3;4M\x1b[<65;3;4M\x1b[<18;1;1M").events;
    assert.deepEqual(ev[0], { type: "mouse", action: "down", button: 0, x: 9, y: 4 });
    assert.equal((ev[1] as any).action, "up");
    assert.equal((ev[2] as any).action, "drag");
    assert.equal((ev[3] as any).action, "wheel-up");
    assert.equal((ev[4] as any).action, "wheel-down");
    assert.deepEqual(ev[5], { type: "mouse", action: "down", button: 2, x: 0, y: 0, ctrl: true });
});

test("tui input: a paste is one piece of text, also when it comes in parts; none of it is a key", () => {
    assert.deepEqual(parseInput("a\x1b[200~qr\x1b[A\x03\x1b[201~b").events, [{ type: "key", name: "a", ch: "a" }, { type: "paste", text: "qr\x1b[A\x03" }, { type: "key", name: "b", ch: "b" }]);
    const first = parseInput("\x1b[200~half");
    assert.deepEqual(first, { events: [], rest: "\x1b[200~half" });
    assert.deepEqual(parseInput(first.rest + " and half\x1b[201~").events, [{ type: "paste", text: "half and half" }]);
    // Too long: nothing of it, rather than its beginning or its end.
    const long = parseInput("\x1b[200~" + "x".repeat(70_000));
    assert.deepEqual(long.events, []);
    assert.deepEqual(parseInput(long.rest + "tail\x1b[201~").events, [{ type: "paste", text: "" }]);
});

// ---- a form ----

const k = (name: string, extra: object = {}) => ({ type: "key" as const, name, ...extra });

function aForm(check: (f: Form) => IFormChecks = () => ({ problems: {}, warnings: {} }), values: Record<string, TFormValue> = {}) {
    const form: Form = new Form([
        { title: "One", fields: [
            { key: "name", kind: "text", label: "Name", placeholder: "api.shop", hint: "A hint" },
            { key: "kind", kind: "choice", label: "Kind", options: [["a", "Alpha"], ["b", "Beta"]] },
            { key: "who", kind: "picks", label: "Who", options: [["ci", "ci"], ["igor", "igor"]] },
        ] },
        { title: "Hidden", show: () => form?.str("kind") === "b", fields: [{ key: "extra", kind: "text", label: "Extra" }] },
        { title: "Two", fields: [{ key: "values", kind: "pairs", label: "Values" }, { key: "ok", kind: "check", label: "Fine" }] },
    ], { kind: "a", ...values }, check);
    const s = new Screen(90, 24);
    const show = () => { s.fill(0, 0, 90, 24, {}); form.draw(s, { x: 0, y: 0, w: 90, h: 24 }, CLASSIC); return s.text().join("\n"); };
    const type = (text: string) => { for (const ch of text) form.handle(k(ch === " " ? "space" : ch, { ch })); };
    return { form, show, type, s };
}

test("tui form: typing, the cursor, choices and ticks; pages that don't apply are skipped", () => {
    const { form, show, type } = aForm();
    assert.match(show(), /api\.shop/, "what an empty field stands for");
    assert.equal(form.changed, false);
    type("shp q");
    for (const e of [k("left"), k("left"), k("left"), k("o", { ch: "o" }), k("end"), k("backspace"), k("backspace")]) form.handle(e);
    assert.equal(form.str("name"), "shop");
    form.handle(k("home")); form.handle(k("delete"));
    assert.equal(form.str("name"), "hop");
    form.handle(k("end")); form.handle(k("u", { ctrl: true }));
    assert.equal(form.str("name"), "");
    type("日本🙂");
    form.handle(k("backspace"));
    assert.equal(form.str("name"), "日本", "a character is one step, whatever it is made of");

    form.handle(k("tab"));
    form.handle(k("right"));
    assert.equal(form.str("kind"), "b");
    assert.match(show(), /2 Hidden .*3 Two/);
    form.handle(k("space", { ch: " " }));
    assert.equal(form.str("kind"), "a");
    assert.match(show(), /1 One +2 Two/);
    form.handle(k("down")); form.handle(k("down")); form.handle(k("space", { ch: " " }));
    form.handle(k("up")); form.handle(k("space", { ch: " " }));
    assert.deepEqual(form.picked("who"), ["ci", "igor"], "in the order they are offered");
    form.handle(k("pagedown"));
    assert.match(show(), /Values/);
    form.handle(k("tab", { shift: true }));
    assert.match(show(), /Kind/, "back to the last field of the page before");
});

test("tui form: NAME = value rows — a new empty one after the last, the values hidden until F4", () => {
    const { form, show, type } = aForm();
    form.goTo("values");
    type("KEY"); form.handle(k("tab")); type("pa ss");
    form.handle(k("tab")); type("B");
    assert.deepEqual(form.pairs("values"), [["KEY", "pa ss"], ["B", ""]]);
    assert.ok(!show().includes("pa ss"));
    assert.match(show(), /KEY .*= •••••/);
    form.handle(k("f4"));
    assert.match(show(), /pa ss/);
    form.handle(k("f4"));
    form.handle(k("backspace"));
    assert.deepEqual(form.pairs("values"), [["KEY", "pa ss"]], "an empty row is no value");
});

test("tui form: a paste goes into one field whole, or not at all", () => {
    const { form, show } = aForm();
    form.handle({ type: "paste", text: "shop\x1b[2J\x07\n" });
    assert.equal(form.str("name"), "shop[2J", "control characters are dropped, the end of the line too");
    form.handle({ type: "paste", text: "-----BEGIN\nKEY" });
    assert.equal(form.str("name"), "shop[2J");
    assert.match(show(), /several lines/);
    form.handle({ type: "paste", text: "" });
    assert.match(show(), /nothing was pasted/);
    form.handle({ type: "paste", text: "x".repeat(9000) });
    assert.match(show(), /too long/);
    form.goTo("kind");
    form.handle({ type: "paste", text: "b" });
    assert.equal(form.str("kind"), "a");
});

test("tui form: a problem shows once its field was touched or its page left; F2 goes to the first one", () => {
    const check = (f: Form): IFormChecks => ({ problems: { ...(f.str("name") ? {} : { name: "required" }), ...(f.on("ok") ? {} : { ok: "has to be ticked" }) }, warnings: { kind: "think twice" } });
    const { form, show } = aForm(check);
    assert.ok(!/✗/.test(show()));
    assert.match(show(), /⚠ think twice/);
    assert.equal(form.handle(k("f2")), "submit");
    form.goTo("values");
    assert.equal(form.submit(), false);
    assert.match(show(), /1 One ✗ .*2 Two ✗/);
    assert.match(show(), /✗ required/);
    form.handle(k("x", { ch: "x" }));
    assert.equal(form.submit(), false);
    assert.match(show(), /✗ has to be ticked/, "on the other page");
    form.handle(k("space", { ch: " " }));
    assert.equal(form.submit(), true);
    assert.equal(form.handle(k("escape")), "cancel");
    assert.equal(form.handle(k("f1")), "help");

    const whole = aForm(() => ({ problems: { "": "the server says no" }, warnings: {} }));
    assert.equal(whole.form.submit(), false);
    assert.match(whole.show(), /the server says no/, "about no field: still said");
});

test("tui form: the mouse — a page, a field, an option; the focused field stays in view on a small screen", () => {
    const { form, show, s } = aForm();
    const click = (text: string) => { const rows = show().split("\n"), y = rows.findIndex(l => l.includes(text)); form.handle({ type: "mouse", action: "down", button: 0, x: rows[y].indexOf(text), y }); };
    click("( ) Beta");
    assert.equal(form.str("kind"), "b");
    click("[ ] igor");
    assert.deepEqual(form.picked("who"), ["igor"]);
    click("3 Two");
    assert.match(show(), /Values/);
    click("[ ] Fine");
    assert.equal(form.on("ok"), true);
    for (const h of [5, 7]) for (const key of ["name", "who", "values", "ok"]) {
        form.goTo(key);
        s.fill(0, 0, 90, 24, {});
        form.draw(s, { x: 0, y: 0, w: 60, h }, CLASSIC);
        assert.match(s.text().slice(0, h).join("\n"), { name: /Name/, who: /igor/, values: /=/, ok: /Fine/ }[key]!, `${key} at ${h}`);
    }
    assert.deepEqual(wrap("one two three", 7), ["one two", "three"]);

    const long = new Form([{ title: "One", fields: [{ key: "x", kind: "check", label: "a label that is longer than the screen is wide" }] }], {}, () => ({ problems: {}, warnings: {} }));
    const narrow = new Screen(40, 10);
    long.draw(narrow, { x: 0, y: 0, w: 40, h: 10 }, CLASSIC);
    assert.match(narrow.text().join(" ").replace(/\s+/g, " "), /\[ \] a label that is longer than the screen is wide/, "not cut off");
});

test("tui list and log: the chosen row stays in view; reading back the log isn't moved by new lines", () => {
    const l = new ListState();
    for (let i = 0; i < 12; i++) l.key({ type: "key", name: "down" }, 20, 5);
    assert.equal(l.selected, 12);
    assert.equal(l.top, 8);
    l.key({ type: "key", name: "end" }, 20, 5);
    assert.deepEqual([l.selected, l.top], [19, 15]);
    assert.equal(l.click(2, 20, 5), true);
    assert.equal(l.selected, 17);
    assert.equal(l.click(9, 20, 5), false);
    l.wheel(false, 20, 5);
    assert.equal(l.selected, 14);
    l.clamp(3, 5);
    assert.deepEqual([l.selected, l.top], [2, 0], "the list got shorter");

    const log = new LogState(100);
    for (let i = 0; i < 50; i++) log.push(`line ${i}`);
    assert.deepEqual(log.view(3), ["line 47", "line 48", "line 49"]);
    log.key({ type: "key", name: "pageup" }, 3);
    assert.deepEqual(log.view(3), ["line 45", "line 46", "line 47"]);
    log.push("line 50");
    assert.deepEqual(log.view(3), ["line 45", "line 46", "line 47"], "stays put while reading back");
    log.key({ type: "key", name: "end" }, 3);
    assert.deepEqual(log.view(1), ["line 50"]);
    for (let i = 0; i < 200; i++) log.push("x");
    assert.equal(log.lines.length, 100, "kept to its size");
});

test("tui dialog: buttons by key, letter, click; a list to choose from; Esc cancels", () => {
    const results: [number | null, number | undefined][] = [];
    const mk = (extra: Partial<IDialog> = {}): IDialog => ({ title: "Restart", lines: ["Restart shop?"], buttons: ["Yes", "No"], focus: 1, done: (b, o) => results.push([b, o]), ...extra });
    let d = mk();
    dialogKey(d, { type: "key", name: "enter" });
    dialogKey(d, { type: "key", name: "y", ch: "y" });
    dialogKey(d, { type: "key", name: "escape" });
    d = mk(); dialogKey(d, { type: "key", name: "tab" }); dialogKey(d, { type: "key", name: "enter" });
    assert.deepEqual(results, [[1, undefined], [0, undefined], [null, undefined], [0, undefined]]);

    const s = new Screen(60, 20);
    d = mk({ options: ["info", "warn", "error"], option: 0, buttons: ["Set", "Cancel"], focus: 0 });
    dialogKey(d, { type: "key", name: "down" });
    drawDialog(s, d, CLASSIC);
    const text = s.text().join("\n");
    assert.match(text, /\(•\) warn/);
    assert.match(text, /\[< Set >\]/);
    const cancel = d.at!.buttons[1];
    dialogMouse(d, { type: "mouse", action: "down", button: 0, x: cancel.x, y: cancel.y });
    assert.deepEqual(results.at(-1), [1, 1]);
    const err = d.at!.options[2];
    dialogMouse(d, { type: "mouse", action: "down", button: 0, x: err.x + 1, y: err.y });
    assert.equal(d.option, 2, "a click picks");
    dialogMouse(d, { type: "mouse", action: "down", button: 0, x: err.x + 1, y: err.y });
    assert.deepEqual(results.at(-1), [0, 2], "a second click on it sets it");
});

test("tui bars: the F keys and the menu line, with where each item is for the mouse", () => {
    const s = new Screen(80, 3);
    const keys = drawKeyBar(s, 2, ["Help", "Level", "", "", "Restart", "", "", "", "Next", "Quit"], CLASSIC);
    assert.equal(keys.length, 10);
    assert.match(s.text()[2], /^ 1Help {3}2Level/);
    assert.match(s.text()[2], /10Quit/);
    assert.equal(keys[4].x, 32);
    const menu = drawMenu(s, 0, ["~P~rocesses", "~D~eploys"], 1, "srv1", CLASSIC);
    assert.match(s.text()[0], /^  Processes   Deploys .*srv1 $/);
    assert.deepEqual(menu.map(r => r.x), [1, 13]);
    assert.equal(columns(["abc", "a very long text", "7"], [4, 6, 3], [2]), "abc  a ver…   7");
});

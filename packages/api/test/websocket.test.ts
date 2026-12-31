import { test } from "node:test";
import assert from "node:assert/strict";
import net from "net";
import WebSocket from "ws";
import { S_WS_ON_CLOSE, S_WS_ON_CONNECTED, S_WS_ON_MESSAGE } from "../src/apiServer/WebSocketServer";
import { REQ_WS_SERVER } from "../src/apiServer/APIService";
import { startApi, exitWhenDone, waitFor } from "./helpers";

exitWhenDone();

// The WebSocket server from the outside: who gets in, what the limits cut, and frames no client would send.

const PORT = 18831, HOST = `localhost:${PORT}`;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const ready = startApi(PORT, [], {
    corsHostWhiteList: ["https://app.example.com"],
    websocketServer: {
        authTimeoutMs: 400, maxPayload: 1024, maxMessagesPerSecond: 5, maxConnections: 10, maxConnectionsPerIp: 2,
        onAuthorize: async (_connection, m) => {
            if (m?.token === "checked for a while") await sleep(100);
            if (m?.token === "checked for too long") await sleep(800);
            if (m?.token === "broken") throw new Error("the session store is down");
            return String(m?.token).startsWith("checked") ? { login: m.login } : false;
        },
    },
});

const connected: string[] = [], left: string[] = [], messages: any[] = [];
S_WS_ON_CONNECTED.subscribe(c => { connected.push(c.auth.login); });
S_WS_ON_CLOSE.subscribe(c => { left.push(c.auth.login); });
S_WS_ON_MESSAGE.subscribe(({ message }) => { messages.push(message); });

// Every connection from an address of its own (nginx on this machine would say it), unless the test says otherwise.
let addresses = 0;
const someone = () => `198.51.100.${++addresses}`;

/** An open socket, or the HTTP status that refused it. */
async function connect(headers: Record<string, string> = {}, ip = someone(), path = "/api/ws"): Promise<WebSocket | number> {
    await ready;
    const ws = new WebSocket(`ws://${HOST}${path}`, { headers: { "x-real-ip": ip, ...headers } });
    return new Promise((resolve, reject) => {
        ws.once("open", () => resolve(ws));
        ws.once("unexpected-response", (req, res) => { req.destroy(); resolve(res.statusCode!); });
        ws.once("error", reject);
    });
}
const open = async (...a: Parameters<typeof connect>) => { const ws = await connect(...a); assert.ok(typeof ws === "object", `refused: ${ws}`); return ws; };
const closed = (ws: WebSocket) => new Promise<number>(resolve => { ws.once("close", code => resolve(code)); });
const signIn = async (login: string) => {
    const ws = await open();
    ws.send(JSON.stringify({ token: "checked", login }));
    await waitFor(() => connected.includes(login));
    return ws;
};

test("WebSocket: the first message authorizes; the app hears of a connection, its messages and its end only after that", async () => {
    const ws = await open();
    ws.send(JSON.stringify({ token: "checked for a while", login: "ann" }));
    ws.send(JSON.stringify("too early"));
    await waitFor(() => connected.includes("ann"));
    ws.send(JSON.stringify({ op: "ping" }));
    ws.send("not JSON");
    ws.send(Buffer.from([1, 2]));
    await waitFor(() => messages.length === 3);
    assert.deepEqual(messages, [{ op: "ping" }, "not JSON", Buffer.from([1, 2])]);

    const got = new Promise(resolve => ws.once("message", d => resolve(JSON.parse(String(d)))));
    const server = (await REQ_WS_SERVER.request())!;
    assert.equal(server.broadcast({ event: "price" }, c => c.auth.login === "bob"), 0);
    assert.equal(server.broadcast({ event: "price" }, c => c.auth.login === "ann"), 1);
    assert.deepEqual(await got, { event: "price" });
    ws.close();
    await waitFor(() => left.includes("ann"));
});

test("WebSocket: refused, silent or checked for too long — closed with a code that says which, and the app never hears of it", async () => {
    const before = connected.length;
    const cases: [string | null, number][] = [["wrong", 4401], [null, 4408], ["checked for too long", 4408], ["broken", 1011]];
    const codes = await Promise.all(cases.map(async ([token]) => {
        const ws = await open(), code = closed(ws);
        if (token) ws.send(JSON.stringify({ token, login: token }));
        return code;
    }));
    assert.deepEqual(codes, cases.map(c => c[1]));
    await sleep(500);   // until the slow check has answered
    assert.equal(connected.length, before);
});

test("WebSocket: a page of another site can't open one; the API's own and the listed origins can", async () => {
    for (const origin of ["https://evil.example", "https://app.example.com.evil.example", "http://app.example.com", "null"])
        assert.equal(await connect({ origin }), 403, origin);
    for (const origin of ["https://app.example.com", `http://${HOST}`]) (await open({ origin })).close();
    (await open()).close();   // no Origin: not a browser
    assert.equal(await connect({}, undefined, "/api/other"), 404);
});

test("WebSocket: a message over the limit, or too many of them, ends that connection", async () => {
    const big = await signIn("big"), bigEnd = closed(big), before = messages.length;
    big.send("x".repeat(1024));
    await waitFor(() => messages.length === before + 1);
    big.send("x".repeat(1025));
    assert.equal(await bigEnd, 1009);
    assert.equal(messages.length, before + 1);

    const fast = await signIn("fast"), fastEnd = closed(fast), start = messages.length;
    for (let i = 0; i < 20; i++) fast.send(String(i));
    assert.equal(await fastEnd, 1008);
    assert.ok(messages.length - start <= 5, `${messages.length - start} got through`);
});

/** A handshake written by hand, then `bytes`. Resolves with the status and the code the server closed with. */
async function raw(headers: string, bytes?: Buffer): Promise<{ status: number, code: number | null }> {
    await ready;
    const socket = net.connect(PORT, "localhost"), chunks: Buffer[] = [];
    socket.write(`GET /api/ws HTTP/1.1\r\nHost: ${HOST}\r\nX-Real-IP: ${someone()}\r\n${headers}\r\n`);
    socket.on("error", () => { });
    let sent = !bytes;
    socket.on("data", d => {
        chunks.push(d as Buffer);
        if (!sent && Buffer.concat(chunks).includes("\r\n\r\n")) { sent = true; socket.write(bytes!); }
    });
    await new Promise<void>((resolve, reject) => {
        const late = setTimeout(() => { socket.destroy(); reject(new Error("still open")); }, 300);   // before authTimeoutMs closes it
        socket.once("close", () => { clearTimeout(late); resolve(); });
    });
    const all = Buffer.concat(chunks), body = all.subarray(all.indexOf("\r\n\r\n") + 4);
    return { status: Number(/^HTTP\/1\.1 (\d+)/.exec(all.toString("latin1"))?.[1]), code: body[0] === 0x88 ? body.readUInt16BE(2) : null };
}
const UPGRADE = "Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n";
/** First byte (FIN, reserved bits, opcode), then the payload under a mask of zeros. */
const frame = (first: number, payload: Buffer | string = "", masked = true) =>
    Buffer.concat([Buffer.from([first, (masked ? 0x80 : 0) | payload.length]), Buffer.alloc(masked ? 4 : 0), Buffer.from(payload)]);

test("WebSocket: broken frames, endless fragments and odd handshakes end one connection, never the process", async () => {
    const cases: Record<string, [Buffer, number]> = {
        "not masked": [frame(0x81, "x", false), 1002],
        "a reserved bit": [frame(0xf1, "x"), 1002],
        "an unknown opcode": [frame(0x83, "x"), 1002],
        "the rest of a message that never began": [frame(0x80, "x"), 1002],
        "not UTF-8": [frame(0x81, Buffer.from([0xff, 0xfe])), 1007],
        "a length no message has": [Buffer.from([0x82, 0xff, ...Array(8).fill(0xff), 0, 0, 0, 0]), 1009],
        // Empty ones: `maxPayload` never sees them, but the server keeps every one until the message is complete.
        "a message in 20 000 fragments": [Buffer.concat([frame(0x01), ...Array(20_000).fill(frame(0x00))]), 1008],
    };
    for (const [what, [bytes, code]] of Object.entries(cases))
        assert.deepEqual(await raw(UPGRADE, bytes), { status: 101, code }, what);

    // Too many headers. Node refuses them itself (431), or keeps the first 2000: then those that ask for a WebSocket are missing.
    const { status } = await raw("a:1\r\n".repeat(2000) + UPGRADE);
    assert.ok(status === 431 || status === 400, String(status));
    assert.equal((await raw(UPGRADE.replace(/Key: .*\r\n/, "Key: x\r\n"))).status, 400);

    (await signIn("after all that")).close();
    assert.equal((await fetch(`http://${HOST}/api/readiness`)).status, 200);
});

test("WebSocket: no more connections than allowed, from one address and in all; a closed one frees its place", async () => {
    const first = await open({}, "203.0.113.9"), second = await open({}, "203.0.113.9");
    assert.equal(await connect({}, "203.0.113.9"), 429);
    first.close();
    await waitFor(async () => { const again = await connect({}, "203.0.113.9"); if (typeof again === "number") return false; again.close(); return true; });
    second.close();

    const all: WebSocket[] = [];
    let refused = 0;
    while (!refused && all.length < 20) { const ws = await connect(); if (typeof ws === "number") refused = ws; else all.push(ws); }
    assert.equal(refused, 503);
    assert.ok(all.length >= 5 && all.length <= 10, `${all.length} open`);
    all.forEach(ws => ws.close());
    await waitFor(async () => { const again = await connect(); if (typeof again === "number") return false; again.close(); return true; });
});

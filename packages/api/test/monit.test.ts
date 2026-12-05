import { test } from "node:test";
import assert from "node:assert/strict";
import { detailLines, fit, renderMonit, sparkline } from "../src/apiServer/deployment/Monit";
import { formatJournalLine, sanitizeTerminal, visibleLength, IPsRow } from "../src/apiServer/deployment/Ps";

const plain = { red: (t: string) => t, green: (t: string) => t, yellow: (t: string) => t, blue: (t: string) => t, dim: (t: string) => t, bold: (t: string) => t };

test("monit: charts and fitting text to the screen", () => {
    assert.equal(sparkline([0, 50, 100], 3, 100), "▁▅█");
    assert.equal(sparkline([5], 4, 100), "   ▁");
    assert.equal(sparkline([], 3), "   ");
    assert.equal(fit("abcdef", 4), "abcd\x1b[0m");
    assert.equal(fit("ab", 4), "ab  ");
    assert.equal(visibleLength(fit("\x1b[32m● online\x1b[0m", 5)), 5);
});

test("monit: the screen is exactly as tall and wide as the terminal; the chosen process is marked", () => {
    const frame = {
        header: [" srv1 · up 1d", " ● 1 online"],
        items: [
            { name: "deployer", slot: "—", state: "online", bad: false, online: true, version: "1.5.4" },
            { name: "shop", slot: "blue", state: "online", bad: false, online: true, version: "2.4.1" },
            { name: "ledger", slot: "—", state: "failed", bad: true, online: false, version: "1.1.0" },
        ],
        selected: 1, title: "shop blue", detail: ["● online 3h", "cpu ▁▂▃ 4.2%"], log: Array.from({ length: 50 }, (_, i) => `line ${i}`),
        footer: " ↑↓ select · q quit",
    };
    for (const [cols, rows] of [[100, 30], [60, 15], [200, 50]]) {
        const lines = renderMonit(frame, cols, rows, plain);
        assert.equal(lines.length, rows, `${cols}x${rows}`);
        for (const l of lines) assert.equal(visibleLength(l), cols, JSON.stringify(l));
    }
    const text = renderMonit(frame, 100, 30, plain).join("\n");
    assert.match(text, /▸ ● shop blue/);
    assert.match(text, /✖ ledger/);
    assert.match(text, /line 49/, "the newest log lines");
    assert.ok(!text.includes("line 0\u2502"), "older lines scroll away");
    const logOnly = renderMonit({ ...frame, logOnly: true }, 100, 30, plain).join("\n");
    assert.ok(!logOnly.includes("processes"));
    assert.match(logOnly, /shop blue — log/);
});

test("monit: details — app metrics, readiness, open alerts, the last deploys", () => {
    const r = { id: "2", name: "shop", slot: "blue", state: "online", pid: "4123", uptime: "3h 0m", restarts: "0", mem: "182 MB", cpu: "4.2%",
        port: "8081", boot: "✓", bad: false, rpm: "120", epm: "0", lag: "12ms", heap: "50 MB", hot: false, cpuPct: 4.2, memBytes: 1, threads: "11" } as IPsRow;
    const lines = detailLines(r, undefined, { cpu: [1, 2, 3], mem: [1, 2, 3] }, {
        version: "2.4.1", chartWidth: 10,
        metrics: { requestsPerMin: 120, errorsPerMin: 0, inFlight: 2, connections: 5, loopDelayP99Ms: 12, loopDelayMeanMs: 3, loopUtilizationPct: 5, heapUsed: 50 * 1024 * 1024, heapLimit: 2 * 1024 ** 3, rss: 1 } as any,
        ready: { ready: false, checks: [{ name: "db", ok: false, detail: "timeout\x1b]0;owned\x07", ms: 5 }] },
        alerts: [{ id: "cpu", kind: "cpu", state: "open", severity: "warning", text: "CPU 92% for 5 min", value: 92, threshold: 90, since: 0, at: 0 } as any],
        deploys: [{ at: Date.UTC(2026, 11, 4, 17, 25), project: "shop", action: "deploy", result: "ok", user: "ci", version: "2.4.1", slot: "blue" }],
    }, plain);
    const text = lines.join("\n");
    assert.match(text, /pid 4123 · ↺ 0 · 2\.4\.1 · port 8081/);
    assert.match(text, /req\/m 120 · 5xx\/m 0 · lag p99 12ms/);
    assert.match(text, /ready ✗ db: timeout$/m, "control sequences from the app are dropped");
    assert.match(text, /⚠ CPU 92% for 5 min/);
    assert.match(text, /deploy ok ci 2\.4\.1 blue/);
});

test("log lines can't drive the terminal: escape sequences and control characters are dropped", () => {
    assert.equal(sanitizeTerminal("ok\x1b[2J\x1b]0;title\x07\x1b[31mred\x1b[0m\r\nend\x07"), "okredend");
    assert.equal(sanitizeTerminal("a\tb"), "a  b");
    const line = formatJournalLine(JSON.stringify({ MESSAGE: "GET /x \x1b[2Jcleared", PRIORITY: "6" }), false, plain)!;
    assert.ok(line.endsWith("GET /x cleared"), line);
});

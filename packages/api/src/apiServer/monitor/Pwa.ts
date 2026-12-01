// What makes the monitor installable (a PWA on a phone or a computer): the web app manifest, a
// service worker and icons. The worker keeps only the page itself for offline start; API answers
// always go to the network and are never cached.

import zlib from "zlib";

const BG = [0x12, 0x16, 0x1f], LINE = [0x48, 0xbf, 0xe3];
// A pulse line, in 0..1 coordinates.
const PULSE: [number, number][] = [[0.16, 0.56], [0.34, 0.56], [0.43, 0.30], [0.55, 0.74], [0.64, 0.46], [0.84, 0.46]];

export const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" fill="#12161f"/>`
    + `<polyline points="${PULSE.map(([x, y]) => `${x * 100},${y * 100}`).join(" ")}" fill="none" stroke="#48bfe3" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

const crcTable = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
    return t;
})();
const crc32 = (b: Buffer) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
};

function distToSegment(px: number, py: number, [ax, ay]: [number, number], [bx, by]: [number, number]) {
    const dx = bx - ax, dy = by - ay;
    const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
    return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

/** The icon as a PNG of size×size (opaque, full bleed: it works as a "maskable" icon too). */
export function iconPng(size: number): Buffer {
    const half = 0.03 * size, raw = Buffer.alloc((size * 3 + 1) * size);
    for (let y = 0; y < size; y++) {
        raw[y * (size * 3 + 1)] = 0;
        for (let x = 0; x < size; x++) {
            let d = Infinity;
            for (let i = 0; i + 1 < PULSE.length; i++)
                d = Math.min(d, distToSegment(x + 0.5, y + 0.5, [PULSE[i][0] * size, PULSE[i][1] * size], [PULSE[i + 1][0] * size, PULSE[i + 1][1] * size]));
            const a = Math.max(0, Math.min(1, half + 0.5 - d));
            const o = y * (size * 3 + 1) + 1 + x * 3;
            for (let c = 0; c < 3; c++) raw[o + c] = Math.round(BG[c] + (LINE[c] - BG[c]) * a);
        }
    }
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
    ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
    return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

export function manifest(projectName: string): string {
    const name = (projectName || "Server") + " monitor";
    return JSON.stringify({
        name, short_name: (projectName || "Monitor").slice(0, 12), id: "html", start_url: "html", scope: "./",
        display: "standalone", background_color: "#12161f", theme_color: "#12161f",
        icons: [
            { src: "icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" },
            { src: "icon-192.png", sizes: "192x192", type: "image/png", purpose: "any maskable" },
            { src: "icon-512.png", sizes: "512x512", type: "image/png", purpose: "any maskable" },
        ],
    });
}

export const SERVICE_WORKER = `// The monitor's service worker: the page itself is kept for an offline start; nothing else is cached.
const CACHE = "bmfk-monitor-v1";
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", e => {
  if (e.request.mode !== "navigate") return;
  e.respondWith(fetch(e.request).then(res => {
    if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); }
    return res;
  }).catch(() => caches.match(e.request).then(m => m || Response.error())));
});
`;

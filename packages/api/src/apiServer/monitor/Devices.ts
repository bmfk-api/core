// Display devices (a TV, a wall screen) for the monitor's dashboard. Typing a password and a TOTP
// code with a remote is no way to sign in, and a session ends after 15 idle minutes, so a device is
// paired instead: it shows a code, an admin signed in elsewhere approves the code, and the device gets
// a token of its own. That token reaches the dashboard only — no logs, no actions —, expires after
// DEVICE_TTL_MS, is kept on the server as a hash, and is revoked from the monitor. It stops working too
// when the admin who approved it loses the admin role.

import crypto from "crypto";
import { MonitorAuth } from "./MonitorAuth";
import { PrivateJsonFile } from "./PrivateJsonFile";

export interface IDevice { id: string; name: string; tokenHash: string; createdAt: number; expiresAt: number; approvedBy: string }
type TStore = { version: 1; devices: IDevice[] };

interface IPairing { code: string; secretHash: string; ip: string; createdAt: number; approved?: { token: string; device: IDevice } }

// No 0/O, 1/I/L: the code is read off a TV screen and typed on a phone.
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const sha256 = (s: string) => crypto.createHash("sha256").update(s).digest("hex");

export class Devices {
    static DEVICE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
    static PAIRING_TTL_MS = 10 * 60 * 1000;
    static MAX_PAIRINGS = 50;
    static MAX_PAIRINGS_PER_IP = 5;

    private static file: PrivateJsonFile<TStore> | null = null;
    private static fileFor: string | null | undefined;
    private static pairings = new Map<string, IPairing>();
    private static lastSeen = new Map<string, number>();

    private static store(): PrivateJsonFile<TStore> {
        const f = MonitorAuth.storeFile("devices");
        if (!Devices.file || Devices.fileFor !== f) {
            Devices.fileFor = f;
            Devices.file = new PrivateJsonFile<TStore>(f, () => ({ version: 1, devices: [] }), raw => {
                if (!raw || !Array.isArray(raw.devices)) throw new Error("no devices");
                return { version: 1, devices: raw.devices };
            });
        }
        return Devices.file;
    }

    private static purge(now = Date.now()) {
        for (const [id, p] of Devices.pairings) if (now - p.createdAt > Devices.PAIRING_TTL_MS) Devices.pairings.delete(id);
    }

    /** A device asks to be paired: the code it shows, and the id + secret it polls with. */
    static startPairing(ip: string): { pairingId: string; secret: string; code: string; expiresInMs: number } | { error: string } {
        Devices.purge();
        if (Devices.pairings.size >= Devices.MAX_PAIRINGS) return { error: "too many pairings in progress, try again in a few minutes" };
        if ([...Devices.pairings.values()].filter(p => p.ip === ip).length >= Devices.MAX_PAIRINGS_PER_IP)
            return { error: "too many pairings from this address, try again in a few minutes" };
        let code = "";
        const bytes = crypto.randomBytes(8);
        for (const b of bytes) code += ALPHABET[b % ALPHABET.length];
        const pairingId = crypto.randomBytes(16).toString("hex"), secret = crypto.randomBytes(32).toString("hex");
        Devices.pairings.set(pairingId, { code, secretHash: sha256(secret), ip, createdAt: Date.now() });
        return { pairingId, secret, code: code.slice(0, 4) + "-" + code.slice(4), expiresInMs: Devices.PAIRING_TTL_MS };
    }

    /** An admin approves the code a device shows. */
    static approve(code: string, name: string, by: string): { device?: Omit<IDevice, "tokenHash">; error?: string } {
        Devices.purge();
        const wanted = String(code ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
        const entry = [...Devices.pairings.entries()].find(([, p]) => !p.approved && p.code.length === wanted.length
            && crypto.timingSafeEqual(Buffer.from(p.code), Buffer.from(wanted)));
        if (!entry) return { error: "no device is waiting with this code (it is valid for 10 minutes)" };
        const token = crypto.randomBytes(32).toString("hex");
        const now = Date.now();
        const device: IDevice = { id: crypto.randomBytes(8).toString("hex"), name: String(name ?? "").trim().slice(0, 60) || "display",
            tokenHash: sha256(token), createdAt: now, expiresAt: now + Devices.DEVICE_TTL_MS, approvedBy: by };
        const data = Devices.store().get();
        if (!Devices.store().set({ ...data, devices: [...data.devices.filter(d => d.expiresAt > now), device] }))
            return { error: "can't save the device on the server" };
        entry[1].approved = { token, device };
        const { tokenHash, ...shown } = device;
        return { device: shown };
    }

    /** The device polls: "pending", then its token once, or null when the pairing is unknown or expired. */
    static poll(pairingId: string, secret: string): { status: "pending" } | { status: "approved"; token: string; name: string; expiresAt: number } | null {
        Devices.purge();
        const p = Devices.pairings.get(String(pairingId ?? ""));
        if (!p) return null;
        const a = Buffer.from(sha256(String(secret ?? ""))), b = Buffer.from(p.secretHash);
        if (!crypto.timingSafeEqual(a, b)) return null;
        if (!p.approved) return { status: "pending" };
        Devices.pairings.delete(String(pairingId));
        return { status: "approved", token: p.approved.token, name: p.approved.device.name, expiresAt: p.approved.device.expiresAt };
    }

    /** The device a bearer token belongs to, if it is valid now. */
    static byToken(token: string): IDevice | null {
        if (!/^[0-9a-f]{64}$/.test(token)) return null;
        const h = Buffer.from(sha256(token));
        const now = Date.now();
        const d = Devices.store().get().devices.find(x => x.expiresAt > now && crypto.timingSafeEqual(Buffer.from(x.tokenHash), h));
        if (d) Devices.lastSeen.set(d.id, now);
        return d ?? null;
    }

    static list(): (Omit<IDevice, "tokenHash"> & { lastSeenAt: number | null })[] {
        const now = Date.now();
        return Devices.store().get().devices.filter(d => d.expiresAt > now)
            .map(({ tokenHash, ...d }) => ({ ...d, lastSeenAt: Devices.lastSeen.get(d.id) ?? null }));
    }

    static revoke(id: string): boolean {
        const data = Devices.store().get();
        if (!data.devices.some(d => d.id === id)) return false;
        return Devices.store().set({ ...data, devices: data.devices.filter(d => d.id !== id) });
    }

    /** Test helper. */
    static reset() { Devices.pairings.clear(); Devices.lastSeen.clear(); Devices.file = null; Devices.fileFor = undefined; }
}

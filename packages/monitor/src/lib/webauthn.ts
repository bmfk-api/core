// Passkeys in the browser: navigator.credentials with base64url in and out, as the server expects.

import { IPasskeyAssertion, IPasskeyCreateOptions } from "../api/Request";

const toB64u = (buf: ArrayBuffer) =>
	btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64u = (s: string) =>
	Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), c => c.charCodeAt(0));

/** Face ID, Touch ID, Windows Hello or a phone's screen lock, on a page that may use them. */
export const passkeysAvailable = async (): Promise<boolean> => {
	if (!window.isSecureContext || !window.PublicKeyCredential) return false;
	try {
		return await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
	} catch {
		return false;
	}
};

export const getPasskey = async (c: { challenge: string; rpId: string; timeout: number }): Promise<IPasskeyAssertion> => {
	const cred = (await navigator.credentials.get({
		publicKey: { challenge: fromB64u(c.challenge), rpId: c.rpId, userVerification: "required", timeout: c.timeout },
	})) as PublicKeyCredential | null;
	if (!cred) throw new Error("No passkey was chosen");
	const r = cred.response as AuthenticatorAssertionResponse;
	return {
		id: cred.id,
		authenticatorData: toB64u(r.authenticatorData),
		clientDataJSON: toB64u(r.clientDataJSON),
		signature: toB64u(r.signature),
	};
};

export const createPasskey = async (o: IPasskeyCreateOptions) => {
	const cred = (await navigator.credentials.create({
		publicKey: {
			...o,
			challenge: fromB64u(o.challenge),
			user: { ...o.user, id: fromB64u(o.user.id) },
			excludeCredentials: o.excludeCredentials.map(c => ({ type: c.type, id: fromB64u(c.id) })),
		},
	})) as PublicKeyCredential | null;
	if (!cred) throw new Error("No passkey was created");
	const r = cred.response as AuthenticatorAttestationResponse;
	return { id: cred.id, attestationObject: toB64u(r.attestationObject), clientDataJSON: toB64u(r.clientDataJSON) };
};

/** A readable reason for a failed ceremony: the browser's errors are terse. */
export const passkeyError = (e: unknown): string => {
	const name = (e as { name?: string })?.name;
	if (name === "NotAllowedError") return "Cancelled, or the passkey timed out.";
	if (name === "InvalidStateError") return "This device already has a passkey for this login.";
	if (name === "SecurityError") return "Passkeys need the monitor on https.";
	return (e as Error)?.message ?? String(e);
};

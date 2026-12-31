// Which names hold a value that must never be shown: in logs, request journals, SQL reports, validation reports.
// One rule for all of them, by the words of the name: newPassword, x-auth-token and webhook_secret count like
// password, token and secret. A name that only describes a secret stays readable: passwordChangedAt, tokenType.

/**
 * `false` — shown. `"any"` — hidden whatever it is (true, false and null still show: "is it set" is no secret).
 * `"text"` — a number under the name is a count or an index (maxTokens: 4096) and shows, anything else is hidden.
 * `"number"` — only a number is hidden.
 */
export type TSensitivity = false | "any" | "text" | "number";

const set = (words: string) => new Set(words.split(/\s+/).filter(Boolean));

// Whole names, written without separators and in lower case.
const EXACT = set(`
    authorization proxyauthorization xauthorization cookie setcookie sid cid sessid sessionid
    pan dpan cardno cardnum cardnumber nameoncard cardholder cardholdername holdername
    cvv cvv2 cvc cvc2 cvn cav cav2 securitycode cardverification cardverificationvalue cardverificationcode
    pin pinblock iso9564 exp expiry expiration expdate expirationdate expmonth expyear applicationexpirationdate
    track1 track2 trackdata track1data track2data magstripe emvdata cryptogram onlinepaymentcryptogram
    iban ssn socialsecuritynumber secretid mnemonic keypem keymaterial`);
// The same, but a number under them is no secret.
const EXACT_TEXT = set("key auth pass");
// Words that make the name a secret wherever they stand.
const SECRET = set("password passwords passwd pwd passphrase passphrases passcode passcodes secret secrets credential credentials cvv cvv2 cvc cvc2 otp totp hotp jwt bearer");
// Last words that say something about a secret instead of being it.
const ABOUT = set(`
    at in on date time until expires expiry expiration ttl changed updated created used enabled disabled required optional supported
    length len min max count limit policy rules type kind strength status state attempts version algorithm alg algo format
    id ids name names file files path paths dir dirs root roots field fields label placeholder error errors message
    result response match matches check indicator present mode masked last4`);
// Last words that are the secret itself in some form: tokenValue, privateKeyPem, pinBlock, password_2.
const VALUE = set("value hash hashed code string text raw data plain plaintext key hex base64 b64 pem jwk material block number no encrypted digest salt confirm confirmation repeat new old current 1 2 3");
// …Key is a secret after these (and not after public, cache, primary, idempotency…).
const KEY_KINDS = set(`
    api secret private priv access signing sign signature hmac mac shared encryption encrypt enc decryption crypto cipher master auth
    authentication webhook session service server client merchant terminal partner gateway app application license account deploy root jwt
    aes des tdes 3des rsa dsa ecdsa kek dek zmk zpk tmk tpk bdk ipek`);
// …Code is a one-time secret after these.
const CODE_KINDS = set("sms otp totp recovery backup verification verify confirmation confirm security activation reset login signin access unlock 2fa mfa tfa factor onetime email tan secret");
const PHRASE_KINDS = set("seed recovery backup secret pass mnemonic");
// Written as one word: csrftoken, dbpassword, PHPSESSID.
const GLUED = /(?:password|passwd|passphrase|passcode|secret|token|apikey|secretkey|privatekey|accesskey|cvv2?|cvc2?|sessionid|sessid)$/;

/** The words of a name: "newPassword" → new, password; "X-API-Key" → x, api, key; "user%5Bpin%5D" → user, pin. */
function wordsOf(name: string): string[] {
    return name.replace(/%[0-9a-f]{2}/gi, "_")
        .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
        .replace(/([A-Z])([A-Z][a-z])/g, "$1_$2")
        .toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

function decide(name: string): TSensitivity {
    let words = wordsOf(name.slice(-120));   // what decides is at the end of a name
    if (words.length === 0) return false;
    const has = (...any: string[]) => any.some(w => words.includes(w));
    if (has("masked", "truncated", "last4")) return false;   // a full card number is still masked by its digits
    const whole = words.join("");
    if (EXACT.has(whole)) return "any";
    if (EXACT_TEXT.has(whole)) return "text";
    if (whole === "servicecode") return "number";            // of a card's magnetic stripe
    if (whole.includes("cardholder") || (has("card") && has("exp", "expiry", "expire", "expires", "expiration"))) return "any";

    for (;;) {
        const last = words[words.length - 1], before = words[words.length - 2] ?? "";
        const whole = words.join("");
        const plural = last.endsWith("s") && last !== "pass" ? "text" : "any";
        if (ABOUT.has(last)) return false;
        if (EXACT.has(whole) || /(?:card(?:number|num|no)|accountnumber)$/.test(whole)) return "any";
        if (words.some(w => SECRET.has(w))) return plural;
        if (/^(?:tokens?|pin|pan|pass|cookies?|iban|ssn)$/.test(last)) return plural;
        if (/^keys?$/.test(last) && KEY_KINDS.has(before) && !words.includes("public")) return plural;
        if (/^codes?$/.test(last) && words.slice(0, -1).some(w => CODE_KINDS.has(w))) return plural;
        if (last === "phrase" && PHRASE_KINDS.has(before)) return "any";
        if (last === "id" && /^sess(?:ion)?$/.test(before)) return "any";
        if (GLUED.test(last)) return "any";
        if (words.length < 2 || !VALUE.has(last)) return false;
        words = words.slice(0, -1);
    }
}

// The same few hundred names come with every request. Emptied when full: names can come from a request too.
const known = new Map<string, TSensitivity>();

export function sensitivity(name: string): TSensitivity {
    if (!name) return false;
    if (name.length > 120) return decide(name);
    let s = known.get(name);
    if (s === undefined) {
        if (known.size >= 5000) known.clear();
        known.set(name, s = decide(name));
    }
    return s;
}

/** Whether this value must not be shown under this name. */
export function isSensitive(name: string, value?: unknown): boolean {
    const s = sensitivity(name);
    if (!s || value === null || typeof value === "boolean") return false;
    return s === "any" || (typeof value === "number") === (s === "number");
}

/** Names that are secrets only in a URL or a form: a signed link opens for whoever has it. */
export function isSensitiveParam(name: string): boolean {
    return /^(?:signature|sig|session|auth)$/i.test(name);
}

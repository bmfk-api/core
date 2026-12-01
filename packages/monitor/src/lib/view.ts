// How the monitor is shown: the full console on a computer, the essentials on a phone, rotating
// screens on a TV. ?view=tv / ?view=mobile / ?view=full pick it explicitly.

export type TView = "full" | "mobile" | "tv";

export const pickView = (): TView => {
	const v = new URLSearchParams(location.search).get("view");
	if (v === "tv" || v === "mobile" || v === "full") return v;
	return window.matchMedia("(max-width: 760px)").matches ? "mobile" : "full";
};

export const VIEW: TView = pickView();

/** The code in a pairing link (…/sm/html#pair=ABCD-EFGH), opened by scanning the TV's QR code. */
export const pairCodeInLink = (): string | null => {
	const m = /(?:^#|&)pair=([A-Za-z0-9-]{8,9})/.exec(location.hash);
	return m ? m[1].toUpperCase() : null;
};

import { useEffect, useState } from "react";
import { Box, VBox } from "ui/src/box/Box";
import { Typo } from "ui/src/text/Typo";
import { request_devicePair, request_devicePoll } from "../api/Request";
import { QrCode } from "../components/QrCode";
import { Label } from "../components/Label";
import { S_AUTH_ERROR, S_DEVICE } from "../services/Auth";
import { thisMonitor } from "../services/Hosts";

const POLL_MS = 3000;

// A TV pairs instead of signing in: it shows a code; an admin opens the QR (or types the code in the
// monitor's Devices panel) and approves it. Nobody types a password with a remote.
export const Pairing = ({ onPassword }: { onPassword: () => void }) => {
	const [p, setP] = useState<{ pairingId: string; secret: string; code: string; until: number } | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [round, setRound] = useState(0);
	const notice = S_AUTH_ERROR.use([]);

	useEffect(() => {
		let stop = false;
		let timer = 0;
		(async () => {
			const r = await request_devicePair();
			if (stop) return;
			if (r.error || !r.data) {
				setError(r.error?.details || r.error?.message || "Can't start pairing");
				timer = window.setTimeout(() => setRound(n => n + 1), 30_000);
				return;
			}
			setError(null);
			const pairing = { ...r.data, until: Date.now() + r.data.expiresInMs };
			setP(pairing);
			const poll = async () => {
				if (stop) return;
				if (Date.now() > pairing.until) return setRound(n => n + 1);
				const q = await request_devicePoll({ pairingId: pairing.pairingId, secret: pairing.secret });
				if (stop) return;
				if (q.data?.status === "approved") return S_DEVICE.invoke({ token: q.data.token, name: q.data.name });
				if (q.error) return setRound(n => n + 1);
				timer = window.setTimeout(poll, POLL_MS);
			};
			timer = window.setTimeout(poll, POLL_MS);
		})();
		return () => {
			stop = true;
			window.clearTimeout(timer);
		};
	}, [round]);

	const link = p ? `${thisMonitor()}#pair=${p.code}` : "";
	return (
		<VBox sx={{ minHeight: "100vh", alignItems: "center", justifyContent: "center", gap: "3vh", padding: "4vh", textAlign: "center" }}>
			<Typo variant="head" sx={{ fontSize: "4vh" }}>Pair this display</Typo>
			{notice && <Label sx={{ fontSize: "2.2vh" }}>{notice.message}</Label>}
			{p ? (
				<>
					<Box sx={{ fontFamily: "monospace", fontSize: "11vh", letterSpacing: ".12em", fontWeight: 700 }}>{p.code}</Box>
					<QrCode value={link} label="Pairing link" size={Math.round(Math.min(window.innerHeight, window.innerWidth) * 0.28)} />
					<Label sx={{ fontSize: "2.2vh", maxWidth: "70vw" }}>
						Scan the code with a phone signed in to the monitor as an admin, or enter the code in the monitor under
						Devices. The display then shows the dashboard only, for 30 days.
					</Label>
				</>
			) : (
				<Label sx={{ fontSize: "2.4vh" }}>{error ?? "Starting…"}</Label>
			)}
			<Box onClick={onPassword} sx={{ cursor: "pointer", fontSize: "2vh", opacity: 0.6, textDecoration: "underline" }}>
				Sign in with a password instead
			</Box>
		</VBox>
	);
};

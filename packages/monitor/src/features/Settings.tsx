import { useEffect, useState } from "react";
import { Box, HBox, VBox } from "ui/src/box/Box";
import Button from "ui/src/button/Button";
import { Typo } from "ui/src/text/Typo";
import {
	IDeviceInfo,
	IPasskeyCreateOptions,
	IPasskeyInfo,
	request_deviceApprove,
	request_deviceRevoke,
	request_devices,
	request_passkeyList,
	request_passkeyOptions,
	request_passkeyRegister,
	request_passkeyRemove,
} from "../api/Request";
import { Modal } from "../components/Modal";
import { Label } from "../components/Label";
import { TextInput } from "../components/TextInput";
import { can, session } from "../services/Auth";
import { IHost, addHost, loadHosts, openHost, removeHost, thisMonitor } from "../services/Hosts";
import { createPasskey, passkeyError, passkeysAvailable } from "../lib/webauthn";

const Row = ({ children }: { children: React.ReactNode }) => (
	<HBox sx={{ gap: "10px", alignItems: "center", padding: "8px 0", borderBottom: "1px solid rgba(255,255,255,.06)", flexWrap: "wrap" }}>{children}</HBox>
);
const Link = ({ onClick, children, danger }: { onClick: () => void; children: React.ReactNode; danger?: boolean }) => (
	<Box onClick={onClick} sx={{ cursor: "pointer", fontSize: ".78rem", color: danger ? "#e05d5d" : "#5390d9", flexShrink: 0 }}>
		{children}
	</Box>
);
const Problem = ({ text }: { text: string | null }) => (text ? <Label sx={{ color: "#e05d5d" }}>{text}</Label> : null);

/** Other services' monitors, saved in this browser. Also on the sign-in screen. */
export const HostList = () => {
	const [hosts, setHosts] = useState<IHost[]>(loadHosts);
	const [name, setName] = useState("");
	const [url, setUrl] = useState("");
	const [problem, setProblem] = useState<string | null>(null);
	const here = thisMonitor();
	const add = (n: string, u: string) => {
		const r = addHost(n, u);
		if (typeof r === "string") return setProblem(r);
		setProblem(null);
		setHosts(r);
		setName("");
		setUrl("");
	};
	return (
		<VBox sx={{ gap: "8px" }}>
			{hosts.map(h => (
				<Row key={h.url}>
					<VBox sx={{ minWidth: 0, flex: "1 1 0" }}>
						<Typo variant="medium">{h.name}{h.url === here ? " (this one)" : ""}</Typo>
						<Label sx={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{h.url}</Label>
					</VBox>
					{h.url !== here && <Link onClick={() => openHost(h.url)}>Open</Link>}
					<Link danger onClick={() => setHosts(removeHost(h.url))}>Remove</Link>
				</Row>
			))}
			{!hosts.some(h => h.url === here) && <Link onClick={() => add(document.title.replace(/ - Monitoring.*$/, ""), here)}>Save this monitor to the list</Link>}
			<HBox sx={{ gap: "8px", flexWrap: "wrap" }}>
				<Box sx={{ flex: "1 1 120px" }}><TextInput value={name} onChange={e => setName(e.target.value)} placeholder="Name" /></Box>
				<Box sx={{ flex: "3 1 220px" }}><TextInput value={url} onChange={e => setUrl(e.target.value)} placeholder="https://api.example.com/api/" /></Box>
				<Button onClick={() => add(name, url)} disabled={!url.trim()}>Add</Button>
			</HBox>
			<Problem text={problem} />
			<Label>Opening a service takes you to its own monitor: sign in there with its users and 2FA.</Label>
		</VBox>
	);
};

const Passkeys = () => {
	const [list, setList] = useState<IPasskeyInfo[]>([]);
	const [available, setAvailable] = useState<boolean | null>(null);
	const [options, setOptions] = useState<IPasskeyCreateOptions | null>(null);
	const [name, setName] = useState(/iPhone|iPad/.test(navigator.userAgent) ? "iPhone" : /Android/.test(navigator.userAgent) ? "Android" : /Mac/.test(navigator.userAgent) ? "Mac" : "This device");
	const [code, setCode] = useState("");
	const [problem, setProblem] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);

	useEffect(() => {
		passkeysAvailable().then(setAvailable);
		request_passkeyList().then(r => r.data && setList(r.data));
	}, []);
	// Fetched ahead: Safari wants the passkey prompt to start right from the tap.
	useEffect(() => {
		if (!available) return;
		const load = () => request_passkeyOptions().then(r => (r.data ? setOptions(r.data) : setProblem(r.error?.details || r.error?.message || null)));
		load();
		const id = window.setInterval(load, 90_000);
		return () => window.clearInterval(id);
	}, [available]);

	const add = () => {
		if (!options || busy || !/^\d{6}$/.test(code)) return;
		setBusy(true);
		setProblem(null);
		createPasskey(options)
			.then(credential => request_passkeyRegister({ credential, name, totp: code }))
			.then(r => {
				if (r.error) setProblem(r.error.details || r.error.message);
				else if (r.data) setList(r.data);
			})
			.catch(e => setProblem(passkeyError(e)))
			.finally(() => {
				setBusy(false);
				setCode("");
				request_passkeyOptions().then(r => r.data && setOptions(r.data));
			});
	};

	return (
		<VBox sx={{ gap: "8px" }}>
			<Label>
				Sign in with Face ID, Touch ID or this device&apos;s screen lock instead of the 2FA code. The password is still
				asked. The 2FA app keeps working, for other devices and if this one is lost.
			</Label>
			{list.map(p => (
				<Row key={p.id}>
					<VBox sx={{ flex: "1 1 0" }}>
						<Typo variant="medium">{p.name}</Typo>
						<Label>
							added {new Date(p.createdAt).toLocaleDateString()}
							{p.lastUsedAt ? ` · used ${new Date(p.lastUsedAt).toLocaleString()}` : ""}
						</Label>
					</VBox>
					<Link danger onClick={() => request_passkeyRemove({ id: p.id }).then(r => r.data && setList(r.data))}>Remove</Link>
				</Row>
			))}
			{available === false ? (
				<Label>This browser or device has no passkey support here (it needs https and a screen lock).</Label>
			) : (
				<HBox sx={{ gap: "8px", flexWrap: "wrap", alignItems: "center" }}>
					<Box sx={{ flex: "1 1 120px" }}><TextInput value={name} onChange={e => setName(e.target.value)} placeholder="Name" /></Box>
					<Box sx={{ flex: "1 1 120px" }}>
						<TextInput value={code} onChange={e => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))} inputMode="numeric" autoComplete="one-time-code" placeholder="2FA code" />
					</Box>
					<Button onClick={add} disabled={!options || busy || !/^\d{6}$/.test(code)}>{busy ? "Adding…" : "Add passkey"}</Button>
				</HBox>
			)}
			<Problem text={problem} />
		</VBox>
	);
};

const Devices = () => {
	const [list, setList] = useState<IDeviceInfo[]>([]);
	const [code, setCode] = useState(() => new URLSearchParams(location.hash.slice(1)).get("pair")?.toUpperCase() ?? "");
	const [name, setName] = useState("");
	const [problem, setProblem] = useState<string | null>(null);
	const [done, setDone] = useState<string | null>(null);
	useEffect(() => {
		request_devices().then(r => r.data && setList(r.data));
	}, []);
	const approve = async () => {
		setProblem(null);
		const r = await request_deviceApprove({ code, name: name.trim() || "Display" });
		if (r.error) return setProblem(r.error.details || r.error.message);
		setDone(`"${r.data?.name}" is paired.`);
		setCode("");
		setName("");
		if (location.hash.includes("pair=")) history.replaceState(null, "", location.pathname + location.search);
		request_devices().then(x => x.data && setList(x.data));
	};
	return (
		<VBox sx={{ gap: "8px" }}>
			<Label>A TV or a wall screen opened with ?view=tv shows a code. Approve it here; the display then sees the dashboard only, for 30 days.</Label>
			<HBox sx={{ gap: "8px", flexWrap: "wrap" }}>
				<Box sx={{ flex: "1 1 120px" }}><TextInput value={code} onChange={e => setCode(e.target.value.toUpperCase())} placeholder="ABCD-EFGH" style={{ fontFamily: "monospace" }} /></Box>
				<Box sx={{ flex: "2 1 160px" }}><TextInput value={name} onChange={e => setName(e.target.value)} placeholder="Name, e.g. Office TV" /></Box>
				<Button onClick={approve} disabled={code.replace(/[^A-Z0-9]/g, "").length !== 8}>Approve</Button>
			</HBox>
			<Problem text={problem} />
			{done && <Label sx={{ color: "#56bb56" }}>{done}</Label>}
			{list.map(d => (
				<Row key={d.id}>
					<VBox sx={{ flex: "1 1 0" }}>
						<Typo variant="medium">{d.name}</Typo>
						<Label>
							by {d.approvedBy} · until {new Date(d.expiresAt).toLocaleDateString()}
							{d.lastSeenAt ? ` · seen ${new Date(d.lastSeenAt).toLocaleTimeString()}` : ""}
						</Label>
					</VBox>
					<Link danger onClick={() => request_deviceRevoke({ id: d.id }).then(r => r.data && setList(r.data))}>Revoke</Link>
				</Row>
			))}
		</VBox>
	);
};

type TTab = "hosts" | "passkeys" | "devices";

export const Settings = ({ onClose, start }: { onClose: () => void; start?: TTab }) => {
	// Opened from the deployer's hub: passkeys live in the hub, displays are paired by a monitor account.
	const own = session.current?.via !== "deployer";
	const tabs: [TTab, string][] = [
		["hosts", "Hosts"],
		...(own ? [["passkeys", "Face ID / passkeys"] as [TTab, string]] : []),
		...(own && can("admin") ? [["devices", "Devices"] as [TTab, string]] : []),
	];
	const [tab, setTab] = useState<TTab>(start && tabs.some(t => t[0] === start) ? start : "hosts");
	return (
		<Modal title="Settings" onClose={onClose} width="640px">
			<HBox sx={{ gap: "18px", marginBottom: "14px", borderBottom: "1px solid rgba(255,255,255,.08)", flexWrap: "wrap" }}>
				{tabs.map(([id, label]) => (
					<Box key={id} onClick={() => setTab(id)} sx={{ cursor: "pointer", paddingBottom: "8px", fontSize: ".8rem", fontWeight: 600, borderBottom: "2px solid " + (tab === id ? "#5390d9" : "transparent"), color: tab === id ? "textPrimary" : "rgba(255,255,255,.5)" }}>
						{label}
					</Box>
				))}
			</HBox>
			{tab === "hosts" && <HostList />}
			{tab === "passkeys" && <Passkeys />}
			{tab === "devices" && <Devices />}
		</Modal>
	);
};

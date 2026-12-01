import { useEffect, useState } from "react";
import { Box, HBox, VBox } from "ui/src/box/Box";
import { Typo } from "ui/src/text/Typo";
import { IAlert, ISummary, request_summary } from "../api/Request";
import { usePolling } from "../hooks/usePolling";
import { TimeSeriesChart } from "../components/TimeSeriesChart";
import { Label } from "../components/Label";
import { formatDuration } from "../lib/metrics";

// The service at a glance: for a phone (one column, scroll) and a TV (full screen, the screens take
// turns). Metrics and charts only — no logs, nothing that changes the service.

const OK = "#56bb56", WARN = "#e9b61e", BAD = "#e05d5d", ACCENT = "#48BFE3";
const TV_SCREEN_MS = 15_000;

type TTone = "ok" | "warn" | "bad" | undefined;
const toneColor = (t: TTone) => (t === "bad" ? BAD : t === "warn" ? WARN : t === "ok" ? OK : undefined);

const Tile = ({ label, value, unit, tone, big }: { label: string; value: string; unit?: string; tone?: TTone; big?: boolean }) => (
	<VBox
		sx={{
			gap: "4px",
			padding: big ? "2.2vh 2vw" : "12px 14px",
			borderRadius: "10px",
			backgroundColor: "rgba(0,0,0,.18)",
			border: "1px solid " + (tone && tone !== "ok" ? toneColor(tone) + "66" : "rgba(255,255,255,.07)"),
			minWidth: 0,
		}}>
		<Label sx={{ fontSize: big ? "2vh" : ".72rem", textTransform: "uppercase", letterSpacing: ".06em" }}>{label}</Label>
		<Typo
			variant="head"
			sx={{ fontSize: big ? "7vh" : "1.6rem", lineHeight: 1.05, fontVariantNumeric: "tabular-nums", color: toneColor(tone) }}>
			{value}
			{unit && <span style={{ fontSize: "45%", opacity: 0.7, marginLeft: "4px" }}>{unit}</span>}
		</Typo>
	</VBox>
);

const Alerts = ({ alerts, big }: { alerts: IAlert[]; big?: boolean }) => {
	if (!alerts.length)
		return (
			<HBox sx={{ gap: "10px", alignItems: "center", padding: big ? "1.4vh 2vw" : "10px 14px", borderRadius: "10px", backgroundColor: OK + "14", border: "1px solid " + OK + "44" }}>
				<Box sx={{ width: big ? "1.6vh" : "9px", height: big ? "1.6vh" : "9px", borderRadius: "50%", backgroundColor: OK }} />
				<Typo variant="medium" sx={{ fontSize: big ? "2.6vh" : ".9rem" }}>No open alerts</Typo>
			</HBox>
		);
	return (
		<VBox sx={{ gap: big ? "1vh" : "8px" }}>
			{alerts.map(a => {
				const c = a.severity === "critical" ? BAD : WARN;
				return (
					<HBox key={a.id} sx={{ gap: "10px", alignItems: "baseline", padding: big ? "1.4vh 2vw" : "10px 14px", borderRadius: "10px", backgroundColor: c + "1c", border: "1px solid " + c + "77" }}>
						<Typo variant="medium" sx={{ color: c, fontWeight: 700, fontSize: big ? "2.6vh" : ".9rem", flexShrink: 0 }}>
							{a.severity === "critical" ? "CRITICAL" : "WARNING"}
						</Typo>
						<Typo variant="medium" sx={{ fontSize: big ? "2.6vh" : ".9rem", minWidth: 0 }}>
							{a.text}
						</Typo>
						<Label sx={{ marginLeft: "auto", flexShrink: 0, fontSize: big ? "2vh" : ".7rem" }}>
							{formatDuration(Math.round((Date.now() - a.since) / 1000))}
						</Label>
					</HBox>
				);
			})}
		</VBox>
	);
};

const num = (v: number | null | undefined, digits = 0) => (v === null || v === undefined || !Number.isFinite(v) ? "—" : v.toFixed(digits));
const series = (s: ISummary, pick: (p: ISummary["series"][number]) => number | null) => s.series.map(p => pick(p) ?? NaN);
const hhmm = (t: number) => new Date(t).toTimeString().slice(0, 5);

const tiles = (s: ISummary) => {
	const n = s.now;
	const dbBad = s.db.some(d => d.down), dbFull = s.db.some(d => d.limit !== null && d.busy >= d.limit);
	return [
		{ label: "Requests / min", value: num(n.requestsPerMin) },
		{ label: "Server errors / min", value: num(n.errorsPerMin), tone: (n.errorsPerMin > 0 ? "bad" : "ok") as TTone },
		{ label: "Latency p95", value: num(n.p95Ms), unit: "ms", tone: (n.p95Ms !== null && n.p95Ms > 1000 ? "warn" : undefined) as TTone },
		{ label: "CPU", value: num(n.cpuPct), unit: "%", tone: (n.cpuPct !== null && n.cpuPct >= 80 ? "warn" : undefined) as TTone },
		{ label: "Memory", value: num(n.rssMb), unit: "MB", tone: (n.heapPct >= 85 ? "warn" : undefined) as TTone },
		{ label: "Event loop p99", value: num(n.loopP99Ms, 1), unit: "ms", tone: (n.loopP99Ms !== null && n.loopP99Ms >= 200 ? "warn" : undefined) as TTone },
		...(s.db.length
			? [{
					label: "Database",
					value: dbBad ? "DOWN" : s.db.map(d => `${d.busy}/${d.limit ?? "?"}`).join(" "),
					tone: (dbBad ? "bad" : dbFull ? "warn" : "ok") as TTone,
				}]
			: []),
		...(n.serverMemPct !== null ? [{ label: "Server memory", value: num(n.serverMemPct), unit: "%", tone: (n.serverMemPct >= 90 ? "warn" : undefined) as TTone }] : []),
	];
};

const Charts = ({ s, which, height }: { s: ISummary; which: ("traffic" | "latency" | "cpu" | "memory" | "loop")[]; height: number }) => {
	const labels = s.series.map(p => hhmm(p.t));
	const chart = (title: string, node: React.ReactNode) => (
		<VBox key={title} sx={{ gap: "6px", minWidth: 0 }}>
			<Label sx={{ textTransform: "uppercase", letterSpacing: ".06em" }}>{title}</Label>
			{node}
		</VBox>
	);
	return (
		<>
			{which.includes("traffic") &&
				chart("Requests and server errors per minute", (
					<TimeSeriesChart height={height} labels={labels} series={[
						{ name: "requests", color: ACCENT, values: series(s, p => p.requests) },
						{ name: "5xx", color: BAD, values: series(s, p => p.errors) },
					]} />
				))}
			{which.includes("latency") &&
				chart("Latency p95", <TimeSeriesChart height={height} labels={labels} unit=" ms" series={[{ name: "p95", color: WARN, values: series(s, p => p.p95) }]} />)}
			{which.includes("cpu") &&
				chart("CPU", <TimeSeriesChart height={height} labels={labels} unit="%" series={[{ name: "cpu", color: "#5390d9", values: series(s, p => p.cpu) }]} />)}
			{which.includes("memory") &&
				chart("Memory (RSS)", <TimeSeriesChart height={height} labels={labels} unit=" MB" series={[{ name: "rss", color: "#80FFDB", values: series(s, p => p.rssMb) }]} />)}
			{which.includes("loop") &&
				chart("Event loop delay p99", <TimeSeriesChart height={height} labels={labels} unit=" ms" series={[{ name: "loop", color: "#c77dff", values: series(s, p => p.loopP99) }]} />)}
		</>
	);
};

const useSummary = (everyMs: number) => {
	const [s, setS] = useState<ISummary | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [at, setAt] = useState<number | null>(null);
	usePolling(async () => {
		const r = await request_summary();
		if (r.error || !r.data) return setError(r.error?.details || r.error?.message || "No answer");
		setError(null);
		setS(r.data);
		setAt(Date.now());
	}, everyMs);
	return { s, error, at };
};

const Head = ({ s, at, big, error }: { s: ISummary; at: number | null; big?: boolean; error: string | null }) => (
	<HBox sx={{ justifyContent: "space-between", alignItems: "baseline", gap: "12px", flexWrap: "wrap" }}>
		<HBox sx={{ gap: "12px", alignItems: "baseline", flexWrap: "wrap", minWidth: 0 }}>
			<Typo variant="head" sx={{ fontSize: big ? "4.4vh" : "1.25rem" }}>{s.project || "Service"}</Typo>
			{s.version && <Label sx={{ fontSize: big ? "2.2vh" : ".72rem" }}>v.{s.version}</Label>}
			{s.live !== null && s.slot && (
				<Label sx={{ fontSize: big ? "2.2vh" : ".72rem", color: s.live ? OK : WARN }}>{s.slot} · {s.live ? "live" : "standby"}</Label>
			)}
		</HBox>
		<Label sx={{ fontSize: big ? "2.2vh" : ".72rem", color: error ? BAD : undefined }}>
			{error ? "No connection: " + error : `up ${formatDuration(s.uptimeSec)}${at ? " · " + new Date(at).toLocaleTimeString() : ""}`}
		</Label>
	</HBox>
);

/** One column, for a phone. */
export const GlanceMobile = () => {
	const { s, error, at } = useSummary(15_000);
	if (!s) return <Label>{error ?? "Loading…"}</Label>;
	return (
		<VBox sx={{ gap: "16px" }}>
			<Head s={s} at={at} error={error} />
			<Alerts alerts={s.alerts} />
			<Box sx={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: "10px" }}>
				{tiles(s).map(t => <Tile key={t.label} {...t} />)}
			</Box>
			<Charts s={s} which={["traffic", "latency", "cpu", "memory", "loop"]} height={150} />
		</VBox>
	);
};

const TV_SCREENS: { title: string; charts: number; render: (s: ISummary, h: number) => React.ReactNode }[] = [
	{
		title: "Now",
		charts: 0,
		render: s => (
			<Box sx={{ display: "grid", gridTemplateColumns: "repeat(4, minmax(0, 1fr))", gap: "1.6vh 1.2vw" }}>
				{tiles(s).map(t => <Tile key={t.label} {...t} big />)}
			</Box>
		),
	},
	{ title: "Traffic", charts: 2, render: (s, h) => <Charts s={s} which={["traffic", "latency"]} height={h} /> },
	{ title: "Resources", charts: 3, render: (s, h) => <Charts s={s} which={["cpu", "memory", "loop"]} height={h} /> },
];

/** Full screen for a TV: alerts always on top, the screens take turns. */
export const GlanceTv = () => {
	const { s, error, at } = useSummary(10_000);
	const [screen, setScreen] = useState(0);
	const [h, setH] = useState(() => window.innerHeight);
	useEffect(() => {
		const id = window.setInterval(() => setScreen(i => (i + 1) % TV_SCREENS.length), TV_SCREEN_MS);
		const onResize = () => setH(window.innerHeight);
		window.addEventListener("resize", onResize);
		return () => {
			window.clearInterval(id);
			window.removeEventListener("resize", onResize);
		};
	}, []);
	// A TV is left alone for days: don't let the screen saver or a sleep timer take over where the browser allows it.
	useEffect(() => {
		let lock: { release: () => Promise<void> } | null = null;
		const nav = navigator as unknown as { wakeLock?: { request: (t: "screen") => Promise<{ release: () => Promise<void> }> } };
		nav.wakeLock?.request("screen").then(l => (lock = l)).catch(() => {});
		return () => void lock?.release().catch(() => {});
	}, []);

	if (!s) return <Box sx={{ padding: "4vh 3vw", fontSize: "3vh" }}>{error ?? "Loading…"}</Box>;
	const current = TV_SCREENS[screen];
	// What is left under the header and the alerts, shared by the screen's charts (each has a title and a legend).
	const free = h * 0.8 - (s.alerts.length || 1) * h * 0.075;
	const chartH = current.charts ? Math.max(80, free / current.charts - 56) : 0;
	return (
		<VBox sx={{ height: "100vh", padding: "3vh 3vw", gap: "2.4vh", boxSizing: "border-box", overflow: "hidden" }}>
			<Head s={s} at={at} big error={error} />
			<Alerts alerts={s.alerts} big />
			<VBox sx={{ gap: "2vh", flex: "1 1 0", minHeight: 0 }}>{current.render(s, chartH)}</VBox>
			<HBox sx={{ gap: "1vw", justifyContent: "center" }}>
				{TV_SCREENS.map((x, i) => (
					<Label key={x.title} sx={{ fontSize: "1.8vh", opacity: i === screen ? 1 : 0.4 }}>
						{x.title}
					</Label>
				))}
			</HBox>
		</VBox>
	);
};

import { useEffect, useState } from "react";
import { styled } from "styled-components";
import { HBox, VBox } from "ui/src/box/Box";
import Panel from "ui/src/panel/Panel";
import { Spinner } from "ui/src/spinner/Spinner";
import { Label } from "../components/Label";
import { IDeployEvent, request_deploys } from "../api/Request";
import { ActionButton } from "./IpBlocking";

const COLOR: Record<string, string> = { ok: "#56bb56", accepted: "#56bb56", failed: "#e05d5d", declined: "#e05d5d", waiting: "#d9a441" };

const Grid = styled.div`
	display: grid;
	grid-template-columns: 140px minmax(110px, 1fr) 150px 80px minmax(120px, 1fr) 120px minmax(160px, 2fr);
	gap: 10px;
	align-items: center;
	padding: 7px 12px;
	font-size: 0.76rem;
	border-bottom: 1px solid rgba(255, 255, 255, 0.05);
`;
const Head = styled(Grid)`
	opacity: 0.55;
	font-weight: 600;
	font-size: 0.68rem;
	letter-spacing: 0.06em;
`;
const Cell = styled.div`
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
	min-width: 0;
`;
const Scroll = styled.div`
	overflow-x: auto;
	border: 1px solid rgba(255, 255, 255, 0.06);
	border-radius: 8px;
	> div {
		min-width: 980px;
	}
`;
const Select = styled.select`
	background: rgba(0, 0, 0, 0.25);
	color: inherit;
	border: 1px solid rgba(255, 255, 255, 0.12);
	border-radius: 6px;
	padding: 6px 8px;
	font: inherit;
	font-size: 0.8rem;
`;

const when = (at: number) => new Date(at).toLocaleString();
const what = (e: IDeployEvent) => [e.action, e.slot, e.version ? "v" + e.version : null].filter(Boolean).join(" ");
const seconds = (ms?: number) => (ms === undefined ? "" : ms < 1000 ? `${ms} ms` : `${Math.round(ms / 100) / 10} s`);

/** Who deployed, switched, rolled back or restored what, and when — the deployer's journal. */
export const Deploys = () => {
	const [project, setProject] = useState("");
	const [projects, setProjects] = useState<string[]>([]);
	const [events, setEvents] = useState<IDeployEvent[]>([]);
	const [more, setMore] = useState(false);
	const [busy, setBusy] = useState(false);
	const [problem, setProblem] = useState<string | null>(null);

	const load = async (append: boolean) => {
		setBusy(true);
		const before = append && events.length ? events[events.length - 1].at : undefined;
		const r = await request_deploys({ project: project || undefined, before, limit: 100 });
		setBusy(false);
		if (r.error || !r.data) return setProblem(r.error?.details || r.error?.message || "No answer");
		if (!r.data.available) return setProblem("This server is not a deployer.");
		setProblem(null);
		setProjects(r.data.projects);
		setEvents(append ? [...events, ...r.data.events] : r.data.events);
		setMore(r.data.more);
	};
	useEffect(() => {
		void load(false);
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [project]);

	return (
		<Panel label="Deploy journal">
			<VBox sx={{ gap: "12px" }}>
				<HBox sx={{ gap: "12px", alignItems: "center", flexWrap: "wrap" }}>
					<Select value={project} onChange={e => setProject(e.target.value)}>
						<option value="">All projects</option>
						{projects.map(p => <option key={p} value={p}>{p}</option>)}
					</Select>
					<ActionButton type="button" onClick={() => void load(false)}>Refresh</ActionButton>
					{busy && <Spinner size={14} />}
					<Label>Kept on the deployer in .audit/ — months older than three are compressed, nothing is deleted.</Label>
				</HBox>
				{problem && <Label sx={{ color: "#e05d5d" }}>{problem}</Label>}
				{!problem && !busy && events.length === 0 && <Label>Nothing deployed yet.</Label>}
				{events.length > 0 && (
					<Scroll>
						<div>
							<Head>
								<Cell>WHEN</Cell>
								<Cell>PROJECT</Cell>
								<Cell>WHAT</Cell>
								<Cell>RESULT</Cell>
								<Cell>WHO</Cell>
								<Cell>FROM</Cell>
								<Cell>DETAILS</Cell>
							</Head>
							{events.map((e, i) => (
								<Grid key={e.at + ":" + i}>
									<Cell>{when(e.at)}</Cell>
									<Cell>{e.project}</Cell>
									<Cell title={e.sha256 ? `archive sha256 ${e.sha256}` : undefined}>
										{what(e)}
										{e.live === false ? " (standby)" : ""}
									</Cell>
									<Cell style={{ color: COLOR[e.result] }}>{e.result}</Cell>
									<Cell title={e.user}>{e.user}</Cell>
									<Cell style={{ fontFamily: "monospace" }}>{e.ip || "—"}</Cell>
									<Cell title={e.detail ?? undefined}>{[e.detail, seconds(e.durationMs)].filter(Boolean).join(" · ") || "—"}</Cell>
								</Grid>
							))}
						</div>
					</Scroll>
				)}
				{more && <ActionButton type="button" onClick={() => void load(true)} disabled={busy}>Older</ActionButton>}
			</VBox>
		</Panel>
	);
};

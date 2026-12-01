// Saved hosts: other services' monitors, kept in this browser only. Opening one goes to that
// service's own monitor page, where you sign in again: each service has its own users and 2FA.

const KEY = "monitor.hosts";

export interface IHost {
	name: string;
	url: string; // the monitor page, …/sm/html
}

export const loadHosts = (): IHost[] => {
	try {
		const raw = JSON.parse(localStorage.getItem(KEY) ?? "[]");
		return Array.isArray(raw) ? raw.filter(h => h && typeof h.url === "string" && typeof h.name === "string") : [];
	} catch {
		return [];
	}
};

const save = (hosts: IHost[]) => {
	try {
		localStorage.setItem(KEY, JSON.stringify(hosts));
	} catch {
		/* storage unavailable */
	}
};

/**
 * The monitor page of what was typed: the page itself, or the API's base address
 * (https://api.example.com/api/ → …/api/sm/html). https only, http only for localhost.
 */
export const monitorUrl = (input: string): string | null => {
	let u: URL;
	try {
		u = new URL(input.trim());
	} catch {
		return null;
	}
	const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
	if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) return null;
	if (u.username || u.password) return null;
	let path = u.pathname;
	if (!/\/sm\/html$/.test(path)) path = path.replace(/\/+$/, "") + (/\/sm$/.test(path) ? "/html" : "/sm/html");
	return u.origin + path;
};

export const addHost = (name: string, url: string): IHost[] | string => {
	const page = monitorUrl(url);
	if (!page) return "An https address of the service (http only for localhost)";
	const hosts = loadHosts().filter(h => h.url !== page);
	const next = [...hosts, { name: name.trim() || new URL(page).host, url: page }];
	save(next);
	return next;
};

export const removeHost = (url: string): IHost[] => {
	const next = loadHosts().filter(h => h.url !== url);
	save(next);
	return next;
};

/** This page's own address, to offer saving it. */
export const thisMonitor = (): string => location.origin + location.pathname;

/** Keeps the view (tv / mobile) when moving to another host. */
export const openHost = (url: string) => {
	const view = new URLSearchParams(location.search).get("view");
	location.href = url + (view ? "?view=" + encodeURIComponent(view) : "");
};

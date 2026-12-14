import type { ComponentType } from "react";

export interface DocEntry { slug: string, title: string, description: string }
export interface DocGroup { title: string, items: DocEntry[] }

// Sidebar order. Every slug is a file in this folder: <slug>.mdx.
export const groups: DocGroup[] = [
  { title: "Getting started", items: [
    { slug: "introduction", title: "Introduction", description: "What the framework is, what it includes and how the parts fit together." },
    { slug: "quick-start", title: "Quick start", description: "A running service with one endpoint in a few minutes." },
    { slug: "ai-assistants", title: "AI assistants", description: "Notes, an MCP server and a code check, so an assistant uses the framework instead of reinventing it." },
  ] },
  { title: "Building APIs", items: [
    { slug: "endpoints", title: "Endpoints", description: "Endpoint classes, handlers, per-method routing and per-endpoint flags." },
    { slug: "validation", title: "Validation models", description: "Request validation from sample objects, with inferred TypeScript types." },
    { slug: "interceptors", title: "Interceptors", description: "Authentication for your endpoints, including Ed25519-signed server-to-server requests." },
    { slug: "api-documentation", title: "API documentation", description: "Interactive documentation generated from your endpoints, with per-user access." },
    { slug: "websocket", title: "WebSocket server", description: "WebSockets on the HTTP port with authorization, origin checks and limits." },
  ] },
  { title: "Services", items: [
    { slug: "database", title: "Database", description: "MySQL through REQ_DB: escaped values, macros, transactions, timeouts and recovery." },
    { slug: "http-client", title: "Outgoing HTTP", description: "A pooled HTTP client that never throws and reports latency per host." },
    { slug: "microservices", title: "Microservice calls", description: "Signed calls between services: per-caller keys, signed answers, operations that run once." },
    { slug: "logging", title: "Logging and redaction", description: "Logs with card data and secrets masked at write time." },
    { slug: "signals", title: "Signals and requests", description: "How services notify and ask each other without importing each other." },
  ] },
  { title: "Operations", items: [
    { slug: "monitor", title: "Monitor console", description: "Metrics, logs, threats and restarts behind mandatory 2FA." },
    { slug: "alerts", title: "Health alerts", description: "CPU, memory, a traffic drop, the database and threats: a signal in the app, a message from the deployer." },
    { slug: "authentication", title: "Authentication", description: "How each built-in console signs users in, and how to manage them." },
    { slug: "ip-blocking", title: "IP blocking", description: "Blocking addresses and subnets before any request processing." },
  ] },
  { title: "Deployment", items: [
    { slug: "deployer-guide", title: "Deployer step by step", description: "Install, find your way around, update, stop and start a deployer, and fix what goes wrong." },
    { slug: "deployer", title: "Deployer and CLI", description: "Signed deploys, project configs, secrets files, bundling and the CLI." },
    { slug: "processes", title: "Processes: systemd or pm2", description: "How deployed apps run: systemd user units or pm2, bmfk ps, start at boot, graceful stop and readiness." },
    { slug: "blue-green", title: "Blue-green", description: "Zero-downtime releases and rollbacks in seconds." },
    { slug: "backups", title: "Backups and restore", description: "Complete copies before every deploy, restored atomically." },
    { slug: "deploy-review", title: "Deploy review", description: "Four-eyes approval with a diff before anything reaches production." },
    { slug: "hub", title: "Deployer hub", description: "Every project's state on one page, and its monitor in one click — with Face ID or Touch ID." },
  ] },
  { title: "Reference", items: [
    { slug: "options", title: "Options", description: "Every APIService option with its default." },
    { slug: "security", title: "Security model", description: "What you get by default, what you must configure, and what is out of scope." },
    { slug: "pci-dss", title: "PCI DSS mapping", description: "Which PCI DSS v4.0.1 requirements the framework helps with, and what stays with you." },
  ] },
];

export const docs: DocEntry[] = groups.flatMap(g => g.items);

const modules = import.meta.glob<{ default: ComponentType<any> }>("./*.mdx");
const raw = import.meta.glob<string>("./*.mdx", { query: "?raw", import: "default", eager: true });
const loaded = new Map<string, ComponentType<any>>();

export function loadDoc(slug: string) {
  return modules[`./${slug}.mdx`]?.().then(m => { loaded.set(slug, m.default); return m; });
}

// Already loaded (prerender, or before hydration): the page renders it on the first pass.
export function loadedDoc(slug: string): ComponentType<any> | undefined {
  return loaded.get(slug);
}

export function rawDoc(slug: string): string {
  return raw[`./${slug}.mdx`] ?? "";
}

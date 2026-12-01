import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App.tsx";
import { Auth } from "./services/Auth.tsx";

new Auth();

// Installable (PWA) when the service serves the page; not in the Vite dev server.
const served = !((window as { __host?: string }).__host ?? "{{").includes("{{");
if (served && "serviceWorker" in navigator && window.isSecureContext)
	navigator.serviceWorker.register("sw.js").catch(() => {});

ReactDOM.createRoot(document.getElementById("root")!).render(
	<React.StrictMode>
		<App />
	</React.StrictMode>,
);

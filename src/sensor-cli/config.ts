/**
 * Where `sensor` keeps its token and Sensor's address. Pure: the edge reads
 * the environment and the file and passes their text in.
 *
 * `SENSOR_API_TOKEN` in the environment wins over the saved token.
 * Otherwise the token is in `$XDG_CONFIG_HOME/sensor/config.json`, by default
 * `~/.config/sensor/config.json`, written with mode 0600 and holding
 * `{ "token": "...", "api": "<Sensor's address>" }`. The address is
 * `SENSOR_API_URL` when set, else the saved one, else Sensor's own app,
 * `DEFAULT_API`.
 */

import { join } from "node:path";

/** Sensor's own app, which serves the API: the address used when nothing else names one. */
export const DEFAULT_API = "https://app.sensor.dev";

/** The environment, as the edge reads it. Unset is `undefined`. */
export type Env = Readonly<Record<string, string | undefined>>;

/** A Sensor API token: `sns_live_` followed by 64 lowercase hex characters. */
const TOKEN = /^sns_live_[0-9a-f]{64}$/;

/** Whether `text` is shaped like a Sensor API token. */
export function isTokenShaped(text: string): boolean {
	return TOKEN.test(text);
}

/** The file the token is saved in, or null when neither XDG_CONFIG_HOME nor HOME is set. */
export function configPath(env: Env): string | null {
	const xdg = env["XDG_CONFIG_HOME"];
	if (xdg !== undefined && xdg !== "") {
		return join(xdg, "sensor", "config.json");
	}
	const home = env["HOME"];
	if (home !== undefined && home !== "") {
		return join(home, ".config", "sensor", "config.json");
	}
	return null;
}

/** The address of Sensor's API, its origin only, or null when it is not one `sensor` will send a token to. */
export function readAddress(text: string): string | null {
	let url: URL;
	try {
		url = new URL(text);
	} catch {
		return null;
	}
	const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
	const scheme = url.protocol === "https:" || (url.protocol === "http:" && local);
	const bare = url.username === "" && url.password === "" && url.search === "" && url.hash === "";
	return scheme && bare && (url.pathname === "/" || url.pathname === "") ? url.origin : null;
}

/** The saved file, read. */
export type Saved =
	| { readonly kind: "none" }
	| { readonly kind: "saved"; readonly token: string; readonly api: string }
	| { readonly kind: "unreadable" };

/** Reads the saved file's text, or null when there is no file. */
export function readSaved(text: string | null): Saved {
	if (text === null) {
		return { kind: "none" };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return { kind: "unreadable" };
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		return { kind: "unreadable" };
	}
	const token: unknown = Reflect.get(parsed, "token");
	const api: unknown = Reflect.get(parsed, "api");
	if (typeof token !== "string" || !isTokenShaped(token) || typeof api !== "string") {
		return { kind: "unreadable" };
	}
	const address = readAddress(api);
	return address === null ? { kind: "unreadable" } : { kind: "saved", token, api: address };
}

/** The text of the saved file for a token and address. */
export function savedText(token: string, api: string): string {
	return `${JSON.stringify({ token, api }, null, 2)}\n`;
}

/** The address to use, or why `SENSOR_API_URL` cannot be used. */
export type Address =
	| { readonly kind: "address"; readonly api: string }
	| { readonly kind: "bad env address" };

/** `SENSOR_API_URL` when it is set and not empty, so the address in use is the one it names; else `null`. */
export function envAddress(env: Env): string | null {
	const fromEnv = env["SENSOR_API_URL"];
	return fromEnv === undefined || fromEnv === "" ? null : fromEnv;
}

/** Sensor's address: `SENSOR_API_URL`, else the saved one, else `DEFAULT_API`. */
export function resolveAddress(env: Env, saved: Saved): Address {
	const fromEnv = envAddress(env);
	if (fromEnv !== null) {
		const api = readAddress(fromEnv);
		return api === null ? { kind: "bad env address" } : { kind: "address", api };
	}
	return { kind: "address", api: saved.kind === "saved" ? saved.api : DEFAULT_API };
}

/** Who `sensor` is signed in as for a command, or why it is not. */
export type SignIn =
	| { readonly kind: "signed in"; readonly token: string; readonly api: string }
	| { readonly kind: "not signed in" }
	| { readonly kind: "bad env token" }
	| { readonly kind: "unreadable" }
	| { readonly kind: "bad env address" };

/** The token and address a command uses. */
export function resolveSignIn(env: Env, saved: Saved): SignIn {
	const fromEnv = env["SENSOR_API_TOKEN"];
	let token: string;
	if (fromEnv !== undefined && fromEnv !== "") {
		if (!isTokenShaped(fromEnv)) {
			return { kind: "bad env token" };
		}
		token = fromEnv;
	} else {
		switch (saved.kind) {
			case "none":
				return { kind: "not signed in" };
			case "unreadable":
				return { kind: "unreadable" };
			case "saved":
				token = saved.token;
				break;
		}
	}
	const address = resolveAddress(env, saved);
	switch (address.kind) {
		case "address":
			return { kind: "signed in", token, api: address.api };
		case "bad env address":
			return { kind: "bad env address" };
	}
}

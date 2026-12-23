// Cliente mínimo de la API REST de Moodle (servicio moodle_mobile_app).

export class MoodleError extends Error {}
/** Moodle respondió con una excepción explícita: la operación no se aplicó. */
export class MoodleRechazo extends MoodleError {}

type Scalar = string | number | boolean | undefined;
interface Params {
	[k: string]: Scalar | Params | Array<string | number | Params>;
}

// Moodle espera arrays y objetos como claves anidadas: courseids[0]=5, plugindata[x][y]=z
function flatten(params: Params, prefix = "", out = new URLSearchParams()): URLSearchParams {
	for (const [k, v] of Object.entries(params)) {
		if (v === undefined) continue;
		const key = prefix ? `${prefix}[${k}]` : k;
		if (typeof v === "object" && v !== null) {
			flatten(Array.isArray(v) ? Object.fromEntries(v.map((x, i) => [i, x])) : (v as Params), key, out);
		} else {
			out.append(key, typeof v === "boolean" ? (v ? "1" : "0") : String(v));
		}
	}
	return out;
}

export class Moodle {
	readonly origin: string;
	constructor(baseUrl: string, private token: string) {
		this.origin = new URL(baseUrl).origin;
	}

	async call<T = any>(wsfunction: string, params: Params = {}): Promise<T> {
		const body = flatten(params);
		body.set("wstoken", this.token);
		body.set("wsfunction", wsfunction);
		body.set("moodlewsrestformat", "json");
		const resp = await fetch(`${this.origin}/webservice/rest/server.php`, { method: "POST", body });
		if (!resp.ok) throw new MoodleError(`${wsfunction}: HTTP ${resp.status}`);
		const data: any = await resp.json();
		if (data && typeof data === "object" && "exception" in data) {
			throw new MoodleRechazo(`${wsfunction}: ${data.errorcode} - ${data.message}`);
		}
		return data as T;
	}

	// Solo se permiten URLs de archivos del propio Moodle; nunca hosts arbitrarios.
	assertFileUrl(raw: string): URL {
		let u: URL;
		try {
			u = new URL(raw);
		} catch {
			throw new MoodleError("URL no válida");
		}
		if (u.origin !== this.origin) throw new MoodleError(`Solo se permiten URLs de ${this.origin}`);
		if (u.pathname.startsWith("/pluginfile.php/")) u.pathname = "/webservice" + u.pathname;
		if (!u.pathname.startsWith("/webservice/pluginfile.php/")) {
			throw new MoodleError("Solo se permiten URLs de archivos (pluginfile.php) del aula virtual");
		}
		return u;
	}

	async download(raw: string, maxBytes: number): Promise<{ bytes: Uint8Array; mime: string }> {
		const u = this.assertFileUrl(raw);
		u.searchParams.delete("token");
		const resp = await fetch(u, {
			method: "POST",
			body: new URLSearchParams({ token: this.token }),
			redirect: "manual",
		});
		if (!resp.ok) throw new MoodleError(`Descarga fallida: HTTP ${resp.status}`);
		const len = Number(resp.headers.get("content-length") ?? 0);
		if (len > maxBytes) throw new MoodleError(`Archivo demasiado grande (${len} bytes, máximo ${maxBytes})`);
		if (!resp.body) throw new MoodleError("Descarga fallida: respuesta sin cuerpo");
		// Lectura en streaming: se corta en cuanto se supera el límite, declare o no Content-Length.
		const reader = resp.body.getReader();
		const trozos: Uint8Array[] = [];
		let total = 0;
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel();
				throw new MoodleError(`Archivo demasiado grande (más de ${maxBytes} bytes)`);
			}
			trozos.push(value);
		}
		const bytes = new Uint8Array(total);
		let off = 0;
		for (const t of trozos) {
			bytes.set(t, off);
			off += t.byteLength;
		}
		return { bytes, mime: (resp.headers.get("content-type") ?? "").split(";")[0].trim() };
	}

	// Sube archivos al área de borradores del usuario. Devuelve el itemid del borrador.
	async uploadDraft(files: Array<{ name: string; bytes: Uint8Array }>): Promise<number> {
		let itemid = 0;
		for (const f of files) {
			const form = new FormData();
			form.set("token", this.token);
			form.set("filearea", "draft");
			form.set("itemid", String(itemid));
			form.set("file_1", new Blob([f.bytes]), f.name);
			const resp = await fetch(`${this.origin}/webservice/upload.php`, { method: "POST", body: form });
			if (!resp.ok) throw new MoodleError(`Subida de ${f.name}: HTTP ${resp.status}`);
			const data: any = await resp.json();
			if (!Array.isArray(data) || !data[0]?.itemid) {
				throw new MoodleError(`Subida de ${f.name}: ${data?.error ?? data?.errorcode ?? "respuesta inesperada"}`);
			}
			itemid = data[0].itemid;
		}
		return itemid;
	}
}

export function htmlToText(html: string | undefined | null): string {
	if (!html) return "";
	return html
		.replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
		.replace(/<br\s*\/?>/gi, "\n")
		.replace(/<\/(p|div|li|h[1-6]|tr)>/gi, "\n")
		.replace(/<li[^>]*>/gi, "- ")
		.replace(/<[^>]+>/g, "")
		.replace(/&nbsp;/g, " ")
		.replace(/&amp;/g, "&")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&#(x[0-9a-f]+|[0-9]+);/gi, (entity, value: string) => {
			const hex = value[0].toLowerCase() === "x";
			const codePoint = Number.parseInt(hex ? value.slice(1) : value, hex ? 16 : 10);
			if (codePoint === 0 || codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) return entity;
			return String.fromCodePoint(codePoint);
		})
		.replace(/[ \t\u00a0]+/g, " ")
		.replace(/\n\s*\n\s*\n+/g, "\n\n")
		.trim();
}

export function fecha(ts: number | undefined | null): string {
	if (!ts) return "sin fecha";
	return new Date(ts * 1000).toLocaleString("es-ES", { timeZone: "Europe/Madrid" });
}

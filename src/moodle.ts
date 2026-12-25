import { leerAcotado } from "./limites";

// Cliente mínimo de la API REST de Moodle (servicio moodle_mobile_app).

export class MoodleError extends Error {}
/** Moodle respondió con una excepción explícita: la operación no se aplicó. */
export class MoodleRechazo extends MoodleError {
	constructor(message: string, readonly errorcode?: string) {
		super(message);
	}
}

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

const prefijoArchivo = "/webservice/pluginfile.php/";

async function conPlazo<T>(funcion: string, ms: number, operacion: (signal: AbortSignal) => Promise<T>) {
	const signal = AbortSignal.timeout(ms);
	try {
		return await operacion(signal);
	} catch (error) {
		if (signal.aborted) throw new MoodleError(`${funcion}: tiempo de espera agotado`);
		throw error;
	}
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
		const data: any = await conPlazo(wsfunction, 30_000, async signal => {
			const resp = await fetch(`${this.origin}/webservice/rest/server.php`, { signal, method: "POST", body });
			if (!resp.ok) throw new MoodleError(`${wsfunction}: HTTP ${resp.status}`);
			return resp.json();
		});
		if (data && typeof data === "object" && "exception" in data) {
			throw new MoodleRechazo(`${wsfunction}: ${data.errorcode} - ${data.message}`, data.errorcode);
		}
		return data as T;
	}

	// Solo se permiten URLs de archivos del propio Moodle; nunca hosts arbitrarios.
	assertFileUrl(raw: string): URL {
		if (!/^[a-z][a-z0-9+.-]*:/i.test(raw)) {
			const ruta = raw.replace(/%2e/gi, ".").replace(/%2f/gi, "/");
			if (!ruta || ruta.startsWith("/") || /(?:^|\/)\.{1,2}(?:\/|$)|\/\/|[?#\\]|[\x00-\x1f]/.test(ruta)) {
				throw new MoodleError("Ruta de archivo no válida");
			}
			raw = this.origin + prefijoArchivo + raw;
		}
		let u: URL;
		try {
			u = new URL(raw);
		} catch {
			throw new MoodleError("URL no válida");
		}
		if (u.origin !== this.origin) throw new MoodleError(`Solo se permiten URLs de ${this.origin}`);
		if (u.pathname.startsWith("/pluginfile.php/")) u.pathname = "/webservice" + u.pathname;
		if (!u.pathname.startsWith(prefijoArchivo)) {
			throw new MoodleError("Solo se permiten URLs de archivos (pluginfile.php) del aula virtual");
		}
		return u;
	}

	rutaArchivo(raw: string): string {
		return this.assertFileUrl(raw).pathname.slice(prefijoArchivo.length);
	}

	async download(raw: string, maxBytes: number): Promise<{ bytes: Uint8Array; mime: string; urlNavegador: string }> {
		const u = this.assertFileUrl(raw);
		u.username = "";
		u.password = "";
		u.hash = "";
		u.searchParams.delete("forcedownload");
		for (const [clave, valor] of Array.from(u.searchParams)) {
			if (/^(?:ws)?token$/i.test(clave) || (this.token && valor.includes(this.token))) u.searchParams.delete(clave);
		}
		return conPlazo("download", 60_000, async signal => {
			const resp = await fetch(u, {
				signal, method: "POST",
				body: new URLSearchParams({ token: this.token }),
				redirect: "manual",
			});
			if (!resp.ok) throw new MoodleError(`Descarga fallida: HTTP ${resp.status}`);
			const len = Number(resp.headers.get("content-length") ?? 0);
			if (len > maxBytes) throw new MoodleError(`Archivo demasiado grande (${len} bytes, máximo ${maxBytes})`);
			if (!resp.body) throw new MoodleError("Descarga fallida: respuesta sin cuerpo");
			const bytes = await leerAcotado(resp.body, maxBytes);
			if (!bytes) throw new MoodleError(`Archivo demasiado grande (más de ${maxBytes} bytes)`);
			const navegador = new URL(u);
			navegador.pathname = navegador.pathname.slice("/webservice".length);
			return { bytes, mime: (resp.headers.get("content-type") ?? "").split(";")[0].trim(), urlNavegador: navegador.href };
		});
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
			const data: any = await conPlazo("uploadDraft", 60_000, async signal => {
				const resp = await fetch(`${this.origin}/webservice/upload.php`, { signal, method: "POST", body: form });
				if (!resp.ok) throw new MoodleError(`Subida de ${f.name}: HTTP ${resp.status}`);
				return resp.json();
			});
			if (!Array.isArray(data) || !data[0]?.itemid) {
				throw new MoodleError(`Subida de ${f.name}: ${data?.error ?? data?.errorcode ?? "respuesta inesperada"}`);
			}
			itemid = data[0].itemid;
		}
		return itemid;
	}
}

// Los nombres de Latin-1 siguen el orden de los puntos de código U+00A0 a U+00FF.
const nombresLatin1 = (
	"nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr " +
	"deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest " +
	"Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml " +
	"ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig " +
	"agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml " +
	"eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml"
).split(" ");
const entidadesHtml = new Map<string, string>([
	...nombresLatin1.map((nombre, i): [string, string] => [nombre, String.fromCodePoint(0xa0 + i)]),
	["amp", "&"], ["lt", "<"], ["gt", ">"], ["quot", '"'], ["apos", "'"], ["euro", "€"],
	["ndash", "–"], ["mdash", "—"], ["hellip", "…"], ["lsquo", "‘"], ["rsquo", "’"],
	["ldquo", "“"], ["rdquo", "”"], ["bull", "•"],
]);

export function htmlToText(html: string | undefined | null): string {
	if (!html) return "";
	return html
		.replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
		.replace(/<br\s*\/?>/gi, "\n")
		.replace(/<\/(p|div|li|h[1-6]|tr)>/gi, "\n")
		.replace(/<li[^>]*>/gi, "- ")
		.replace(/<[^>]+>/g, "")
		.replace(/&(#(?:x[0-9a-f]+|[0-9]+)|[a-z][a-z0-9]*);/gi, (entity, value: string) => {
			if (!value.startsWith("#")) return entidadesHtml.get(value) ?? entity;
			const hex = value[1].toLowerCase() === "x";
			const codePoint = Number.parseInt(value.slice(hex ? 2 : 1), hex ? 16 : 10);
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

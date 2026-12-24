import { fecha, htmlToText, MoodleError } from "./moodle";

// Contratos de Moodle 4.5 en mod/quiz/classes/external.php.
// Sin verificar en UPCT 5.2 la disponibilidad, los campos opcionales y el HTML de cada tipo.
export interface Cuestionario {
	id: number;
	name: string;
	coursemodule: number;
	timeopen?: number;
	timeclose?: number;
	attempts?: number;
	grade?: number;
}

export interface Intento {
	id: number;
	quiz: number;
	attempt: number;
	state: string;
	timestart?: number;
	timefinish?: number;
	sumgrades?: number | null;
}

interface Pregunta {
	questionnumber?: string | number;
	number?: string | number;
	type?: string;
	state?: string;
	mark?: string | number;
	maxmark?: number;
	html?: string;
}

export interface Revision {
	attempt: Intento;
	grade?: number | string;
	additionaldata?: { id: string; content: string }[];
	questions?: Pregunta[];
}

export function transformarCuestionario(q: Cuestionario, mejorNota?: number) {
	return {
		nombre: q.name, quizid: q.id, cmid: q.coursemodule,
		apertura: fecha(q.timeopen), cierre: fecha(q.timeclose),
		intentos_permitidos: q.attempts === 0 ? "ilimitados" : q.attempts ?? null,
		nota_maxima: q.grade ?? null, mejor_nota: mejorNota ?? null,
	};
}

export function transformarIntento(i: Intento) {
	return {
		attemptid: i.id, numero: i.attempt, estado: i.state,
		inicio: fecha(i.timestart), fin: fecha(i.timefinish), puntuacion: i.sumgrades ?? null,
	};
}

function atributos(tag: string) {
	const atributos = new Map<string, string>();
	for (const match of tag.matchAll(/\s+([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
		atributos.set(match[1].toLowerCase(), match[2] ?? match[3] ?? match[4] ?? "");
	}
	return atributos;
}

export function marcarRespuestas(html: string) {
	return html.replace(
		/<select\b[^>]*>([\s\S]*?)<\/select>|<textarea\b[^>]*>([\s\S]*?)<\/textarea>|<input\b(?:"[^"]*"|'[^']*'|[^'">])*>/gi,
		(tag, opciones: string | undefined, contenido: string | undefined) => {
			if (opciones !== undefined) {
				for (const opcion of opciones.matchAll(/(<option\b[^>]*>)([\s\S]*?)(?=<option\b|<\/option>|$)/gi)) {
					if (atributos(opcion[1]).has("selected")) return `[elegido: ${opcion[2].trim()}]`;
				}
				return "[sin elegir]";
			}
			if (contenido !== undefined) return `[respuesta: ${contenido}]`;
			const attrs = atributos(tag);
			const tipo = attrs.get("type")?.toLowerCase();
			if (tipo === "radio" || tipo === "checkbox") return attrs.has("checked") ? "[X]" : "[ ]";
			if (tipo === "text" || tipo === "number") {
				const valor = attrs.get("value");
				return valor ? `[respuesta: ${valor.replaceAll("<", "&lt;")}]` : "[sin respuesta]";
			}
			return "";
		},
	);
}

function* bloques(html: string, clases: string[]) {
	let fin = 0;
	for (const tag of html.matchAll(/<([a-z][\w-]*)\b[^>]*>/gi)) {
		if (tag.index < fin) continue;
		const lista = atributos(tag[0]).get("class")?.split(/\s+/) ?? [];
		if (!clases.some(clase => lista.includes(clase))) continue;
		const inicio = tag.index + tag[0].length;
		const etiquetas = new RegExp('</?' + tag[1] + '\\b[^>]*>', "gi");
		etiquetas.lastIndex = inicio;
		let profundidad = 1;
		for (const parte of html.matchAll(etiquetas)) {
			profundidad += parte[0].startsWith("</") ? -1 : 1;
			if (!profundidad) {
				fin = parte.index + parte[0].length;
				yield { inicio: tag.index, fin, contenido: html.slice(inicio, parte.index) };
				break;
			}
		}
	}
}

function quitarBloques(html: string, ...clases: string[]) {
	let resultado = "";
	let fin = 0;
	for (const bloque of bloques(html, clases)) {
		resultado += html.slice(fin, bloque.inicio);
		fin = bloque.fin;
	}
	return resultado + html.slice(fin);
}

function textoBloques(html: string, clases: string[]) {
	const textos = Array.from(bloques(html, clases), bloque => htmlToText(bloque.contenido));
	return textos.filter(Boolean).join("\n") || null;
}

function imagenes(html: string, origen?: string) {
	const archivos = [];
	for (const img of html.matchAll(/<img\b[^>]*>/gi)) {
		const src = atributos(img[0]).get("src");
		if (!src) continue;
		let url: URL;
		try {
			url = new URL(htmlToText(src), origen);
		} catch {
			continue;
		}
		if (origen && url.origin !== origen) continue;
		if (!/^https?:$/.test(url.protocol) || !/^\/(webservice\/)?pluginfile\.php\//.test(url.pathname)) continue;
		url.username = "";
		url.password = "";
		url.hash = "";
		for (const clave of Array.from(url.searchParams.keys())) {
			if (/token$/i.test(clave)) url.searchParams.delete(clave);
		}
		const fileurl = url.href;
		url.pathname = url.pathname.replace(/^\/webservice\//, "/");
		archivos.push({ fileurl, url_navegador: url.href });
	}
	return archivos;
}

export function transformarRevision(r: Revision, origen?: string) {
	if (r.attempt?.state !== "finished") throw new MoodleError("Solo se pueden revisar intentos terminados.");
	const feedback = r.additionaldata?.find(d => d.id === "feedback");
	return {
		attemptid: r.attempt.id,
		nota: r.grade === "" || r.grade === "notyetgraded" ? null : r.grade ?? null,
		retroalimentacion: htmlToText(feedback?.content) || null,
		preguntas: (r.questions ?? []).map(q => {
			const html = marcarRespuestas(quitarBloques(q.html ?? "", "questionflag"));
			return {
				numero: q.questionnumber ?? q.number ?? null, tipo: q.type ?? null, estado: q.state ?? null,
				puntuacion: q.mark === "" ? null : q.mark ?? null, maxima: q.maxmark ?? null,
				texto: htmlToText(quitarBloques(html, "info", "rightanswer", "specificfeedback",
					"generalfeedback", "feedback", "outcome")),
				respuesta_correcta: textoBloques(html, ["rightanswer"]),
				retroalimentacion: textoBloques(quitarBloques(html, "rightanswer"), ["specificfeedback", "generalfeedback", "feedback"]),
				comentario: textoBloques(html, ["comment"]),
				imagenes: imagenes(html, origen),
			};
		}),
	};
}

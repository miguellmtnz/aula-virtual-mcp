import type { Confirmaciones } from "./confirmaciones";
import { confirmarPagina, cabecerasConfirmacion } from "./confirmar-pagina";
import { env } from "cloudflare:workers";
import OAuthProvider from "@cloudflare/workers-oauth-provider";
import { McpServer, type CallToolResult } from "@modelcontextprotocol/server";
import { Buffer } from "node:buffer";
import { createMcpHandler, getMcpAuthContext } from "agents/mcp/server";
import { z } from "zod";
import { detectarFormato, extraerOffice, FormatoError } from "./formatos";
import { GitHubHandler } from "./github-handler";
import { claveLimite, leerAcotado, limiteCuerpo, redirectUriPermitida } from "./limites";
import { ConflictoEntrega, comprobarPreparacion, type Pendiente, type Resultado } from "./entregas";
import { fecha, htmlToText, Moodle, MoodleError, MoodleRechazo } from "./moodle";
import { transformarCuestionario, transformarIntento, transformarRevision, type Cuestionario, type Intento, type Revision } from "./cuestionarios";
import { longitudUtf8, textoPlanoAHtml } from "./texto";
import { extraerPdf } from "./pdf";
import {
	resolverTarea,
	transformarCalificaciones,
	transformarEstado,
	transformarEventos,
	type CalificacionesMoodle,
	type EstadoMoodle,
	type EventoMoodle,
	type TareasMoodle,
} from "./tareas";
import type { Props } from "./utils";

const MAX_DESCARGA = 25 * 1024 * 1024;
const MAX_PDF_ADJUNTO = 8 * 1024 * 1024;
const MAX_CHARS = 60_000;
const TTL_ENTREGA = 15 * 60;
const MAX_ARCHIVOS = 20;
const MAX_ARCHIVO = 20 * 1024 * 1024;
const MAX_TOTAL = 40 * 1024 * 1024;
const MAX_TEXTO = 200_000;

const confirmaciones = () => env.CONFIRMACIONES.get(env.CONFIRMACIONES.idFromName("unico"));

async function sha256(b: Uint8Array): Promise<string> {
	const h = new Uint8Array(await crypto.subtle.digest("SHA-256", b));
	return Array.from(h, (x) => x.toString(16).padStart(2, "0")).join("");
}

const texto = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
const json = (o: unknown) => texto(JSON.stringify(o));

function paginar(t: string, offset: number) {
	const trozo = t.slice(offset, offset + MAX_CHARS);
	const fin = offset + trozo.length;
	const nota = fin < t.length ? `\n\n[… ${t.length - fin} caracteres más. Llama de nuevo con offset=${fin}]` : "";
	return texto(trozo + nota);
}

// Errores de Moodle se devuelven a Claude como resultado de error, no se silencian.
function seguro<A>(fn: (a: A) => Promise<CallToolResult>) {
	return async (a: A) => {
		try {
			return await fn(a);
		} catch (e) {
			if (e instanceof MoodleError || e instanceof FormatoError || e instanceof ConflictoEntrega) return { ...texto(`Error: ${e.message}`), isError: true };
			throw e;
		}
	};
}

let userIdCache: number | null = null;
async function miUserId(m: Moodle): Promise<number> {
	if (userIdCache === null) userIdCache = (await m.call("core_webservice_get_site_info")).userid;
	return userIdCache!;
}

function contenidoEntrega(plugins: unknown) {
	const contenido: { archivos?: { nombre: string; bytes: number; fileurl?: string }[]; texto?: string } = {};
	if (!Array.isArray(plugins) || !plugins.every(plugin => typeof plugin?.type === "string")) return contenido;

	const areas = plugins.filter(plugin => plugin.type === "file").map(plugin => plugin.fileareas);
	if (areas.every(Array.isArray) && areas.flat().every(area => Array.isArray(area?.files))) {
		const files = areas.flat().flatMap(area => area.files);
		if (files.every(f => typeof f?.filename === "string" && Number.isSafeInteger(f.filesize) && f.filesize >= 0)) {
			contenido.archivos = files.map(f => ({ nombre: f.filename, bytes: f.filesize, fileurl: f.fileurl }));
		}
	}

	const editores = plugins.filter(plugin => plugin.type === "onlinetext").map(plugin => plugin.editorfields);
	if (editores.every(Array.isArray) && editores.flat().every(campo => typeof campo?.text === "string")) {
		contenido.texto = editores.flat().map(campo => htmlToText(campo.text)).join("\n");
	}
	return contenido;
}

async function diferenciaContenido(m: Moodle, p: Pendiente, observado: ReturnType<typeof contenidoEntrega>) {
	if (!Array.isArray(p.archivos)) return "La pendiente antigua carece de datos de archivos.";
	if (!observado.archivos) return "Moodle no devolvió datos suficientes para verificar los archivos.";
	const claves = (archivos: { nombre: string; bytes: number }[]) =>
		archivos.map(({ nombre, bytes }) => JSON.stringify([nombre, bytes])).sort();
	const preparados = claves(p.archivos);
	const actuales = claves(observado.archivos);
	if (preparados.length !== actuales.length || preparados.some((clave, i) => clave !== actuales[i])) {
		return "Los nombres o tamaños de los archivos difieren de los preparados.";
	}
	if (p.archivos.some(f => !f.sha256)) return "La pendiente antigua carece de hashes SHA-256.";
	const pendientes = [...p.archivos];
	for (const archivo of observado.archivos) {
		if (!archivo.fileurl) return "Falta la URL de un archivo para verificar su contenido.";
		let hash: string;
		try {
			const { bytes } = await m.download(archivo.fileurl, MAX_ARCHIVO);
			hash = await sha256(bytes);
		} catch (error) {
			return `No se pudo verificar el archivo ${archivo.nombre} (${detalleError(error)}).`;
		}
		const indice = pendientes.findIndex(f => f.nombre === archivo.nombre && f.bytes === archivo.bytes && f.sha256 === hash);
		if (indice === -1) {
			return "El contenido de los archivos difiere del preparado.";
		}
		pendientes.splice(indice, 1);
	}
	if (p.texto !== null) {
		if (observado.texto === undefined) return "Moodle no devolvió el texto en línea.";
		const normalizar = (texto: string) => texto.replace(/\s+/g, " ").trim();
		if (normalizar(p.texto) !== normalizar(observado.texto)) return "El texto en línea difiere del preparado.";
	}
}

async function consultarEstado(m: Moodle, assignmentid: number) {
	const respuesta = await m.call("mod_assign_get_submission_status", { assignid: assignmentid });
	const intento = respuesta?.lastattempt;
	if (intento && typeof intento === "object" && !Array.isArray(intento) && intento.submission === undefined) {
		return { estado_en_moodle: "sin_entrega", modificada: null, timemodified: null, contenido: {} };
	}
	const entrega = intento?.submission;
	if (typeof entrega?.status !== "string" || !entrega.status) throw new MoodleError("Moodle no devolvió el estado de la entrega");
	const timemodified = Number.isFinite(entrega.timemodified) ? Number(entrega.timemodified) : null;
	return { estado_en_moodle: entrega.status as string, modificada: fecha(timemodified ?? 0), timemodified, contenido: contenidoEntrega(entrega.plugins) };
}

async function aplicarEntrega(llamar: () => Promise<unknown>) {
	try {
		const avisos = await llamar();
		if (!Array.isArray(avisos)) return new MoodleError("Respuesta inesperada de Moodle");
		if (avisos.length) return new MoodleRechazo(avisos.map(a => a?.message).join(", "));
		return null;
	} catch (e) {
		return e instanceof Error ? e : new MoodleError(String(e));
	}
}

function detalleError(error: unknown) {
	if (error instanceof MoodleRechazo) return "rechazo de Moodle";
	if (error instanceof SyntaxError) return "JSON inválido";
	if (error instanceof MoodleError) return error.message.match(/HTTP [0-9]{3}/)?.[0] ?? "respuesta inesperada de Moodle";
	return "fallo de comunicación";
}

async function conciliar(m: Moodle, p: Pendiente, informe: Record<string, unknown>, error: Error) {
	try {
		const { timemodified, contenido, ...estado } = await consultarEstado(m, p.assignmentid);
		Object.assign(informe, estado);
		const reciente = timemodified !== null && p.avance !== undefined && timemodified * 1000 >= p.avance - 120_000;
		const reconocida = estado.estado_en_moodle === "submitted" || estado.estado_en_moodle === "draft";
		const diferencia = informe.guardada ? undefined : await diferenciaContenido(m, p, contenido);
		if (reconocida && !diferencia && (informe.guardada || reciente)) {
			if (!informe.guardada && p.enviar_para_calificar && estado.estado_en_moodle !== "submitted") {
				informe.envio_no_intentado = "El guardado se verificó tras perder la respuesta. No se solicitó el envío para calificar.";
			}
			informe.aviso_moodle = detalleError(error);
			informe.guardada = true;
			informe.enviada_para_calificar = estado.estado_en_moodle === "submitted";
			return;
		}
		if (reconocida) {
			informe.aviso_conciliacion = diferencia ?? "La fecha de Moodle no permite atribuir la entrega observada a este intento.";
		}
	} catch (e) {
		informe.aviso_consulta = `Falló la consulta de estado a Moodle (${detalleError(e)})`;
	}
	informe.aviso_moodle = "Moodle no confirmó el resultado de la operación. " + detalleError(error);
	informe.incierta = true;
	informe.resultado = "Resultado incierto. Consulta estado_tarea antes de repetir";
}

function createServer() {
	const server = new McpServer({ name: "Aula Virtual UPCT", version: "1.0.0" });
	const props = getMcpAuthContext()?.props as (Props & { id: string }) | undefined;
	// Defensa en profundidad: el callback OAuth ya rechaza a otros usuarios.
	if (!props) return server;
	const ro = { readOnlyHint: true, openWorldHint: false };
	if (String(props.id) !== env.ALLOWED_GITHUB_ID || typeof props.login !== "string" ||
		props.login.toLowerCase() !== env.ALLOWED_GITHUB_LOGIN.toLowerCase()) {
		server.registerTool(
			"reautorizar_conector",
			{ description: "Explica cómo volver a autorizar el conector con GitHub.", annotations: ro },
			async () => ({
				...texto("El token de este conector es antiguo o no corresponde al usuario autorizado. Desconecta y vuelve a conectar el conector en claude.ai (Settings → Connectors) para autorizar de nuevo con GitHub."),
				isError: true,
			}),
		);
		return server;
	}

	const m = new Moodle(env.MOODLE_URL, env.MOODLE_TOKEN);
	// Un fileurl inesperado no debe tumbar todo el temario: se conserva tal cual.
	const rutaCorta = (fileurl: string) => {
		try {
			return m.rutaArchivo(fileurl);
		} catch (e) {
			console.warn("fileurl no acortable", e instanceof Error ? e.message : e);
			return fileurl;
		}
	};
	const redactar = (env.REDACTAR_NOMBRES as string) === "1";
	server.registerTool(
		"listar_asignaturas",
		{ description: "Lista las asignaturas en las que estoy matriculado en el Aula Virtual UPCT, con su id.", annotations: ro },
		seguro(async () => {
			const cursos: any[] = await m.call("core_enrol_get_users_courses", { userid: await miUserId(m) });
			return json(
				cursos.map((c) => ({ id: c.id, nombre: c.fullname, corto: c.shortname, oculto: !c.visible, progreso: typeof c.progress === "number" ? Math.round(c.progress) : null })),
			);
		}),
	);

	server.registerTool(
		"cuestionarios",
		{
			description: "Lista los cuestionarios de un curso, fechas, intentos permitidos, nota máxima y mi mejor nota disponible.",
			inputSchema: z.object({ courseid: z.number().int() }),
			annotations: ro,
		},
		seguro(async ({ courseid }) => {
			const { quizzes } = await m.call<{ quizzes: Cuestionario[] }>("mod_quiz_get_quizzes_by_courses", { courseids: [courseid] });
			const listado = [];
			for (const quiz of quizzes ?? []) {
				try {
					const mejor = await m.call<{ hasgrade: boolean; grade?: number }>("mod_quiz_get_user_best_grade", { quizid: quiz.id });
					listado.push(transformarCuestionario(quiz, mejor.hasgrade ? mejor.grade : undefined));
				} catch (e) {
					if (!(e instanceof MoodleError)) throw e;
					listado.push({ ...transformarCuestionario(quiz), aviso: "No se pudo consultar la mejor nota. " + e.message });
				}
			}
			return json(listado);
		}),
	);

	async function intentos(quizid: number) {
		const { attempts } = await m.call<{ attempts: Intento[] }>("mod_quiz_get_user_attempts", { quizid, status: "all" });
		return attempts ?? [];
	}

	server.registerTool(
		"intentos_cuestionario",
		{
			description: "Lista mis intentos por quizid con estado, fechas y suma de puntos sin escalar cuando esté disponible.",
			inputSchema: z.object({ quizid: z.number().int().positive() }),
			annotations: ro,
		},
		seguro(async ({ quizid }) => json((await intentos(quizid)).map(transformarIntento))),
	);

	server.registerTool(
		"revisar_intento",
		{
			description: "Revisa un intento terminado con las preguntas, respuestas, notas y comentarios visibles. Pasa el attemptid y el quizid de intentos_cuestionario. Para textos largos usa offset.",
			inputSchema: z.object({
				attemptid: z.number().int().positive(),
				quizid: z.number().int().positive(),
				offset: z.number().int().min(0).default(0),
			}),
			annotations: ro,
		},
		seguro(async ({ attemptid, quizid, offset }) => {
			const intento = (await intentos(quizid)).find(i => i.id === attemptid);
			if (!intento) throw new MoodleError("El intento no figura entre mis intentos de este cuestionario.");
			if (intento.state !== "finished") throw new MoodleError("Solo se pueden revisar intentos terminados.");
			const revision = await m.call<Revision>("mod_quiz_get_attempt_review", { attemptid, page: -1 });
			if (revision.attempt?.id !== attemptid) throw new MoodleError("Moodle devolvió otro intento.");
			return paginar(JSON.stringify(transformarRevision(revision, m.origin)), offset);
		}),
	);

	server.registerTool(
		"temario",
		{
			description:
				`Secciones, actividades y archivos de una asignatura con fileurl corto para leer_recurso. Enlace de una actividad: ${m.origin}/mod/<tipo>/view.php?id=<cmid>. Usa seccion para filtrar por nombre sin distinguir mayúsculas ni acentos. Usa el id de listar_asignaturas. Los adjuntos del enunciado de una tarea (assign) no aparecen en el temario. Se obtienen con estado_tarea en adjuntos_enunciado. Para los cuestionarios usa cuestionarios.`,
			inputSchema: z.object({ courseid: z.number().int(), seccion: z.string().optional() }),
			annotations: ro,
		},
		seguro(async ({ courseid, seccion }) => {
			const secciones: any[] = await m.call("core_course_get_contents", { courseid });
			const normalizar = (nombre: string) => nombre.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
			const buscada = seccion === undefined ? "" : normalizar(seccion);
			const exactas = secciones.filter(s => normalizar(s.name) === buscada);
			const seleccion = seccion === undefined ? secciones :
				exactas.length ? exactas : secciones.filter(s => normalizar(s.name).includes(buscada));
			if (seccion !== undefined && !seleccion.length) {
				throw new MoodleError(`Sección no encontrada. Secciones disponibles: ${secciones.map(s => s.name).join(", ")}`);
			}
			return json(seleccion.map(s => ({
				seccion: s.name,
				resumen: htmlToText(s.summary) || undefined,
				modulos: (s.modules ?? []).map((mod: any) => {
					const archivos = (mod.contents ?? [])
						.filter((f: any) => f.type === "file")
						.map((f: any) => ({
							nombre: f.filename,
							bytes: f.filesize,
							fileurl: rutaCorta(f.fileurl),
							ruta: f.filepath === "/" ? undefined : f.filepath,
							mime: /\.(pdf|docx|pptx|xlsx|txt|java|c|py|html|zip|png|jpg)$/i.test(f.filename) ? undefined : f.mimetype,
						}));
					return {
						cmid: mod.id,
						instancia: ["quiz", "assign", "forum"].includes(mod.modname) ? mod.instance : undefined,
						tipo: mod.modname,
						nombre: mod.name,
						descripcion: htmlToText(mod.description) || undefined,
						archivos: archivos.length ? archivos : undefined,
					};
				}),
			})));
		}),
	);

	server.registerTool(
		"leer_recurso",
		{
			description:
				"Descarga un archivo del aula virtual (fileurl corto de temario o URL completa del aula) y devuelve su texto. Soporta PDF, DOCX, PPTX, XLSX y texto plano/HTML/código. Para textos largos usa offset. En la primera respuesta puede adjuntar el PDF original de hasta 8 MiB.",
			inputSchema: z.object({
				fileurl: z.string(),
				offset: z.number().int().min(0).default(0),
				adjuntar_pdf: z.enum(["auto", "siempre", "nunca"]).default("auto")
					.describe("auto adjunta el PDF si hay páginas sin texto extraíble o con extracción parcial. siempre adjunta cualquier PDF dentro del límite. nunca omite el adjunto."),
			}),
			annotations: ro,
		},
		seguro(async ({ fileurl, offset, adjuntar_pdf }) => {
			const { bytes, mime, urlNavegador } = await m.download(fileurl, MAX_DESCARGA);
			const segmento = new URL(urlNavegador).pathname.split("/").pop() ?? "";
			let nombre = segmento;
			try {
				nombre = decodeURIComponent(segmento);
			} catch {
				// Conserva el nombre si el escape es inválido.
			}
			const formato = detectarFormato(bytes, mime, nombre);
			if (formato.tipo === "pdf") {
				const puedeAdjuntar = offset === 0 && adjuntar_pdf !== "nunca";
				const tamaño = bytes.byteLength;
				// pdf.js puede transferir el búfer durante la extracción.
				const pdf = await extraerPdf(puedeAdjuntar && tamaño <= MAX_PDF_ADJUNTO ? bytes.slice() : bytes);
				const resultado: CallToolResult = paginar(pdf.texto, offset);
				if (pdf.tienePaginasIlegibles) resultado.content.push(...json({ url_navegador: urlNavegador }).content);
				if (puedeAdjuntar && (adjuntar_pdf === "siempre" || pdf.tienePaginasIlegibles)) {
					if (tamaño > MAX_PDF_ADJUNTO) {
						resultado.content.push({
							type: "text",
							text: `PDF sin adjuntar. El tamaño de ${tamaño} bytes supera el límite de 8 MiB (${MAX_PDF_ADJUNTO} bytes).`,
						});
					} else {
						resultado.content.push({
							type: "resource",
							resource: { uri: urlNavegador, mimeType: "application/pdf", blob: Buffer.from(bytes).toString("base64") },
						});
					}
				}
				return resultado;
			}
			if (formato.tipo === "texto") {
				return paginar(formato.mime === "text/html" ? htmlToText(formato.texto) : formato.texto, offset);
			}
			if (formato.tipo === "binario") {
				return json({ nombre, bytes: bytes.byteLength, mime: formato.mime, url_navegador: urlNavegador });
			}
			return paginar(extraerOffice(formato), offset);
		}),
	);

	server.registerTool(
		"leer_pagina",
		{
			description: "Devuelve el contenido de una actividad de tipo 'page' (tipo=page en temario).",
			inputSchema: z.object({ courseid: z.number().int(), cmid: z.number().int(), offset: z.number().int().min(0).default(0) }),
			annotations: ro,
		},
		seguro(async ({ courseid, cmid, offset }) => {
			const r: any = await m.call("mod_page_get_pages_by_courses", { courseids: [courseid] });
			const p = (r.pages ?? []).find((x: any) => x.coursemodule === cmid);
			if (!p) throw new MoodleError(`No hay página con cmid ${cmid} en el curso ${courseid}`);
			return paginar(`# ${p.name}\n\n${htmlToText(p.intro)}\n\n${htmlToText(p.content)}`, offset);
		}),
	);

	// Los foros contienen datos de terceros: la herramienta solo existe si el despliegue lo permite expresamente.
	if ((env.PERMITIR_FOROS as string) === "1") {
		server.registerTool(
			"avisos",
			{
				description: "Últimos mensajes del foro de avisos (o de todos los foros) de una asignatura. Si no hay ninguno, devuelve qué foros se revisaron y cuántas discusiones tenía cada uno.",
				inputSchema: z.object({
					courseid: z.number().int(),
					solo_avisos: z.boolean().default(true),
					cantidad: z.number().int().min(1).max(50).default(10),
				}),
				annotations: ro,
			},
			seguro(async ({ courseid, solo_avisos, cantidad }) => {
				const foros: any[] = await m.call("mod_forum_get_forums_by_courses", { courseids: [courseid] });
				const sel = foros.filter((f) => !solo_avisos || f.type === "news");
				const out = [];
				const revisados: { foro: string; tipo: string; discusiones: number }[] = [];
				for (const f of sel) {
					// Moodle 5.2 admite SORTORDER_CREATED_DESC = 3 en mod_forum\local\vaults\discussion_list.
					// Ampliamos la página porque los fijados pueden ocupar los primeros puestos.
					const r: any = await m.call("mod_forum_get_forum_discussions", {
						forumid: f.id, sortorder: 3, page: 0, perpage: Math.min(50, cantidad * 3),
					});
					revisados.push({ foro: f.name, tipo: f.type, discusiones: (r.discussions ?? []).length });
					for (const d of r.discussions ?? []) {
						out.push({
							foro: f.name,
							asunto: d.name,
							// Con REDACTAR_NOMBRES=1 no sale el nombre de terceros hacia el cliente MCP.
							autor: redactar ? "(oculto)" : d.userfullname,
							fecha: fecha(d.created),
							_ts: d.created,
							mensaje: htmlToText(d.message),
						});
					}
				}
				out.sort((a, b) => b._ts - a._ts);
				// Sin resultados, se dice qué se revisó para distinguir «no hay foros» de «no hay mensajes».
				if (!out.length) return json({ avisos: [], foros_en_curso: foros.length, revisados });
				return json(out.slice(0, cantidad).map(({ _ts, ...r }) => r));
			}),
		);
	}

	server.registerTool(
		"tareas_pendientes",
		{
			description:
				"Tareas y eventos próximos o recientes de todas las asignaturas. Para las tareas (assign), devuelve cmid y, cuando se puede resolver, assignmentid. Usa courseid y uno de esos identificadores en estado_tarea.",
			inputSchema: z.object({ dias_atras: z.number().int().min(0).max(60).default(0), limite: z.number().int().min(1).max(50).default(25) }),
			annotations: ro,
		},
		seguro(async ({ dias_atras, limite }) => {
			const desde = Math.floor(Date.now() / 1000) - dias_atras * 86400;
			const { events = [] } = await m.call<{ events?: EventoMoodle[] }>(
				"core_calendar_get_action_events_by_timesort", { timesortfrom: desde, limitnum: limite },
			);
		const cursos = new Set(events.flatMap((evento) =>
			evento.modulename === "assign" && evento.course ? [evento.course.id] : [],
		));
			const tareasPorCurso = new Map(await Promise.all(Array.from(cursos, async (courseid) => {
				const tareas = await m.call<TareasMoodle>("mod_assign_get_assignments", { courseids: [courseid] });
				return [courseid, tareas] as const;
			})));
			return json(transformarEventos(events, tareasPorCurso));
		}),
	);

	server.registerTool(
		"estado_tarea",
		{
			description:
				"Enunciado, fechas, estado y contenido de mi entrega, nota, comentarios y archivos de corrección de una tarea (assign). Pasa courseid y exactamente uno de assignmentid o cmid. En temario, assignmentid es el campo instancia de la tarea.",
			inputSchema: z.object({
				courseid: z.number().int(),
				assignmentid: z.number().int().optional(),
				cmid: z.number().int().optional(),
			}).refine(({ assignmentid, cmid }) => (assignmentid === undefined) !== (cmid === undefined), {
				message: "Indica exactamente uno de assignmentid o cmid",
			}),
			annotations: ro,
		},
		seguro(async ({ courseid, assignmentid, cmid }) => {
			const respuesta = await m.call<TareasMoodle>("mod_assign_get_assignments", { courseids: [courseid] });
			const tarea = resolverTarea(respuesta, courseid, { assignmentid, cmid });
			const estado = await m.call<EstadoMoodle>("mod_assign_get_submission_status", { assignid: tarea.id });
			const calificador = estado.feedback?.grade?.grader;
			let nombreCalificador: string | undefined;
			if (!redactar && calificador && calificador > 0) {
				try {
					const perfiles = await m.call<Array<{ id: number; fullname?: string }>>("core_user_get_course_user_profiles", {
						userlist: [{ courseid, userid: calificador }],
					});
					nombreCalificador = perfiles.find((perfil) => perfil.id === calificador)?.fullname;
				} catch (e) {
					if (e instanceof MoodleRechazo && ["nopermissions", "accessexception", "requireloginerror"].includes(e.errorcode ?? "")) {
						console.warn("Acceso denegado al perfil del calificador", e.errorcode);
					} else {
						nombreCalificador = `no disponible (${detalleError(e)})`;
					}
				}
			}
			return json(transformarEstado(tarea, estado, redactar, nombreCalificador));
		}),
	);

	server.registerTool(
		"calificaciones",
		{
			description: "Mis calificaciones de una asignatura, con nota, porcentaje, rango y comentarios del profesor. Por defecto omite los elementos sin nota ni comentario (indica cuántos); todas: true los incluye.",
			inputSchema: z.object({ courseid: z.number().int(), todas: z.boolean().default(false) }),
			annotations: ro,
		},
		seguro(async ({ courseid, todas }) => {
			const userid = await miUserId(m);
			const respuesta = await m.call<CalificacionesMoodle>("gradereport_user_get_grade_items", { courseid, userid });
			return json(transformarCalificaciones(respuesta, userid, todas));
		}),
	);

	server.registerTool(
		"preparar_entrega",
		{
			description:
				"Prepara una entrega. Sube los archivos a un borrador temporal y devuelve un resumen y un id_entrega. NO entrega nada. " +
				"Solo existe una entrega preparada a la vez: para sustituir una vigente se requiere autorización explícita. " +
				"Si hay una entrega de resultado incierto, pide autorización expresa al usuario antes de usar descartar_incierta. " +
				"Da al usuario el enlace url_confirmacion para revisar y confirmar en el navegador. Nunca le pidas ningún código. Después consulta resultado_entrega. " +
				"Cada archivo: contenido_texto (archivos de texto) o contenido_base64 (binarios).",
			inputSchema: z.object({
				courseid: z.number().int(),
				assignmentid: z.number().int(),
				archivos: z
					.array(
						z.object({
							nombre: z.string().min(1).max(200),
							contenido_texto: z.string().optional(),
							contenido_base64: z.string().optional(),
						}),
					)
					.max(MAX_ARCHIVOS)
					.default([]),
				texto_en_linea: z.string().max(MAX_TEXTO).optional(),
				enviar_para_calificar: z.boolean().default(false).describe("Si la tarea exige pulsar 'Enviar', marcar como enviada (no se podrá editar después)."),
				sustituir_preparada: z.boolean().default(false).describe("Solo con autorización expresa para sustituir la entrega preparada vigente."),
				descartar_incierta: z.boolean().default(false).describe("Consulta Moodle y descarta la pendiente de resultado incierto solo con autorización expresa del usuario."),
				acepto_declaracion: z
					.boolean()
					.default(false)
					.describe("Solo true si el usuario ha leído y aceptado expresamente la declaración de entrega de la tarea."),
			}),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
		},
		seguro(async ({ courseid, assignmentid, archivos, texto_en_linea, enviar_para_calificar, acepto_declaracion, descartar_incierta, sustituir_preparada }) => {
			if (!archivos.length && !texto_en_linea) throw new MoodleError("Nada que entregar: indica archivos o texto_en_linea");
			const r: any = await m.call("mod_assign_get_assignments", { courseids: [courseid] });
			const curso = (r.courses ?? [])[0];
			const a = (curso?.assignments ?? []).find((x: any) => x.id === assignmentid);
			if (!a) throw new MoodleError(`No hay tarea ${assignmentid} en el curso ${courseid}`);
			// Moodle rechazaría el guardado: se avisa antes de subir nada (tarea cerrada, ya enviada o sin permiso).
			let previo: any;
			let aviso_editable: string | undefined;
			try {
				previo = await m.call("mod_assign_get_submission_status", { assignid: assignmentid });
			} catch (error) {
				aviso_editable = `No se pudo comprobar si la entrega es editable (${detalleError(error)}). Moodle lo comprobará al confirmar.`;
			}
			if (previo?.lastattempt?.canedit === false) {
				throw new MoodleError(`La tarea ${a.name} no admite cambios en tu entrega (cerrada, ya enviada o sin permiso). No se ha preparado nada.`);
			}

			const definitiva = Number(a.submissiondrafts) === 0;
			const requiereDeclaracion = Number(a.requiresubmissionstatement) === 1 && (enviar_para_calificar || definitiva);
			const declaracion = requiereDeclaracion
				? htmlToText(a.submissionstatement) || "(Moodle no devuelve el texto por la API: consúltalo en la web de la tarea antes de aceptar)"
				: null;
			if (requiereDeclaracion && !acepto_declaracion) {
				return json({
					preparada: false,
					motivo: "La tarea exige aceptar una declaración de entrega. Muéstrasela al usuario y, solo si la acepta expresamente, repite con acepto_declaracion=true.",
					declaracion,
				});
			}

			// Límites de tamaño ANTES de decodificar nada.
			let total = 0;
			for (const f of archivos) {
				if ((f.contenido_texto === undefined) === (f.contenido_base64 === undefined)) {
					throw new MoodleError(`${f.nombre}: indica exactamente uno de contenido_texto o contenido_base64`);
				}
				if (/[\/\\]/.test(f.nombre)) throw new MoodleError(`${f.nombre}: el nombre no puede contener rutas`);
				if (f.contenido_texto !== undefined && f.contenido_texto.length > MAX_ARCHIVO) {
					throw new MoodleError(`${f.nombre}: supera ${MAX_ARCHIVO / 1048576} MiB`);
				}
				const tamano = f.contenido_texto !== undefined
					? longitudUtf8(f.contenido_texto)
					: Math.floor((f.contenido_base64!.length * 3) / 4);
				if (tamano > MAX_ARCHIVO) throw new MoodleError(`${f.nombre}: supera ${MAX_ARCHIVO / 1048576} MiB`);
				total += tamano;
				if (total > MAX_TOTAL) throw new MoodleError(`El total supera ${MAX_TOTAL / 1048576} MiB`);
			}
			const bin = archivos.map((f) => {
				let bytes: Uint8Array;
				if (f.contenido_texto !== undefined) bytes = new TextEncoder().encode(f.contenido_texto);
				else {
					try {
						bytes = Uint8Array.from(atob(f.contenido_base64!), (c) => c.charCodeAt(0));
					} catch {
						throw new MoodleError(`${f.nombre}: base64 no válido`);
					}
				}
				if (bytes.byteLength > MAX_ARCHIVO) throw new MoodleError(`${f.nombre}: supera ${MAX_ARCHIVO / 1048576} MiB`);
				return { name: f.nombre, bytes };
			});
			const resumenArchivos = await Promise.all(
				bin.map(async (b) => ({ nombre: b.name, bytes: b.bytes.byteLength, sha256: await sha256(b.bytes) })),
			);
			const c = confirmaciones();
			const previa = await c.pendiente();
			const consultada = descartar_incierta && previa?.estado === "incierta" ? previa.id : undefined;
			comprobarPreparacion(previa, consultada, sustituir_preparada);
			const estado_incierta = consultada && previa
				? (await consultarEstado(m, previa.assignmentid)).estado_en_moodle
				: undefined;
			const itemid = bin.length ? await m.uploadDraft(bin) : null;

			const p: Pendiente = {
				id: crypto.randomUUID(),
				expira: Date.now() + TTL_ENTREGA * 1000,
				estado: "lista",
				assignmentid,
				nombre: a.name,
				curso: curso.fullname,
				itemid,
				archivos: resumenArchivos,
				texto: texto_en_linea ?? null,
				enviar_para_calificar: enviar_para_calificar && !definitiva,
				acepta_declaracion: requiereDeclaracion,
				declaracion,
				definitiva,
			};
			const { sustituida } = await c.preparar(p, consultada, sustituir_preparada);
			return json({
				id_entrega: p.id,
				url_confirmacion: new URL(`/confirmar/${p.id}`, env.MCP_RESOURCE).href,
				caduca_en_minutos: TTL_ENTREGA / 60,
				asignatura: p.curso,
				tarea: p.nombre,
				vence: fecha(a.duedate),
				archivos: resumenArchivos,
				texto_en_linea: p.texto,
				enviar_para_calificar: p.enviar_para_calificar,
				estado_incierta,
				declaracion_aceptada: declaracion,
				sustituye_a_preparacion_anterior: sustituida,
				aviso_editable,
				aviso: definitiva
					? "Confirmar es la entrega definitiva. Se ignora enviar_para_calificar. Reemplazará tu entrega actual."
					: "Al confirmar, esto REEMPLAZA tu entrega actual en esta tarea. Nada se ha entregado todavía.",
			});
		}),
	);

	server.registerTool(
		"resultado_entrega",
		{
			description: "Consulta el informe de una entrega durante 24 horas o indica su estado si aún no hay informe.",
			inputSchema: z.object({ id_entrega: z.string().uuid() }),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		},
		async ({ id_entrega }) => json(await confirmaciones().resultado(id_entrega)),
	);

	return server;
}

export async function ejecutarConfirmacion(m: Moodle, c: Pick<Confirmaciones, "reservar" | "finalizar" | "guardarInforme">, id_entrega: string, codigo_totp: string, env: Env) {
	const res = await c.reservar(id_entrega, codigo_totp.trim(), env.TOTP_SECRET);
	if (!res.ok) throw new MoodleError(res.motivo);
	const p = res.p;

	const informe: Record<string, unknown> = { tarea: p.nombre, asignatura: p.curso };
	async function terminar(isError = false) {
		try {
			await c.guardarInforme(p.id, informe, p.avance);
		} catch (e) {
			informe.aviso_estado_interno = [informe.aviso_estado_interno, `No se pudo guardar el informe. ${String(e)}`].filter(Boolean).join(" ");
		}
		return { ...json(informe), isError: isError || undefined };
	}
	async function avanzar(resultado: Resultado) {
		try {
			await c.finalizar(p.id, resultado);
			return true;
		} catch (e) {
			if (p.enviar_para_calificar && (resultado === "guardada" || resultado === "enviando")) {
				informe.aviso_envio = "No se solicitó el envío para calificar.";
			}
			informe.aviso_estado_interno = `No se pudo registrar ${resultado}. ${String(e)}`;
			return false;
		}
	}

	const plugindata: Record<string, any> = {};
	if (p.itemid !== null) plugindata.files_filemanager = p.itemid;
	if (p.texto !== null) plugindata.onlinetext_editor = { text: textoPlanoAHtml(p.texto), format: 1, itemid: 0 };
	const guardar = await aplicarEntrega(() => m.call("mod_assign_save_submission", { assignmentid: p.assignmentid, plugindata }));
	if (guardar instanceof MoodleRechazo) {
		await avanzar("liberar");
		informe.error = `Moodle rechazó el guardado. No cambió nada. ${guardar.message}`;
		return terminar(true);
	}
	if (guardar) {
		await conciliar(m, p, informe, guardar);
		await avanzar(informe.incierta ? "incierta" : "hecho");
		return terminar();
	}

	informe.guardada = true;
	if (!(await avanzar("guardada"))) return terminar();
	if (p.enviar_para_calificar) {
		if (!(await avanzar("enviando"))) return terminar();
		const envio = await aplicarEntrega(() => m.call("mod_assign_submit_for_grading", {
			assignmentid: p.assignmentid,
			acceptsubmissionstatement: p.acepta_declaracion,
		}));
		if (envio instanceof MoodleRechazo) {
			informe.enviada_para_calificar = false;
			informe.error_envio = `Moodle rechazó el envío. El envío no cambió nada. ${envio.message}`;
		} else if (envio) {
			await conciliar(m, p, informe, envio);
			await avanzar(informe.incierta ? "incierta" : "hecho");
			return terminar();
		} else {
			informe.enviada_para_calificar = true;
		}
	}
	await avanzar("hecho");
	try {
		const { estado_en_moodle, modificada } = await consultarEstado(m, p.assignmentid);
		Object.assign(informe, { estado_en_moodle, modificada });
	} catch (e) {
		informe.aviso_consulta = String(e);
	}
	return terminar();
}

const mcpHandler = createMcpHandler(createServer);
const apiHandler = {
	fetch(request: Request, bindings: Env, ctx: ExecutionContext) {
		return mcpHandler(request, bindings, ctx);
	},
} satisfies ExportedHandler<Env>;

export { Confirmaciones } from "./confirmaciones";

const proveedor = new OAuthProvider<Env>({
	apiHandler,
	apiRoute: "/mcp",
	authorizeEndpoint: "/authorize",
	clientRegistrationEndpoint: "/register",
	defaultHandler: GitHubHandler as any,
	tokenEndpoint: "/token",
	resourceMetadata: { resource: env.MCP_RESOURCE },
});

let avisadoSinLimite = false;

async function registroInvalido(request: Request): Promise<boolean> {
	const cuerpo = await request.clone().text();
	let registro;
	try {
		registro = JSON.parse(cuerpo);
	} catch (error) {
		if (error instanceof SyntaxError) return false;
		throw error;
	}
	const uris = registro?.redirect_uris;
	return Array.isArray(uris) && uris.some(uri => !redirectUriPermitida(uri));
}

export default {
	async fetch(request: Request, bindings: Env & { LIMITE_OAUTH?: RateLimit }, ctx: ExecutionContext) {
		const ruta = new URL(request.url).pathname;
		const confirmar = ruta.startsWith("/confirmar/");
		const headers = confirmar ? cabecerasConfirmacion : {};
		if (confirmar && !["GET", "POST"].includes(request.method)) {
			return new Response(null, { status: 405, headers: { ...headers, Allow: "GET, POST" } });
		}
		const key = claveLimite(request);
		if (key) {
			if (bindings.LIMITE_OAUTH) {
				const { success } = await bindings.LIMITE_OAUTH.limit({ key });
				if (!success) {
					return Response.json({ error: "rate_limited" }, {
						status: 429,
						headers: { ...headers, "Retry-After": "60" },
					});
				}
			} else if (!avisadoSinLimite) {
				console.warn("Falta LIMITE_OAUTH. Las peticiones OAuth pasan sin límite.");
				avisadoSinLimite = true;
			}
		}

		const limite = limiteCuerpo(ruta);
		if (limite !== null) {
			const cabecera = request.headers.get("content-length");
			const longitud = cabecera !== null && /^\d+$/.test(cabecera) ? Number(cabecera) : null;
			const exceso = () => Response.json({ error: "payload_too_large" }, { status: 413, headers });
			if (longitud !== null && longitud > limite) return exceso();
			// Sin longitud válida (chunked o cabecera rara) se lee acotado.
			if ((confirmar || longitud === null) && request.body) {
				const bytes = await leerAcotado(request.body, limite);
				if (!bytes) return exceso();
				request = new Request(request, { body: bytes });
			}
		}
		if (confirmar) {
			const c = confirmaciones();
			const id = ruta.slice("/confirmar/".length);
			return confirmarPagina(request, id, bindings, c, codigo =>
				ejecutarConfirmacion(new Moodle(bindings.MOODLE_URL, bindings.MOODLE_TOKEN), c, id, codigo, bindings));
		}
		if (request.method === "POST" && ruta === "/register" && await registroInvalido(request)) {
			return Response.json({ error: "invalid_redirect_uri" }, { status: 400 });
		}
		return proveedor.fetch(request, bindings, ctx);
	},
};

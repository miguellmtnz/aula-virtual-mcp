import { env } from "cloudflare:workers";
import OAuthProvider from "@cloudflare/workers-oauth-provider";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler, getMcpAuthContext } from "agents/mcp/server";
import { extractText, getDocumentProxy } from "unpdf";
import { z } from "zod";
import { detectarFormato, extraerOffice, FormatoError } from "./formatos";
import { GitHubHandler } from "./github-handler";
import type { Pendiente } from "./confirmaciones";
import { fecha, htmlToText, Moodle, MoodleError, MoodleRechazo } from "./moodle";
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
const json = (o: unknown) => texto(JSON.stringify(o, null, 1));

function paginar(t: string, offset: number) {
	const trozo = t.slice(offset, offset + MAX_CHARS);
	const fin = offset + trozo.length;
	const nota = fin < t.length ? `\n\n[… ${t.length - fin} caracteres más. Llama de nuevo con offset=${fin}]` : "";
	return texto(trozo + nota);
}

// Errores de Moodle se devuelven a Claude como resultado de error, no se silencian.
function seguro<A>(fn: (a: A) => Promise<ReturnType<typeof texto>>) {
	return async (a: A) => {
		try {
			return await fn(a);
		} catch (e) {
			if (e instanceof MoodleError || e instanceof FormatoError) return { ...texto(`Error: ${e.message}`), isError: true };
			throw e;
		}
	};
}

let userIdCache: number | null = null;
async function miUserId(m: Moodle): Promise<number> {
	if (userIdCache === null) userIdCache = (await m.call("core_webservice_get_site_info")).userid;
	return userIdCache!;
}

function createServer() {
	const server = new McpServer({ name: "Aula Virtual UPCT", version: "1.0.0" });
	const props = getMcpAuthContext()?.props as Props | undefined;
	// Defensa en profundidad: el callback OAuth ya rechaza a otros usuarios.
	if (!props || props.login.toLowerCase() !== env.ALLOWED_GITHUB_LOGIN.toLowerCase()) return server;

	const m = new Moodle(env.MOODLE_URL, env.MOODLE_TOKEN);
	const redactar = (env.REDACTAR_NOMBRES as string) === "1";
	const ro = { readOnlyHint: true, openWorldHint: false };

	server.registerTool(
		"listar_asignaturas",
		{ description: "Lista las asignaturas en las que estoy matriculado en el Aula Virtual UPCT, con su id.", annotations: ro },
		seguro(async () => {
			const cursos: any[] = await m.call("core_enrol_get_users_courses", { userid: await miUserId(m) });
			return json(
				cursos.map((c) => ({ id: c.id, nombre: c.fullname, corto: c.shortname, oculto: !c.visible, progreso: c.progress ?? null })),
			);
		}),
	);

	server.registerTool(
		"temario",
		{
			description:
				"Estructura completa de una asignatura: secciones, actividades y archivos (con su fileurl para leer_recurso). Usa el id de listar_asignaturas.",
			inputSchema: z.object({ courseid: z.number().int() }),
			annotations: ro,
		},
		seguro(async ({ courseid }) => {
			const secciones: any[] = await m.call("core_course_get_contents", { courseid });
			return json(
				secciones.map((s) => ({
					seccion: s.name,
					resumen: htmlToText(s.summary) || undefined,
					modulos: (s.modules ?? []).map((mod: any) => ({
						cmid: mod.id,
						instancia: mod.instance,
						tipo: mod.modname,
						nombre: mod.name,
						descripcion: htmlToText(mod.description) || undefined,
						url: mod.url,
						archivos: (mod.contents ?? [])
							.filter((f: any) => f.type === "file")
							.map((f: any) => ({ nombre: f.filename, ruta: f.filepath, mime: f.mimetype, bytes: f.filesize, fileurl: f.fileurl })),
					})),
				})),
			);
		}),
	);

	server.registerTool(
		"leer_recurso",
		{
			description:
				"Descarga un archivo del aula virtual (fileurl de temario) y devuelve su texto. Soporta PDF, DOCX, PPTX, XLSX y texto plano/HTML/código. Para textos largos usa offset.",
			inputSchema: z.object({ fileurl: z.string().url(), offset: z.number().int().min(0).default(0) }),
			annotations: ro,
		},
		seguro(async ({ fileurl, offset }) => {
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
				const pdf = await getDocumentProxy(bytes);
				const { totalPages, text } = await extractText(pdf, { mergePages: false });
				if (!text.join("").trim()) return texto(`[PDF de ${totalPages} páginas sin texto extraíble: probablemente escaneado]`);
				const t = text.map((p, i) => `--- Página ${i + 1}/${totalPages} ---\n${p.trim() || "[página sin texto]"}`).join("\n\n");
				return paginar(t, offset);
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

	server.registerTool(
		"avisos",
		{
			description: "Últimos mensajes del foro de avisos (o de todos los foros) de una asignatura.",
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
			for (const f of sel) {
				const r: any = await m.call("mod_forum_get_forum_discussions", { forumid: f.id, page: 0, perpage: cantidad });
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
			return json(out.slice(0, cantidad).map(({ _ts, ...r }) => r));
		}),
	);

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
					// Moodle puede restringir el acceso al perfil aunque permita leer la corrección.
					if (!(e instanceof MoodleError)) throw e;
				}
			}
			return json(transformarEstado(tarea, estado, redactar, nombreCalificador));
		}),
	);

	server.registerTool(
		"calificaciones",
		{
			description: "Mis calificaciones de una asignatura, con nota, porcentaje, rango y comentarios del profesor cuando estén disponibles.",
			inputSchema: z.object({ courseid: z.number().int() }),
			annotations: ro,
		},
		seguro(async ({ courseid }) => {
			const userid = await miUserId(m);
			const respuesta = await m.call<CalificacionesMoodle>("gradereport_user_get_grade_items", { courseid, userid });
			return json(transformarCalificaciones(respuesta, userid));
		}),
	);

	server.registerTool(
		"preparar_entrega",
		{
			description:
				"PASO 1 de 2 de una entrega. Sube los archivos a un borrador temporal y devuelve un resumen y un id_entrega. NO entrega nada. " +
				"Solo existe una entrega preparada a la vez: preparar otra sustituye a la anterior. " +
				"Muestra al usuario el resumen COMPLETO (incluida la declaración, si la hay); si está conforme, pídele el código de su app de autenticación para confirmar_entrega. " +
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
				acepto_declaracion: z
					.boolean()
					.default(false)
					.describe("Solo true si el usuario ha leído y aceptado expresamente la declaración de entrega de la tarea."),
			}),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
		},
		seguro(async ({ courseid, assignmentid, archivos, texto_en_linea, enviar_para_calificar, acepto_declaracion }) => {
			if (!archivos.length && !texto_en_linea) throw new MoodleError("Nada que entregar: indica archivos o texto_en_linea");
			const r: any = await m.call("mod_assign_get_assignments", { courseids: [courseid] });
			const curso = (r.courses ?? [])[0];
			const a = (curso?.assignments ?? []).find((x: any) => x.id === assignmentid);
			if (!a) throw new MoodleError(`No hay tarea ${assignmentid} en el curso ${courseid}`);

			const requiereDeclaracion = enviar_para_calificar && !!a.requiresubmissionstatement;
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
				const aprox = f.contenido_texto !== undefined ? f.contenido_texto.length * 3 : Math.floor((f.contenido_base64!.length * 3) / 4);
				if (aprox > MAX_ARCHIVO) throw new MoodleError(`${f.nombre}: supera ${MAX_ARCHIVO / 1048576} MiB`);
				total += aprox;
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
			const itemid = bin.length ? await m.uploadDraft(bin) : null;

			const p: Pendiente = {
				id: crypto.randomUUID(),
				expira: Date.now() + TTL_ENTREGA * 1000,
				estado: "lista",
				assignmentid,
				nombre: a.name,
				curso: curso.fullname,
				itemid,
				texto: texto_en_linea ?? null,
				enviar_para_calificar,
				acepta_declaracion: requiereDeclaracion,
			};
			const { sustituida } = await confirmaciones().preparar(p);
			return json({
				id_entrega: p.id,
				caduca_en_minutos: TTL_ENTREGA / 60,
				asignatura: p.curso,
				tarea: p.nombre,
				vence: fecha(a.duedate),
				archivos: resumenArchivos,
				texto_en_linea: p.texto,
				enviar_para_calificar,
				declaracion_aceptada: declaracion,
				sustituye_a_preparacion_anterior: sustituida,
				aviso: "Al confirmar, esto REEMPLAZA tu entrega actual en esta tarea. Nada se ha entregado todavía.",
			});
		}),
	);

	server.registerTool(
		"confirmar_entrega",
		{
			description:
				"PASO 2 de 2. Realiza la entrega preparada. Requiere el código de 6 dígitos que el usuario lee en su app de autenticación: " +
				"pídeselo después de mostrarle el resumen de preparar_entrega. Nunca lo inventes ni reutilices uno anterior.",
			inputSchema: z.object({
				id_entrega: z.string().uuid(),
				codigo_totp: z.string().describe("Código de 6 dígitos de la app de autenticación, tecleado por el usuario"),
			}),
			annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
		},
		seguro(async ({ id_entrega, codigo_totp }) => {
			const c = confirmaciones();
			const res = await c.reservar(id_entrega, codigo_totp.trim(), env.TOTP_SECRET);
			if (!res.ok) throw new MoodleError(`${res.motivo}. No se ha entregado nada.`);
			const p = res.p;

			// 1) Guardar. Si Moodle lo rechaza explícitamente no ha cambiado nada: se libera para reintentar.
			const plugindata: Record<string, any> = {};
			if (p.itemid !== null) plugindata.files_filemanager = p.itemid;
			if (p.texto !== null) plugindata.onlinetext_editor = { text: p.texto, format: 1, itemid: 0 };
			let w: any[];
			try {
				w = await m.call("mod_assign_save_submission", { assignmentid: p.assignmentid, plugindata });
			} catch (e) {
				const rechazo = e instanceof MoodleRechazo;
				await c.finalizar(p.id, rechazo ? "liberar" : "incierta");
				throw new MoodleError(
					rechazo
						? `Moodle rechazó el guardado; tu entrega NO ha cambiado. Puedes reintentar con un código nuevo. (${(e as Error).message})`
						: `Resultado desconocido al guardar: comprueba con estado_tarea si la entrega cambió antes de repetir. (${(e as Error).message})`,
				);
			}
			if (Array.isArray(w) && w.length) {
				await c.finalizar(p.id, "liberar");
				throw new MoodleError(`Moodle rechazó la entrega; NO ha cambiado nada: ${w.map((x) => x.message).join("; ")}`);
			}

			// 2) A partir de aquí la entrega YA está guardada: cualquier error se informa como tal.
			await c.finalizar(p.id, "hecho");
			const informe: Record<string, unknown> = { tarea: p.nombre, asignatura: p.curso, guardada: true };
			if (p.enviar_para_calificar) {
				try {
					const w2: any[] = await m.call("mod_assign_submit_for_grading", {
						assignmentid: p.assignmentid,
						acceptsubmissionstatement: p.acepta_declaracion,
					});
					informe.enviada_para_calificar = !(Array.isArray(w2) && w2.length);
					if (!informe.enviada_para_calificar) informe.error_envio = w2.map((x) => x.message).join("; ");
				} catch (e) {
					informe.enviada_para_calificar = false;
					informe.error_envio = `${(e as Error).message}. La entrega quedó GUARDADA como borrador.`;
				}
			}
			try {
				const st: any = await m.call("mod_assign_get_submission_status", { assignid: p.assignmentid });
				informe.estado_en_moodle = st.lastattempt?.submission?.status;
				informe.modificada = fecha(st.lastattempt?.submission?.timemodified);
			} catch (e) {
				informe.estado_en_moodle = `no se pudo consultar (${(e as Error).message}); la entrega SÍ se guardó`;
			}
			return json(informe);
		}),
	);

	return server;
}

const mcpHandler = createMcpHandler(createServer);
const apiHandler = {
	fetch(request: Request, bindings: Env, ctx: ExecutionContext) {
		return mcpHandler(request, bindings, ctx);
	},
} satisfies ExportedHandler<Env>;

export { Confirmaciones } from "./confirmaciones";

export default new OAuthProvider<Env>({
	apiHandler,
	apiRoute: "/mcp",
	authorizeEndpoint: "/authorize",
	clientRegistrationEndpoint: "/register",
	defaultHandler: GitHubHandler as any,
	tokenEndpoint: "/token",
	resourceMetadata: { resource: env.MCP_RESOURCE },
});

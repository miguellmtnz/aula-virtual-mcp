import { fecha, htmlToText, MoodleError } from "./moodle";

interface ArchivoMoodle {
	filename?: string;
	filesize?: number;
	mimetype?: string;
	fileurl?: string;
}

interface PluginTarea {
	type: string;
	editorfields?: Array<{ text?: string }>;
	fileareas?: Array<{ files?: ArchivoMoodle[] }>;
}

interface TareaMoodle {
	id: number;
	cmid: number;
	name: string;
	intro?: string;
	introattachments?: ArchivoMoodle[];
	allowsubmissionsfromdate?: number;
	duedate?: number;
	cutoffdate?: number;
	submissiondrafts?: number;
	requiresubmissionstatement?: number;
	configs?: Array<{ subtype: string; plugin: string; name: string; value: string }>;
}

export interface TareasMoodle {
	courses?: Array<{ id: number; assignments?: TareaMoodle[] }>;
}

export interface EventoMoodle {
	name: string;
	course?: { id: number; fullname: string };
	modulename?: string;
	instance?: number;
	timesort?: number;
	action?: { name: string };
	url?: string;
}

export interface EstadoMoodle {
	lastattempt?: {
		canedit?: boolean;
		cansubmit?: boolean;
		submission?: { status?: string; timemodified?: number; plugins?: PluginTarea[] };
	};
	feedback?: {
		grade?: { grader?: number };
		gradefordisplay?: string;
		gradeddate?: number;
		plugins?: PluginTarea[];
	};
}

interface ElementoCalificacion {
	itemname?: string;
	itemtype: string;
	itemmodule?: string;
	iteminstance?: number;
	cmid?: number;
	gradeformatted?: string;
	percentageformatted?: string;
	rangeformatted?: string;
	feedback?: string;
}

export interface CalificacionesMoodle {
	usergrades?: Array<{ userid: number; gradeitems?: ElementoCalificacion[] }>;
}

function urlSinToken(raw?: string): URL | undefined {
	if (!raw) return;
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return;
	}
	if (url.protocol !== "https:" && url.protocol !== "http:") return;
	for (const clave of Array.from(url.searchParams.keys())) {
		if (/^(ws)?token$/i.test(clave)) url.searchParams.delete(clave);
	}
	return url;
}

function transformarArchivos(archivos: ArchivoMoodle[] = []) {
	return archivos.flatMap((archivo) => {
		const url = urlSinToken(archivo.fileurl);
		if (!url) return [];
		const fileurl = url.href;
		url.pathname = url.pathname.replace(/^\/webservice\//, "/");
		return [{
			nombre: archivo.filename ?? null,
			bytes: archivo.filesize ?? null,
			mime: archivo.mimetype ?? null,
			fileurl,
			url_navegador: url.href,
		}];
	});
}

function archivosDePlugins(plugins: PluginTarea[] = []) {
	return transformarArchivos(plugins.filter((p) => p.type === "file")
		.flatMap((p) => (p.fileareas ?? []).flatMap((area) => area.files ?? [])));
}

function textosDePlugins(plugins: PluginTarea[] | undefined, tipo: "comments" | "onlinetext") {
	return (plugins ?? []).filter((p) => p.type === tipo)
		.flatMap((p) => (p.editorfields ?? []).map((campo) => htmlToText(campo.text)))
		.filter(Boolean);
}

function tareasDelCurso(respuesta: TareasMoodle, courseid: number) {
	return respuesta.courses?.find((curso) => curso.id === courseid)?.assignments ?? [];
}

export function resolverTarea(respuesta: TareasMoodle, courseid: number, ids: { assignmentid?: number; cmid?: number }) {
	const { assignmentid, cmid } = ids;
	const tareas = tareasDelCurso(respuesta, courseid);
	const tarea = tareas.find((a) => cmid === undefined ? a.id === assignmentid : a.cmid === cmid);
	if (!tarea) {
		const id = cmid === undefined ? `assignmentid ${assignmentid}` : `cmid ${cmid}`;
		throw new MoodleError(`No hay tarea con ${id} en el curso ${courseid}`);
	}
	return tarea;
}

export function transformarEventos(eventos: EventoMoodle[], tareasPorCurso: ReadonlyMap<number, TareasMoodle>) {
	return eventos.map((evento) => {
		const courseid = evento.course?.id;
		const cmid = evento.modulename === "assign" ? evento.instance : undefined;
		const respuesta = courseid === undefined ? undefined : tareasPorCurso.get(courseid);
		const tarea = respuesta && courseid !== undefined && cmid !== undefined
			? tareasDelCurso(respuesta, courseid).find((a) => a.cmid === cmid)
			: undefined;
		return {
			nombre: htmlToText(evento.name),
			asignatura: htmlToText(evento.course?.fullname) || undefined,
			courseid,
			tipo: evento.modulename,
			cmid,
			assignmentid: tarea?.id,
			vence: fecha(evento.timesort),
			accion: htmlToText(evento.action?.name) || undefined,
			url: urlSinToken(evento.url)?.href,
		};
	});
}

export function transformarEstado(tarea: TareaMoodle, estado: EstadoMoodle, redactar: boolean, nombreCalificador?: string) {
	const { lastattempt, feedback } = estado;
	const entrega = lastattempt?.submission;
	const calificador = feedback?.grade?.grader;
	const config = (tarea.configs ?? []).filter((c) => c.subtype === "assignsubmission");
	return {
		nombre: htmlToText(tarea.name),
		enunciado: htmlToText(tarea.intro),
		adjuntos_enunciado: transformarArchivos(tarea.introattachments),
		apertura: fecha(tarea.allowsubmissionsfromdate),
		vence: fecha(tarea.duedate),
		cierre: fecha(tarea.cutoffdate),
		requiere_pulsar_enviar: !!tarea.submissiondrafts,
		requiere_declaracion: !!tarea.requiresubmissionstatement,
		config_entrega: Object.fromEntries(config.map((c) => [`${c.plugin}.${c.name}`, c.value])),
		puede_editar: lastattempt?.canedit,
		puede_enviar: lastattempt?.cansubmit,
		estado: entrega?.status ?? "sin entrega",
		ultima_modificacion: fecha(entrega?.timemodified),
		calificacion: htmlToText(feedback?.gradefordisplay) || null,
		fecha_calificacion: feedback?.gradeddate ? fecha(feedback.gradeddate) : null,
		calificador: calificador && calificador > 0
			? (redactar ? "(oculto)" : htmlToText(nombreCalificador) || null)
			: null,
		comentarios_profesor: textosDePlugins(feedback?.plugins, "comments"),
		archivos_correccion: archivosDePlugins(feedback?.plugins),
		archivos_entregados: archivosDePlugins(entrega?.plugins),
		texto_entregado: textosDePlugins(entrega?.plugins, "onlinetext"),
	};
}

/** Sin `todas`, omite los elementos sin nota ni comentario (p. ej. actividades LTI con «-»), salvo el total del curso. */
export function transformarCalificaciones(respuesta: CalificacionesMoodle, userid: number, todas = false) {
	const items = respuesta.usergrades?.find((informe) => informe.userid === userid)?.gradeitems ?? [];
	const todos = items.map((item) => {
		const nota = htmlToText(item.gradeformatted);
		const comentario = htmlToText(item.feedback);
		return {
			nombre: htmlToText(item.itemname) || (item.itemtype === "course" ? "Total del curso" : ""),
			tipo: item.itemtype,
			modulo: item.itemmodule || undefined,
			nota: nota && nota !== "-" ? nota : undefined,
			porcentaje: (htmlToText(item.percentageformatted).replace(/^-$/, "")) || undefined,
			rango: htmlToText(item.rangeformatted) || undefined,
			comentario_profesor: comentario || undefined,
			cmid: item.cmid || undefined,
			instancia: item.iteminstance || undefined,
		};
	});
	const calificaciones = todas ? todos : todos.filter((i) => i.tipo === "course" || i.nota || i.comentario_profesor);
	const ocultos = todos.length - calificaciones.length;
	return ocultos ? { calificaciones, sin_calificar_ocultos: ocultos } : { calificaciones };
}

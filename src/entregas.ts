import { pasoValido } from "./totp";

const MINUTO = 60_000;
const BLOQUEO = 15 * MINUTO;

export type Pendiente = {
	id: string;
	expira: number; // ms epoch
	estado: "lista" | "guardando" | "guardada" | "enviando" | "incierta";
	avance?: number;
	assignmentid: number;
	nombre: string;
	curso: string;
	itemid: number | null;
	archivos: { nombre: string; bytes: number; sha256: string }[];
	texto: string | null;
	enviar_para_calificar: boolean;
	acepta_declaracion: boolean;
	declaracion?: string | null;
	definitiva?: boolean;
};

export interface Almacen {
	get<T>(clave: string): Promise<T | undefined>;
	put(valores: Record<string, unknown>): Promise<void>;
	delete(clave: string): Promise<boolean>;
}

type Fallos = { n: number; duracion?: number; bloqueado_hasta?: number; desde?: number };
export type Reserva = { ok: true; p: Pendiente } | { ok: false; motivo: string };
export type Resultado = "guardada" | "enviando" | "liberar" | "incierta" | "hecho";

function abandonada(p: Pendiente, ahora: number) {
	return p.avance === undefined || ahora - p.avance > 10 * MINUTO;
}

export async function pendiente(almacen: Almacen, ahora: number) {
	const p = await almacen.get<Pendiente>("pendiente");
	if (!p || p.estado === "lista" || p.estado === "incierta") return p;
	// Las reservas antiguas en_curso carecen de marca de avance.
	if (abandonada(p, ahora)) {
		p.estado = "incierta";
		await almacen.put({ pendiente: p });
	}
	return p;
}

export class ConflictoEntrega extends Error {}

export function comprobarPreparacion(previa: Pendiente | undefined, consultada?: string, sustituir = false, ahora = Date.now()) {
	if (previa?.estado === "lista" && previa.expira > ahora && !sustituir) {
		const archivos = previa.archivos.map(f => f.nombre).join(", ") || "sin archivos";
		throw new ConflictoEntrega(`Ya hay una entrega preparada para ${previa.nombre} (${archivos}). El usuario debe autorizar la sustitución con sustituir_preparada=true.`);
	}
	if (previa?.estado === "incierta") {
		if (previa.id !== consultada) throw new ConflictoEntrega("Entrega incierta. Consulta estado_tarea o usa descartar_incierta");
	} else if (consultada !== undefined || (previa && previa.estado !== "lista")) {
		throw new ConflictoEntrega("Hay una confirmación en curso o la pendiente ha cambiado");
	}
}

export async function preparar(almacen: Almacen, ahora: number, p: Pendiente, consultada?: string, sustituir = false) {
	const previa = await pendiente(almacen, ahora);
	comprobarPreparacion(previa, consultada, sustituir, ahora);
	await almacen.put({ pendiente: p });
	return { sustituida: previa && (previa.estado === "incierta" || previa.expira > ahora) ? previa.nombre : null };
}

export async function reservar(almacen: Almacen, ahora: number, id: string, codigo: string, secreto: string): Promise<Reserva> {
	const p = await pendiente(almacen, ahora);
	const f = await almacen.get<Fallos>("fallos") ?? { n: 0 };
	const antiguo = f.n >= 5 && f.desde !== undefined;
	const hasta = f.bloqueado_hasta ?? (antiguo ? f.desde! + BLOQUEO : 0);
	if (ahora < hasta) return { ok: false, motivo: "Demasiados códigos erróneos. Confirmación bloqueada" };
	if (p && p.estado !== "lista") return { ok: false, motivo: `Entrega en estado '${p.estado}'. Consulta estado_tarea` };
	if (!p || p.id !== id || p.expira <= ahora) {
		return { ok: false, motivo: "id_entrega inexistente, sustituido o caducado" };
	}
	const ultimo = await almacen.get<number>("ultimo_paso") ?? -1;
	const paso = await pasoValido(secreto, codigo, ahora, ultimo);
	if (paso === null) {
		const n = antiguo ? 1 : f.n + 1;
		const duracion = f.duracion ?? (antiguo ? BLOQUEO : 0);
		if (n === 5) {
			const bloqueo = Math.min(24 * 60 * MINUTO, Math.max(BLOQUEO, duracion * 2));
			await almacen.put({ fallos: { n: 0, duracion: bloqueo, bloqueado_hasta: ahora + bloqueo } });
			return { ok: false, motivo: `Confirmación bloqueada ${bloqueo / MINUTO} minutos` };
		}
		await almacen.put({ fallos: { n, duracion } });
		return { ok: false, motivo: `Código incorrecto o ya usado (${n}/5)` };
	}
	p.estado = "guardando";
	p.avance = ahora;
	await almacen.delete(`informe:${id}`);
	// Solo el intento vigente de ESTA entrega puede escribir su informe (ver guardarInforme). El marcador es por id y
	// vive más que cualquier informe, para que reservar otra entrega no deje desprotegida a esta.
	await almacen.put({
		ultimo_paso: paso, pendiente: p, fallos: { n: 0 },
		[`intento:${id}`]: { reserva: ahora, expira: ahora + VIDA_INTENTO } satisfies Intento,
	});
	return { ok: true, p };
}

export async function finalizar(almacen: Almacen, ahora: number, id: string, resultado: Resultado) {
	const p = await pendiente(almacen, ahora);
	if (!p || p.id !== id || p.estado === "lista" || p.estado === "incierta") {
		throw new ConflictoEntrega("La reserva ya no está activa");
	}
	if (resultado === "liberar" || resultado === "guardada") {
		if (p.estado !== "guardando") throw new ConflictoEntrega("Fase de guardado finalizada");
	} else if (resultado === "enviando" && (p.estado !== "guardada" || !p.enviar_para_calificar)) {
		throw new ConflictoEntrega("La entrega no está preparada para el envío");
	}
	if (resultado === "hecho") {
		if (p.estado === "guardada" && p.enviar_para_calificar) throw new ConflictoEntrega("Falta completar el envío");
		await almacen.delete("pendiente");
	} else {
		await almacen.put({ pendiente: { ...p, estado: resultado === "liberar" ? "lista" : resultado, avance: ahora } });
	}
}

export type Informe = { expira: number; datos: Record<string, unknown> };
export type Intento = { reserva: number; expira: number };
// Un informe vive 24 h desde que se escribe; el marcador del intento, 25 h desde la reserva (margen para el flujo).
export const VIDA_INTENTO = 25 * 60 * MINUTO;

export async function guardarInforme(almacen: Almacen, ahora: number, id: string, datos: Informe["datos"], reserva?: number) {
	// Tras liberar un rechazo, otra reserva puede adelantarse y avanzar (o terminar) antes de que
	// llegue este informe: solo escribe el intento vigente, sea cual sea el estado de la pendiente.
	if (reserva !== undefined) {
		const vigente = await almacen.get<Intento>(`intento:${id}`);
		if (vigente && vigente.reserva !== reserva) return;
	}
	const expira = ahora + 24 * 60 * MINUTO;
	await almacen.put({ [`informe:${id}`]: { expira, datos } });
	return expira;
}

export async function resultado(almacen: Almacen, ahora: number, id: string) {
	const informe = await almacen.get<Informe>(`informe:${id}`);
	if (informe && informe.expira > ahora) return informe.datos;
	const p = await almacen.get<Pendiente>("pendiente");
	if (p?.id !== id) return "desconocido";
	if (p.estado !== "lista") return abandonada(p, ahora) ? "incierta" : p.estado;
	return p.expira > ahora ? "pendiente de confirmar" : "desconocido";
}

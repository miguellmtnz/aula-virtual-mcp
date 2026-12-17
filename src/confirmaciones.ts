import { DurableObject } from "cloudflare:workers";
import { pasoValido } from "./totp";

// Instancia única (idFromName("unico")). Cada método corre dentro de blockConcurrencyWhile,
// así que verificación TOTP, anti-repetición, bloqueo y cambio de estado son atómicos.

const MAX_FALLOS = 5;
const BLOQUEO_MS = 15 * 60 * 1000;

export type Pendiente = {
	id: string;
	expira: number; // ms epoch
	estado: "lista" | "en_curso" | "incierta";
	assignmentid: number;
	nombre: string;
	curso: string;
	itemid: number | null;
	texto: string | null;
	enviar_para_calificar: boolean;
	acepta_declaracion: boolean;
};

type Fallos = { n: number; desde: number };

export type Reserva = { ok: true; p: Pendiente } | { ok: false; motivo: string };

export class Confirmaciones extends DurableObject<Env> {
	private serial<T>(fn: () => Promise<T>): Promise<T> {
		return this.ctx.blockConcurrencyWhile(fn);
	}

	/** Sustituye cualquier entrega pendiente anterior. Devuelve si había otra. */
	async preparar(p: Pendiente): Promise<{ sustituida: string | null }> {
		return this.serial(async () => {
			const prev = await this.ctx.storage.get<Pendiente>("pendiente");
			if (prev?.estado === "en_curso" && prev.expira > Date.now()) {
				throw new Error("Hay una confirmación en curso; espera a que termine");
			}
			await this.ctx.storage.put("pendiente", p);
			return { sustituida: prev && prev.expira > Date.now() ? prev.nombre : null };
		});
	}

	/** Verifica el TOTP y pasa la entrega a "en_curso". Solo una llamada puede tener éxito. */
	async reservar(id: string, codigo: string, secreto: string): Promise<Reserva> {
		return this.serial(async () => {
			const ahora = Date.now();
			const f = (await this.ctx.storage.get<Fallos>("fallos")) ?? { n: 0, desde: ahora };
			if (f.n >= MAX_FALLOS && ahora - f.desde < BLOQUEO_MS) {
				return { ok: false, motivo: "Demasiados códigos erróneos: confirmación bloqueada 15 minutos" };
			}
			const p = await this.ctx.storage.get<Pendiente>("pendiente");
			if (!p || p.id !== id || p.expira <= ahora) {
				return { ok: false, motivo: "id_entrega inexistente, sustituido por otra preparación o caducado" };
			}
			if (p.estado !== "lista") return { ok: false, motivo: `La entrega está en estado '${p.estado}'; consulta estado_tarea` };

			const ultimo = (await this.ctx.storage.get<number>("ultimo_paso")) ?? -1;
			const paso = await pasoValido(secreto, codigo, ahora, ultimo);
			if (paso === null) {
				const nf = f.n >= MAX_FALLOS || ahora - f.desde >= BLOQUEO_MS ? { n: 1, desde: ahora } : { n: f.n + 1, desde: f.desde };
				await this.ctx.storage.put("fallos", nf);
				return { ok: false, motivo: `Código incorrecto o ya usado (${nf.n}/${MAX_FALLOS})` };
			}
			p.estado = "en_curso";
			await this.ctx.storage.put({ ultimo_paso: paso, pendiente: p });
			await this.ctx.storage.delete("fallos");
			return { ok: true, p };
		});
	}

	/**
	 * liberar: Moodle rechazó sin cambiar nada → se puede reintentar con otro código.
	 * incierta: no se sabe si Moodle guardó → no se reintenta a ciegas.
	 * hecho: terminado → se borra.
	 */
	async finalizar(id: string, resultado: "liberar" | "incierta" | "hecho"): Promise<void> {
		return this.serial(async () => {
			const p = await this.ctx.storage.get<Pendiente>("pendiente");
			if (!p || p.id !== id) return;
			if (resultado === "hecho") await this.ctx.storage.delete("pendiente");
			else await this.ctx.storage.put("pendiente", { ...p, estado: resultado === "liberar" ? "lista" : "incierta" });
		});
	}
}

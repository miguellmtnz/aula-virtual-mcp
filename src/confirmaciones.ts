import { DurableObject } from "cloudflare:workers";
import * as entregas from "./entregas";

export class Confirmaciones extends DurableObject<Env> {
	private async cambiar<T>(operacion: () => Promise<T>) {
		const resultado = await this.ctx.blockConcurrencyWhile(async () => {
			try {
				return { valor: await operacion() };
			} catch (e) {
				if (e instanceof entregas.ConflictoEntrega) return { conflicto: e.message };
				throw e;
			}
		});
		if (resultado.conflicto !== undefined) throw new Error(resultado.conflicto);
		return resultado.valor as T;
	}

	async pendiente() {
		return this.ctx.blockConcurrencyWhile(() => entregas.pendiente(this.ctx.storage, Date.now()));
	}

	async preparar(p: entregas.Pendiente, consultada?: string, sustituir = false) {
		return this.cambiar(() => entregas.preparar(this.ctx.storage, Date.now(), p, consultada, sustituir));
	}

	async reservar(id: string, codigo: string, secreto: string) {
		return this.ctx.blockConcurrencyWhile(async () => {
			const r = await entregas.reservar(this.ctx.storage, Date.now(), id, codigo, secreto);
			// La alarma limpia también el marcador del intento aunque nunca llegue a escribirse un informe.
			if (r.ok && await this.ctx.storage.getAlarm() === null) await this.ctx.storage.setAlarm(Date.now() + entregas.VIDA_INTENTO);
			return r;
		});
	}

	async finalizar(id: string, resultado: entregas.Resultado) {
		return this.cambiar(() => entregas.finalizar(this.ctx.storage, Date.now(), id, resultado));
	}

	async resultado(id: string) {
		return this.ctx.blockConcurrencyWhile(() => entregas.resultado(this.ctx.storage, Date.now(), id));
	}

	async guardarInforme(id: string, datos: entregas.Informe["datos"], reserva?: number) {
		return this.cambiar(async () => {
			const expira = await entregas.guardarInforme(this.ctx.storage, Date.now(), id, datos, reserva);
			if (expira !== undefined && await this.ctx.storage.getAlarm() === null) await this.ctx.storage.setAlarm(expira);
		});
	}

	async alarm() {
		await this.ctx.blockConcurrencyWhile(async () => {
			const informes = await this.ctx.storage.list<{ expira: number }>({ prefix: "informe:" });
			const intentos = await this.ctx.storage.list<{ expira: number }>({ prefix: "intento:" });
			const ahora = Date.now();
			let siguiente = Infinity;
			for (const [clave, informe] of [...informes, ...intentos]) {
				if (informe.expira <= ahora) await this.ctx.storage.delete(clave);
				else siguiente = Math.min(siguiente, informe.expira);
			}
			if (siguiente < Infinity) await this.ctx.storage.setAlarm(siguiente);
		});
	}
}

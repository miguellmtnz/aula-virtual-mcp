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

	async preparar(p: entregas.Pendiente, consultada?: string) {
		return this.cambiar(() => entregas.preparar(this.ctx.storage, Date.now(), p, consultada));
	}

	async reservar(id: string, codigo: string, secreto: string) {
		return this.ctx.blockConcurrencyWhile(() => entregas.reservar(this.ctx.storage, Date.now(), id, codigo, secreto));
	}

	async finalizar(id: string, resultado: entregas.Resultado) {
		return this.cambiar(() => entregas.finalizar(this.ctx.storage, Date.now(), id, resultado));
	}
}

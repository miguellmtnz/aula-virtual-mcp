import { expect, it, vi } from "vitest";
import { Confirmaciones } from "../src/confirmaciones";
import { memoria } from "./fixtures/memoria";

vi.mock("cloudflare:workers", () => ({
	DurableObject: class {
		constructor(readonly ctx: unknown) {}
	},
}));

it("programa la limpieza de informes y conserva los que aún no caducan", async () => {
	const dia = 86_400_000;
	const reloj = vi.spyOn(Date, "now").mockReturnValue(0);
	const almacen = memoria();
	const storage = {
		...almacen,
		getAlarm: vi.fn<() => Promise<number | null>>().mockResolvedValueOnce(null).mockResolvedValue(dia),
		setAlarm: vi.fn(),
		list: vi.fn(async ({ prefix }: { prefix: string }) => {
			const informes = new Map();
			for (const clave of ["informe:a", "informe:b", "intento:a", "intento:b"]) {
				const valor = await almacen.get(clave);
				if (clave.startsWith(prefix) && valor) informes.set(clave, valor);
			}
			return informes;
		}),
	};
	const ctx = { storage, blockConcurrencyWhile: (fn: () => Promise<unknown>) => fn() };
	const c = new Confirmaciones(ctx as unknown as DurableObjectState, {} as Env);
	try {
		// Marcadores de intento: el de "a" caduca con el primer barrido; el de "b" sobrevive y reprograma la alarma.
		await almacen.put({ "intento:a": { reserva: 0, expira: dia }, "intento:b": { reserva: 0, expira: dia + 500 } });
		await c.guardarInforme("a", { guardada: true });
		reloj.mockReturnValue(1000);
		await c.guardarInforme("b", { guardada: true });
		expect(storage.setAlarm.mock.calls).toEqual([[dia]]);
		reloj.mockReturnValue(dia);
		await c.alarm();
		expect(await almacen.get("informe:a")).toBeUndefined();
		expect(await almacen.get("intento:a")).toBeUndefined();
		expect(await almacen.get("intento:b")).toBeDefined();
		expect(await c.resultado("b")).toEqual({ guardada: true });
		expect(storage.setAlarm.mock.calls).toEqual([[dia], [dia + 500]]);
		reloj.mockReturnValue(dia + 1000);
		await c.alarm();
		expect(await almacen.get("informe:b")).toBeUndefined();
		expect(await almacen.get("intento:b")).toBeUndefined();
		expect(storage.setAlarm).toHaveBeenCalledTimes(2);
	} finally {
		reloj.mockRestore();
	}
});

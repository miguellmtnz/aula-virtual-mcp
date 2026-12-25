import { memoria } from "./fixtures/memoria";
import { expect, it } from "vitest";
import { finalizar, guardarInforme, pendiente, preparar, reservar, resultado, type Pendiente } from "../src/entregas";

const minuto = 60_000;
const entrega: Pendiente = {
	id: "a", estado: "lista", expira: 15 * minuto, assignmentid: 1, nombre: "Tarea",
	curso: "Curso", itemid: null, archivos: [], texto: "texto", enviar_para_calificar: true, acepta_declaracion: false,
};

const secreto = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

it.each(["guardando", "guardada", "enviando"])("protege %s tras el TTL y recupera el abandono", async fase => {
	const almacen = memoria();
	await preparar(almacen, 0, { ...entrega, expira: 60_000 });
	expect(await reservar(almacen, 59_000, "a", "287082", secreto)).toMatchObject({ ok: true });
	if (fase !== "guardando") await finalizar(almacen, 59_000, "a", "guardada");
	if (fase === "enviando") await finalizar(almacen, 59_000, "a", "enviando");
	if (fase === "guardada") await expect(finalizar(almacen, 59_000, "a", "hecho")).rejects.toThrow();
	const limite = 59_000 + 10 * minuto;
	const otra = { ...entrega, id: "b" };
	await expect(preparar(almacen, limite, otra)).rejects.toThrow();
	expect(await reservar(almacen, limite, "a", "287082", secreto)).toMatchObject({ ok: false });
	expect(await resultado(almacen, limite, "a")).toBe(fase);
	expect(await resultado(almacen, limite + 1, "a")).toBe("incierta");
	await expect(preparar(almacen, limite + 1, otra)).rejects.toThrow("incierta");
	expect(await pendiente(almacen, limite + 1)).toMatchObject({ estado: "incierta" });
	await expect(finalizar(almacen, limite + 1, "a", "hecho")).rejects.toThrow();
	await preparar(almacen, limite + 1, otra, "a");
	expect(await pendiente(almacen, limite + 1)).toMatchObject({ id: "b", estado: "lista" });
});

it("invalida el informe de rechazo solo al reservar un reintento válido", async () => {
	const almacen = memoria();
	await preparar(almacen, 0, entrega);
	const rechazo = { error: "No cambió nada" };
	await guardarInforme(almacen, 0, "a", rechazo);
	await reservar(almacen, 59_000, "a", "000000", secreto);
	expect(await resultado(almacen, 59_000, "a")).toEqual(rechazo);
	await reservar(almacen, 59_000, "a", "287082", secreto);
	await guardarInforme(almacen, 59_000, "a", rechazo, 30_000);
	expect(await resultado(almacen, 59_000, "a")).toBe("guardando");
	await finalizar(almacen, 59_000, "a", "hecho");
	expect(await resultado(almacen, 59_000, "a")).toBe("desconocido");
});

it("un informe tardío de un intento anterior no pisa el de un reintento que avanzó o terminó", async () => {
	const almacen = memoria();
	await preparar(almacen, 0, entrega);
	expect(await reservar(almacen, 59_000, "a", "287082", secreto)).toMatchObject({ ok: true });
	await finalizar(almacen, 59_000, "a", "liberar");
	// Reintento B (otro paso TOTP) que reserva y guarda antes de que llegue el informe de A.
	const p = (await pendiente(almacen, 90_000))!;
	await almacen.put({ pendiente: { ...p, estado: "guardada", avance: 90_000 }, "intento:a": { reserva: 90_000, expira: 10 ** 12 } });
	await guardarInforme(almacen, 91_000, "a", { error: "rechazo de A" }, 59_000);
	expect(await resultado(almacen, 91_000, "a")).toBe("guardada");
	await almacen.put({ pendiente: { ...p, estado: "guardada", enviar_para_calificar: false, avance: 90_000 } });
	await finalizar(almacen, 92_000, "a", "hecho");
	await guardarInforme(almacen, 93_000, "a", { error: "rechazo de A" }, 59_000);
	expect(await resultado(almacen, 93_000, "a")).toBe("desconocido");
	await guardarInforme(almacen, 93_000, "a", { guardada: true }, 90_000);
	expect(await resultado(almacen, 93_000, "a")).toEqual({ guardada: true });
});

it("el informe tardío de un intento sigue bloqueado aunque después se reserve otra entrega", async () => {
	const almacen = memoria();
	await preparar(almacen, 0, entrega);
	expect(await reservar(almacen, 59_000, "a", "287082", secreto)).toMatchObject({ ok: true });
	await finalizar(almacen, 59_000, "a", "liberar");
	// Reintento B de la misma entrega, que termina con éxito y deja su informe.
	await almacen.put({ "intento:a": { reserva: 90_000, expira: 10 ** 12 } });
	await guardarInforme(almacen, 91_000, "a", { guardada: true }, 90_000);
	await almacen.delete("pendiente");
	// Otra entrega C se prepara y se reserva: no debe desproteger a "a".
	await preparar(almacen, 120_000, { ...entrega, id: "c", expira: 10 ** 12 });
	expect(await reservar(almacen, 120_000, "c", "338314", secreto)).toMatchObject({ ok: true });
	await guardarInforme(almacen, 130_000, "a", { error: "rechazo de A" }, 59_000);
	expect(await resultado(almacen, 130_000, "a")).toEqual({ guardada: true });
});

it("bloquea desde el quinto fallo, escala y reinicia al acertar", async () => {
	const almacen = memoria();
	await preparar(almacen, 0, { ...entrega, expira: 2_000_000_000_000 });
	const probar = (t: number, codigo = "") => reservar(almacen, t, "a", codigo, secreto);
	for (let i = 0; i < 4; i++) await probar(0);
	const quinto = 15 * minuto - 1000;
	await probar(quinto);
	expect(await probar(15 * minuto + 1000)).toMatchObject({ motivo: expect.stringContaining("bloqueada") });
	const segundo = quinto + 15 * minuto;
	expect(await probar(segundo - 1)).toMatchObject({ motivo: expect.stringContaining("bloqueada") });
	for (let i = 0; i < 5; i++) await probar(segundo);
	expect(await probar(segundo + 30 * minuto - 1)).toMatchObject({ motivo: expect.stringContaining("bloqueada") });
	expect(await probar(segundo + 30 * minuto)).toMatchObject({ motivo: expect.stringContaining("1/5") });
	const ahora = 1_111_111_109_000;
	expect(await probar(ahora, "081804")).toMatchObject({ ok: true });
	await finalizar(almacen, ahora, "a", "liberar");
	expect(await probar(ahora, "081804")).toMatchObject({ motivo: expect.stringContaining("1/5") });
	for (let i = 0; i < 4; i++) await probar(ahora);
	expect(await almacen.get("fallos")).toMatchObject({ bloqueado_hasta: ahora + 15 * minuto });
});

it("recupera una reserva antigua y conserva el bloqueo anterior", async () => {
	const almacen = memoria();
	await almacen.put({ pendiente: { ...entrega, estado: "en_curso" }, fallos: { n: 5, desde: 0 } });
	expect(await pendiente(almacen, 1)).toMatchObject({ estado: "incierta" });
	const limite = 15 * minuto;
	await preparar(almacen, 1, { ...entrega, id: "b", expira: 60 * minuto }, "a");
	expect(await reservar(almacen, limite - 1, "b", "", secreto)).toMatchObject({ motivo: expect.stringContaining("bloqueada") });
	for (let i = 0; i < 5; i++) await reservar(almacen, limite, "b", "", secreto);
	expect(await almacen.get("fallos")).toMatchObject({ bloqueado_hasta: limite + 30 * minuto });
});

it("limita la escalada a 24 horas", async () => {
	const almacen = memoria();
	await preparar(almacen, 0, { ...entrega, expira: 10 * 24 * 60 * minuto });
	let ahora = 0;
	for (const duracion of [15, 30, 60, 120, 240, 480, 960, 1440, 1440]) {
		for (let i = 0; i < 5; i++) await reservar(almacen, ahora, "a", "", secreto);
		ahora += duracion * minuto;
		expect(await almacen.get("fallos")).toMatchObject({ bloqueado_hasta: ahora });
	}
});

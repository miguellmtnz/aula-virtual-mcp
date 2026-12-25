import { env } from "cloudflare:workers";
import { SELF } from "cloudflare:test";
import { createHmac } from "node:crypto";
import { expect, it } from "vitest";
import { PASO, pasoValido } from "../../src/totp";

async function preparar() {
	const objeto = env.CONFIRMACIONES.get(env.CONFIRMACIONES.newUniqueId());
	const id = crypto.randomUUID();
	await objeto.preparar({
		id, expira: Date.now() + 60_000, estado: "lista", assignmentid: 1,
		nombre: "Tarea", curso: "Curso", itemid: null, archivos: [], texto: "Entrega",
		enviar_para_calificar: false, acepta_declaracion: false,
	});

	// Clave ASCII del vector RFC 6238, codificada en base32 en la configuración.
	const ahora = Date.now();
	const paso = Math.floor(ahora / 1000 / PASO);
	const contador = Buffer.alloc(8);
	contador.writeBigUInt64BE(BigInt(paso));
	const hash = createHmac("sha1", "12345678901234567890").update(contador).digest();
	const valor = hash.readUInt32BE(hash[19] & 15) & 0x7fffffff;
	const codigo = String(valor % 1_000_000).padStart(6, "0");
	expect(await pasoValido(env.TOTP_SECRET, codigo, ahora, -1)).toBe(paso);
	return { objeto, id, reservar: () => objeto.reservar(id, codigo, env.TOTP_SECRET) };
}

it("reserva con TOTP, finaliza y consulta el resultado persistido", async () => {
	const { objeto, id, reservar } = await preparar();
	expect((await reservar()).ok).toBe(true);
	await objeto.finalizar(id, "guardada");
	expect(await objeto.resultado(id)).toBe("guardada");
});

it("solo una reserva concurrente tiene éxito", async () => {
	const { reservar } = await preparar();
	const reservas = await Promise.all([reservar(), reservar()]);
	expect(reservas.filter(r => r.ok)).toHaveLength(1);
});

const origen = "https://worker.example";

it("rechaza registros de más de 16 KiB", async () => {
	const respuesta = await SELF.fetch(origen + "/register", {
		method: "POST", body: "x".repeat(16 * 1024 + 1),
	});
	expect(respuesta.status).toBe(413);
});

it("rechaza PUT en la página de confirmación", async () => {
	const respuesta = await SELF.fetch(origen + "/confirmar/" + crypto.randomUUID(), { method: "PUT" });
	expect(respuesta.status).toBe(405);
});

it("protege la página sin formulario de una pendiente inexistente", async () => {
	const respuesta = await SELF.fetch(origen + "/confirmar/" + crypto.randomUUID());
	expect(respuesta.status).toBe(200);
	expect(respuesta.headers.get("Content-Security-Policy")).toBeTruthy();
	expect(respuesta.headers.get("X-Frame-Options")).toBe("DENY");
	expect(await respuesta.text()).not.toContain("<form");
});

it("exige token en /mcp", async () => {
	expect((await SELF.fetch(origen + "/mcp")).status).toBe(401);
});

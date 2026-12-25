import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { Confirmaciones } from "./confirmaciones";
import type { Pendiente } from "./entregas";
import { MoodleError } from "./moodle";

export const cabecerasConfirmacion = {
	"Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
	"X-Frame-Options": "DENY",
	"Cache-Control": "no-store",
	"Referrer-Policy": "no-referrer",
};

function escapar(texto: string) {
	return texto.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

function pagina(contenido: string, status = 200) {
	return new Response(`<!doctype html><html lang="es"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Confirmación de entrega</title>
<style>body{font:1rem/1.5 system-ui;max-width:48rem;margin:auto;padding:1rem}
pre,li{white-space:pre-wrap;overflow-wrap:anywhere}input,button{font:inherit;padding:.5rem}</style>
<main><h1>Confirmación de entrega</h1>${contenido}</main></html>`, {
		status, headers: { ...cabecerasConfirmacion, "Content-Type": "text/html; charset=utf-8" },
	});
}

function formulario(p: Pendiente, csrf: string) {
	const archivos = p.archivos?.map(f =>
		`<li>${escapar(f.nombre)} · ${f.bytes} bytes · SHA-256 ${escapar(f.sha256 ?? "no disponible")}</li>`).join("");
	const definitiva = p.definitiva === undefined ? "Desconocida" : p.definitiva || p.enviar_para_calificar ? "Sí" : "No";
	return pagina(`<h2>${escapar(p.nombre)}</h2>
<p>Asignatura: ${escapar(p.curso)}</p>
<p>Caduca: ${new Date(p.expira).toLocaleString("es-ES", { timeZone: "Europe/Madrid" })} (hora de Madrid)</p>
<p>Enviar para calificar: ${p.enviar_para_calificar ? "Sí" : "No"}<br>Entrega definitiva: ${definitiva}</p>
<p>Al confirmar se reemplazará la entrega actual.</p>
<h3>Archivos</h3>${archivos ? `<ul>${archivos}</ul>` : "Sin archivos"}
<h3>Texto en línea</h3><pre><span>${escapar(p.texto ?? "")}</span></pre>
${p.acepta_declaracion ? `<h3>Declaración aceptada</h3><pre><span>${escapar(p.declaracion ?? "Texto no disponible")}</span></pre>` : ""}
<form method="post">
<input type="hidden" name="csrf" value="${csrf}">
<label>Código de la app de autenticación
<input name="codigo" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" required></label>
<button>Confirmar entrega</button></form>`);
}

export async function confirmarPagina(
	request: Request, id: string, env: Env, c: Pick<Confirmaciones, "pendiente">,
	ejecutar: (codigo: string) => Promise<{ content: { text: string }[] }>,
) {
	if (!z.string().uuid().safeParse(id).success) return pagina("Entrega desconocida", 404);
	const firma = createHmac("sha256", env.COOKIE_ENCRYPTION_KEY).update(id).digest("hex");
	if (request.method === "GET") {
		const p = await c.pendiente();
		if (!p || p.id !== id) return pagina("Entrega desconocida");
		if (p.estado !== "lista") return pagina(`Estado: ${escapar(p.estado)}`);
		if (p.expira <= Date.now()) return pagina("Entrega caducada");
		return formulario(p, firma);
	}

	const origen = request.headers.get("Origin");
	const datos = new URLSearchParams(await request.text());
	const csrf = Buffer.from(datos.get("csrf") ?? "");
	// Con no-referrer el navegador puede serializar el origen del formulario como "null".
	if ((origen !== null && origen !== "null" && origen !== new URL(env.MCP_RESOURCE).origin) ||
		csrf.length !== firma.length || !timingSafeEqual(csrf, Buffer.from(firma))) {
		return pagina("Confirmación no autorizada", 403);
	}
	const codigo = datos.get("codigo") ?? "";
	if (!/^[0-9]{6}$/.test(codigo)) return pagina("Se requiere un código de seis dígitos", 400);
	try {
		const resultado = await ejecutar(codigo);
		const informe = JSON.stringify(JSON.parse(resultado.content[0].text), null, 2);
		return pagina(`<h2>Resultado</h2><pre>${escapar(informe)}</pre>`);
	} catch (e) {
		if (e instanceof MoodleError) return pagina(escapar(e.message), 400);
		throw e;
	}
}

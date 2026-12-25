import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { randomBytes } from "node:crypto";
import { strToU8, zipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import { Moodle } from "../src/moodle";

import * as entregas from "../src/entregas";
import { memoria } from "./fixtures/memoria";
import { MAX_ZIP_BYTES } from "../src/formatos";
import estadoCalificado from "./fixtures/estado-calificado.json";
import { cabecera, generarPdf, textoCorrecto } from "./fixtures/pdf";
import tareas from "./fixtures/tareas.json";

const { capturarServidor } = vi.hoisted(() => ({ capturarServidor: vi.fn<(_: () => McpServer) => void>() }));

let almacen: ReturnType<typeof memoria>;
const ahora = 1_111_111_109_000;
const confirmaciones = {
	guardarInforme: async (id: string, datos: entregas.Informe["datos"], reserva?: number) => {
		await entregas.guardarInforme(almacen, ahora, id, datos, reserva);
	},
	resultado: (id: string) => entregas.resultado(almacen, ahora, id),
	pendiente: () => entregas.pendiente(almacen, ahora),
	preparar: (p: entregas.Pendiente, id?: string, sustituir = false) => entregas.preparar(almacen, ahora, p, id, sustituir),
	reservar: (id: string, codigo: string, secreto: string) => entregas.reservar(almacen, ahora, id, codigo, secreto),
	finalizar: (id: string, resultado: entregas.Resultado) => entregas.finalizar(almacen, ahora, id, resultado),
};

const { configuracion } = vi.hoisted(() => ({ configuracion: { redactar: "1", foros: "1" } }));
vi.mock("cloudflare:workers", () => ({
	env: {
		CONFIRMACIONES: { idFromName: () => "unico", get: () => confirmaciones },
		MCP_RESOURCE: "https://worker.example/mcp",
		COOKIE_ENCRYPTION_KEY: "clave-sintetica",
		TOTP_SECRET: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ",
		ALLOWED_GITHUB_ID: "123",
		ALLOWED_GITHUB_LOGIN: "usuario-sintetico",
		MOODLE_URL: "https://aula.example",
		MOODLE_TOKEN: "token-sintetico",
		get REDACTAR_NOMBRES() { return configuracion.redactar; },
		get PERMITIR_FOROS() { return configuracion.foros; },
	},
}));
vi.mock("agents/mcp/server", () => ({
	createMcpHandler: capturarServidor,
	getMcpAuthContext: vi.fn(() => ({ props: { id: "123", login: "usuario-sintetico" } })),
}));
vi.mock("@cloudflare/workers-oauth-provider", () => ({ default: class {} }));
vi.mock("../src/github-handler", () => ({ GitHubHandler: {} }));
vi.mock("../src/confirmaciones", () => ({ Confirmaciones: class {} }));

type Respuesta = {
	result?: { content?: Array<{ text: string; resource?: { blob: string } }>; isError?: boolean; tools?: unknown[] };
	error?: { message: string };
};

let servidor: McpServer;
let cliente: InMemoryTransport;
let id = 0;
const peticiones: URLSearchParams[] = [];

async function solicitar(method: string, params: Record<string, unknown> = {}) {
	const requestId = ++id;
	const respuesta = new Promise<Respuesta>((resolve) => {
		cliente.onmessage = (mensaje) => {
			if ("id" in mensaje && mensaje.id === requestId) resolve(mensaje as Respuesta);
		};
	});
	await cliente.send({ jsonrpc: "2.0", id: requestId, method, params });
	return respuesta;
}

function llamar(name: string, args: Record<string, unknown>) {
	return solicitar("tools/call", { name, arguments: args });
}

function simularMoodle(responder: (funcion: string, params: URLSearchParams) => unknown) {
	vi.stubGlobal("fetch", async (_url: string, { body }: { body: URLSearchParams }) => {
		peticiones.push(body);
		return Response.json(responder(body.get("wsfunction")!, body));
	});
}

beforeEach(async () => {
	configuracion.redactar = "1";
	configuracion.foros = "1";
	await iniciarServidor();
});

async function iniciarServidor() {
	almacen = memoria();
	peticiones.length = 0;
	await import("../src/index");
	servidor = capturarServidor.mock.calls[0][0]();
	const [extremoCliente, extremoServidor] = InMemoryTransport.createLinkedPair();
	cliente = extremoCliente;
	await cliente.start();
	await servidor.connect(extremoServidor);
}

afterEach(async () => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	await servidor?.close();
});

it.each([
	{ login: "usuario-sintetico" },
	{ id: "456", login: "usuario-sintetico" },
	{ id: "123", login: "otro-usuario" },
])("solo ofrece reautorizar_conector con props %j", async props => {
	const { getMcpAuthContext } = await import("agents/mcp/server");
	vi.mocked(getMcpAuthContext).mockReturnValueOnce({ props } as ReturnType<typeof getMcpAuthContext>);
	await servidor.close();
	await iniciarServidor();
	expect((await solicitar("tools/list")).result?.tools).toEqual([
		expect.objectContaining({ name: "reautorizar_conector", annotations: expect.objectContaining({ readOnlyHint: true }) }),
	]);
	expect((await llamar("reautorizar_conector", {})).result).toEqual({
		isError: true,
		content: [{ type: "text", text: "El token de este conector es antiguo o no corresponde al usuario autorizado. Desconecta y vuelve a conectar el conector en claude.ai (Settings → Connectors) para autorizar de nuevo con GitHub." }],
	});
});

it("mantiene el servidor vacío sin props", async () => {
	const { getMcpAuthContext } = await import("agents/mcp/server");
	vi.mocked(getMcpAuthContext).mockReturnValueOnce(undefined);
	await servidor.close();
	await iniciarServidor();
	expect((await solicitar("tools/list")).result?.tools ?? []).toEqual([]);
});

describe("herramientas MCP de tareas", () => {
	it("incluye el aviso nuevo detrás de dos fijados antiguos", async () => {
		simularMoodle((funcion, params) => {
			if (funcion === "mod_forum_get_forums_by_courses") return [{ id: 1, type: "news", name: "Avisos" }];
			expect(params.get("sortorder")).toBe("3");
			const discussions = [2, 1, 3].map(created => ({
				created, pinned: created !== 3, name: created === 3 ? "Nuevo" : "Antiguo", message: "Texto",
			}));
			return { discussions: discussions.slice(0, Number(params.get("perpage"))) };
		});
		const { result } = await llamar("avisos", { courseid: 3, cantidad: 1 });
		expect(JSON.parse(result!.content![0].text)).toMatchObject([{ asunto: "Nuevo" }]);
	});

	it("sin PERMITIR_FOROS=1 no existe la herramienta avisos ni se consulta ningún foro", async () => {
		await servidor.close();
		configuracion.foros = "0";
		await iniciarServidor();
		const funciones: string[] = [];
		simularMoodle(funcion => { funciones.push(funcion); throw new Error("No debe llamarse a Moodle"); });
		const nombres = ((await solicitar("tools/list")).result?.tools as { name: string }[] ?? []).map(t => t.name);
		expect(nombres).not.toContain("avisos");
		expect(nombres).toContain("calificaciones");
		const respuesta = await llamar("avisos", { courseid: 3 });
		expect(respuesta.result?.isError === true || "error" in respuesta).toBe(true);
		expect(funciones).toEqual([]);
	});

	it("sin mensajes, informa de los foros revisados y sus discusiones", async () => {
		simularMoodle((funcion) => {
			if (funcion === "mod_forum_get_forums_by_courses") return [{ id: 1, type: "news", name: "Avisos" }, { id: 2, type: "general", name: "Dudas" }];
			return { discussions: [] };
		});
		const { result } = await llamar("avisos", { courseid: 3 });
		expect(JSON.parse(result!.content![0].text)).toEqual({
			avisos: [], foros_en_curso: 2, revisados: [{ foro: "Avisos", tipo: "news", discusiones: 0 }],
		});
	});

	it.each([
		[500, "no disponible (HTTP 500)"],
		[200, null],
	] as const)("conserva la corrección con perfil HTTP %i", async (status, esperado) => {
		await servidor.close();
		configuracion.redactar = "0";
		await iniciarServidor();
		vi.stubGlobal("fetch", async (_url: string, { body }: { body: URLSearchParams }) => {
			switch (body.get("wsfunction")) {
				case "mod_assign_get_assignments": return Response.json(tareas);
				case "mod_assign_get_submission_status": return Response.json(estadoCalificado);
				case "core_user_get_course_user_profiles":
					return Response.json({ exception: "error", errorcode: "nopermissions" }, { status });
				default: throw new Error("Petición inesperada");
			}
		});
		const { result } = await llamar("estado_tarea", { courseid: 3, assignmentid: 17 });
		expect(result?.isError).not.toBe(true);
		expect(JSON.parse(result!.content![0].text)).toMatchObject({ calificador: esperado, calificacion: "85,00 / 100,00" });
	});

	it("resuelve los eventos con una petición por curso y consulta el estado con el id devuelto", async () => {
		simularMoodle((funcion, params) => {
			switch (funcion) {
				case "core_calendar_get_action_events_by_timesort":
					return { events: [3, 3, 2].map((id) => ({
						name: "Actividad sintética", course: { id, fullname: "Curso" }, modulename: "assign", instance: 81,
					})) };
				case "mod_assign_get_assignments":
					return { courses: tareas.courses.filter((curso) => String(curso.id) === params.get("courseids[0]")) };
				case "mod_assign_get_submission_status":
					expect(params.get("assignid")).toBe("17");
					return estadoCalificado;
				default:
					throw new Error(`Función Moodle inesperada: ${funcion}`);
			}
		});

		const pendientes = await llamar("tareas_pendientes", {});
		const eventos = JSON.parse(pendientes.result!.content![0].text);
		expect(eventos.map(({ cmid, assignmentid }: { cmid: number; assignmentid: number }) => [cmid, assignmentid]))
			.toEqual([[81, 17], [81, 17], [81, 16]]);
		expect(peticiones.slice(1).map((params) => params.get("courseids[0]"))).toEqual(["3", "2"]);

		const { courseid, cmid } = eventos[0];
		const estado = await llamar("estado_tarea", { courseid, cmid });
		expect(JSON.parse(estado.result!.content![0].text)).toMatchObject({
			calificacion: "85,00 / 100,00",
			comentarios_profesor: ["Buen análisis.\nRevisa el café."],
			calificador: "(oculto)",
		});
		expect(peticiones.slice(3).map((params) => params.get("wsfunction")))
			.toEqual(["mod_assign_get_assignments", "mod_assign_get_submission_status"]);
	});

	it("rechaza las llamadas sin identificador o con ambos identificadores", async () => {
		simularMoodle(() => { throw new Error("No se esperaba ninguna llamada a Moodle"); });
		for (const ids of [{}, { cmid: 81, assignmentid: 17 }]) {
			const { error, result } = await llamar("estado_tarea", { courseid: 3, ...ids });
			expect(error?.message ?? result?.content?.[0].text).toContain("Indica exactamente uno de assignmentid o cmid");
		}
		expect(peticiones).toHaveLength(0);
	});

	it("publica calificaciones como lectura y atiende tanto el informe como una excepción de Moodle", async () => {
		const lista = await solicitar("tools/list");
		expect(lista.result?.tools).toContainEqual(expect.objectContaining({
			name: "calificaciones", annotations: expect.objectContaining({ readOnlyHint: true }),
		}));
		let permitido = true;
		simularMoodle((funcion, params) => {
			if (funcion === "core_webservice_get_site_info") return { userid: 42 };
			expect(funcion).toBe("gradereport_user_get_grade_items");
			expect(params.get("courseid")).toBe("3");
			expect(params.get("userid")).toBe("42");
			if (permitido) {
				return { usergrades: [{ userid: 42, gradeitems: [{
					itemname: "Práctica", itemtype: "mod", itemmodule: "assign", iteminstance: 17, cmid: 81,
						gradeformatted: "85,00", percentageformatted: "85,00&nbsp;%", rangeformatted: "0&ndash;100",
					feedback: "<p>Buen análisis.</p>",
				}] }] };
			}
			return { exception: "webservice_access_exception", errorcode: "accessexception", message: "Acceso denegado" };
		});
		const informe = await llamar("calificaciones", { courseid: 3 });
		expect(JSON.parse(informe.result!.content![0].text)).toEqual({ calificaciones: [{
			nombre: "Práctica", tipo: "mod", modulo: "assign", instancia: 17, cmid: 81, nota: "85,00",
			porcentaje: "85,00 %", rango: "0–100", comentario_profesor: "Buen análisis.",
		}] });

		permitido = false;
		const respuesta = await llamar("calificaciones", { courseid: 3 });
		expect(respuesta.result).toMatchObject({
			isError: true,
			content: [{ text: "Error: gradereport_user_get_grade_items: accessexception - Acceso denegado" }],
		});
	});
});

describe("temario", () => {
	const secciones = [
		{ name: "Bloque I", modules: [] },
		{ name: "Bloque II", summary: "", modules: [
			{ id: 1, modname: "resource", name: "PDF", instance: 10, url: "https://aula.example/mod/resource/view.php?id=1",
				contents: [{ type: "file", filename: "x.PDF", filepath: "/", filesize: 42, mimetype: "application/pdf",
					fileurl: "https://aula.example/webservice/pluginfile.php/7/x.PDF?forcedownload=1" }] },
			{ id: 2, modname: "lti", name: "Práctica", instance: 11, description: "", contents: [] },
			{ id: 3, modname: "quiz", name: "Test", instance: 12 },
		] },
		{ name: "Bloque III", modules: [] },
	];

	it("conserva un fileurl que no se puede acortar sin romper el temario", async () => {
		simularMoodle(() => [{ name: "Raro", modules: [{ id: 9, modname: "resource", name: "R",
			contents: [{ type: "file", filename: "r.pdf", filesize: 1, fileurl: "https://otro.example/r.pdf" }] }] }]);
		const { result } = await llamar("temario", { courseid: 1 });
		expect(result?.isError).toBeFalsy();
		expect(JSON.parse(result!.content![0].text)[0].modulos[0].archivos[0].fileurl).toBe("https://otro.example/r.pdf");
	});
	beforeEach(() => simularMoodle(() => secciones));

	it("compacta módulos y archivos", async () => {
		const { result } = await llamar("temario", { courseid: 1 });
		const texto = result!.content![0].text;
		expect(texto).toBe(JSON.stringify([
			{ seccion: "Bloque I", modulos: [] },
			{ seccion: "Bloque II", modulos: [
				{ cmid: 1, tipo: "resource", nombre: "PDF", archivos: [{ nombre: "x.PDF", bytes: 42, fileurl: "7/x.PDF" }] },
				{ cmid: 2, tipo: "lti", nombre: "Práctica" },
				{ cmid: 3, instancia: 12, tipo: "quiz", nombre: "Test" },
			] },
			{ seccion: "Bloque III", modulos: [] },
		]));
	});

	it("filtra por nombre y lista las secciones si no hay coincidencias", async () => {
		for (const seccion of ["bloque ii", "BLÓQUE ii"]) {
			const { result } = await llamar("temario", { courseid: 1, seccion });
			expect(JSON.parse(result!.content![0].text)).toEqual([expect.objectContaining({ seccion: "Bloque II" })]);
		}
		const { result } = await llamar("temario", { courseid: 1, seccion: "Otro" });
		expect(result?.isError).toBe(true);
		expect(result!.content![0].text).toContain("Bloque I, Bloque II, Bloque III");
		const parcial = await llamar("temario", { courseid: 1, seccion: "bloque" });
		expect(JSON.parse(parcial.result!.content![0].text)).toHaveLength(3);
	});
});

describe("leer_recurso", () => {
	it("descarga la misma URL con ambas formas y rechaza rutas inválidas antes de fetch", async () => {
		const descargar = vi.fn(async (_url: URL) => new Response("hola", { headers: { "content-type": "text/plain" } }));
		vi.stubGlobal("fetch", descargar);
		const url = "https://aula.example/webservice/pluginfile.php/7/x.txt";
		for (const fileurl of ["7/x.txt", url, url + "?forcedownload=1"]) {
			const { result } = await llamar("leer_recurso", { fileurl });
			expect(result?.content?.[0].text).toContain("hola");
		}
		expect(descargar.mock.calls.map(([u]) => u.href)).toEqual([url, url, url]);
		descargar.mockClear();
		for (const fileurl of ["../x", "a//b", "https://evil/x", "x?token=1", "%2e%2e/x", "7/../x", "7/./x"]) {
			expect((await llamar("leer_recurso", { fileurl })).result?.isError).toBe(true);
		}
		expect(descargar).not.toHaveBeenCalled();
		for (const fileurl of ["7/Tema%201..pdf", "7/Apuntes...pdf"]) {
			expect((await llamar("leer_recurso", { fileurl })).result?.isError).toBeFalsy();
		}
		expect(descargar.mock.calls.map(([u]) => u.pathname)).toEqual([
			"/webservice/pluginfile.php/7/Tema%201..pdf", "/webservice/pluginfile.php/7/Apuntes...pdf"]);
	});

	function adjunto(bytes: Uint8Array, mime: string) {
		vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
			expect(url.origin).toBe("https://aula.example");
			expect(url.pathname).toMatch(/^\/webservice\/pluginfile\.php\//);
			expect(url.search).not.toContain("token");
			expect(init.body).toEqual(new URLSearchParams({ token: "token-sintetico" }));
			return new Response(new Uint8Array(bytes), { headers: { "content-type": mime } });
		});
	}

	it("devuelve texto de PDF por página y el enlace de navegador si hay texto ilegible", async () => {
		const bytes = generarPdf("con mapa", "sin mapa", "mixta");
		adjunto(bytes, "application/pdf");
		const fileurl = "https://aula.example/webservice/pluginfile.php/7/practica.pdf?download=1&token=dato-privado&wstoken=token-sintetico";
		const { result } = await llamar("leer_recurso", { fileurl });
		expect(result?.isError).not.toBe(true);
		const [documento, enlace, recurso] = result!.content!;
		expect(recurso).toMatchObject({
			type: "resource",
			resource: { mimeType: "application/pdf", uri: "https://aula.example/pluginfile.php/7/practica.pdf?download=1" },
		});
		expect(new Uint8Array(Buffer.from(recurso.resource!.blob, "base64"))).toEqual(bytes);
		const sinAdjunto = await llamar("leer_recurso", { fileurl, adjuntar_pdf: "nunca" });
		expect(sinAdjunto.result?.content).toEqual([documento, enlace]);
		expect(documento.text).toContain("--- Página 1/3 (texto extraído) ---\n" + textoCorrecto);
		expect(documento.text).toContain(
			"--- Página 2/3 (texto no extraíble) ---\n[página con texto no extraíble: la fuente no tiene mapa Unicode]",
		);
		expect(documento.text).toContain(
			"--- Página 3/3 (texto extraído parcialmente) ---\n" + cabecera +
				"\n[se omitieron 13 fragmentos con fuente sin mapa Unicode]",
		);
		expect(documento.text).not.toMatch(/[\x00-\x08\x0B\x0C\x0E-\x1F]/u);
		expect(JSON.parse(enlace.text)).toEqual({ url_navegador: "https://aula.example/pluginfile.php/7/practica.pdf?download=1" });

		const offset = documento.text.indexOf("--- Página 2");
		const continuacion = await llamar("leer_recurso", { fileurl, offset });
		expect(continuacion.result?.content).toEqual([
			{ type: "text", text: documento.text.slice(offset) },
			enlace,
		]);
	});

	it("adjunta un PDF legible solo con siempre y offset cero", async () => {
		const fileurl = "https://aula.example/pluginfile.php/7/practica.pdf";
		adjunto(generarPdf("con mapa"), "application/pdf");
		const normal = await llamar("leer_recurso", { fileurl });
		expect(normal.result?.content).toEqual([{ type: "text", text: expect.stringContaining(textoCorrecto) }]);
		const forzado = await llamar("leer_recurso", { fileurl, adjuntar_pdf: "siempre" });
		expect(forzado.result?.content).toEqual([...normal.result!.content!, expect.objectContaining({ type: "resource" })]);
		const siguiente = await llamar("leer_recurso", { fileurl, adjuntar_pdf: "siempre", offset: 1 });
		expect(siguiente.result?.content).toEqual([{ type: "text", text: normal.result!.content![0].text.slice(1) }]);
	});

	it("admite 8 MiB exactos y avisa al superar el límite por un byte", async () => {
		const fileurl = "https://aula.example/pluginfile.php/7/practica.pdf";
		const bytes = new Uint8Array(8 * 1024 * 1024 + 1);
		bytes.set(generarPdf("sin mapa"));
		adjunto(bytes.subarray(0, -1), "application/pdf");
		const justo = await llamar("leer_recurso", { fileurl });
		expect(justo.result?.content?.[2]).toMatchObject({ type: "resource" });
		adjunto(bytes, "application/pdf");
		const grande = await llamar("leer_recurso", { fileurl });
		expect(grande.result?.content).toEqual([
			{ type: "text", text: expect.stringContaining("texto no extraíble") },
			{ type: "text", text: expect.stringContaining("url_navegador") },
			{ type: "text", text: expect.stringMatching(/8388609 bytes.*8 MiB/) },
		]);
	});

	it("incluye el enlace cuando el PDF solo tiene una página parcialmente extraída", async () => {
		adjunto(generarPdf("mixta"), "application/pdf");
		const { result } = await llamar("leer_recurso", {
			fileurl: "https://aula.example/webservice/pluginfile.php/7/practica.pdf?token=dato-privado",
		});
		expect(result?.isError).not.toBe(true);
		const [documento, enlace] = result!.content!;
		expect(documento.text).toBe(
			"--- Página 1/1 (texto extraído parcialmente) ---\n" + cabecera +
				"\n[se omitieron 13 fragmentos con fuente sin mapa Unicode]",
		);
		expect(JSON.parse(enlace.text)).toEqual({ url_navegador: "https://aula.example/pluginfile.php/7/practica.pdf" });
	});

	it("responde con los metadatos de un .pkt aleatorio y una URL sin credenciales", async () => {
		const bytes = randomBytes(256);
		bytes[0] = 0xff;
		adjunto(bytes, "application/octet-stream");
		const { result } = await llamar("leer_recurso", {
			fileurl: "https://aula.example/webservice/pluginfile.php/7/topolog%C3%ADa.pkt?download=1&token=dato-privado&wstoken=token-sintetico",
		});
		expect(result?.isError).not.toBe(true);
		expect(JSON.parse(result!.content![0].text)).toEqual({
			nombre: "topología.pkt", bytes: 256, mime: "application/vnd.cisco.packettracer",
			url_navegador: "https://aula.example/pluginfile.php/7/topolog%C3%ADa.pkt?download=1",
		});
	});

	it("devuelve XML UTF-8 como texto y mantiene la paginación", async () => {
		const xml = `<tema>${"café".repeat(15_000)}</tema>`;
		adjunto(strToU8(xml), "application/xml");
		const fileurl = "https://aula.example/pluginfile.php/7/tema.xml";
		const primera = await llamar("leer_recurso", { fileurl });
		expect(primera.result?.content?.[0].text).toBe(xml.slice(0, 60_000) + "\n\n[… 13 caracteres más. Llama de nuevo con offset=60000]");
		const segunda = await llamar("leer_recurso", { fileurl, offset: 60_000 });
		expect(segunda.result?.content?.[0].text).toBe(xml.slice(60_000));
	});

	it("devuelve metadatos y un enlace de navegador para un ZIP genérico truncado", async () => {
		const zip = zipSync({ "texto.txt": strToU8("Contenido del ZIP") });
		const bytes = zip.subarray(0, zip.length - 1);
		adjunto(bytes, "application/zip");
		const { result } = await llamar("leer_recurso", {
			fileurl: "https://aula.example/webservice/pluginfile.php/7/datos.zip?token=dato-privado",
		});
		expect(result?.isError).not.toBe(true);
		expect(JSON.parse(result!.content![0].text)).toEqual({
			nombre: "datos.zip", bytes: bytes.byteLength, mime: "application/zip",
			url_navegador: "https://aula.example/pluginfile.php/7/datos.zip",
		});
	});

	it("devuelve los párrafos del DOCX por la herramienta MCP", async () => {
		adjunto(zipSync({
			"word/document.xml": strToU8('<w:document xmlns:w="urn:word"><w:body>' +
				"<w:p><w:r><w:t>Primera parte</w:t></w:r></w:p>" +
				"<w:p><w:r><w:t>Segunda parte</w:t></w:r></w:p></w:body></w:document>"),
		}), "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
		const { result } = await llamar("leer_recurso", { fileurl: "https://aula.example/pluginfile.php/7/práctica.docx" });
		expect(result?.isError).not.toBe(true);
		expect(result?.content?.[0].text).toBe("Primera parte\nSegunda parte");
	});

	it("devuelve solo un error de herramienta cuando se supera el límite ZIP", async () => {
		adjunto(zipSync({
			"word/document.xml": strToU8("<w:p><w:t>Contenido parcial</w:t></w:p>"),
			"grande.bin": new Uint8Array(MAX_ZIP_BYTES),
		}), "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
		const { result } = await llamar("leer_recurso", { fileurl: "https://aula.example/pluginfile.php/7/grande.docx" });
		expect(result).toMatchObject({
			isError: true, content: [{ text: "Error: El ZIP supera el límite de 50 MiB descomprimidos." }],
		});
	});
});

describe("entregas MCP", () => {
	const datos = { courseid: 1, assignmentid: 17, texto_en_linea: "texto" };
	const curso = (submissiondrafts = 1) => ({
		courses: [{ fullname: "Curso", assignments: [{
			id: 17, name: "Tarea", submissiondrafts, requiresubmissionstatement: 1, submissionstatement: "Acepto",
		}] }],
	});
	const estado = (status: string, timemodified?: number) => ({ lastattempt: { submission: { status, timemodified } } });

	async function preparar(opciones: Record<string, unknown> = {}) {
		const { result } = await llamar("preparar_entrega", { ...datos, ...opciones });
		return JSON.parse(result!.content![0].text);
	}

	async function ejecutar(id: string) {
		const { ejecutarConfirmacion } = await import("../src/index");
		return ejecutarConfirmacion(new Moodle(env.MOODLE_URL, env.MOODLE_TOKEN),
			confirmaciones, id, "081804", env);
	}

	async function pagina(url: string, init?: RequestInit) {
		const worker = (await import("../src/index")).default;
		return worker.fetch(new Request(url, init), { ...env, LIMITE_OAUTH: { limit: async () => ({ success: true }) } }, {} as ExecutionContext);
	}

	async function resultado(id_entrega: string) {
		const { result } = await llamar("resultado_entrega", { id_entrega });
		return JSON.parse(result!.content![0].text);
	}

	it("publica únicamente el enlace de confirmación y la consulta de resultado", async () => {
		const { result } = await solicitar("tools/list");
		expect(result!.tools).not.toContainEqual(expect.objectContaining({ name: "confirmar_entrega" }));
		expect(result!.tools).toContainEqual(expect.objectContaining({ name: "resultado_entrega" }));
		simularMoodle(() => curso());
		const { id_entrega, url_confirmacion } = await preparar();
		expect(url_confirmacion).toBe(`https://worker.example/confirmar/${id_entrega}`);
		expect(url_confirmacion).not.toMatch(/token/i);
		expect(await resultado(id_entrega)).toBe("pendiente de confirmar");
	});

	it("preparar_entrega se niega sin subir nada si Moodle dice que la entrega no es editable", async () => {
		const llamadas: string[] = [];
		simularMoodle(fn => {
			llamadas.push(fn);
			if (fn === "mod_assign_get_assignments") return curso(0);
			if (fn === "mod_assign_get_submission_status") return { lastattempt: { canedit: false, submission: { status: "submitted" } } };
			return [];
		});
		const { result } = await llamar("preparar_entrega", { courseid: 3, assignmentid: 17, acepto_declaracion: true, archivos: [{ nombre: "a.txt", contenido_texto: "x" }] });
		expect(result?.isError).toBe(true);
		expect(result!.content![0].text).toContain("no admite cambios");
		expect(llamadas).toEqual(["mod_assign_get_assignments", "mod_assign_get_submission_status"]);
	});

	it("muestra la preparación escapada y valida el origen y la firma antes de reservar", async () => {
		simularMoodle(fn => fn === "mod_assign_get_assignments" ? curso(0) : []);
		vi.spyOn(Moodle.prototype, "uploadDraft").mockResolvedValue(1);
		const resumen = await preparar({
			acepto_declaracion: true, texto_en_linea: `<script>&'"`,
			archivos: [{ nombre: "a&b.txt", contenido_texto: "abc" }],
		});
		const url = resumen.url_confirmacion;
		const get = await pagina(url);
		expect(get.headers.get("Content-Security-Policy")).toBe("default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'");
		expect(get.headers.get("X-Frame-Options")).toBe("DENY");
		expect(get.headers.get("Cache-Control")).toBe("no-store");
		expect(get.headers.get("Referrer-Policy")).toBe("no-referrer");
		const html = await get.text();
		for (const valor of ["Tarea", "Curso", "a&amp;b.txt", "3 bytes", resumen.archivos[0].sha256,
			"&lt;script&gt;&amp;&#39;&quot;", "Acepto", "Entrega definitiva: Sí", "Caduca", "hora de Madrid"]) {
			expect(html).toContain(valor);
		}
		expect(html).not.toContain("<script>");
		const csrf = html.match(/name="csrf" value="([^"]+)"/)![1];
		const reservar = vi.spyOn(confirmaciones, "reservar");
		peticiones.length = 0;
		const post = (body: string, origin = "https://worker.example") =>
			pagina(url, { method: "POST", body, headers: { origin } });
		const valido = `codigo=081804&csrf=${csrf}`;
		expect((await post("codigo=081804")).status).toBe(403);
		expect((await post("codigo=081804", "null")).status).toBe(403);
		expect((await post("codigo=081804&csrf=" + "0".repeat(64))).status).toBe(403);
		expect((await post(valido, "https://otro.example")).status).toBe(403);
		expect((await post("x".repeat(4097))).status).toBe(413);
		expect((await pagina(url, { method: "PUT" })).status).toBe(405);
		expect(reservar).not.toHaveBeenCalled();
		expect(peticiones).toEqual([]);
		const fallo = await post(`codigo=000000&csrf=${csrf}`);
		expect(await fallo.text()).toContain("1/5");
		expect(peticiones).toEqual([]);
		const respuesta = await post(valido, "null");
		expect(respuesta.headers.get("Cache-Control")).toBe("no-store");
		expect(await respuesta.text()).toContain("guardada");
		expect(peticiones[0].get("wsfunction")).toBe("mod_assign_save_submission");
		expect(await resultado(resumen.id_entrega)).toMatchObject({ guardada: true, tarea: "Tarea" });
		expect(await entregas.resultado(almacen, ahora + 86400000, resumen.id_entrega)).toBe("desconocido");
	});

	it.each(["caducada", "inexistente"])("impide confirmar una entrega %s", async caso => {
		simularMoodle(() => curso());
		const { url_confirmacion, id_entrega } = await preparar();
		const html = await (await pagina(url_confirmacion)).text();
		const csrf = html.match(/name="csrf" value="([^"]+)"/)![1];
		if (caso === "caducada") {
			const pendiente = (await confirmaciones.pendiente())!;
			vi.spyOn(Date, "now").mockReturnValue(pendiente.expira - 1);
			expect(await (await pagina(url_confirmacion)).text()).toContain("<form");
			vi.mocked(Date.now).mockReturnValue(pendiente.expira);
			expect(await (await pagina(url_confirmacion)).text()).toContain("caducada");
			pendiente.expira = ahora;
			await almacen.put({ pendiente });
		} else await almacen.delete("pendiente");
		peticiones.length = 0;
		expect(await (await pagina(url_confirmacion)).text()).not.toContain("<form");
		expect((await pagina(url_confirmacion, { method: "POST", body: `codigo=081804&csrf=${csrf}` })).status).toBe(400);
		expect(peticiones).toEqual([]);
		expect(await resultado(id_entrega)).toBe("desconocido");
	});

	async function confirmar(enviar = true) {
		const { id_entrega } = await preparar({ enviar_para_calificar: enviar, acepto_declaracion: true });
		const result = await ejecutar(id_entrega);
		return result!;
	}

	it("resume el texto original y envía HTML escapado a Moodle", async () => {
		simularMoodle(funcion => funcion === "mod_assign_get_assignments" ? curso() : []);
		const texto_en_linea = "#include <stdio.h>\n\ta & b";
		const resumen = await preparar({ texto_en_linea, acepto_declaracion: true });
		expect(resumen.texto_en_linea).toBe(texto_en_linea);
		await ejecutar(resumen.id_entrega);
		const envio = peticiones.find(p => p.get("wsfunction") === "mod_assign_save_submission")!;
		expect(envio.get("plugindata[onlinetext_editor][text]")).toBe(
			"<p>#include &lt;stdio.h&gt;<br>&nbsp;&nbsp;&nbsp;&nbsp;a &amp; b</p>",
		);
		expect(envio.get("plugindata[onlinetext_editor][format]")).toBe("1");
	});

	it("aplica los límites de entrega según los bytes UTF-8", async () => {
		simularMoodle(() => curso());
		const subir = vi.spyOn(Moodle.prototype, "uploadDraft").mockResolvedValue(1);
		const mib = 1024 * 1024;
		const archivo = (contenido_texto: string) => ({ nombre: "datos.csv", contenido_texto });
		const enviar = (archivos: ReturnType<typeof archivo>[]) =>
			llamar("preparar_entrega", { ...datos, acepto_declaracion: true, archivos });
		const ascii = archivo("a".repeat(8 * mib));
		const { result } = await enviar([ascii]);
		expect(JSON.parse(result!.content![0].text).archivos[0].bytes).toBe(8 * mib);
		for (const archivos of [[archivo("a".repeat(21 * mib))], [archivo("€".repeat(7 * mib))], Array(6).fill(ascii)]) {
			expect((await enviar(archivos)).result?.isError).toBe(true);
		}
		expect(subir).toHaveBeenCalledTimes(1);
	}, 15000);

	it("exige la declaración para la entrega definitiva e ignora el envío", async () => {
		simularMoodle(() => curso(0));
		expect(await preparar()).toMatchObject({ preparada: false, declaracion: "Acepto" });
		expect(await preparar({ acepto_declaracion: true, enviar_para_calificar: true })).toMatchObject({
			enviar_para_calificar: false, aviso: expect.stringContaining("Confirmar es la entrega definitiva"),
		});
	});

	const archivos = [
		{ nombre: "a.txt", contenido_texto: "€" },
		{ nombre: "b.txt", contenido_texto: "b" },
	];
	const a = { filename: "a.txt", filesize: 3, fileurl: "a.txt" };
	const b = { filename: "b.txt", filesize: 1, fileurl: "b.txt" };
	const plugins = (files = [b, a], text = "<p>uno<br>dos</p>") => [
		{ type: "file", fileareas: [{ files }] },
		{ type: "onlinetext", editorfields: [{ text }] },
	];

	it("exige autorización para sustituir la preparación vigente", async () => {
		simularMoodle(() => curso());
		const subir = vi.spyOn(Moodle.prototype, "uploadDraft").mockResolvedValue(1);
		await preparar({ archivos });
		const original = await confirmaciones.pendiente();
		const rechazo = await llamar("preparar_entrega", datos);
		expect(rechazo.result?.isError).toBe(true);
		expect(rechazo.result?.content?.[0].text).toMatch(/Tarea.*a.txt.*b.txt.*autorizar/);
		expect(await confirmaciones.pendiente()).toEqual(original);
		expect(subir).toHaveBeenCalledOnce();
		const nueva = await preparar({ sustituir_preparada: true });
		expect(nueva.id_entrega).not.toBe(original!.id);
		expect((await confirmaciones.pendiente())?.id).toBe(nueva.id_entrega);
	});

	it.each([
		{ caso: "hash distinto", aviso: "contenido" },
		{ caso: "descarga fallida", aviso: "verificar" },
		{ caso: "sin URL", observado: plugins([b, { ...a, fileurl: "" }]), aviso: "URL" },
		{ caso: "sin hash", aviso: "antigua" },
		{ caso: "contenido idéntico", enviar: false },
		{ caso: "envío solicitado", enviar: true },
		{ caso: "ya submitted", status: "submitted", enviar: true },
		{ caso: "otro nombre", observado: plugins([b, { ...a, filename: "c.txt" }]), aviso: "archivos" },
		{ caso: "otro tamaño", observado: plugins([b, { ...a, filesize: 2 }]), aviso: "archivos" },
		{ caso: "duplicado", observado: plugins([a, a]), aviso: "archivos" },
		{ caso: "otro texto", observado: plugins([b, a], "otro"), aviso: "texto" },
		{ caso: "pendiente antigua", antigua: true, aviso: "antigua" },
		{ caso: "sin plugins", sinPlugins: true, aviso: "archivos" },
		{ caso: "fecha antigua", segundos: -121, aviso: "fecha" },
		{ caso: "sin fecha", segundos: null, aviso: "fecha" },
	])("concilia el guardado con $caso", async ({
		caso, status = "draft", segundos = 0, observado = plugins(), enviar = false, antigua, sinPlugins, aviso,
	}) => {
		vi.spyOn(Moodle.prototype, "uploadDraft").mockResolvedValue(1);
		vi.spyOn(Moodle.prototype, "download").mockImplementation(async url => {
			if (caso === "descarga fallida") throw new Error("Red");
			const texto = url === "a.txt" ? "€" : caso === "hash distinto" ? "c" : "b";
			return { bytes: new TextEncoder().encode(texto), mime: "text/plain", urlNavegador: url };
		});
		simularMoodle(funcion => {
			if (funcion === "mod_assign_get_assignments") return curso();
			if (funcion === "mod_assign_get_submission_status") {
				const respuesta = estado(status, segundos === null ? undefined : ahora / 1000 + segundos);
				if (!sinPlugins) Object.assign(respuesta.lastattempt.submission, { plugins: observado });
				return respuesta;
			}
			throw new Error("Red");
		});
		const { id_entrega } = await preparar({
			archivos, texto_en_linea: "uno  dos", enviar_para_calificar: enviar, acepto_declaracion: true,
		});
		if (antigua || caso === "sin hash") {
			const pendiente = await confirmaciones.pendiente();
			if (antigua) Reflect.deleteProperty(pendiente!, "archivos");
			else Reflect.deleteProperty(pendiente!.archivos[0], "sha256");
			await almacen.put({ pendiente });
		}
		const result = await ejecutar(id_entrega);
		const informe = JSON.parse(result!.content![0].text);
		expect(informe.estado_en_moodle).toBe(status);
		expect(peticiones.map(p => p.get("wsfunction"))).toEqual([
			"mod_assign_get_assignments", "mod_assign_get_submission_status", "mod_assign_save_submission", "mod_assign_get_submission_status",
		]);
		if (!aviso) {
			if (enviar && status === "draft") expect(informe.envio_no_intentado).toEqual(expect.any(String));
			else expect(informe).not.toHaveProperty("envio_no_intentado");
			expect(informe).toMatchObject({ guardada: true, enviada_para_calificar: status === "submitted" });
			expect(await confirmaciones.pendiente()).toBeUndefined();
		} else {
			expect(informe.incierta).toBe(true);
			expect(informe.aviso_conciliacion).toContain(aviso);
			expect(informe).not.toHaveProperty("guardada");
			expect(informe).not.toHaveProperty("enviada_para_calificar");
			expect(await confirmaciones.pendiente()).toMatchObject({ estado: "incierta" });
		}
	});

	it("permite descartar una primera entrega incierta sin registro en Moodle", async () => {
		simularMoodle(funcion => {
			if (funcion === "mod_assign_get_assignments") return curso();
			if (funcion === "mod_assign_get_submission_status") return { lastattempt: {} };
			throw new Error("Red");
		});
		expect(JSON.parse((await confirmar()).content![0].text)).toMatchObject({ incierta: true, estado_en_moodle: "sin_entrega" });
		expect(await confirmaciones.pendiente()).toMatchObject({ estado: "incierta" });
		expect(await preparar({ descartar_incierta: true })).toMatchObject({ estado_incierta: "sin_entrega" });
		expect(await confirmaciones.pendiente()).toMatchObject({ estado: "lista" });
	});

	it.each(["submitted", "draft", "fallo"])("concilia el envío tras perder la respuesta con %s", async status => {
		simularMoodle(funcion => {
			if (funcion === "mod_assign_get_assignments") return curso();
			if (funcion === "mod_assign_save_submission") return [];
			if (funcion === "mod_assign_get_submission_status" && status !== "fallo") return estado(status);
			throw new Error("Red");
		});
		const texto = (await confirmar()).content![0].text;
		if (status === "fallo") {
			expect(texto).toContain("incierto");
			expect(texto).not.toMatch(/borrador|enviada/i);
			expect(await confirmaciones.pendiente()).toMatchObject({ estado: "incierta" });
		} else {
			expect(JSON.parse(texto)).toMatchObject({ guardada: true, enviada_para_calificar: status === "submitted" });
			expect(await confirmaciones.pendiente()).toBeUndefined();
		}
	});

	it.each([{ exception: "rechazo", message: "Denegado" }, [{ message: "Aviso" }]])("libera tras rechazo de guardado %j", async rechazo => {
		simularMoodle(funcion => funcion === "mod_assign_get_assignments" ? curso() : rechazo);
		const resultado = await confirmar();
		expect(resultado.isError).toBe(true);
		expect(resultado.content![0].text).toContain("No cambió nada");
		expect(await confirmaciones.pendiente()).toMatchObject({ estado: "lista" });
	});

	it("conserva la incertidumbre hasta consultar la tarea original y descartar explícitamente", async () => {
		simularMoodle(funcion => {
			if (funcion === "mod_assign_get_assignments") return curso();
			throw new Error("Red");
		});
		expect((await confirmar()).content![0].text).toContain("incierto");
		const previa = await confirmaciones.pendiente();
		expect(previa?.estado).toBe("incierta");
		expect((await llamar("preparar_entrega", datos)).result?.isError).toBe(true);
		const descarte = { ...datos, descartar_incierta: true };
		await llamar("preparar_entrega", descarte);
		expect(await confirmaciones.pendiente()).toEqual(previa);
		simularMoodle((funcion, params) => {
			if (funcion === "mod_assign_get_assignments") return curso();
			expect(params.get("assignid")).toBe("17");
			return estado("submitted");
		});
		expect(await preparar(descarte)).toMatchObject({ estado_incierta: "submitted" });
		expect(await confirmaciones.pendiente()).toMatchObject({ estado: "lista" });
	});

	it("cierra tras guardar sin envío", async () => {
		simularMoodle(funcion => {
			if (funcion === "mod_assign_get_assignments") return curso();
			if (funcion === "mod_assign_get_submission_status") return estado("draft");
			return [];
		});
		expect(JSON.parse((await confirmar(false)).content![0].text)).toMatchObject({ guardada: true, estado_en_moodle: "draft" });
		expect(await confirmaciones.pendiente()).toBeUndefined();
	});

	it.each(["guardada", "enviando", "hecho"] as const)("informa del guardado si falla finalizar con %s", async fase => {
		simularMoodle(funcion => funcion === "mod_assign_get_assignments" ? curso() : []);
		const finalizar = confirmaciones.finalizar;
		vi.spyOn(confirmaciones, "finalizar").mockImplementation(async (id, resultado) => {
			if (resultado === fase) throw new Error("DO");
			await finalizar(id, resultado);
		});
		const resultado = await confirmar(fase !== "hecho");
		if (fase !== "hecho") {
			expect(JSON.parse(resultado.content![0].text).aviso_envio).toContain("No se solicitó");
			expect(peticiones.map(p => p.get("wsfunction"))).not.toContain("mod_assign_submit_for_grading");
		}
		expect(resultado.isError).not.toBe(true);
		expect(JSON.parse(resultado.content![0].text)).toMatchObject({ guardada: true, aviso_estado_interno: expect.stringContaining("DO") });
	});

	it.each([true, false])("mantiene la reserva hasta terminar el envío con éxito %s", async exito => {
		const fases: string[] = [];
		const finalizar = confirmaciones.finalizar;
		vi.spyOn(confirmaciones, "finalizar").mockImplementation(async (id, fase) => {
			fases.push(fase);
			await finalizar(id, fase);
		});
		simularMoodle(funcion => {
			if (funcion === "mod_assign_get_assignments") return curso();
			if (funcion === "mod_assign_get_submission_status") return estado(exito ? "submitted" : "draft");
			if (funcion === "mod_assign_submit_for_grading") {
				expect(fases).toEqual(["guardada", "enviando"]);
				return exito ? [] : [{ message: "Rechazo" }];
			}
			return [];
		});
		expect(JSON.parse((await confirmar()).content![0].text)).toMatchObject({ guardada: true, enviada_para_calificar: exito });
		expect(fases).toEqual(["guardada", "enviando", "hecho"]);
		expect(await confirmaciones.pendiente()).toBeUndefined();
	});
});

describe("cuestionarios", () => {
	it("devuelve el rechazo de Moodle como error legible", async () => {
		simularMoodle(() => ({ exception: "moodle_exception", errorcode: "denied", message: "Acceso denegado" }));
		const { result } = await llamar("cuestionarios", { courseid: 4 });
		expect(result?.isError).toBe(true);
		expect(result?.content?.[0].text).toContain("Acceso denegado");
		expect(peticiones[0].get("courseids[0]")).toBe("4");
	});

	it("exige quizid antes de consultar Moodle", async () => {
		const { result, error } = await llamar("revisar_intento", { attemptid: 8 });
		expect(error?.message ?? result?.content?.[0].text).toContain("quizid");
		expect(error || result?.isError).toBeTruthy();
		expect(peticiones).toEqual([]);
	});

	it.each(["inprogress", "overdue", "abandoned"])("rechaza %s antes de solicitar preguntas", async (state) => {
		simularMoodle(() => ({ attempts: [{ id: 8, quiz: 3, attempt: 1, state }] }));
		const { result } = await llamar("revisar_intento", { attemptid: 8, quizid: 3 });
		expect(result?.isError).toBe(true);
		expect(result?.content?.[0].text).toContain("terminados");
		expect(peticiones.map(p => p.get("wsfunction"))).toEqual(["mod_quiz_get_user_attempts"]);
		expect(peticiones[0].get("status")).toBe("all");
	});

	it("lista cuestionarios e intentos y revisa el intento terminado por attemptid y quizid", async () => {
		const attempt = { id: 8, quiz: 3, attempt: 1, state: "finished", sumgrades: 0 };
		simularMoodle(funcion => {
			switch (funcion) {
				case "mod_quiz_get_quizzes_by_courses":
					return { quizzes: [{ id: 3, coursemodule: 5, name: "Álgebra", attempts: 0, grade: 10 }] };
				case "mod_quiz_get_user_best_grade":
					return { hasgrade: true, grade: 0 };
				case "mod_quiz_get_user_attempts":
					return { attempts: [attempt] };
				case "mod_quiz_get_attempt_review":
					return { attempt, grade: 0, questions: [{ html: '<div class="qtext">Suma</div>' }] };
			}
		});
		const lista = await llamar("cuestionarios", { courseid: 4 });
		expect(JSON.parse(lista.result!.content![0].text)[0]).toMatchObject({ quizid: 3, cmid: 5, mejor_nota: 0, intentos_permitidos: "ilimitados" });
		const intentos = await llamar("intentos_cuestionario", { quizid: 3 });
		expect(JSON.parse(intentos.result!.content![0].text)[0]).toMatchObject({ attemptid: 8, puntuacion: 0 });
		await servidor.close();
		await iniciarServidor();
		const revision = await llamar("revisar_intento", { attemptid: 8, quizid: 3 });
		expect(peticiones.map(p => p.get("wsfunction"))).toEqual(["mod_quiz_get_user_attempts", "mod_quiz_get_attempt_review"]);
		expect(revision.result?.content?.[0].text).toContain("Suma");
		expect(peticiones[peticiones.length - 1].get("page")).toBe("-1");
	});

	it("conserva el listado cuando falla la mejor nota de un cuestionario", async () => {
		simularMoodle((funcion, params) => {
			if (funcion === "mod_quiz_get_quizzes_by_courses") return { quizzes: [{ id: 1 }, { id: 2 }] };
			if (params.get("quizid") === "1") return { exception: "moodle_exception", message: "Denegado" };
			return { hasgrade: true, grade: 9 };
		});
		const { result } = await llamar("cuestionarios", { courseid: 4 });
		expect(JSON.parse(result!.content![0].text)).toMatchObject([
			{ quizid: 1, mejor_nota: null, aviso: expect.stringContaining("Denegado") },
			{ quizid: 2, mejor_nota: 9 },
		]);
	});

	it("tolera listados ausentes", async () => {
		simularMoodle(() => ({}));
		expect((await llamar("cuestionarios", { courseid: 4 })).result?.content?.[0].text).toBe("[]");
		expect((await llamar("intentos_cuestionario", { quizid: 3 })).result?.content?.[0].text).toBe("[]");
	});
});

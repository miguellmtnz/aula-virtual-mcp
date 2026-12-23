import { InMemoryTransport, type McpServer } from "@modelcontextprotocol/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import estadoCalificado from "./fixtures/estado-calificado.json";
import tareas from "./fixtures/tareas.json";

const { capturarServidor } = vi.hoisted(() => ({ capturarServidor: vi.fn<(_: () => McpServer) => void>() }));

vi.mock("cloudflare:workers", () => ({
	env: {
		ALLOWED_GITHUB_LOGIN: "usuario-sintetico",
		MOODLE_URL: "https://aula.example",
		MOODLE_TOKEN: "token-sintetico",
		REDACTAR_NOMBRES: "1",
	},
}));
vi.mock("agents/mcp/server", () => ({
	createMcpHandler: capturarServidor,
	getMcpAuthContext: () => ({ props: { login: "usuario-sintetico" } }),
}));
vi.mock("@cloudflare/workers-oauth-provider", () => ({ default: class {} }));
vi.mock("../src/github-handler", () => ({ GitHubHandler: {} }));
vi.mock("../src/confirmaciones", () => ({ Confirmaciones: class {} }));

type Respuesta = {
	result?: { content?: Array<{ text: string }>; isError?: boolean; tools?: unknown[] };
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
	peticiones.length = 0;
	await import("../src/index");
	servidor = capturarServidor.mock.calls[0][0]();
	const [extremoCliente, extremoServidor] = InMemoryTransport.createLinkedPair();
	cliente = extremoCliente;
	await cliente.start();
	await servidor.connect(extremoServidor);
});

afterEach(async () => {
	vi.unstubAllGlobals();
	await servidor?.close();
});

describe("herramientas MCP de tareas", () => {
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
					gradeformatted: "85,00", percentageformatted: "85,00&nbsp;%", rangeformatted: "0–100",
					feedback: "<p>Buen análisis.</p>",
				}] }] };
			}
			return { exception: "webservice_access_exception", errorcode: "accessexception", message: "Acceso denegado" };
		});
		const informe = await llamar("calificaciones", { courseid: 3 });
		expect(JSON.parse(informe.result!.content![0].text)).toEqual([{
			nombre: "Práctica", tipo: "mod", modulo: "assign", instancia: 17, cmid: 81, nota: "85,00",
			porcentaje: "85,00 %", rango: "0–100", comentario_profesor: "Buen análisis.",
		}]);

		permitido = false;
		const respuesta = await llamar("calificaciones", { courseid: 3 });
		expect(respuesta.result).toMatchObject({
			isError: true,
			content: [{ text: "Error: gradereport_user_get_grade_items: accessexception - Acceso denegado" }],
		});
	});
});

import { afterEach, expect, it, vi } from "vitest";
import worker from "../src/index";
import { redirectUriPermitida } from "../src/limites";

const proveedor = vi.hoisted(() => vi.fn());
vi.mock("@cloudflare/workers-oauth-provider", () => ({ default: class { fetch = proveedor } }));
vi.mock("cloudflare:workers", () => ({ env: {} }));
vi.mock("agents/mcp/server", () => ({ createMcpHandler: vi.fn() }));
vi.mock("../src/github-handler", () => ({ GitHubHandler: {} }));
vi.mock("../src/confirmaciones", () => ({ Confirmaciones: class {} }));

const permitidas = [
	"https://claude.ai/api/mcp/auth_callback",
	"http://localhost:3000/cb",
	"http://127.0.0.1/cb",
	"http://[::1]:8080/cb",
];

it.each(permitidas)("acepta %s", uri => expect(redirectUriPermitida(uri)).toBe(true));
it.each([
	"http://evil.example/cb", "javascript:alert(1)", "https://a@b.example/cb",
	"https://x.example/cb#f", "no es url", "https://x.example/#", "https://@x.example",
	"https:///cb", "http://127.1/cb", "https://x.example/%zz",
])("rechaza %s", uri => expect(redirectUriPermitida(uri)).toBe(false));

const limit = vi.fn(async () => ({ success: true }));
const bindings = { ...({} as Env), LIMITE_OAUTH: { limit } };
const ctx = {} as ExecutionContext;
const registro = (body: string) => new Request("https://example.test/register", { method: "POST", body });

afterEach(() => {
	vi.clearAllMocks();
	vi.restoreAllMocks();
});

it("rechaza el registro si una URI falla antes de delegar", async () => {
	const body = JSON.stringify({ redirect_uris: [...permitidas, "http://evil.example"] });
	const respuesta = await worker.fetch(registro(body), bindings, ctx);
	expect(respuesta.status).toBe(400);
	expect(await respuesta.json()).toEqual({ error: "invalid_redirect_uri" });
	expect(proveedor).not.toHaveBeenCalled();
	expect(limit).toHaveBeenCalledWith({ key: "desconocida:register" });
});

it.each([JSON.stringify({ redirect_uris: permitidas }, null, 2), "no es JSON"])(
	"delega el cuerpo intacto y devuelve la respuesta original para %s", async body => {
		const respuesta = new Response("proveedor", { status: 201 });
		proveedor.mockImplementationOnce(async (request: Request) => {
			expect(await request.text()).toBe(body);
			return respuesta;
		});
		expect(await worker.fetch(registro(body), bindings, ctx)).toBe(respuesta);
	},
);

it.each([["confirmar/id", "confirmar"], ["token", "token"], ["authorize", "authorize"], ["callback", "authorize"]])(
	"limita /%s por IP", async (ruta, grupo) => {
		limit.mockResolvedValueOnce({ success: false });
		const request = new Request("https://example.test/" + ruta, {
			headers: { "CF-Connecting-IP": "192.0.2.1" },
		});
		const respuesta = await worker.fetch(request, bindings, ctx);
		expect(limit).toHaveBeenCalledWith({ key: "192.0.2.1:" + grupo });
		expect(respuesta.status).toBe(429);
		expect(respuesta.headers.get("Retry-After")).toBe("60");
		expect(await respuesta.json()).toEqual({ error: "rate_limited" });
		expect(proveedor).not.toHaveBeenCalled();
	},
);

it("delega /mcp sin consultar el limitador", async () => {
	await worker.fetch(new Request("https://example.test/mcp"), bindings, ctx);
	expect(limit).not.toHaveBeenCalled();
	expect(proveedor).toHaveBeenCalledOnce();
});

it("avisa una sola vez y delega sin binding", async () => {
	const aviso = vi.spyOn(console, "warn").mockImplementation(() => {});
	const request = new Request("https://example.test/token");
	await worker.fetch(request, {} as Env, ctx);
	await worker.fetch(request, {} as Env, ctx);
	expect(aviso).toHaveBeenCalledOnce();
	expect(proveedor).toHaveBeenCalledTimes(2);
});

it("propaga los errores del proveedor", async () => {
	const error = new Error("fallo del proveedor");
	proveedor.mockRejectedValueOnce(error);
	await expect(worker.fetch(registro("{}"), bindings, ctx)).rejects.toBe(error);
});

it("limita el registro antes de OAuth y conserva el cuerpo válido", async () => {
	const enviar = (body: string, headers?: Record<string, string>) =>
		worker.fetch(new Request("https://mcp.example/register", { method: "POST", body, headers }), bindings, ctx);
	proveedor.mockImplementationOnce(async (request: Request) => new Response(await request.text()));
	for (const respuesta of [await enviar("x", { "content-length": "16385" }), await enviar("x".repeat(16385))]) {
		expect(respuesta.status).toBe(413);
		expect(await respuesta.json()).toEqual({ error: "payload_too_large" });
	}
	expect(proveedor).not.toHaveBeenCalled();
	const registro = JSON.stringify({ redirect_uris: ["https://client.example/callback"] });
	expect(await (await enviar(registro)).text()).toBe(registro);
	expect(proveedor).toHaveBeenCalledOnce();
});

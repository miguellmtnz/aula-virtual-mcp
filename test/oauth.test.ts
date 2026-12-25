import { expect, it, vi } from "vitest";
import { getApprovedClientsFromCookie } from "../src/workers-oauth-utils";

it("trata una cookie corrupta como ausencia de clientes aprobados", async () => {
	const request = new Request("https://example.test/authorize", {
		headers: { Cookie: "__Host-APPROVED_CLIENTS=abc.@@@" },
	});
	expect(await getApprovedClientsFromCookie(request, "secreto")).toBeNull();
});

vi.mock("@cloudflare/workers-oauth-provider", () => ({ AuthorizationError: Error }));
vi.mock("cloudflare:workers", () => ({
	env: { ALLOWED_GITHUB_LOGIN: "usuario", ALLOWED_GITHUB_ID: "123" },
}));
vi.mock("octokit", () => ({
	Octokit: class {
		rest = { users: { getAuthenticated: async () => ({ data: { login: "usuario", id: 456 } }) } };
	},
}));
vi.mock("../src/utils", () => ({ fetchUpstreamAuthToken: async () => ["token"] }));
vi.mock("../src/workers-oauth-utils", async importOriginal => ({
	...await importOriginal<typeof import("../src/workers-oauth-utils")>(),
	validateOAuthState: async () => ({ oauthReqInfo: { clientId: "cliente" } }),
}));

it("rechaza el login permitido con otro id de GitHub", async () => {
	const { GitHubHandler } = await import("../src/github-handler");
	const respuesta = await GitHubHandler.request("https://mcp.example/callback?code=prueba", {}, {});
	expect(respuesta.status).toBe(403);
});

import { expect, it } from "vitest";
import { getApprovedClientsFromCookie } from "../src/workers-oauth-utils";

it("trata una cookie corrupta como ausencia de clientes aprobados", async () => {
	const request = new Request("https://example.test/authorize", {
		headers: { Cookie: "__Host-APPROVED_CLIENTS=abc.@@@" },
	});
	expect(await getApprovedClientsFromCookie(request, "secreto")).toBeNull();
});

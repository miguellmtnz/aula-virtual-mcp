import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// Wrangler busca .dev.vars junto a su configuración. Aislamos la copia de los secretos locales.
const directorio = mkdtempSync(join(tmpdir(), "upct-workerd-"));
process.env.CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV = "false";
const configPath = join(directorio, "wrangler.jsonc");
copyFileSync("wrangler.jsonc", configPath);
process.once("exit", () => rmSync(directorio, { recursive: true, force: true }));

export default defineConfig({
	plugins: [cloudflareTest({
		main: resolve("src/index.ts"),
		wrangler: { configPath },
		miniflare: {
			bindings: {
				MCP_RESOURCE: "https://worker.example/mcp",
				GITHUB_CLIENT_ID: "cliente-sintetico",
				GITHUB_CLIENT_SECRET: "secreto-sintetico",
				COOKIE_ENCRYPTION_KEY: "clave-sintetica",
				MOODLE_TOKEN: "token-sintetico",
				TOTP_SECRET: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ",
			},
			outboundService: () => { throw new Error("Petición externa inesperada"); },
		},
	})],
	test: { include: ["test/workers/*.test.ts"] },
});

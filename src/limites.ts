export function redirectUriPermitida(uri: string): boolean {
	if (typeof uri !== "string" || /[\s\u0000-\u001f\u007f\\#]|%(?![\da-f]{2})/i.test(uri)) return false;
	const autoridad = /^https?:\/\/([^/?]+)/i.exec(uri)?.[1];
	if (!autoridad || autoridad.includes("@")) return false;

	const url = URL.parse(uri);
	if (!url?.hostname) return false;
	if (url.protocol === "https:") return true;
	return /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(autoridad);
}

export function claveLimite(request: Request): string | undefined {
	const pathname = new URL(request.url).pathname;
	const ruta = pathname.startsWith("/confirmar/") ? "/confirmar" : pathname;
	if (!["/confirmar", "/register", "/token", "/authorize", "/callback"].includes(ruta)) return;
	const ip = request.headers.get("CF-Connecting-IP") || "desconocida";
	return ip + ":" + (ruta === "/callback" ? "authorize" : ruta.slice(1));
}

export function limiteCuerpo(pathname: string): number | null {
	if (pathname === "/confirmar" || pathname.startsWith("/confirmar/")) return 4 * 1024;
	if (pathname === "/register" || pathname === "/token") return 16 * 1024;
	// MAX_TOTAL (40 MiB) en base64 ocupa unos 53,3 MiB; 56 MiB dejan margen al JSON del mensaje MCP.
	if (pathname === "/mcp") return 56 * 1024 * 1024;
	return null;
}

export async function leerAcotado(body: ReadableStream<Uint8Array>, limite: number) {
	// Lectura en streaming: se corta en cuanto se supera el límite, declare o no Content-Length.
	const reader = body.getReader();
	const trozos: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > limite) {
			await reader.cancel();
			return null;
		}
		trozos.push(value);
	}
	const bytes = new Uint8Array(total);
	let off = 0;
	for (const t of trozos) {
		bytes.set(t, off);
		off += t.byteLength;
	}
	return bytes;
}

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
	const ruta = new URL(request.url).pathname;
	if (!["/register", "/token", "/authorize", "/callback"].includes(ruta)) return;
	const ip = request.headers.get("CF-Connecting-IP") || "desconocida";
	return ip + ":" + (ruta === "/callback" ? "authorize" : ruta.slice(1));
}

// TOTP (RFC 6238, HMAC-SHA1, 6 dígitos, paso de 30 s). Función pura: el estado
// (anti-repetición y bloqueo) lo gestiona el Durable Object Confirmaciones.

export const PASO = 30;

function base32Decode(s: string): Uint8Array {
	const alfabeto = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
	const limpio = s.toUpperCase().replace(/=+$/, "").replace(/\s/g, "");
	let bits = 0;
	let valor = 0;
	const out: number[] = [];
	for (const c of limpio) {
		const i = alfabeto.indexOf(c);
		if (i < 0) throw new Error("TOTP_SECRET no es base32 válido");
		valor = (valor << 5) | i;
		bits += 5;
		if (bits >= 8) {
			out.push((valor >>> (bits - 8)) & 0xff);
			bits -= 8;
		}
	}
	return new Uint8Array(out);
}

async function hotp(clave: CryptoKey, contador: number): Promise<string> {
	const msg = new ArrayBuffer(8);
	const v = new DataView(msg);
	v.setUint32(0, Math.floor(contador / 2 ** 32));
	v.setUint32(4, contador >>> 0);
	const h = new Uint8Array(await crypto.subtle.sign("HMAC", clave, msg));
	const off = h[h.length - 1] & 0x0f;
	const bin = ((h[off] & 0x7f) << 24) | (h[off + 1] << 16) | (h[off + 2] << 8) | h[off + 3];
	return String(bin % 1_000_000).padStart(6, "0");
}

function igualesTiempoConstante(a: string, b: string): boolean {
	if (a.length !== b.length) return false;
	let r = 0;
	for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return r === 0;
}

/**
 * Devuelve el paso temporal en que el código es válido (ventana ±1), o null.
 * Solo acepta pasos estrictamente posteriores a ultimoPaso: un código no se reutiliza
 * y tampoco uno anterior al último aceptado.
 */
export async function pasoValido(secreto: string, codigo: string, ahoraMs: number, ultimoPaso: number): Promise<number | null> {
	if (!/^\d{6}$/.test(codigo)) return null;
	const clave = await crypto.subtle.importKey("raw", base32Decode(secreto), { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
	const actual = Math.floor(ahoraMs / 1000 / PASO);
	for (const c of [actual - 1, actual, actual + 1]) {
		if (c > ultimoPaso && igualesTiempoConstante(await hotp(clave, c), codigo)) return c;
	}
	return null;
}

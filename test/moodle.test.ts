import { describe, expect, it, vi } from "vitest";
import { htmlToText, Moodle, MoodleError, MoodleRechazo } from "../src/moodle";

describe("htmlToText", () => {
	it("decodifica puntuación tipográfica y entidades Latin-1 y conserva las desconocidas", () => {
		expect(htmlToText("0&ndash;10")).toBe("0–10");
		expect(htmlToText("Espa&ntilde;a &iquest;s&iacute;?")).toBe("España ¿sí?");
		expect(htmlToText("&foo;")).toBe("&foo;");
		expect(htmlToText("&iexcl;&Aacute; &yuml; &ordm; &ordf; &euro; &copy; &apos;")).toBe("¡Á ÿ º ª € © '");
		expect(htmlToText("&mdash;&hellip;&lsquo;&rsquo;&ldquo;&rdquo;&laquo;&raquo;&bull;&middot;")).toBe("—…‘’“”«»•·");
	});

	it("decodifica las entidades en una sola pasada", () => {
		expect(htmlToText("&amp;#160;")).toBe("&#160;");
		expect(htmlToText("&amp;lt; &#241; &#xED;")).toBe("&lt; ñ í");
		expect(htmlToText("A&#160;B &#0; &#xD800; &#1114112;")).toBe("A B &#0; &#xD800; &#1114112;");
	});
});

it("aborta una llamada sin respuesta con resultado desconocido", async () => {
	const controlador = new AbortController();
	const plazo = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controlador.signal);
	vi.stubGlobal("fetch", (_url: string, { signal }: RequestInit) => new Promise((_resolve, reject) => {
		signal!.addEventListener("abort", () => reject(signal!.reason));
	}));
	try {
		const llamada = new Moodle("https://aula.example", "token").call("guardar");
		controlador.abort();
		expect(plazo).toHaveBeenCalledWith(30_000);
		await expect(llamada).rejects.toBeInstanceOf(MoodleError);
		await expect(llamada).rejects.not.toBeInstanceOf(MoodleRechazo);
		await expect(llamada).rejects.toThrow("guardar: tiempo de espera agotado");
	} finally {
		plazo.mockRestore();
		vi.unstubAllGlobals();
	}
});

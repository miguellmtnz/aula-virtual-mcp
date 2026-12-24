import { extractText, getDocumentProxy } from "unpdf";
import { describe, expect, it, vi } from "vitest";
import { clasificarPagina, extraerPdf, obtenerFuentesSinMapa } from "../src/pdf";
import {
	cabecera, codigoConViñetas, generarPdf, generarPdfCid, generarPdfConCMapAdobe, generarPdfConCodigoYViñetas,
	textoCorrecto,
} from "./fixtures/pdf";

const controlesC0 = "\u0000\u0002\u0003";
vi.mock("unpdf", async (importOriginal) => {
	const original = await importOriginal<typeof import("unpdf")>();
	return { ...original, getDocumentProxy: vi.fn(original.getDocumentProxy) };
});
const avisoFuente = "[página con texto no extraíble: la fuente no tiene mapa Unicode]";

function clasificar(items: Parameters<typeof clasificarPagina>[0]) {
	return clasificarPagina(items, obtenerFuentesSinMapa(items));
}

describe("clasificarPagina", () => {
	it("marca como no extraíble una página que solo tiene texto Type 3 con controles C0", () => {
		expect(clasificar([
			{ texto: controlesC0, fuente: "custom", type3: true },
			{ texto: "", fuente: "estándar", type3: false, finDeLinea: true },
		])).toEqual({ estado: "texto no extraíble", texto: avisoFuente });
	});

	it("conserva íntegro el texto español con tildes de una fuente Type 3", () => {
		expect(clasificar([{ texto: textoCorrecto, fuente: "unicode", type3: true }])).toEqual({
			estado: "texto extraído", texto: textoCorrecto,
		});
	});

	it("conserva los fragmentos válidos de una página mixta y cuenta los omitidos", () => {
		expect(clasificar([
			{ texto: "Introducción", fuente: "estándar", type3: false, finDeLinea: true },
			{ texto: "\"#$&'", fuente: "custom", type3: true },
			{ texto: "Fragmento completo" + controlesC0, fuente: "custom", type3: true, finDeLinea: true },
			{ texto: "\x0C", fuente: "custom", type3: true },
			{ texto: "Conclusión", fuente: "unicode", type3: true },
		])).toEqual({
			estado: "texto extraído parcialmente",
			texto: "Introducción\n\nConclusión\n[se omitieron 3 fragmentos con fuente sin mapa Unicode]",
		});
	});

	it("elimina los demás controles C0 de fuentes no Type 3 y conserva tabuladores y saltos", () => {
		expect(clasificar([
			{ texto: "\x00A\x08\tB\x0B\x0C\r\nC\x0E\x1F", fuente: "estándar", type3: false },
			{ texto: "\tD\r\nE", fuente: "unicode", type3: true },
		])).toEqual({ estado: "texto extraído", texto: "A\tB\r\nC\tD\r\nE" });
	});
});

describe("extracción por página", () => {
	it("recorta 305 páginas a 300 y reutiliza la extracción durante una hora", async () => {
		const bytes = generarPdf(...Array<"vacía">(305).fill("vacía"));
		let guardada: Response | undefined;
		const cache = {
			match: vi.fn(async () => guardada?.clone()),
			put: vi.fn(async (_clave: string, respuesta: Response) => { guardada = respuesta; }),
		};
		vi.mocked(getDocumentProxy).mockClear();
		const resultado = await extraerPdf(bytes.slice(), cache);
		expect(resultado.texto).toContain("PDF recortado");
		expect(resultado.texto.match(/--- Página /g)).toHaveLength(300);
		expect(guardada?.headers.get("Cache-Control")).toContain("max-age=3600");
		expect(cache.put.mock.calls[0][0]).toMatch(/^https:\/\/cache.invalid\/pdf\/[a-f0-9]{64}$/);
		expect(await extraerPdf(bytes, cache)).toEqual(resultado);
		expect(getDocumentProxy).toHaveBeenCalledTimes(1);
	});

	it("reproduce los códigos C0 e imprimibles de una fuente Type 3 Custom sin ToUnicode", async () => {
		const { text } = await extractText(generarPdf("con mapa", "sin mapa", "solo códigos imprimibles"));
		expect(text[0]).toBe(textoCorrecto);
		expect(text[1]).toMatch(/[\x00-\x08\x0B\x0C\x0E-\x1F]/u);
		expect(text[2]).toMatch(/^[ -~]+$/u);
		expect(text[1].split("\n").slice(-1)).toEqual([text[2]]);
	});

	it("omite la misma fuente en páginas anteriores y posteriores a su primer control C0", async () => {
		expect(await extraerPdf(generarPdf("solo códigos imprimibles", "sin mapa", "solo códigos imprimibles"))).toEqual({
			texto: [1, 2, 3].map((pagina) => `--- Página ${pagina}/3 (texto no extraíble) ---\n${avisoFuente}`).join("\n\n"),
			tienePaginasIlegibles: true,
		});
	});

	it("conserva una Type 3 sin mapa si solo usa códigos imprimibles en el documento", async () => {
		const { text } = await extractText(generarPdf("solo códigos imprimibles"));
		expect(await extraerPdf(generarPdf("solo códigos imprimibles"))).toEqual({
			texto: "--- Página 1/1 (texto extraído) ---\n" + text[0],
			tienePaginasIlegibles: false,
		});
	});

	it("extrae con ToUnicode y avisa por página si falta en la fuente Type 3 Custom", async () => {
		expect(await extraerPdf(generarPdf("con mapa", "sin mapa", "mixta", "vacía"))).toEqual({
			texto: [
				"--- Página 1/4 (texto extraído) ---\n" + textoCorrecto,
				"--- Página 2/4 (texto no extraíble) ---\n" + avisoFuente,
				"--- Página 3/4 (texto extraído parcialmente) ---\n" + cabecera +
					"\n[se omitieron 13 fragmentos con fuente sin mapa Unicode]",
				"--- Página 4/4 (sin texto) ---\n[página sin texto]",
			].join("\n\n"),
			tienePaginasIlegibles: true,
		});
	});

	it("extrae una fuente CID con ToUnicode", async () => {
		expect(await extraerPdf(generarPdfCid("con mapa"))).toEqual({
			texto: "--- Página 1/1 (texto extraído) ---\n" + textoCorrecto,
			tienePaginasIlegibles: false,
		});
	});

	it("distingue una colección CID estándar que necesita un CMap externo", async () => {
		const mapasSolicitados: string[] = [];
		class CMapDePrueba {
			async fetch({ filename }: { filename: string }) {
				mapasSolicitados.push(filename);
				// Entradas de Adobe-Japan1-UCS2 utilizadas por «ABC ABC».
				return new TextEncoder().encode([
					"1 begincodespacerange <0000> <ffff> endcodespacerange",
					"1 beginbfchar <0001> <0020> endbfchar",
					"1 beginbfrange <0022> <0024> <0041> endbfrange",
				].join("\n"));
			}
		}
		const sinCMap = await extractText({
			data: generarPdfConCMapAdobe(),
			cMapUrl: undefined,
			useWorkerFetch: false,
		});
		const conCMap = await extractText({
			data: generarPdfConCMapAdobe(),
			BinaryDataFactory: CMapDePrueba,
			cMapPacked: false,
			useWorkerFetch: false,
		});
		expect(sinCMap.text).toEqual([""]);
		expect(conCMap.text).toEqual(["ABC ABC"]);
		expect(mapasSolicitados).toEqual(["Adobe-Japan1-UCS2"]);
	});

	it("devuelve completa una página con viñetas de uso privado y código", async () => {
		expect(await extraerPdf(generarPdfConCodigoYViñetas())).toEqual({
			texto: "--- Página 1/1 (texto extraído) ---\n" + codigoConViñetas,
			tienePaginasIlegibles: false,
		});
	});

	it("conserva el aviso global y el estado de cada página para un PDF sin texto", async () => {
		expect(await extraerPdf(generarPdf("vacía", "vacía"))).toEqual({
			texto: [
				"[PDF de 2 páginas sin texto extraíble: probablemente escaneado]",
				"--- Página 1/2 (sin texto) ---\n[página sin texto]",
				"--- Página 2/2 (sin texto) ---\n[página sin texto]",
			].join("\n\n"),
			tienePaginasIlegibles: false,
		});
	});
});

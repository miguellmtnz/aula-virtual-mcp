import { getDocumentProxy } from "unpdf";

const controlesC0 = /[\x00-\x08\x0B\x0C\x0E-\x1F]/gu;
const avisoFuente = "[página con texto no extraíble: la fuente no tiene mapa Unicode]";

type ItemPdf = { texto: string; fuente: string; type3: boolean; finDeLinea?: boolean };

// Las fuentes Type 3 con codificación Custom y sin /ToUnicode del PDF del aula
// dibujan glifos válidos, pero al extraer texto pdf.js devuelve sus códigos como
// caracteres C0 e imprimibles. Si solo usan códigos >= 0x20, esta detección no
// puede distinguirlas de una Type 3 legible y devuelve su texto.
export function obtenerFuentesSinMapa(items: readonly ItemPdf[]) {
	const fuentes = new Set<string>();
	for (const { texto, fuente, type3 } of items) {
		if (type3 && texto.replace(controlesC0, "") !== texto) fuentes.add(fuente);
	}
	return fuentes;
}

export function clasificarPagina(items: readonly ItemPdf[], fuentesSinMapa: ReadonlySet<string>) {
	let omitidos = 0;
	const fragmentos: string[] = [];
	for (const { texto, fuente, finDeLinea } of items) {
		if (texto && fuentesSinMapa.has(fuente)) {
			omitidos++;
		} else {
			fragmentos.push(texto.replace(controlesC0, ""));
		}
		if (finDeLinea) fragmentos.push("\n");
	}

	const texto = fragmentos.join("");
	if (omitidos === 0) {
		return { estado: texto.trim() ? "texto extraído" : "sin texto", texto };
	}
	if (!texto.trim()) {
		return { estado: "texto no extraíble", texto: avisoFuente };
	}
	return {
		estado: "texto extraído parcialmente",
		texto: `${texto.trimEnd()}\n[se omitieron ${omitidos} fragmentos con fuente sin mapa Unicode]`,
	};
}

const MAX_PAGINAS_PDF = 300;

export async function extraerPdf(bytes: Uint8Array, cache: Pick<Cache, "match" | "put"> | undefined = typeof caches !== "undefined" ? caches.default : undefined) {
	let clave: string | undefined;
	if (cache) {
		try {
			const hash = await crypto.subtle.digest("SHA-256", bytes);
			clave = "https://cache.invalid/pdf/" + Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, "0")).join("");
			const respuesta = await cache.match(clave);
			if (respuesta) {
				const datos = await respuesta.json<Awaited<ReturnType<typeof procesarPdf>>>();
				if (typeof datos?.texto === "string" && typeof datos.tienePaginasIlegibles === "boolean") return datos;
				console.warn("Entrada de caché PDF inválida");
			}
		} catch (error) {
			console.warn("Fallo al consultar la caché PDF", error);
		}
	}
	const resultado = await procesarPdf(bytes);
	if (cache && clave) {
		try {
			await cache.put(clave, Response.json(resultado, { headers: { "Cache-Control": "public, max-age=3600" } }));
		} catch (error) {
			console.warn("Fallo al guardar en la caché PDF", error);
		}
	}
	return resultado;
}

async function procesarPdf(bytes: Uint8Array) {
	const pdf = await getDocumentProxy(bytes);
	try {
		const itemsPorPagina: ItemPdf[][] = [];
		const fuentesSinMapa = new Set<string>();
		const limite = Math.min(pdf.numPages, MAX_PAGINAS_PDF);
		for (let numero = 1; numero <= limite; numero++) {
			const pagina = await pdf.getPage(numero);
			// La lista de operadores carga las fuentes en commonObjs para identificar esos items.
			await pagina.getOperatorList();
			const { items } = await pagina.getTextContent();
			const itemsPagina = items.flatMap((item) => {
				if (!("str" in item)) return [];
				const fuente = pagina.commonObjs.has(item.fontName) ? pagina.commonObjs.get(item.fontName) : undefined;
				return [{ texto: item.str, fuente: item.fontName, type3: fuente?.isType3Font === true, finDeLinea: item.hasEOL }];
			});
			itemsPorPagina.push(itemsPagina);
			for (const fuente of obtenerFuentesSinMapa(itemsPagina)) fuentesSinMapa.add(fuente);
			pagina.cleanup();
		}

		// El identificador de fuente es estable entre páginas. Clasificamos con
		// todas las fuentes detectadas, incluso si el primer C0 aparece más tarde.
		let tienePaginasIlegibles = false;
		let todasSinTexto = true;
		const paginas = itemsPorPagina.map((items, indice) => {
			const { estado, texto } = clasificarPagina(items, fuentesSinMapa);
			tienePaginasIlegibles ||= estado === "texto no extraíble" || estado === "texto extraído parcialmente";
			todasSinTexto &&= estado === "sin texto";
			const contenido = texto.trim() || "[página sin texto]";
			return `--- Página ${indice + 1}/${pdf.numPages} (${estado}) ---\n${contenido}`;
		});
		if (todasSinTexto) {
			paginas.unshift(`[PDF de ${limite} páginas sin texto extraíble: probablemente escaneado]`);
		}
		if (limite < pdf.numPages) {
			paginas.unshift(`[PDF recortado: solo se procesaron las primeras ${limite} de ${pdf.numPages} páginas]`);
		}
		return { texto: paginas.join("\n\n"), tienePaginasIlegibles };
	} finally {
		await pdf.loadingTask.destroy();
	}
}

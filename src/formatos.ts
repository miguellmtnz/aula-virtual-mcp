import { Inflate, strFromU8 } from "fflate";

export class FormatoError extends Error {}

export const MAX_ZIP_BYTES = 50 * 1024 * 1024;
export const MAX_ZIP_ENTRADAS = 2048;
const MAX_XML_BYTES = 16 * 1024 * 1024;
const MAX_XLSX_TEXTO = 16 * 1024 * 1024;

const office = [
	["word/document.xml", "docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
	["xl/workbook.xml", "xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
	["ppt/presentation.xml", "pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
] as const;

const mimeBinario: Readonly<Record<string, string>> = {
	pkt: "application/vnd.cisco.packettracer", doc: "application/msword",
	xls: "application/vnd.ms-excel", ppt: "application/vnd.ms-powerpoint",
	mp4: "video/mp4", webm: "video/webm", avi: "video/x-msvideo",
	png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml",
};

const utf8 = new TextDecoder("utf-8", { fatal: true });
const nombresUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const mimeTextual = /^(text\/|application\/(?:[\w.-]+\+)?(?:json|xml|javascript)(?:\s*;|$))/;
const extensionTextual = /^(txt|c|h|cpp|java|py|js|ts|csv|md|tex|m|sql|sh|xml|json|html|htm|css)$/;
type Entrada = { metodo: number; flags: number; inicio: number; comprimido: number; tamano: number };
type DirectorioZip = { inicio: number; fin: number; cantidad: number };
type ArchivoOffice = { tipo: "docx" | "xlsx" | "pptx"; mime: string; zip: Zip };
type Formato =
	| ArchivoOffice
	| { tipo: "pdf"; mime: string }
	| { tipo: "binario"; mime: string }
	| { tipo: "texto"; mime: string; texto: string; codificacion?: "windows-1252" };

function zipInvalido(): never {
	throw new FormatoError("Archivo ZIP inválido o con un formato de compresión no admitido.");
}

function directorioZip(v: DataView): DirectorioZip {
	let fin = v.byteLength - 22;
	const minimo = Math.max(0, fin - 0xffff);
	for (; fin >= minimo; fin--) {
		if (v.getUint32(fin, true) === 0x06054b50 && fin + 22 + v.getUint16(fin + 20, true) === v.byteLength) break;
	}
	if (fin < minimo) zipInvalido();
	const cantidad = v.getUint16(fin + 10, true);
	const inicio = v.getUint32(fin + 16, true);
	if (v.getUint32(fin + 4, true) !== 0 || v.getUint16(fin + 8, true) !== cantidad ||
		inicio + v.getUint32(fin + 12, true) !== fin) zipInvalido();
	return { inicio, fin, cantidad };
}

function* entradasZip(v: DataView, { inicio, fin, cantidad }: DirectorioZip) {
	let pos = inicio;
	for (let i = 0; i < cantidad; i++) {
		if (pos + 46 > fin || v.getUint32(pos, true) !== 0x02014b50) zipInvalido();
		const inicioNombre = pos + 46;
		const finNombre = inicioNombre + v.getUint16(pos + 28, true);
		const siguiente = finNombre + v.getUint16(pos + 30, true) + v.getUint16(pos + 32, true);
		if (siguiente > fin) zipInvalido();
		yield { pos, inicioNombre, finNombre };
		pos = siguiente;
	}
	if (pos !== fin) zipInvalido();
}

function nombreZip(bytes: Uint8Array): string {
	if (bytes.includes(0)) zipInvalido();
	try {
		return nombresUtf8.decode(bytes);
	} catch {
		// Conserva una clave distinta por nombre legado aunque no sea UTF-8.
		return "\0" + strFromU8(bytes, true);
	}
}

class Zip {
	readonly entradas = new Map<string, Entrada>();
	constructor(
		private readonly bytes: Uint8Array,
		private readonly vista: DataView,
		private readonly directorio: DirectorioZip,
	) {
		if (directorio.cantidad > MAX_ZIP_ENTRADAS) throw new FormatoError("El ZIP supera el límite de 2048 entradas.");

		// Se comprueba el presupuesto del archivo completo antes de inflar ninguna entrada.
		let total = 0;
		const v = vista;
		for (const { pos, inicioNombre, finNombre } of entradasZip(v, directorio)) {
			const tamano = v.getUint32(pos + 24, true);
			total += tamano;
			if (total > MAX_ZIP_BYTES) throw new FormatoError("El ZIP supera el límite de 50 MiB descomprimidos.");
			const nombre = nombreZip(bytes.subarray(inicioNombre, finNombre));
			if (this.entradas.has(nombre)) zipInvalido();
			this.entradas.set(nombre, {
				metodo: v.getUint16(pos + 10, true), flags: v.getUint16(pos + 8, true),
				inicio: v.getUint32(pos + 42, true), comprimido: v.getUint32(pos + 20, true), tamano,
			});
		}
	}

	lectorXml(): (nombre: string) => string {
		let restante = MAX_XML_BYTES;
		return (nombre) => {
			const entrada = this.entradas.get(nombre);
			if (!entrada) return "";
			restante -= entrada.tamano;
			if (restante < 0) throw new FormatoError("El XML de Office supera el límite de 16 MiB descomprimidos.");
			return this.xml(entrada);
		};
	}

	private xml(entrada: Entrada): string {
		const { metodo, flags, inicio, comprimido, tamano } = entrada;
		const v = this.vista;
		if (inicio + 30 > this.directorio.inicio || v.getUint32(inicio, true) !== 0x04034b50 ||
			v.getUint16(inicio + 8, true) !== metodo || (flags & 1) || (v.getUint16(inicio + 6, true) & 1)) zipInvalido();
		const datos = inicio + 30 + v.getUint16(inicio + 26, true) + v.getUint16(inicio + 28, true);
		const fin = datos + comprimido;
		if (fin > this.directorio.inicio) zipInvalido();
		try {
			if (metodo === 0) {
				if (comprimido !== tamano) zipInvalido();
				return utf8.decode(this.bytes.subarray(datos, fin));
			}
			if (metodo !== 8 || comprimido === 0) zipInvalido();

			const salida = new Uint8Array(tamano);
			let escrito = 0;
			const inflate = new Inflate((trozo: Uint8Array) => {
				// Los tamaños del directorio también son datos no confiables.
				if (escrito + trozo.length > tamano) {
					throw new FormatoError("El ZIP supera el tamaño descomprimido declarado.");
				}
				salida.set(trozo, escrito);
				escrito += trozo.length;
			});
			// La próxima salida del inflador queda acotada incluso si la entrada declara un tamaño falso.
			for (let pos = datos; pos < fin; pos += 1024) {
				const hasta = Math.min(pos + 1024, fin);
				inflate.push(this.bytes.subarray(pos, hasta), hasta === fin);
			}
			if (escrito !== tamano) zipInvalido();
			return utf8.decode(salida);
		} catch (error) {
			if (error instanceof FormatoError) throw error;
			throw new FormatoError("No se pudo descomprimir o leer el XML del archivo Office.");
		}
	}
}

function detectarZip(bytes: Uint8Array): ArchivoOffice | undefined {
	const vista = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	let directorio: DirectorioZip;
	let formato: (typeof office)[number] | undefined;
	try {
		directorio = directorioZip(vista);
		// Un ZIP genérico solo necesita metadatos. Busca las rutas OOXML sin indexar sus entradas.
		for (const { inicioNombre, finNombre } of entradasZip(vista, directorio)) {
			formato = office.find(([ruta]) => ruta.length === finNombre - inicioNombre && firma(bytes, ruta, inicioNombre));
			if (formato) break;
		}
	} catch (error) {
		if (!(error instanceof FormatoError)) throw error;
		return;
	}
	if (formato) {
		const [, tipo, mime] = formato;
		return { tipo, mime, zip: new Zip(bytes, vista, directorio) };
	}
}

function firma(bytes: Uint8Array, magic: string, offset = 0): boolean {
	if (bytes.length < offset + magic.length) return false;
	for (let i = 0; i < magic.length; i++) {
		if (bytes[offset + i] !== magic.charCodeAt(i)) return false;
	}
	return true;
}

function mimePorFirma(bytes: Uint8Array, extension: string): string | undefined {
	if (firma(bytes, "\x89PNG\r\n\x1a\n")) return "image/png";
	if (firma(bytes, "\xff\xd8\xff")) return "image/jpeg";
	if (firma(bytes, "GIF87a") || firma(bytes, "GIF89a")) return "image/gif";
	if (firma(bytes, "RIFF") && firma(bytes, "WEBP", 8)) return "image/webp";
	if (firma(bytes, "ftyp", 4)) return "video/mp4";
	if (firma(bytes, "\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1")) {
		return /^(doc|xls|ppt)$/.test(extension) ? mimeBinario[extension] : "application/x-ole-storage";
	}
}

export function detectarFormato(bytes: Uint8Array, mime: string, nombre: string): Formato {
	mime = mime.toLowerCase();
	const extension = /\.([^.]+)$/.exec(nombre.toLowerCase())?.[1] ?? "";
	const porExtension = Object.prototype.hasOwnProperty.call(mimeBinario, extension) ? mimeBinario[extension] : undefined;
	if (firma(bytes, "%PDF-")) return { tipo: "pdf", mime: "application/pdf" };
	if (firma(bytes, "PK\x03\x04") || firma(bytes, "PK\x05\x06") || firma(bytes, "PK\x06\x06")) {
		return detectarZip(bytes) ?? { tipo: "binario", mime: "application/zip" };
	}

	const detectado = mimePorFirma(bytes, extension) ?? porExtension;
	if (detectado || /^(image|audio|video)\//.test(mime)) {
		return { tipo: "binario", mime: detectado ?? mime };
	}
	const mimeTexto = mimeTextual.test(mime)
		? mime
		: /\.html?$/i.test(nombre) ? "text/html" : "text/plain";
	const utf16 = firma(bytes, "\xff\xfe") ? "utf-16le" : firma(bytes, "\xfe\xff") ? "utf-16be" : undefined;
	if (utf16) {
		return { tipo: "texto", mime: mimeTexto, texto: new TextDecoder(utf16).decode(bytes) };
	}
	if (!bytes.includes(0)) {
		try {
			return { tipo: "texto", mime: mimeTexto, texto: utf8.decode(bytes) };
		} catch {
			if (mimeTextual.test(mime) || extensionTextual.test(extension)) {
				const texto = new TextDecoder("windows-1252").decode(bytes);
				return { tipo: "texto", mime: mimeTexto, texto, codificacion: "windows-1252" };
			}
		}
	}
	return { tipo: "binario", mime: mime && !mimeTextual.test(mime) ? mime : "application/octet-stream" };
}

const entidadesXml = new Map([["amp", "&"], ["lt", "<"], ["gt", ">"], ["apos", "'"], ["quot", '"']]);

function decodificarXml(texto: string): string {
	return texto.replace(/&(#x[\da-fA-F]+|#\d+|amp|lt|gt|apos|quot);/g, (original, valor: string) => {
		if (!valor.startsWith("#")) return entidadesXml.get(valor) ?? original;
		const hex = valor.startsWith("#x");
		const codigo = Number.parseInt(valor.slice(hex ? 2 : 1), hex ? 16 : 10);
		return codigo > 0 && codigo <= 0x10ffff && !(codigo >= 0xd800 && codigo <= 0xdfff)
			? String.fromCodePoint(codigo) : original;
	});
}

type EventoXml =
	| { tipo: "texto"; texto: string }
	| { tipo: "abrir"; nombre: string; atributos: string }
	| { tipo: "cerrar"; nombre: string };

function* eventosXml(xml: string): Generator<EventoXml> {
	const cabecera = /<(\/?)([\w:.-]+)/y;
	const abiertas: string[] = [];
	let pos = 0;
	while (pos < xml.length) {
		const marca = xml.indexOf("<", pos);
		if (marca !== pos) {
			yield { tipo: "texto", texto: decodificarXml(xml.slice(pos, marca < 0 ? undefined : marca)) };
			if (marca < 0) break;
		}
		const cierre = xml.startsWith("<!--", marca) ? "-->" :
			xml.startsWith("<?", marca) ? "?>" : xml.startsWith("<![CDATA[", marca) ? "]]>" : "";
		if (cierre) {
			const inicio = marca + (cierre === "]]>" ? 9 : cierre === "?>" ? 2 : 4);
			const fin = xml.indexOf(cierre, inicio);
			if (fin < 0) throw new FormatoError("XML de Office inválido.");
			if (cierre === "]]>") yield { tipo: "texto", texto: xml.slice(inicio, fin) };
			pos = fin + cierre.length;
			continue;
		}
		if (xml.startsWith("<!", marca)) throw new FormatoError("El XML de Office contiene una declaración no admitida (DTD).");
		cabecera.lastIndex = marca;
		const tag = cabecera.exec(xml);
		if (!tag) throw new FormatoError("XML de Office inválido.");
		const [, cerrar, nombre] = tag;
		// El nombre y el resto de la etiqueta se recorren por separado, sin retroceso.
		const inicio = cabecera.lastIndex;
		let fin = inicio;
		let comilla = "";
		for (; fin < xml.length; fin++) {
			const caracter = xml[fin];
			if (caracter === "<") throw new FormatoError("XML de Office inválido.");
			if (comilla) {
				if (caracter === comilla) comilla = "";
			} else if (caracter === ">") {
				break;
			} else if (caracter === '"' || caracter === "'") {
				comilla = caracter;
			}
		}
		if (fin === xml.length) throw new FormatoError("XML de Office inválido.");
		const autocierre = xml[fin - 1] === "/";
		if (cerrar) {
			if (abiertas.pop() !== nombre) throw new FormatoError("XML de Office inválido.");
		} else {
			if (!autocierre) {
				if (abiertas.length >= 256) throw new FormatoError("El XML de Office supera el límite de anidamiento.");
				abiertas.push(nombre);
			}
			yield { tipo: "abrir", nombre, atributos: xml.slice(inicio, autocierre ? fin - 1 : fin) };
		}
		if (cerrar || autocierre) yield { tipo: "cerrar", nombre };
		pos = fin + 1;
	}
	if (abiertas.length) throw new FormatoError("XML de Office inválido.");
}

function atributosXml(atributos: string, ...claves: string[]): Map<string, string> {
	const pares = new Map<string, string>();
	const atributo = /\s+([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/y;
	const fin = atributos.trimEnd().length;
	while (atributo.lastIndex < fin) {
		const coincidencia = atributo.exec(atributos);
		if (!coincidencia) throw new FormatoError("Atributos de XML de Office inválidos.");
		const [, clave, doble, simple] = coincidencia;
		if (claves.includes(clave)) pares.set(clave, decodificarXml(doble ?? simple));
	}
	return pares;
}

function extraerDocx(xml: string): string {
	const lineas: string[] = [];
	const filas: Array<{ celdas: string[]; parrafos: string[] }> = [];
	const parrafos: Array<{ texto: string; interrumpido: boolean }> = [];
	let enTexto = false;
	let tabulaciones = 0;
	for (const evento of eventosXml(xml)) {
		const parrafo = parrafos[parrafos.length - 1];
		if (evento.tipo === "texto") {
			if (enTexto && parrafo) parrafo.texto += evento.texto;
			continue;
		}
		const abrir = evento.tipo === "abrir";
		const fila = filas[filas.length - 1];
		const destino = fila?.parrafos ?? lineas;
		if (abrir && parrafo && (evento.nombre === "w:p" || evento.nombre === "w:tr")) {
			if (parrafo.texto) destino.push(parrafo.texto);
			parrafo.texto = "";
			parrafo.interrumpido = true;
		}
		switch (evento.nombre) {
			case "w:t": enTexto = abrir; break;
			case "w:tabs": tabulaciones += abrir ? 1 : -1; break;
			case "w:tab": if (abrir && parrafo && !tabulaciones) parrafo.texto += "\t"; break;
			case "w:br": if (abrir && parrafo) parrafo.texto += "\n"; break;
			case "w:p":
				if (abrir) parrafos.push({ texto: "", interrumpido: false });
				else if (parrafo) {
					parrafos.pop();
					if (parrafo.texto || !parrafo.interrumpido) destino.push(parrafo.texto);
				}
				break;
			case "w:tr":
				if (abrir) filas.push({ celdas: [], parrafos: [] });
				else if (fila) {
					filas.pop();
					(filas[filas.length - 1]?.parrafos ?? lineas).push(fila.celdas.join("\t"));
				}
				break;
			case "w:tc":
				if (!abrir && fila) {
					fila.celdas.push(fila.parrafos.join("\n"));
					fila.parrafos.length = 0;
				}
				break;
		}
	}
	return lineas.join("\n");
}

function* gruposTexto(xml: string, grupo: string, texto: string, prefijoOpcional = ""): Generator<string> {
	let enTexto = false;
	let valor = "";
	for (const evento of eventosXml(xml)) {
		if (evento.tipo === "texto") {
			if (enTexto) valor += evento.texto;
			continue;
		}
		const nombre = prefijoOpcional && evento.nombre.startsWith(prefijoOpcional)
			? evento.nombre.slice(prefijoOpcional.length) : evento.nombre;
		if (nombre === texto) {
			enTexto = evento.tipo === "abrir";
		}
		if (evento.tipo === "cerrar" && nombre === grupo) {
			yield valor;
			valor = "";
		}
	}
}

function partesNumeradas(zip: Zip, patron: RegExp) {
	return Array.from(zip.entradas.keys()).flatMap((ruta) => {
		const coincidencia = patron.exec(ruta);
		return coincidencia ? [{ ruta, numero: Number(coincidencia[1]) }] : [];
	}).sort((a, b) => a.numero - b.numero);
}

function hojas(zip: Zip, leerXml: (nombre: string) => string): Array<{ ruta: string; nombre: string }> {
	const relaciones = new Map<string, string>();
	for (const evento of eventosXml(leerXml("xl/_rels/workbook.xml.rels"))) {
		if (evento.tipo !== "abrir" || evento.nombre !== "Relationship") continue;
		const atributos = atributosXml(evento.atributos, "Id", "Target", "TargetMode");
		const id = atributos.get("Id");
		const destino = atributos.get("Target")?.replace(/^\/?xl\//, "");
		if (id && destino && atributos.get("TargetMode") !== "External" && zip.entradas.has("xl/" + destino)) {
			relaciones.set(id, "xl/" + destino);
		}
	}

	const numeradas = partesNumeradas(zip, /^xl\/worksheets\/sheet(\d+)\.xml$/);
	const resultado: Array<{ ruta: string; nombre: string }> = [];
	const incluidas = new Set<string>();
	let indice = 0;
	for (const evento of eventosXml(leerXml("xl/workbook.xml"))) {
		if (evento.tipo !== "abrir" || !["sheet", "x:sheet"].includes(evento.nombre)) continue;
		const atributos = atributosXml(evento.atributos, "r:id", "name");
		const id = atributos.get("r:id");
		const ruta = relaciones.size && id ? relaciones.get(id) : numeradas[indice]?.ruta;
		indice++;
		if (ruta && !incluidas.has(ruta)) {
			incluidas.add(ruta);
			resultado.push({ ruta, nombre: atributos.get("name") ?? String(indice) });
		}
	}
	return indice ? resultado : numeradas.map(({ ruta, numero }) => ({ ruta, nombre: String(numero) }));
}

function columna(referencia: string | undefined, siguiente: number): number {
	const letras = referencia?.match(/^([A-Z]{1,3})[1-9]\d*$/)?.[1];
	if (!letras) return siguiente;
	let indice = 0;
	for (const letra of letras) indice = indice * 26 + letra.charCodeAt(0) - 64;
	return Math.max(siguiente, indice - 1);
}

function extraerXlsx(zip: Zip, leerXml: (nombre: string) => string): string {
	const compartidas = Array.from(gruposTexto(leerXml("xl/sharedStrings.xml"), "si", "t", "x:"));
	const secciones: string[] = [];
	let restante = MAX_XLSX_TEXTO;
	for (const { ruta, nombre } of hojas(zip, leerXml)) {
		const lineas = [`--- Hoja ${nombre} ---`];
		let fila = "";
		let siguiente = 0;
		let indice = 0;
		let tipo: string | undefined;
		let valor = "";
		let enValor = false;
		for (const evento of eventosXml(leerXml(ruta))) {
			if (evento.tipo === "texto") {
				if (enValor) valor += evento.texto;
				continue;
			}
			const abrir = evento.tipo === "abrir";
			switch (evento.nombre.replace(/^x:/, "")) {
				case "row":
					if (!abrir) {
						lineas.push(fila);
						fila = "";
						siguiente = 0;
						if (--restante < 0) throw new FormatoError("El texto del libro Excel supera el límite de extracción.");
					}
					break;
				case "v": enValor = abrir; break;
				case "t": if (tipo === "inlineStr") enValor = abrir; break;
				case "c":
					if (evento.tipo === "abrir") {
						const atributos = atributosXml(evento.atributos, "t", "r");
						tipo = atributos.get("t");
						indice = columna(atributos.get("r"), siguiente);
						valor = "";
					} else {
						const contenido = tipo === "s" ? compartidas[Number.parseInt(valor, 10)] ?? "" :
							tipo === "b" ? (valor === "1" ? "TRUE" : "FALSE") : valor;
						const separadores = indice - siguiente + Number(siguiente > 0);
						restante -= contenido.length + separadores;
						if (restante < 0) throw new FormatoError("El texto del libro Excel supera el límite de extracción.");
						fila += "\t".repeat(separadores) + contenido;
						siguiente = indice + 1;
					}
					break;
			}
		}
		secciones.push(lineas.join("\n"));
	}
	return secciones.join("\n\n");
}

export function extraerOffice({ tipo, zip }: ArchivoOffice): string {
	const leerXml = zip.lectorXml();
	switch (tipo) {
		case "docx": return extraerDocx(leerXml("word/document.xml"));
		case "xlsx": return extraerXlsx(zip, leerXml);
		case "pptx":
			return partesNumeradas(zip, /^ppt\/slides\/slide([1-9]\d*)\.xml$/)
				.map(({ ruta, numero }) => [
					`--- Diapositiva ${numero} ---`, ...gruposTexto(leerXml(ruta), "a:p", "a:t"),
				].join("\n")).join("\n\n");
	}
}

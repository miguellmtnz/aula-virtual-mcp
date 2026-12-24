import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { detectarFormato, extraerOffice, MAX_ZIP_BYTES, MAX_ZIP_ENTRADAS } from "../src/formatos";

const mimeDocx = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const documento = '<w:document xmlns:w="urn:word"><w:body>' +
	'<w:p><w:r><w:t>Primero &amp; café</w:t></w:r><w:r><w:t> con leche</w:t></w:r></w:p>' +
	'<w:p><w:r><w:t>Segundo</w:t></w:r></w:p>' +
	'<w:tbl><w:tr><w:tc><w:p><w:t>A1</w:t></w:p></w:tc><w:tc><w:p><w:t>B1</w:t></w:p></w:tc></w:tr>' +
	'<w:tr><w:tc><w:p><w:t>A2</w:t></w:p></w:tc><w:tc><w:p><w:t>B2</w:t></w:p></w:tc></w:tr></w:tbl>' +
	'<w:p><w:t>Después &#x1F680;</w:t></w:p></w:body></w:document>';

function archivo(entradas: Record<string, string>) {
	return zipSync(Object.fromEntries(Object.entries(entradas).map(([nombre, xml]) => [nombre, strToU8(xml)])));
}

function extraer(bytes: Uint8Array, mime = "", nombre = ""): string {
	const formato = detectarFormato(bytes, mime, nombre);
	if (formato.tipo === "docx" || formato.tipo === "pptx" || formato.tipo === "xlsx") return extraerOffice(formato);
	throw new Error(`Se esperaba un formato Office, se detectó ${formato.tipo}`);
}

describe("detección y extracción de recursos", () => {
	it("detecta PDF solo por firma y valida UTF-8 antes de aceptar texto", () => {
		expect(detectarFormato(strToU8("%PDF-1.6"), "text/plain", "desconocido")).toEqual({
			tipo: "pdf", mime: "application/pdf",
		});
		expect(detectarFormato(strToU8("hola"), "application/pdf", "falso.pdf").tipo).toBe("texto");
		expect(detectarFormato(strToU8("<tema>Qué tal</tema>"), "application/xml", "tema.xml")).toEqual({
			tipo: "texto", mime: "application/xml", texto: "<tema>Qué tal</tema>",
		});
		expect(detectarFormato(Uint8Array.of(0xc3, 0x28), "", "datos.bin").tipo).toBe("binario");
		expect(detectarFormato(Uint8Array.of(65, 0, 66), "text/plain", "falso.txt").tipo).toBe("binario");
	});

	it("detecta Windows-1252 por MIME o extensión y UTF-16 por BOM", () => {
		const bytes = Uint8Array.of(0x61, 0xf1, 0x6f);
		const esperado = { tipo: "texto", texto: "año", codificacion: "windows-1252" };
		expect(detectarFormato(bytes, "text/x-c", "tema.c")).toMatchObject(esperado);
		expect(detectarFormato(bytes, "", "tema.C")).toMatchObject(esperado);
		expect(detectarFormato(bytes, "application/json", "datos")).toMatchObject(esperado);
		for (const bom of [[255, 254, 97, 0], [254, 255, 0, 97]]) {
			expect(detectarFormato(Uint8Array.from(bom), "", "tema.txt")).toMatchObject({ tipo: "texto", texto: "a" });
		}
	});

	it("detecta ZIP genérico y otros binarios incluso si el MIME indica texto", () => {
		expect(detectarFormato(archivo({ "texto.xml": "<p>Texto</p>" }), mimeDocx, "falso.docx")).toEqual({
			tipo: "binario", mime: "application/zip",
		});
		expect(detectarFormato(strToU8("GIF89a"), "text/plain", "desconocido")).toEqual({
			tipo: "binario", mime: "image/gif",
		});
		expect(detectarFormato(Uint8Array.of(0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1), "", "antiguo.xls"))
			.toEqual({ tipo: "binario", mime: "application/vnd.ms-excel" });
	});

	it("clasifica DOCX por su entrada y conserva párrafos y filas en orden", () => {
		const bytes = archivo({ "word/document.xml": documento });
		expect(detectarFormato(bytes, mimeDocx, "práctica.docx").tipo).toBe("docx");
		expect(extraer(bytes, mimeDocx, "práctica.docx")).toBe("Primero & café con leche\nSegundo\nA1\tB1\nA2\tB2\nDespués 🚀");
	});

	it("conserva el orden del texto alrededor de cuadros anidados y solo emite las tabulaciones de contenido", () => {
		const xml = '<w:p><w:pPr><w:tabs><w:tab w:pos="420"/></w:tabs></w:pPr>' +
			'<w:r><w:t>Antes</w:t></w:r><w:r><w:drawing><w:txbxContent>' +
			'<w:p><w:t>Caja</w:t></w:p><w:p><w:t>Otro párrafo</w:t></w:p>' +
			'</w:txbxContent></w:drawing></w:r><w:r><w:t>Después</w:t><w:tab/><w:t>Fin</w:t></w:r></w:p>' +
			'<w:p><w:txbxContent><w:p><w:t>Solo una vez</w:t></w:p></w:txbxContent></w:p>';
		expect(extraer(archivo({ "word/document.xml": xml }))).toBe("Antes\nCaja\nOtro párrafo\nDespués\tFin\nSolo una vez");
	});

	it("extrae las diapositivas en orden numérico con su encabezado", () => {
		const slide = (parrafos: string[][]) => '<p:sld xmlns:p="urn:p" xmlns:a="urn:a">' +
			parrafos.map((runs) => "<a:p>" + runs.map((run) => `<a:r><a:t>${run}</a:t></a:r>`).join("") + "</a:p>").join("") +
			"</p:sld>";
		const bytes = archivo({
			"ppt/presentation.xml": '<p:presentation xmlns:p="urn:p"/>',
			"ppt/slides/slide10.xml": slide([["Diez"]]),
			"ppt/slides/slide2.xml": slide([["Dos &lt; tr", "es"], ["Otro párrafo"]]),
		});
		expect(extraer(bytes)).toBe("--- Diapositiva 2 ---\nDos < tres\nOtro párrafo\n\n--- Diapositiva 10 ---\nDiez");
	});

	it("respeta el nombre y orden del libro, cadenas compartidas, celdas vacías y valores inline", () => {
		const bytes = archivo({
			"xl/workbook.xml": '<workbook xmlns:r="urn:r"><sheets><sheet name="Datos &amp; notas" r:id="rId2"/><sheet name="Resumen" r:id="rId1"/></sheets></workbook>',
			"xl/_rels/workbook.xml.rels": '<Relationships><Relationship Id="rId1" Target="/xl/worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/></Relationships>',
			"xl/sharedStrings.xml": '<sst><si><r><t>Hola</t></r><r><t> mundo</t></r></si></sst>',
			"xl/worksheets/sheet1.xml": '<worksheet><sheetData><row><c t="b"><v>1</v></c></row></sheetData></worksheet>',
			"xl/worksheets/sheet2.xml": '<worksheet><sheetData><row><c r="A1" t="s"><v>0</v></c><c r="C1"><v>42</v></c></row>' +
				'<row><c r="B2" t="inlineStr"><is><t>Adiós</t></is></c></row></sheetData></worksheet>',
		});
		expect(extraer(bytes)).toBe("--- Hoja Datos & notas ---\nHola mundo\t\t42\n\tAdiós\n\n--- Hoja Resumen ---\nTRUE");
	});

	it("extrae una sola vez una ruta de hoja, aunque el libro repita o cambie su identificador de relación", () => {
		const bytes = archivo({
			"xl/workbook.xml": '<workbook><sheet name="Primera" r:id="rId1"/>' +
				'<sheet name="Repetida" r:id="rId1"/><sheet name="Alias" r:id="rId2"/></workbook>',
			"xl/_rels/workbook.xml.rels": '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/>' +
				'<Relationship Id="rId2" Target="/xl/worksheets/sheet1.xml"/></Relationships>',
			"xl/worksheets/sheet1.xml": "<worksheet><!-- Hoja sin celdas --></worksheet>",
		});
		expect(extraer(bytes)).toBe("--- Hoja Primera ---");
	});

	it("acepta un archivo Office de más de 16 MiB con poco XML", () => {
		const bytes = zipSync({
			"word/document.xml": strToU8(documento),
			"word/media/imagen.png": [new Uint8Array(17 * 1024 * 1024), { level: 0 }],
		});
		expect(bytes.length).toBeGreaterThan(16 * 1024 * 1024);
		expect(extraer(bytes)).toContain("Primero & café con leche");
	});

	it("rechaza un ZIP de Office por tamaño total o cantidad de entradas antes de extraer", () => {
		const grande = new Uint8Array(MAX_ZIP_BYTES / 2);
		const bomba = zipSync({ "word/document.xml": strToU8(documento), "a.bin": grande, "b.bin": grande });
		expect(() => extraer(bomba)).toThrow(/límite de 50 MiB/);
		const entradas = Object.fromEntries(Array.from({ length: MAX_ZIP_ENTRADAS },
			(_, i) => [`f${i}`, new Uint8Array()]));
		const demasiadas = zipSync({ ...entradas, "word/document.xml": strToU8(documento) });
		expect(() => detectarFormato(demasiadas, "", "")).toThrow(/límite de 2048 entradas/);
	});

	it("acota el total de XML leído sin contar medios en ese presupuesto", () => {
		const slide = "<a:p><!--" + " ".repeat(8 * 1024 * 1024) + "--></a:p>";
		const bytes = archivo({
			"ppt/presentation.xml": "<p:presentation/>",
			"ppt/slides/slide1.xml": slide,
			"ppt/slides/slide2.xml": slide,
		});
		expect(() => extraer(bytes)).toThrow(/XML de Office supera el límite de 16 MiB/);
	});

	it("devuelve un ZIP genérico como binario aunque exceda el límite de entradas, esté truncado o sea ZIP64", () => {
		const entradas = Object.fromEntries(Array.from({ length: MAX_ZIP_ENTRADAS + 1 },
			(_, i) => [`f${i}`, new Uint8Array()]));
		const bytes = archivo({ a: "" });
		const zip64 = new Uint8Array(56 + 20 + 22);
		const registros = new DataView(zip64.buffer);
		registros.setUint32(0, 0x06064b50, true); // Fin del directorio ZIP64.
		registros.setBigUint64(4, 44n, true);
		registros.setUint16(12, 45, true);
		registros.setUint16(14, 45, true);
		registros.setUint32(56, 0x07064b50, true); // Localizador del registro ZIP64.
		registros.setUint32(72, 1, true);
		registros.setUint32(76, 0x06054b50, true);
		registros.setUint32(92, 0xffffffff, true);
		for (const zip of [zipSync(entradas), bytes.subarray(0, bytes.length - 1), zip64]) {
			expect(detectarFormato(zip, "", "archivo.zip")).toEqual({ tipo: "binario", mime: "application/zip" });
		}
	});

	it("distingue nombres legados con bytes que no forman UTF-8", () => {
		const bytes = archivo({ a: "", b: "", "word/document.xml": documento });
		const vista = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		const directorio = vista.getUint32(bytes.length - 6, true);
		const segundo = directorio + 47;
		bytes[vista.getUint32(directorio + 42, true) + 30] = 0x82;
		bytes[vista.getUint32(segundo + 42, true) + 30] = 0x83;
		bytes[directorio + 46] = 0x82;
		bytes[segundo + 46] = 0x83;
		expect(extraer(bytes)).toContain("Primero & café con leche");
	});

	it("rechaza etiquetas y atributos malformados con nombres largos", () => {
		const nombre = "a".repeat(2 * 1024 * 1024);
		expect(() => extraer(archivo({ "word/document.xml": "<" + nombre }))).toThrow(/XML de Office inválido/);
		expect(() => extraer(archivo({
			"xl/workbook.xml": "<workbook/>",
			"xl/worksheets/sheet1.xml": `<row><c ${nombre}><v>1</v></c></row>`,
		}))).toThrow(/Atributos de XML de Office inválidos/);
	});

	it("comprueba también la salida efectiva cuando el tamaño declarado es incorrecto", () => {
		const bytes = archivo({ "word/document.xml": documento });
		const vista = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		const directorio = vista.getUint32(bytes.length - 6, true);
		vista.setUint32(directorio + 24, 1, true);
		expect(() => extraer(bytes)).toThrow(/tamaño descomprimido declarado/);
	});

	it("rechaza las declaraciones DTD y solo decodifica entidades XML predefinidas y numéricas", () => {
		const dtd = '<!DOCTYPE w:document [<!ENTITY xxe SYSTEM "file:///secreto">]>';
		expect(() => extraer(archivo({ "word/document.xml": dtd + documento }))).toThrow(/DTD/);
		const xml = '<w:p><w:t>&amp;lt; &externa; <![CDATA[<literal>]]></w:t></w:p>';
		expect(extraer(archivo({ "word/document.xml": xml }))).toBe("&lt; &externa; <literal>");
	});
});

import { strToU8 } from "fflate";

export const textoCorrecto = "¡Práctica de extracción con tildes!\nEsta práctica se corrige en clase.\nSe lee.";
export const cabecera = "Enunciado de la práctica";
export const codigoConViñetas = [
	"\uF0B7 Router",
	"\uF0B7 Router \uF0B7 Switch",
	"Router \uF0B7 Switch \uF0B7 Hub",
	"\uF0A7\uF0A7 Nota",
	"\uF0A7",
	"\uF0B7",
	"\uF0B7",
	"\uF0B7",
	"\uF0B7",
	"Sí",
	'printf("%d\\n", x);',
	"while(*d++=*s++);",
	"if(a<=-1){",
	"a[i] = b[j+1];",
].join("\n");

function crearCodificacion(texto: string, codigoEn: (i: number) => number) {
	const alfabeto = [...new Set(texto.replace(/\s/gu, ""))];
	return new Map([[" ", 32], ...alfabeto.map((caracter, i) => [caracter, codigoEn(i)] as const)]);
}

const codificacionMixta = crearCodificacion(textoCorrecto, (i) => i < 9 ? i : 35 + i - 9);

type Pagina = "con mapa" | "sin mapa" | "mixta" | "solo códigos imprimibles" | "vacía";

export function generarPdf(...paginas: Pagina[]) {
	return construirPdf("Type3", paginas);
}

export function generarPdfConCodigoYViñetas() {
	const codificacion = crearCodificacion(codigoConViñetas, (i) => 33 + i);
	return construirPdf("Type3", ["con mapa"], codigoConViñetas, codificacion);
}

export function generarPdfCid(...paginas: Pagina[]) {
	return construirPdf("CID", paginas);
}

export function generarPdfConCMapAdobe() {
	return construirPdf("Adobe", ["sin mapa"]);
}

function construirPdf(tipo: "Type3" | "CID" | "Adobe", paginas: Pagina[], texto = textoCorrecto, codificacion = codificacionMixta) {
	const objetos: string[] = [];
	const objeto = (cuerpo: string) => {
		objetos.push(cuerpo);
		return `${objetos.length} 0 R`;
	};
	const flujo = (contenido: string) => objeto(`<< /Length ${contenido.length} >>\nstream\n${contenido}\nendstream`);
	const hex = (n: number, longitud: number) => n.toString(16).padStart(longitud, "0");

	const catalogo = objeto("<< /Type /Catalog /Pages 2 0 R >>");
	objeto("");
	const helvetica = objeto("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
	const anchoCodigo = tipo === "Type3" ? 2 : 4;
	const mapa = flujo([
		"/CIDInit /ProcSet findresource begin 12 dict begin begincmap",
		"/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def",
		"/CMapName /PruebaUnicode def /CMapType 2 def",
		`1 begincodespacerange <${"0".repeat(anchoCodigo)}> <${"f".repeat(anchoCodigo)}> endcodespacerange`,
		`${codificacion.size} beginbfchar`,
		...[...codificacion].map(([caracter, codigo]) => `<${hex(codigo, anchoCodigo)}> <${hex(caracter.charCodeAt(0), 4)}>`),
		"endbfchar endcmap CMapName currentdict /CMap defineresource pop end end",
	].join("\n"));

	let fuente: string;
	if (tipo === "Type3") {
		const glifos = [...codificacion].map(([caracter, codigo], i) => ({
			codigo,
			nombre: `/glifo${i}`,
			dibujo: flujo(`600 0 d0 BT /H 800 Tf <${hex(caracter.charCodeAt(0) > 255 ? 0x95 : caracter.charCodeAt(0), 2)}> Tj ET`),
		}));
		const primero = Math.min(...codificacion.values());
		const ultimo = Math.max(...codificacion.values());
		fuente = [
			"/Type /Font /Subtype /Type3 /FontBBox [0 -200 600 900] /FontMatrix [.001 0 0 .001 0 0]",
			`/Resources << /Font << /H ${helvetica} >> >>`,
			`/CharProcs << ${glifos.map(({ nombre, dibujo }) => `${nombre} ${dibujo}`).join(" ")} >>`,
			`/Encoding << /Type /Encoding /BaseEncoding /WinAnsiEncoding /Differences [${glifos.map(({ codigo, nombre }) => `${codigo} ${nombre}`).join(" ")}] >>`,
			`/FirstChar ${primero} /LastChar ${ultimo} /Widths [${"600 ".repeat(ultimo - primero + 1)}]`,
		].join("\n");
	} else {
		const coleccion = tipo === "Adobe" ? "Japan1" : "Identity";
		const descriptor = objeto("<< /Type /FontDescriptor /FontName /ABCDEE+Prueba /Flags 4 /FontBBox [0 -200 600 900] /Ascent 900 /Descent -200 /CapHeight 700 /ItalicAngle 0 /StemV 80 >>");
		const cid = objeto([
			"<< /Type /Font /Subtype /CIDFontType2 /BaseFont /ABCDEE+Prueba",
			`/CIDSystemInfo << /Registry (Adobe) /Ordering (${coleccion}) /Supplement 0 >>`,
			`/FontDescriptor ${descriptor} /CIDToGIDMap /Identity /DW 600 >>`,
		].join("\n"));
		fuente = `/Type /Font /Subtype /Type0 /BaseFont /ABCDEE+Prueba /Encoding /Identity-H /DescendantFonts [${cid}]`;
	}
	const conMapa = objeto(`<< ${fuente} /ToUnicode ${mapa} >>`);
	const sinMapa = objeto(`<< ${fuente} >>`);

	const mensaje = (tipo === "Adobe" ? "ABC ABC" : texto).split("\n").map((linea) => [...linea].map((caracter) => {
		const codigo = tipo === "Adobe" ? caracter.charCodeAt(0) - 31 : codificacion.get(caracter)!;
		return hex(codigo, anchoCodigo);
	}).join(""));
	const hojas = paginas.map((pagina) => {
		const font = pagina === "con mapa" ? conMapa : sinMapa;
		const recursos = `<< /Font << /F ${font} /H ${helvetica} >> >>`;
		const cabeceraPdf = [...cabecera].map((caracter) => hex(caracter.charCodeAt(0), 2)).join("");
		const encabezado = pagina === "mixta" ? `/H 16 Tf <${cabeceraPdf}> Tj 0 -25 Td ` : "";
		// La última línea solo usa códigos >= 0x20, con la misma fuente que las otras líneas.
		const lineas = pagina === "solo códigos imprimibles" ? mensaje.slice(-1) : mensaje;
		const altura = 190 + lineas.length * 25;
		const contenido = flujo(pagina === "vacía" ? "" :
			`BT 30 ${altura - 40} Td ${encabezado}/F 16 Tf <${lineas.join("> Tj 0 -25 Td <")}> Tj ET`);
		return objeto(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 ${altura}] /Resources ${recursos} /Contents ${contenido} >>`);
	});
	objetos[1] = `<< /Type /Pages /Kids [${hojas.join(" ")}] /Count ${hojas.length} >>`;

	// Los objetos se serializan en ASCII para que los índices sean offsets de bytes.
	let pdf = "%PDF-1.4\n";
	const xref = objetos.map((cuerpo, i) => {
		const offset = pdf.length;
		pdf += `${i + 1} 0 obj\n${cuerpo}\nendobj\n`;
		return `${String(offset).padStart(10, "0")} 00000 n \n`;
	});
	const inicioXref = pdf.length;
	pdf += `xref\n0 ${objetos.length + 1}\n0000000000 65535 f \n${xref.join("")}`;
	pdf += `trailer\n<< /Size ${objetos.length + 1} /Root ${catalogo} >>\nstartxref\n${inicioXref}\n%%EOF\n`;
	return strToU8(pdf);
}

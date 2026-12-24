export function textoPlanoAHtml(texto: string): string {
	const escapado = texto.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;").replace(/'/g, "&#39;")
		.replace(/\r\n?/g, "\n");
	const lineas = escapado.replace(/[ \t]+/g, (espacios, inicio) => {
		if (espacios === " " && inicio > 0 && escapado[inicio - 1] !== "\n") return " ";
		return "&nbsp;".repeat(espacios.replace(/\t/g, "    ").length);
	});
	const html = lineas.replace(/\n(?:(?:&nbsp;)*\n)+/g, separador => {
		const saltos = separador.match(/\n/g)!.length;
		return "</p><p>" + "<br>".repeat(saltos - 2);
	});
	return `<p>${html.replace(/\n/g, "<br>")}</p>`;
}

export function longitudUtf8(texto: string): number {
	let bytes = 0;
	for (const caracter of texto) {
		const codigo = caracter.codePointAt(0)!;
		if (codigo <= 0x7f) bytes++;
		else if (codigo <= 0x7ff) bytes += 2;
		else if (codigo <= 0xffff) bytes += 3;
		else bytes += 4;
	}
	return bytes;
}

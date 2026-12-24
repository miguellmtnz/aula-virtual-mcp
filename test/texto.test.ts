import { expect, it } from "vitest";
import { longitudUtf8, textoPlanoAHtml } from "../src/texto";

it("conserva los saltos y la sangría del código y escapa el HTML", () => {
	expect(textoPlanoAHtml("#include <stdio.h>\nint main(){\n    return 0;\n}")).toBe(
		"<p>#include &lt;stdio.h&gt;<br>int main(){<br>&nbsp;&nbsp;&nbsp;&nbsp;return 0;<br>}</p>",
	);
	expect(textoPlanoAHtml("a & b")).toBe("<p>a &amp; b</p>");
	expect(textoPlanoAHtml("'\"\r\n\r\n  hola")).toBe("<p>&#39;&quot;</p><p>&nbsp;&nbsp;hola</p>");
});

it("conserva la sangría mixta, las columnas y las líneas en blanco adicionales", () => {
	expect(textoPlanoAHtml("a\n \t b  c\td\n\n\n\nfin")).toBe(
		"<p>a<br>" + "&nbsp;".repeat(6) + "b&nbsp;&nbsp;c" + "&nbsp;".repeat(4) + "d</p><p><br><br>fin</p>",
	);
});

it("cuenta los bytes UTF-8 como TextEncoder, incluidos los sustitutos aislados", () => {
	const texto = "año€😀\ud800";
	expect(longitudUtf8(texto)).toBe(new TextEncoder().encode(texto).length);
});

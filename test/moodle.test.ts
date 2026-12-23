import { describe, expect, it } from "vitest";
import { htmlToText } from "../src/moodle";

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

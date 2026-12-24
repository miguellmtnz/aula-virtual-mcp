import { expect, it } from "vitest";
import { marcarRespuestas, transformarRevision } from "../src/cuestionarios";

const attempt = { id: 8, quiz: 3, attempt: 1, state: "finished" };

it("marca cada control en su posición, incluida la primera opción de Cloze", () => {
	const html = '<input type="radio" checked> A <input type="radio"> B ' +
		'Antes <select><option value="0" selected>Uno</option><option>Dos</option></select> entre ' +
		'<select><option>Otro</option></select> después <input type="text" value="42"><input type="hidden" value="secreto">';
	expect(marcarRespuestas(html)).toBe("[X] A [ ] B Antes [elegido: Uno] entre [sin elegir] después [respuesta: 42]");
});

it("marca casillas, campos vacíos, números y ensayos", () => {
	const html = '<input type="checkbox" checked="checked"><input type="checkbox">' +
		'<input type="number" value="0"><input type="text" value=""><input type="number"><textarea>A &amp; B</textarea>';
	expect(marcarRespuestas(html)).toBe("[X][ ][respuesta: 0][sin respuesta][sin respuesta][respuesta: A &amp; B]");
});

it("quita la bandera y separa la respuesta correcta de la retroalimentación", () => {
	const { preguntas } = transformarRevision({ attempt, questions: [{
		html: '<div class="info">Pregunta 1. Se puntúa sobre 1</div><div class="qtext">¿Cuál?</div>' +
			'<div class="questionflag"><div><input type="checkbox">Marcar pregunta</div></div>' +
			'<input type="checkbox" checked> X' +
			'<div class="outcome"><div class="feedback"><div class="specificfeedback">Revisa el tema</div>' +
			'<div class="rightanswer">La respuesta correcta es: X</div></div></div>',
	}] });
	expect(preguntas[0].texto).not.toContain("Marcar pregunta");
	expect(preguntas[0].texto).toContain("[X] X");
	expect(preguntas[0].texto).toBe("¿Cuál?\n[X] X");
	expect(preguntas[0].retroalimentacion).toBe("Revisa el tema");
	expect(preguntas[0].respuesta_correcta).toBe("La respuesta correcta es: X");
});

it("conserva los bloques completos cuando coinciden fragmentos de texto", () => {
	const { preguntas } = transformarRevision({ attempt, questions: [{
		html: '<div class="generalfeedback">Incorrecto. Revisa el tema</div>' +
			'<div class="specificfeedback">Incorrecto</div><div class="comment"><div>Lee el capítulo</div>Dos</div>',
	}] });
	expect(preguntas[0]).toMatchObject({
		texto: "Lee el capítulo\nDos",
		retroalimentacion: "Incorrecto. Revisa el tema\nIncorrecto",
		comentario: "Lee el capítulo\nDos",
	});
});

it("extrae las dos respuestas y sus correcciones sin HTML", () => {
	const revision = transformarRevision({
		attempt, grade: "5,00",
		additionaldata: [{ id: "feedback", content: "<p>Repasa <b>álgebra</b></p>" }],
		questions: [
			{
				number: 1, type: "multichoice", state: "gradedright", mark: "1", maxmark: 1,
				html: `<div class="qtext"><div>¿Par?</div></div>
					<input type="radio"><label>3</label>
					<input type="radio" checked="checked"><div class="flex-fill"><b>2</b></div>
					<div class="feedback">Bien</div><div class="rightanswer">2</div>`,
			},
			{
				number: 2, type: "shortanswer", state: "gradedwrong", mark: "0", maxmark: 1,
				html: `<div class="qtext">¿<i>Uno</i> más uno?</div>
					<input type="text" value="tres" disabled>
					<div class="feedback">Revisa la suma</div><div class="rightanswer"><b>dos</b></div><div class="comment">Repasa</div>`,
			},
		],
	});
	expect(revision).toMatchObject({
		nota: "5,00", retroalimentacion: "Repasa álgebra",
		preguntas: [
			{ estado: "gradedright", puntuacion: "1", maxima: 1, texto: "¿Par?\n\n [ ]3\n [X]2", comentario: null, respuesta_correcta: "2", retroalimentacion: "Bien" },
			{ estado: "gradedwrong", puntuacion: "0", maxima: 1, texto: "¿Uno más uno?\n\n [respuesta: tres]\n Repasa", comentario: "Repasa", respuesta_correcta: "dos", retroalimentacion: "Revisa la suma" },
		],
	});
});

it("respeta las opciones de revisión y limpia las URLs de imágenes", () => {
	const revision = transformarRevision({
		attempt,
		questions: [{ html: '<div class="qtext">Figura<img src="https://aula.example/webservice/pluginfile.php/3/a.png?token=secreto&amp;rev=2"></div>' }],
	});
	expect(revision.nota).toBeNull();
	expect(revision.preguntas[0]).toMatchObject({
		respuesta_correcta: null, retroalimentacion: null, comentario: null, puntuacion: null, maxima: null,
		imagenes: [{
			fileurl: "https://aula.example/webservice/pluginfile.php/3/a.png?rev=2",
			url_navegador: "https://aula.example/pluginfile.php/3/a.png?rev=2",
		}],
	});
});

it("rechaza una revisión cuyo estado no sea finished", () => {
	expect(() => transformarRevision({ attempt: { ...attempt, state: "inprogress" } })).toThrow("terminados");
});

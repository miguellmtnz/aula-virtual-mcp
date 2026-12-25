import { describe, expect, it } from "vitest";
import { fecha, htmlToText, MoodleError } from "../src/moodle";
import { resolverTarea, transformarCalificaciones, transformarEstado, transformarEventos } from "../src/tareas";
import estadoCalificado from "./fixtures/estado-calificado.json";
import estadoSinCalificar from "./fixtures/estado-sin-calificar.json";
import tareas from "./fixtures/tareas.json";

const tarea = resolverTarea(tareas, 3, { cmid: 81 });

describe("resolverTarea", () => {
	it("resuelve el cmid en el curso pedido y también acepta el assignmentid", () => {
		expect(tarea.id).toBe(17);
		expect(resolverTarea(tareas, 3, { assignmentid: 17 })).toBe(tarea);
	});

	it("devuelve un error de Moodle con el cmid y el curso si falta la tarea", () => {
		const resolver = () => resolverTarea(tareas, 3, { cmid: 82 });
		expect(resolver).toThrow(MoodleError);
		expect(resolver).toThrow("No hay tarea con cmid 82 en el curso 3");
	});
});

describe("transformarEventos", () => {
	it("incluye los dos identificadores de assign y conserva eventos sin correspondencia", () => {
		const eventos = [
			{ name: "Práctica", course: { id: 3, fullname: "Curso sintético" }, modulename: "assign", instance: 81,
				url: "https://aula.example/mod/assign/view.php?id=81&token=ficticio" },
			{ name: "Otra práctica", course: { id: 3, fullname: "Curso sintético" }, modulename: "assign", instance: 82 },
			{ name: "Evento personal", instance: 83 },
		];
		const [resuelto, pendiente, personal] = transformarEventos(eventos, new Map([[3, tareas]]));
		expect(resuelto).toMatchObject({
			courseid: 3, cmid: 81, assignmentid: 17, url: "https://aula.example/mod/assign/view.php?id=81",
		});
		expect(resuelto).not.toHaveProperty("instancia");
		expect(pendiente).toMatchObject({ cmid: 82, assignmentid: undefined });
		expect(personal).toMatchObject({ cmid: undefined, assignmentid: undefined });
	});
});

describe("transformarEstado", () => {
	it("devuelve nota, fecha, comentario y contenido entregado en texto plano", () => {
		const estado = transformarEstado(tarea, estadoCalificado, false);
		expect(estado).toMatchObject({
			estado: "submitted",
			calificacion: "85,00 / 100,00",
			fecha_calificacion: fecha(1730126400),
			comentarios_profesor: ["Buen análisis.\nRevisa el café."],
			texto_entregado: ["Síntesis:\ncafé & té."],
		});
		expect(estado.archivos_correccion).toMatchObject([{ nombre: "correccion.pdf", bytes: 82, mime: "application/pdf" }]);
		expect(estado.archivos_entregados).toMatchObject([{ nombre: "entrega.txt", bytes: 25, mime: "text/plain" }]);
	});

	it("mantiene la entrega y devuelve nota nula y listas vacías sin feedback", () => {
		expect(transformarEstado(tarea, estadoSinCalificar, true)).toMatchObject({
			estado: "draft",
			calificacion: null,
			fecha_calificacion: null,
			calificador: null,
			comentarios_profesor: [],
			archivos_correccion: [],
			archivos_entregados: [],
			texto_entregado: [],
		});
	});

	it("elimina los tokens de los adjuntos y prepara la URL para el navegador", () => {
		const estado = transformarEstado(tarea, estadoCalificado, false);
		const archivos = [...estado.adjuntos_enunciado, ...estado.archivos_correccion, ...estado.archivos_entregados];
		expect(archivos).toHaveLength(3);
		for (const { fileurl, url_navegador } of archivos) {
			expect(fileurl).not.toMatch(/token=/i);
			expect(url_navegador).not.toMatch(/token=/i);
			expect(url_navegador).not.toContain("/webservice/");
			expect(fileurl).toBe(url_navegador.replace("/pluginfile.php/", "/webservice/pluginfile.php/"));
		}
		expect(estado.archivos_entregados[0].url_navegador).toBe(
			"https://aula.example/pluginfile.php/1/assignsubmission_file/submission_files/3/entrega.txt?forcedownload=1",
		);
	});

	it("oculta el nombre del calificador cuando REDACTAR_NOMBRES está activo", () => {
		const nombre = "Docente de prueba";
		expect(transformarEstado(tarea, estadoCalificado, true, nombre).calificador).toBe("(oculto)");
		expect(transformarEstado(tarea, estadoCalificado, false, nombre).calificador).toBe(nombre);
		expect(transformarEstado(tarea, estadoCalificado, true).calificador).toBe("(oculto)");
	});

	it("admite feedback sin nota visible y respeta un calificador oculto por Moodle", () => {
		const estado = transformarEstado(tarea, { feedback: { grade: { grader: -1 }, gradeddate: 0 } }, false);
		expect(estado).toMatchObject({ calificacion: null, calificador: null, fecha_calificacion: null, comentarios_profesor: [] });
	});
});

describe("transformarCalificaciones", () => {
	it("devuelve los elementos del usuario con sus campos de texto plano e identificadores opcionales", () => {
		const respuesta = {
			usergrades: [
				{ userid: 1, gradeitems: [{ itemtype: "manual", itemname: "Otro informe" }] },
				{ userid: 2, gradeitems: [
					{ itemname: "<b>Práctica</b>", itemtype: "mod", itemmodule: "assign", iteminstance: 17, cmid: 81,
						gradeformatted: "<b>85,00</b>", percentageformatted: "85,00&nbsp;%", rangeformatted: "0&#8211;100",
						feedback: "<p>Revisa el caf&#xE9;.</p>" },
					{ itemname: "Total", itemtype: "course", iteminstance: 0 },
				] },
			],
		};
		expect(JSON.parse(JSON.stringify(transformarCalificaciones(respuesta, 2)))).toEqual({ calificaciones: [
			{ nombre: "Práctica", tipo: "mod", modulo: "assign", instancia: 17, cmid: 81, nota: "85,00",
				porcentaje: "85,00 %", rango: "0–100", comentario_profesor: "Revisa el café." },
			{ nombre: "Total", tipo: "course" },
		] });
	});

	it("omite por defecto los elementos sin nota ni comentario, salvo el total, y los cuenta", () => {
		const respuesta = { usergrades: [{ userid: 2, gradeitems: [
			{ itemname: "LTI 1", itemtype: "mod", itemmodule: "lti", gradeformatted: "-", percentageformatted: "-" },
			{ itemname: "LTI 2", itemtype: "mod", itemmodule: "lti", gradeformatted: "-", feedback: "<p>Ver rúbrica</p>" },
			{ itemname: "Test", itemtype: "mod", itemmodule: "quiz", gradeformatted: "7,50" },
			{ itemname: "", itemtype: "course", gradeformatted: "-" },
		] }] };
		const r = JSON.parse(JSON.stringify(transformarCalificaciones(respuesta, 2)));
		expect(r.sin_calificar_ocultos).toBe(1);
		expect(r.calificaciones.map((i: any) => i.nombre)).toEqual(["LTI 2", "Test", "Total del curso"]);
		expect(r.calificaciones[2]).not.toHaveProperty("nota");
		const todas = transformarCalificaciones(respuesta, 2, true);
		expect(todas.calificaciones).toHaveLength(4);
		expect(todas).not.toHaveProperty("sin_calificar_ocultos");
	});
});

describe("htmlToText", () => {
	it("decodifica entidades nombradas, decimales y hexadecimales", () => {
		expect(htmlToText("<span>A&nbsp;B&#160;C&#xE9; &#039; &amp; &#x1F600;</span>")).toBe("A B Cé ' & 😀");
	});

	it("tolera entidades numéricas fuera del rango Unicode", () => {
		expect(htmlToText("Texto &#x110000;")).toBe("Texto &#x110000;");
	});
});

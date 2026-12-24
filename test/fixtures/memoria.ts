export function memoria() {
	const datos = new Map<string, unknown>();
	return {
		async get<T>(clave: string) { return structuredClone(datos.get(clave)) as T | undefined; },
		async put(valores: Record<string, unknown>) {
			for (const [clave, valor] of Object.entries(valores)) datos.set(clave, structuredClone(valor));
		},
		async delete(clave: string) { return datos.delete(clave); },
	};
}

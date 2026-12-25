# aula-virtual-mcp

Servidor MCP remoto (Cloudflare Workers) que da a Claude acceso al Aula Virtual de la UPCT (Moodle) de **un único usuario**, mediante la API REST oficial del servicio `moodle_mobile_app`.

> **Proyecto personal y no oficial.** No está afiliado, respaldado ni revisado por la Universidad Politécnica de Cartagena. Úsalo bajo tu responsabilidad y revisa antes la normativa de tu universidad. En la UPCT (ambas aprobadas por el Consejo de Gobierno el 17/12/2020):
>
> - *Reglamento de uso del Aula Virtual UPCT*, art. 7.4: prohíbe la captación, distribución o divulgación de la información a la que se accede en el Aula Virtual, en especial los datos personales de otros usuarios y el material docente. Su art. 10.3 establece que subir un trabajo equivale a declarar que es original y propio.
> - *Normativa de seguridad y uso de los recursos informáticos*, art. 10 («Uso de servicios en la nube, no titularidad de la UPCT»): el 10.3 prohíbe alojar información confidencial de la UPCT en nubes no ofrecidas por la institución sin autorización del Comité de Seguridad TIC, y el 10.4 prohíbe usar aplicaciones en la nube para tratar datos de terceras personas.
>
> Esta herramienta hace pasar contenido del aula por Cloudflare y por el cliente MCP (ver *Tratamiento de datos*). Los avisos, foros y nombres de calificadores son datos de terceros: con `REDACTAR_NOMBRES=1` se ocultan los autores, pero los nombres que aparezcan dentro de los textos siguen pasando. No redistribuyas material docente ni datos de otros usuarios obtenidos con esta herramienta.

Funciona con cualquier Moodle que tenga activado el servicio móvil, cambiando `MOODLE_URL`.

## Herramientas

| Herramienta | Tipo | Descripción |
|---|---|---|
| `listar_asignaturas` | lectura | Cursos en los que estoy matriculado |
| `temario` | lectura | Secciones, actividades y archivos de un curso en JSON compacto. `fileurl` va en forma corta (ruta tras `/webservice/pluginfile.php/`, que `leer_recurso` acepta). Filtra con `seccion`: coincidencia exacta primero y, si no la hay, parcial, sin distinguir mayúsculas ni acentos. Enlace de una actividad: `<aula>/mod/<tipo>/view.php?id=<cmid>` |
| `leer_recurso` | lectura | Texto de un archivo del aula: PDF, Word (`.docx`), PowerPoint (`.pptx`), Excel (`.xlsx`), texto, HTML y código. Detecta el formato por la firma de bytes. En PDF, las páginas cuyas fuentes Type 3 no tienen mapa Unicode se marcan con un aviso (con la `url_navegador`) en lugar de devolver texto basura, y el PDF original (hasta 8 MiB) se adjunta como recurso para que el cliente lo lea como documento (`adjuntar_pdf`: `auto`, `siempre`, `nunca`). Se procesan hasta 300 páginas; los binarios (`.pkt`, vídeo, imágenes…) devuelven metadatos y `url_navegador`. Acepta `fileurl` completo o corto; solo `pluginfile.php` del propio Moodle (la forma corta rechaza segmentos `.`/`..`, `//`, `?` y `#`), máx. 25 MiB, con límites contra zip bombs y XML sin DTD |
| `leer_pagina` | lectura | Contenido de una actividad de tipo página |
| `avisos` | lectura | Últimos mensajes de los foros de avisos (o de todos con `solo_avisos=false`), por fecha de creación descendente. Si no hay ninguno, indica qué foros revisó y cuántas discusiones tenía cada uno |
| `tareas_pendientes` | lectura | Eventos con fecha del calendario; en tareas devuelve `cmid` y `assignmentid` |
| `estado_tarea` | lectura | Por `assignmentid` o `cmid`: enunciado y adjuntos, fechas, estado, nota, comentarios y archivos de corrección del profesor, y lo entregado. Cada archivo incluye `url_navegador` (sin token) |
| `calificaciones` | lectura | Libro de calificaciones de una asignatura: nota, porcentaje, rango y comentario por elemento. Por defecto omite los elementos sin nota ni comentario y dice cuántos (`sin_calificar_ocultos`); `todas=true` los incluye |
| `cuestionarios` | lectura | Cuestionarios de una asignatura: fechas, intentos permitidos, nota máxima y mi mejor nota |
| `intentos_cuestionario` | lectura | Mis intentos de un cuestionario con estado, fechas y puntuación |
| `revisar_intento` | lectura | Revisión de un intento **terminado** (`attemptid` + `quizid`): por pregunta, estado, puntuación, texto con mis respuestas marcadas (sin repetir cabecera, respuesta correcta ni retroalimentación, que van en sus campos), respuesta correcta, retroalimentación y comentario, según lo que permitan las opciones de revisión del cuestionario. Nunca lee intentos abiertos ni inicia, guarda o envía intentos |
| `preparar_entrega` | escritura (borrador) | Sube archivos al área de borradores y guarda **una** entrega pendiente (15 min). No entrega nada. Devuelve `url_confirmacion` |
| `resultado_entrega` | lectura | Informe de una entrega por `id_entrega` durante 24 h, o su estado si aún no se ha confirmado |
| `reautorizar_conector` | lectura | Única herramienta disponible si el token OAuth es antiguo o de otro usuario: explica cómo volver a autorizar el conector |

### Flujo de entregas

1. `preparar_entrega` sube los archivos o el texto en línea (que se escapa como HTML) y devuelve el resumen y `url_confirmacion`. Si la tarea exige declaración, la devuelve y requiere `acepto_declaracion=true`, también en tareas sin borrador, donde confirmar ya es la entrega definitiva. Se niega si Moodle indica que la entrega no es editable (tarea cerrada o ya enviada). Para sustituir una preparación vigente hace falta `sustituir_preparada=true` con autorización expresa del usuario.
2. El usuario abre `url_confirmacion` en el navegador. La página la genera el Worker a partir de la preparación guardada (tarea, archivos con SHA-256, texto, declaración) y pide allí el código TOTP. **El código nunca pasa por el cliente MCP**: aunque un documento del aula induzca a Claude a mostrar un resumen falso, el usuario ve lo que realmente se entregará. La página no carga JS ni recursos externos, prohíbe el framing y usa un token anti-CSRF. Tras 5 códigos erróneos se bloquea 15 minutos, y el bloqueo se duplica en cada repetición (máximo 24 h).
3. La confirmación avanza por estados persistidos (`guardando`, `guardada`, `enviando`) y Claude consulta el informe con `resultado_entrega`. Si se pierde la respuesta de Moodle, el servidor concilia con `mod_assign_get_submission_status`: compara estado, fecha, texto, nombres y tamaños, y descarga cada archivo para comparar su SHA-256. Cualquier diferencia o fallo deja la entrega incierta, y nunca afirma «borrador» o «enviada» sin una respuesta explícita. Si sigue siendo incierta, bloquea nuevas preparaciones hasta que el usuario autorice `descartar_incierta=true`.

## Seguridad

- **Acceso:** OAuth 2.1 (`@cloudflare/workers-oauth-provider`) con login de GitHub. Deben coincidir `ALLOWED_GITHUB_LOGIN` y el id numérico `ALLOWED_GITHUB_ID` (GitHub reasigna los nombres que se liberan), comprobados en el callback y de nuevo en el servidor MCP. Los tokens emitidos sin id requieren volver a autorizar el conector.
- **Límites de cuerpo:** `/register` y `/token` admiten 16 KiB, `/confirmar` 4 KiB y `/mcp` 56 MiB (los 40 MiB máximos de una entrega en base64 más el JSON). Si se supera, HTTP 413 `payload_too_large`, también con cuerpo por fragmentos o `Content-Length` no válido.
- **Plazos de Moodle:** 30 s por llamada REST y 60 s por descarga o subida. Un plazo agotado es un resultado desconocido y activa la conciliación de entregas.
- **Confirmación de entregas:** TOTP (RFC 6238) verificado en un Durable Object de instancia única (`Confirmaciones`). Verificación, anti-repetición, bloqueo (5 fallos → 15 min) y cambio de estado son atómicos (`blockConcurrencyWhile`). Solo puede haber una entrega preparada a la vez, y el código se teclea en la página de esa preparación concreta (`/confirmar/<id_entrega>`): si se sustituye la preparación, el código enviado a la página anterior se rechaza. Solo el último intento de cada entrega puede escribir su informe.
- **Fallos parciales:** si Moodle rechaza el guardado, la entrega se libera para reintentar con otro código. Si el resultado es desconocido, queda `incierta` y no se reintenta a ciegas. Tras guardar, cualquier error posterior se informa sin ocultar que ya se guardó.
- **Declaración de entrega:** si la tarea la exige, `preparar_entrega` la devuelve y requiere `acepto_declaracion=true` explícito.
- **Secretos:** se guardan como secretos del Worker (`wrangler secret put` o `--secrets-file`), nunca en el repositorio.
- **Rate limiting:** binding opcional de Workers Rate Limiting `LIMITE_OAUTH`, con `"ratelimits": [{ "name": "LIMITE_OAUTH", "namespace_id": "1001", "simple": { "limit": 20, "period": 60 } }]` en `wrangler.jsonc`: 20 peticiones cada 60 segundos por IP y grupo de rutas. `/register`, `/token` y `/confirmar` tienen límites independientes; `/authorize` y `/callback` comparten el suyo. Sin el binding, el Worker avisa una sola vez y permite las peticiones sin límite.
- **Registro dinámico de clientes:** exige URI de redirección HTTPS con host. Solo admite HTTP para `localhost`, `127.0.0.1` y `[::1]`. Rechaza URI mal formadas, con credenciales o con fragmentos.

## Pruebas

- `npm test` ejecuta la suite de Node con dobles de prueba y fixtures sintéticos (sin red ni datos reales).
- `npm run typecheck` genera los tipos de Wrangler y ejecuta `tsc`.
- `npm run test:workers` ejecuta el Worker y el Durable Object en workerd con bindings sintéticos y salida de red bloqueada.

En cada push y pull request, la CI usa Node 22, instala con `npm ci`, comprueba los tipos con `npm run typecheck`, ejecuta ambas suites y audita las dependencias de producción con `npm audit --omit=dev --audit-level=high`.
Las acciones están fijadas por SHA completo (v4.4.0). Al actualizarlas, verifica el SHA del tag en el repositorio de la acción.

## Privacidad

`REDACTAR_NOMBRES` vale `"1"` por defecto: `avisos` devuelve `"autor": "(oculto)"` en lugar del nombre de quien escribe. Limitación: si un mensaje menciona a alguien en su texto, ese nombre sigue apareciendo.

## Tratamiento de datos y proveedores

Al usarlo, el contenido del aula pasa por terceros. Valóralo antes de desplegar:

| Proveedor | Qué recibe | Dónde |
|---|---|---|
| Cloudflare (Workers, KV, Durable Objects, Cache API) | Token de Moodle (secreto cifrado), sesiones OAuth, entregas preparadas (hasta 15 min, con nombres y SHA-256 de los archivos y el texto en línea), informes de entrega (24 h), texto extraído de PDF (caché de 1 h) y, en tránsito, todo lo que devuelven las herramientas | Infraestructura de Cloudflare |
| El cliente MCP (p. ej. Anthropic, si usas Claude) | Respuestas de las herramientas: temario, texto de documentos, avisos, tareas | Según la política del cliente; revisa sus ajustes de privacidad y de uso de datos para entrenamiento |
| GitHub | Login OAuth (`read:user`) | GitHub |

- El servidor no guarda los archivos del aula: los descarga, extrae el texto y lo devuelve en la misma petición. La excepción es el texto extraído de un PDF, que se guarda **1 h** en la Cache API de Cloudflare (la clave es el SHA-256 del contenido) para no repetir la extracción al paginar con `offset`.
- La observabilidad de Workers y la subida de source maps están **desactivadas** por defecto. Los logs no incluyen tokens, cuerpos OAuth ni nombres de usuario.
- Los avisos y foros pueden contener datos personales de terceros (profesorado y estudiantes). `REDACTAR_NOMBRES=1` oculta los autores, pero no los nombres que aparezcan dentro del texto.
- En la UPCT, el art. 10.4 de la *Normativa de seguridad y uso de los recursos informáticos* prohíbe tratar datos de terceras personas con aplicaciones en la nube no institucionales, y el art. 7.4 del *Reglamento de uso del Aula Virtual* prohíbe divulgar los datos personales de otros usuarios. Si no quieres que esos datos salgan del aula, no uses `avisos` sobre foros con mensajes de terceros.

## Puesta en marcha

1. **Token de Moodle.** Con sesión iniciada en el aula, abre en el navegador (con las herramientas de red abiertas y el registro persistente activado):
   `https://<tu-moodle>/admin/tool/mobile/launch.php?service=moodle_mobile_app&passport=<número-aleatorio>&urlscheme=moodlemobile`
   La última redirección lleva `Location: moodlemobile://token=<base64>`. El base64 decodifica a `md5(wwwroot+passport):::token`; el segundo campo es `MOODLE_TOKEN`.
2. **Dependencias y tipos:** `npm install` y `npm run cf-typegen` (genera `worker-configuration.d.ts`, que no se versiona).
3. **KV:** `npx wrangler kv namespace create OAUTH_KV` y pon el `id` en `wrangler.jsonc`.
4. **OAuth App de GitHub** con callback `https://aula-virtual-mcp.<tu-subdominio>.workers.dev/callback`.
5. **Configura** `MCP_RESOURCE`, `ALLOWED_GITHUB_LOGIN` y `ALLOWED_GITHUB_ID` (`gh api user --jq .id`) en `wrangler.jsonc`.
6. **Clave TOTP** (base32, 160 bits), que también añades a tu app de autenticación:
   `python3 -c 'import base64,secrets;print(base64.b32encode(secrets.token_bytes(20)).decode())'`
7. **Secretos** (`wrangler secret put` o `wrangler deploy --secrets-file`): `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `COOKIE_ENCRYPTION_KEY` (64 hex aleatorios), `MOODLE_TOKEN`, `TOTP_SECRET`.
8. **Despliega** y añade `https://aula-virtual-mcp.<tu-subdominio>.workers.dev/mcp` como conector personalizado en claude.ai.

Si te roban el token, revócalo en el aula: Perfil → Preferencias → Claves de seguridad.

## Configuración

Variables (`wrangler.jsonc`): `MCP_RESOURCE`, `MOODLE_URL`, `ALLOWED_GITHUB_LOGIN`, `ALLOWED_GITHUB_ID`, `REDACTAR_NOMBRES`.
Secretos (ver `.dev.vars.example`): `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `COOKIE_ENCRYPTION_KEY`, `MOODLE_TOKEN`, `TOTP_SECRET`.
Bindings: KV `OAUTH_KV` (estado OAuth) y Durable Object `CONFIRMACIONES`.

## Despliegue

```
npx wrangler login
npm run type-check
npx wrangler deploy
npx wrangler logout
```

Renovar el token de Moodle: `npx wrangler secret put MOODLE_TOKEN`.

## Licencia

MIT (ver `LICENSE`). Deriva de una plantilla MIT de Cloudflare: ver `THIRD_PARTY_NOTICES.md`.

# UCO.P01.R02 – Generador automático de PDF

## Alcance

- Recibe los datos enviados desde UCO.
- Guarda los cómputos métricos en `Inspecciones UCO`, una fila por cómputo.
- Actualiza la cotización completa cuando se vuelve a confirmar con datos corregidos.
- Archiva las filas reemplazadas en `HISTORIAL_INSPECCIONES`.
- Genera PDF usando una copia de la plantilla Google Docs.
- Distribuye 11 registros por página y repite el bloque completo de la plantilla.
- Guarda el PDF en `FORMULARIO DE INSPECCIONES`.
- Registra versión, hash, estado y URL en `CONTROL_PDF_UCO`.
- Reintenta una generación fallida sin volver a duplicar las filas.
- Incluye `regenerarPDFDesdeHoja(cotizacion)` para reconstruir PDF históricos directamente desde `Inspecciones UCO`, sin volver a llenar UCO.

## Archivos

- `Code.gs`: API y persistencia.
- `GeneradorPDF.gs`: copia de plantilla, paginación y conversión PDF.
- `INTEGRACION_INDEX.md`: cambio requerido en el frontend de GitHub Pages.

## Configuración obligatoria

1. Abre la hoja Google Sheets que usa UCO.
2. Ve a Extensiones → Apps Script.
3. Crea o reemplaza los archivos `Code.gs` y `GeneradorPDF.gs` con los archivos de este paquete.
4. `CONFIG` ya trae los IDs reales: hoja `1lVbs…-bHc`, plantilla Google Docs nativa `1NiHK…9pek` y carpeta `FORMULARIO DE INSPECCIONES` `1Mm6m…FX_D`. **Para las pruebas**, cambia `SPREADSHEET_ID` por el ID de una copia de la hoja.
5. La plantilla debe contener los marcadores exactos `<<Fecha>>`, `<<N° Cotización>>`, `<<Empresa>>`, `<<Solicitante>>`, `<<Teléfono>>`, `<<Zona>>`, `<<Calle / Av.>>` y `<<Página>>`, y la tabla con DETALLE / LONGITUD / ANCHO / ALTO / OBSERVACIONES.
6. Los encabezados de `Inspecciones UCO` se reconocen aunque cambien tildes, mayúsculas o símbolos (`N° Cotización`, `Nº COTIZACION`, etc.) y aunque estén en otro orden.
7. Guarda el proyecto.
8. Ejecuta manualmente `probarServicioUCO()` desde Apps Script y autoriza los permisos de Sheets, Docs y Drive. En el registro de ejecución revisa que `columnas`, `plantilla`, `marcadores`, `tablaComputos` y `carpeta` indiquen OK; si algo falta, el mensaje dice exactamente qué.
9. Implementar → Administrar implementaciones → Editar → Nueva versión → Implementar.
10. Acceso de la implementación: **Cualquier usuario de emavias** (decisión tomada). Cada celular debe tener abierta la cuenta `@emavias.com.bo` en el navegador donde se usa la app. Con este modo el POST pide inicio de sesión y la app usa JSONP automáticamente; como la URL admite ~8.000 caracteres (medido), las cotizaciones grandes se envían en varias partes que Apps Script une antes de procesar.
11. Copia la URL terminada en `/exec` y configúrala en UCO mediante el botón ⚙️ Sheets.
12. Aplica los cambios descritos en `INTEGRACION_INDEX.md` al `index.html` del repositorio y aumenta la versión de caché de `sw.js`.

## Regenerar una cotización histórica desde Sheets

Después de completar el ID de plantilla y desplegar el proyecto, puede regenerarse una cotización existente desde el editor Apps Script sin volver a capturarla en UCO:

1. En el selector de funciones, ejecuta `pruebaRegenerarCotizacion0012026()` para la cotización 001/2026.
2. Para otra cotización, ejecuta `regenerarPDFDesdeHoja('NUMERO/ANIO')` desde una función auxiliar temporal, por ejemplo `function pruebaRegenerar020(){ return regenerarPDFDesdeHoja('020/2026'); }`.
3. Esta función lee los registros existentes, genera el PDF y actualiza `CONTROL_PDF_UCO`; no borra ni modifica las filas de la hoja de datos.

## Pruebas antes de producción

Usa una copia de la hoja y una copia de la plantilla para probar:

- 1, 11, 12, 22, 23, 33 y 44 cómputos.
- Dos envíos consecutivos con el mismo contenido: debe devolver el mismo PDF y no duplicar filas.
- Corrección de una cotización: debe archivar filas anteriores y crear una nueva versión.
- Error de permisos de plantilla/carpeta: debe dejar estado `ERROR_PDF` y permitir reintento.

## Consideraciones importantes

1. La plantilla debe ser Google Docs nativo; un .docx abierto en Docs no sirve. El generador lo detecta y devuelve un mensaje claro.
2. Las medidas en 0 (la app envía 0 cuando la casilla queda vacía) se imprimen en blanco en el PDF; en Sheets se conservan como 0.
3. La tabla de la plantilla debe contener una fila de encabezados con `DETALLE`, `LONGITUD`, `ANCHO` y `ALTO`, y al menos una fila de datos con cinco columnas. El generador conserva 11 filas de datos por página.
4. El archivo Word de referencia muestra 13 filas de datos repetidas, pero el nuevo generador reducirá la tabla a 11 filas por página.
5. Los campos `Cantidad`, `Unidad` y `Resultado` se conservan en Sheets, pero la plantilla Word revisada no muestra columnas para ellos. El PDF mantiene las cinco columnas de la plantilla: detalle, longitud, ancho, alto y observaciones.
6. El script actualiza todas las filas que coincidan exactamente con el número de cotización. Antes de producción, confirma que el número de cotización sea único por inspección y que los registros de una misma cotización deban reemplazarse como conjunto.
7. La app envía por POST (`fetch` con CORS normal) y lee la respuesta real. Solo si el POST falla por red usa JSONP (GET) como respaldo; reenviar es seguro porque el servidor detecta el mismo contenido y no duplica filas. Si la implementación se restringe a "usuarios del dominio", el POST puede fallar por inicio de sesión y entrará el respaldo JSONP.
8. La publicación de este paquete no modifica automáticamente GitHub ni Google Apps Script. Debes desplegar los archivos y aplicar el parche del frontend siguiendo este documento.

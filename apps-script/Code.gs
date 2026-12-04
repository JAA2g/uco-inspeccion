/**
 * UCO.P01.R02 – API principal
 * Generación de PDF integrada con UCO Inspección Comercialización.
 * IMPORTANTE: TEMPLATE_DOC_ID debe ser un documento de Google Docs NATIVO.
 * Si la plantilla es un .docx abierto en Docs, usar Archivo → Guardar como documento de Google
 * y pegar aquí el ID del documento nuevo (el .docx no se puede abrir con DocumentApp).
 */

var CONFIG = {
  SPREADSHEET_ID: '1lVbsgVrPazRnxNB77kKci3roCNO81loXquT7rvA-bHc', // Para pruebas, poner aquí el ID de una COPIA de la hoja.
  DATA_SHEET: 'Inspecciones UCO',
  CONTROL_SHEET: 'CONTROL_PDF_UCO',
  HISTORY_SHEET: 'HISTORIAL_INSPECCIONES',
  PDF_HISTORY_SHEET: 'HISTORIAL_PDF_UCO',
  TEMPLATE_DOC_ID: '1NiHKPjRfH4IHqX5L9DfPVAYu5MNxxXx7nEg51rh9pek', // Plantilla UCO.P01.R02 en Google Docs nativo.
  DESTINATION_FOLDER_NAME: 'FORMULARIO DE INSPECCIONES',
  DESTINATION_FOLDER_ID: '1Mm6mWK2S-iQxvLW-6zQrbZLTH2e2FX_D',
  ROWS_PER_PAGE: 11,
  DETAIL_FONT_SIZE: 10, // Tamaño de letra de las filas de cómputos en el PDF.
  API_VERSION: '1.0.0'
};

function doGet(e) {
  e = e || { parameter: {} };
  var p = e.parameter || {};
  var callback = validCallback_(p.callback);
  var response;

  try {
    if (p.action === 'chunk') {
      response = recibirFragmento_(p);
    } else if (p.action === 'health' || !p.data) {
      response = {
        status: 'ok',
        service: 'UCO PDF API',
        version: CONFIG.API_VERSION,
        message: 'Servicio UCO activo. La generación requiere una solicitud saveAndGenerate.'
      };
    } else {
      // Apps Script entrega e.parameter ya decodificado. No aplicar decodeURIComponent otra vez.
      var payload = JSON.parse(p.data);
      response = procesarSolicitudUCO_(payload);
    }
  } catch (err) {
    response = { status: 'error', message: safeError_(err) };
  }

  return outputResponse_(response, callback);
}

function doPost(e) {
  try {
    var raw = e && e.postData ? e.postData.contents : '';
    if (!raw) throw new Error('La solicitud POST llegó vacía.');
    var payload = JSON.parse(raw);
    var response = procesarSolicitudUCO_(payload);
    return ContentService.createTextOutput(JSON.stringify(response))
      .setMimeType(ContentService.MimeType.JSON);
  } catch (err) {
    return ContentService.createTextOutput(JSON.stringify({ status: 'error', message: safeError_(err) }))
      .setMimeType(ContentService.MimeType.JSON);
  }
}

/**
 * Envío por partes (JSONP). Con acceso "Solo emavias" la app envía por GET y la URL
 * admite ~8.000 caracteres; las cotizaciones grandes se dividen en fragmentos.
 * Cada fragmento se guarda 30 min en caché; al llegar el último se une y se procesa.
 */
function recibirFragmento_(p) {
  var id = String(p.uploadId || '');
  var i = parseInt(p.i, 10);
  var n = parseInt(p.n, 10);
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(id)) throw new Error('Identificador de envío inválido.');
  if (!(n >= 1 && n <= 60 && i >= 0 && i < n)) throw new Error('Número de fragmento inválido.');

  var cache = CacheService.getScriptCache();
  cache.put('uco_up_' + id + '_' + i, String(p.part || ''), 1800);
  if (i < n - 1) return { status: 'partial', received: i, total: n };

  var keys = [];
  for (var k = 0; k < n; k++) keys.push('uco_up_' + id + '_' + k);
  var got = cache.getAll(keys);
  var missing = keys.filter(function(key) { return typeof got[key] !== 'string'; });
  if (missing.length) {
    return { status: 'error', retryable: true, message: 'No llegaron ' + missing.length + ' de ' + n + ' partes del envío. Vuelve a intentar.' };
  }
  var json = keys.map(function(key) { return got[key]; }).join('');
  cache.removeAll(keys);
  return procesarSolicitudUCO_(JSON.parse(json));
}

function outputResponse_(obj, callback) {
  var json = JSON.stringify(obj);
  if (callback) {
    return ContentService.createTextOutput(callback + '(' + json + ');')
      .setMimeType(ContentService.MimeType.JAVASCRIPT);
  }
  return ContentService.createTextOutput(json).setMimeType(ContentService.MimeType.JSON);
}

function validCallback_(value) {
  if (!value) return '';
  value = String(value);
  return /^[A-Za-z_$][0-9A-Za-z_$]*$/.test(value) ? value : '';
}

function procesarSolicitudUCO_(payload) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) {
    return { status: 'error', message: 'El sistema está procesando otra inspección. Vuelve a intentar en unos segundos.', retryable: true };
  }

  try {
    if (!payload || (payload.action && payload.action !== 'saveAndGenerate')) {
      throw new Error('Acción no reconocida.');
    }

    var data = validarPayload_(payload);
    var ss = getSpreadsheet_();
    var dataSheet = ensureDataSheet_(ss);
    var controlSheet = ensureControlSheet_(ss);
    var historySheet = ensureHistorySheet_(ss, dataSheet);
    var pdfHistorySheet = ensurePdfHistorySheet_(ss);

    var hash = hashPayload_(data);
    var control = findControlRecord_(controlSheet, data.cotizacion);

    // Reintento idempotente: si los datos no cambiaron y el PDF existe, devuelve el mismo archivo.
    if (control && control.hash === hash && control.estado === 'GENERADO' && control.pdfId && fileExists_(control.pdfId)) {
      return {
        status: 'ok',
        message: 'La inspección ya estaba guardada y el PDF vigente no requiere regeneración.',
        cotizacion: data.cotizacion,
        pdfId: control.pdfId,
        pdfUrl: control.pdfUrl,
        version: control.version,
        totalComputos: data.computos.length,
        totalPaginas: Math.ceil(data.computos.length / CONFIG.ROWS_PER_PAGE),
        reused: true
      };
    }

    var samePayloadRetry = !!(control && control.hash === hash);
    var version = control ? (samePayloadRetry ? Number(control.version || 1) : Number(control.version || 0) + 1) : 1;
    var inspectionId = control ? control.inspectionId : Utilities.getUuid();

    // Si es un reintento del mismo contenido, no vuelve a escribir ni archivar las filas.
    // Si cambió el contenido, archiva y sustituye el conjunto completo de la cotización.
    if (!samePayloadRetry) reemplazarFilasCotizacion_(dataSheet, historySheet, data, inspectionId, hash, version);
    upsertControlRecord_(controlSheet, {
      inspectionId: inspectionId,
      cotizacion: data.cotizacion,
      version: version,
      hash: hash,
      totalComputos: data.computos.length,
      totalPaginas: Math.ceil(data.computos.length / CONFIG.ROWS_PER_PAGE),
      estado: 'PROCESANDO',
      pdfId: control ? control.pdfId : '',
      pdfUrl: control ? control.pdfUrl : '',
      mensaje: 'Datos guardados; generación del PDF en curso.'
    });

    try {
      var pdf = generarPdfDesdePlantilla_(data, version);
      if (control) appendPdfHistory_(pdfHistorySheet, control, 'NUEVA_VERSION');

      upsertControlRecord_(controlSheet, {
        inspectionId: inspectionId,
        cotizacion: data.cotizacion,
        version: version,
        hash: hash,
        totalComputos: data.computos.length,
        totalPaginas: Math.ceil(data.computos.length / CONFIG.ROWS_PER_PAGE),
        estado: 'GENERADO',
        pdfId: pdf.getId(),
        pdfUrl: pdf.getUrl(),
        mensaje: 'PDF generado correctamente.'
      });

      return {
        status: 'ok',
        message: 'Inspección guardada y PDF generado correctamente.',
        cotizacion: data.cotizacion,
        pdfId: pdf.getId(),
        pdfUrl: pdf.getUrl(),
        version: version,
        totalComputos: data.computos.length,
        totalPaginas: Math.ceil(data.computos.length / CONFIG.ROWS_PER_PAGE),
        reused: false
      };
    } catch (pdfError) {
      upsertControlRecord_(controlSheet, {
        inspectionId: inspectionId,
        cotizacion: data.cotizacion,
        version: version,
        hash: hash,
        totalComputos: data.computos.length,
        totalPaginas: Math.ceil(data.computos.length / CONFIG.ROWS_PER_PAGE),
        estado: 'ERROR_PDF',
        pdfId: control ? control.pdfId : '',
        pdfUrl: control ? control.pdfUrl : '',
        mensaje: safeError_(pdfError)
      });
      return {
        status: 'error',
        saved: true,
        message: 'Los datos se guardaron, pero no se pudo generar el PDF: ' + safeError_(pdfError),
        cotizacion: data.cotizacion,
        retryable: true
      };
    }
  } catch (err) {
    return { status: 'error', message: safeError_(err), retryable: false };
  } finally {
    lock.releaseLock();
  }
}

function validarPayload_(p) {
  var data = {
    timestamp: p.timestamp || new Date().toISOString(),
    fecha: String(p.fecha || '').trim(),
    cotizacion: String(p.cotizacion || '').trim(),
    pagina: String(p.pagina || '1').trim(),
    empresa: String(p.empresa || '').trim(),
    solicitante: String(p.solicitante || '').trim(),
    telefono: String(p.telefono || '').trim(),
    zona: String(p.zona || '').trim(),
    calle: String(p.calle || '').trim(),
    computos: Array.isArray(p.computos) ? p.computos : [],
    total_longitud: p.total_longitud || '',
    total_ancho: p.total_ancho || '',
    total_alto: p.total_alto || '',
    total_resultado: p.total_resultado || ''
  };

  if (!data.cotizacion) throw new Error('El número de cotización es obligatorio.');
  if (!data.fecha) throw new Error('La fecha de inspección es obligatoria.');
  if (!data.empresa) throw new Error('La empresa o propietario es obligatorio.');
  if (!data.computos.length) throw new Error('Debe existir al menos un cómputo métrico antes de generar el PDF.');

  data.computos = data.computos.map(function(x, i) {
    x = x || {};
    return {
      detalle: String(x.detalle || '').trim(),
      cantidad: numberOrBlank_(x.cantidad),
      longitud: numberOrBlank_(x.longitud),
      ancho: numberOrBlank_(x.ancho),
      alto: numberOrBlank_(x.alto),
      unidad: String(x.unidad || '').trim(),
      resultado: numberOrBlank_(x.resultado),
      observaciones: String(x.observaciones || '').trim()
    };
  });

  if (data.computos.some(function(x) { return !x.detalle && x.longitud === '' && x.ancho === '' && x.alto === '' && !x.observaciones; })) {
    throw new Error('Hay una fila de cómputo completamente vacía. Elimina las filas vacías antes de confirmar.');
  }
  return data;
}

function numberOrBlank_(v) {
  if (v === '' || v === null || typeof v === 'undefined') return '';
  if (typeof v === 'string') {
    v = v.trim();
    if (v === '') return '';
    v = v.replace(',', '.'); // Registros antiguos con coma decimal (ej. "2,50").
  }
  var n = Number(v);
  if (!isFinite(n)) throw new Error('Se encontró un valor numérico inválido en los cómputos métricos.');
  return n;
}

function getSpreadsheet_() {
  if (CONFIG.SPREADSHEET_ID) return SpreadsheetApp.openById(CONFIG.SPREADSHEET_ID);
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) throw new Error('No se encontró la hoja de cálculo. Configura CONFIG.SPREADSHEET_ID.');
  return ss;
}

function ensureDataSheet_(ss) {
  var sh = ss.getSheetByName(CONFIG.DATA_SHEET);
  if (!sh) sh = ss.insertSheet(CONFIG.DATA_SHEET);
  var base = ['Timestamp','Fecha','N° Cotización','Página','Empresa','Solicitante','Teléfono','Zona','Calle / Av.','Detalle','Cantidad','Longitud (m)','Ancho (m)','Alto (m)','Unidad','Resultado','Observaciones'];
  if (sh.getLastRow() === 0) sh.getRange(1,1,1,base.length).setValues([base]);
  var headers = sh.getRange(1,1,1,Math.max(sh.getLastColumn(), base.length)).getValues()[0];
  ['ID_INSPECCION','HASH_DATOS','VERSION_DOCUMENTO'].forEach(function(h) {
    if (headers.indexOf(h) === -1) {
      var col = sh.getLastColumn() + 1;
      sh.getRange(1,col).setValue(h);
      headers.push(h);
    }
  });
  sh.setFrozenRows(1);
  return sh;
}

function ensureControlSheet_(ss) {
  var headers = ['ID_INSPECCION','N° COTIZACIÓN','VERSIÓN','HASH_DATOS','TOTAL_COMPUTOS','TOTAL_PAGINAS','ESTADO','PDF_ID','PDF_URL','FECHA_GENERACION','MENSAJE'];
  return ensureSheetWithHeaders_(ss, CONFIG.CONTROL_SHEET, headers);
}
function ensureHistorySheet_(ss, dataSheet) {
  var dataHeaders = dataSheet.getRange(1,1,1,dataSheet.getLastColumn()).getValues()[0].map(function(h, i) { return h || ('COLUMNA_' + (i + 1)); });
  var headers = ['FECHA_ARCHIVO','ACCION','VERSION_ANTERIOR','ID_INSPECCION_ORIGEN'].concat(dataHeaders);
  return ensureSheetWithHeaders_(ss, CONFIG.HISTORY_SHEET, headers);
}
function ensurePdfHistorySheet_(ss) {
  return ensureSheetWithHeaders_(ss, CONFIG.PDF_HISTORY_SHEET, ['FECHA','N° COTIZACIÓN','VERSIÓN','PDF_ID','PDF_URL','HASH_DATOS','ESTADO']);
}
function ensureSheetWithHeaders_(ss, name, headers) {
  var sh = ss.getSheetByName(name);
  if (!sh) sh = ss.insertSheet(name);
  if (sh.getLastRow() === 0) sh.getRange(1,1,1,headers.length).setValues([headers]);
  sh.setFrozenRows(1);
  return sh;
}

/**
 * Nombres aceptados para cada columna. La comparación ignora mayúsculas, tildes,
 * espacios y signos (°, º, /, ., paréntesis), de modo que "N° Cotización",
 * "Nº Cotizacion" o "N° COTIZACIÓN" se reconocen como la misma columna.
 */
var COLUMN_ALIASES_ = {
  timestamp:     ['Timestamp', 'Marca temporal', 'Fecha registro'],
  fecha:         ['Fecha', 'Fecha inspección', 'Fecha de inspección'],
  cotizacion:    ['N° Cotización', 'No. Cotización', 'Nro. Cotización', 'Número de cotización', 'Numero cotizacion', 'Cotización'],
  pagina:        ['Página', 'Pag.'],
  empresa:       ['Empresa', 'Empresa / Propietario', 'Empresa o propietario', 'Propietario'],
  solicitante:   ['Solicitante'],
  telefono:      ['Teléfono', 'Telefono', 'Celular'],
  zona:          ['Zona', 'Barrio', 'Zona / Barrio'],
  calle:         ['Calle / Av.', 'Calle / Avenida', 'Calle', 'Avenida', 'Dirección'],
  detalle:       ['Detalle'],
  cantidad:      ['Cantidad', 'Cant.'],
  longitud:      ['Longitud (m)', 'Longitud'],
  ancho:         ['Ancho (m)', 'Ancho'],
  alto:          ['Alto (m)', 'Alto'],
  unidad:        ['Unidad', 'Unid.'],
  resultado:     ['Resultado'],
  observaciones: ['Observaciones', 'Observación', 'Obs.'],
  inspectionId:  ['ID_INSPECCION'],
  hash:          ['HASH_DATOS'],
  version:       ['VERSION_DOCUMENTO']
};

function normHeader_(h) {
  return String(h || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}

/** Devuelve { campo: númeroDeColumna (1-based) } para los campos pedidos. */
function getColumnMap_(sheet, fields) {
  var headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  var norm = headers.map(normHeader_);
  var map = {};
  var missing = [];
  fields.forEach(function(f) {
    var aliases = COLUMN_ALIASES_[f] || [f];
    var idx = -1;
    for (var a = 0; a < aliases.length && idx < 0; a++) idx = norm.indexOf(normHeader_(aliases[a]));
    if (idx < 0) missing.push(aliases[0]); else map[f] = idx + 1;
  });
  if (missing.length) {
    throw new Error('En la hoja "' + sheet.getName() + '" no se encontraron las columnas: ' + missing.join(', ') +
      '. Encabezados actuales: ' + headers.filter(String).join(' | '));
  }
  return map;
}

var DATA_FIELDS_ = ['timestamp','fecha','cotizacion','pagina','empresa','solicitante','telefono','zona','calle',
  'detalle','cantidad','longitud','ancho','alto','unidad','resultado','observaciones'];

function reemplazarFilasCotizacion_(sheet, historySheet, data, inspectionId, hash, version) {
  var col = getColumnMap_(sheet, DATA_FIELDS_.concat(['inspectionId','hash','version']));
  var width = sheet.getLastColumn();
  var last = sheet.getLastRow();
  var matches = [];
  if (last >= 2) {
    var quotes = sheet.getRange(2, col.cotizacion, last - 1, 1).getDisplayValues();
    quotes.forEach(function(row, i) {
      if (String(row[0]).trim() === data.cotizacion) matches.push(i + 2);
    });
  }

  // Archiva las filas anteriores para trazabilidad antes de sustituirlas (una sola escritura).
  if (matches.length) {
    var archived = matches.map(function(rowNum) {
      var old = sheet.getRange(rowNum, 1, 1, width).getValues()[0];
      return [new Date(), 'REEMPLAZO_POR_CORRECCION', version - 1, inspectionId].concat(old);
    });
    var histWidth = Math.max(historySheet.getLastColumn(), archived[0].length);
    archived = archived.map(function(r) { while (r.length < histWidth) r.push(''); return r.slice(0, histWidth); });
    historySheet.getRange(historySheet.getLastRow() + 1, 1, archived.length, histWidth).setValues(archived);
  }
  matches.sort(function(a,b) { return b-a; }).forEach(function(rowNum) { sheet.deleteRow(rowNum); });

  var rows = data.computos.map(function(item) {
    var row = new Array(width);
    for (var k = 0; k < width; k++) row[k] = '';
    var values = {
      timestamp: data.timestamp, fecha: data.fecha, cotizacion: data.cotizacion, pagina: data.pagina,
      empresa: data.empresa, solicitante: data.solicitante, telefono: data.telefono, zona: data.zona, calle: data.calle,
      detalle: item.detalle, cantidad: item.cantidad, longitud: item.longitud, ancho: item.ancho, alto: item.alto,
      unidad: item.unidad, resultado: item.resultado, observaciones: item.observaciones,
      inspectionId: inspectionId, hash: hash, version: version
    };
    Object.keys(values).forEach(function(f) { row[col[f] - 1] = values[f]; });
    return row;
  });
  sheet.getRange(sheet.getLastRow() + 1, 1, rows.length, width).setValues(rows);
}

function findControlRecord_(sheet, quote) {
  var last = sheet.getLastRow();
  if (last < 2) return null;
  var rows = sheet.getRange(2,1,last-1,11).getValues();
  for (var i = rows.length - 1; i >= 0; i--) {
    if (String(rows[i][1]).trim() === quote) {
      return { row: i+2, inspectionId: rows[i][0], cotizacion: String(rows[i][1]).trim(), version: rows[i][2], hash: rows[i][3], totalComputos: rows[i][4], totalPaginas: rows[i][5], estado: rows[i][6], pdfId: rows[i][7], pdfUrl: rows[i][8], mensaje: rows[i][10] };
    }
  }
  return null;
}

function upsertControlRecord_(sheet, r) {
  var existing = findControlRecord_(sheet, r.cotizacion);
  var row = [r.inspectionId, r.cotizacion, r.version, r.hash, r.totalComputos, r.totalPaginas, r.estado, r.pdfId, r.pdfUrl, new Date(), r.mensaje];
  if (existing) sheet.getRange(existing.row,1,1,row.length).setValues([row]);
  else sheet.appendRow(row);
}

function appendPdfHistory_(sheet, control, action) {
  sheet.appendRow([new Date(), control.cotizacion, control.version, control.pdfId, control.pdfUrl, control.hash, action]);
}

function hashPayload_(data) {
  var canonical = {
    fecha: data.fecha, cotizacion: data.cotizacion, pagina: data.pagina,
    empresa: data.empresa, solicitante: data.solicitante, telefono: data.telefono,
    zona: data.zona, calle: data.calle, computos: data.computos
  };
  var digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, JSON.stringify(canonical));
  return Utilities.base64EncodeWebSafe(digest);
}

function fileExists_(id) {
  try { DriveApp.getFileById(id).getName(); return true; } catch (e) { return false; }
}

function safeError_(err) {
  return String(err && err.message ? err.message : err).substring(0, 800);
}

/**
 * Ejecutar manualmente desde el editor antes de implementar: autoriza permisos y
 * comprueba hoja, columnas, plantilla y carpeta. No escribe nada.
 */
function probarServicioUCO() {
  var r = {};
  var ss = getSpreadsheet_();
  r.hoja = ss.getName();
  var dataSheet = ss.getSheetByName(CONFIG.DATA_SHEET);
  r.pestanaDatos = dataSheet ? 'OK' : 'No existe (se creará al primer envío)';
  if (dataSheet && dataSheet.getLastColumn() > 0) {
    try { getColumnMap_(dataSheet, DATA_FIELDS_); r.columnas = 'OK'; } catch (e) { r.columnas = safeError_(e); }
  }
  var tpl = DriveApp.getFileById(CONFIG.TEMPLATE_DOC_ID);
  r.plantilla = tpl.getName() + (tpl.getMimeType() === MimeType.GOOGLE_DOCS ? ' (Google Docs: OK)' : ' (NO es Google Docs nativo: ' + tpl.getMimeType() + ')');
  if (tpl.getMimeType() === MimeType.GOOGLE_DOCS) {
    var body = DocumentApp.openById(CONFIG.TEMPLATE_DOC_ID).getBody();
    var text = body.getText();
    var marcadores = ['<<Fecha>>','<<N° Cotización>>','<<Empresa>>','<<Solicitante>>','<<Teléfono>>','<<Zona>>','<<Calle / Av.>>','<<Página>>'];
    var faltan = marcadores.filter(function(m) { return text.indexOf(m) < 0; });
    r.marcadores = faltan.length ? 'Faltan en la plantilla: ' + faltan.join(', ') : 'OK';
    r.tablaComputos = findLastDetailTable_(body) ? 'OK' : 'No se encontró la tabla con DETALLE / LONGITUD / ANCHO';
  }
  r.carpeta = getDestinationFolder_().getName();
  Logger.log(JSON.stringify(r, null, 2));
  return r;
}

/**
 * Regenera un PDF leyendo los registros que YA existen en Inspecciones UCO.
 * Útil para cotizaciones históricas que no tienen PDF o necesitan reconstruirse.
 * Ejecutar desde Apps Script: regenerarPDFDesdeHoja('001/2026').
 * No modifica ni elimina las filas de datos.
 */
function regenerarPDFDesdeHoja(cotizacion) {
  var quote = String(cotizacion || '').trim();
  if (!quote) throw new Error('Indica el número exacto de cotización.');
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) throw new Error('El sistema está ocupado. Intenta nuevamente.');
  try {
    var ss = getSpreadsheet_();
    var dataSheet = ss.getSheetByName(CONFIG.DATA_SHEET);
    if (!dataSheet || dataSheet.getLastRow() < 2) throw new Error('No hay registros en ' + CONFIG.DATA_SHEET + '.');
    var values = dataSheet.getDataRange().getValues();
    var display = dataSheet.getDataRange().getDisplayValues();
    var col = getColumnMap_(dataSheet, DATA_FIELDS_);
    var ix = {};
    Object.keys(col).forEach(function(k) { ix[k] = col[k] - 1; });
    ix.quote = ix.cotizacion;

    var matches = values.slice(1).filter(function(row, i) { return String(display[i + 1][ix.quote]).trim() === quote; });
    if (!matches.length) throw new Error('No se encontraron filas para la cotización exacta ' + quote + '.');
    var first = matches[0];
    var data = {
      timestamp: first[ix.timestamp], fecha: dateToIsoUCO_(first[ix.fecha]), cotizacion: quote, pagina: String(first[ix.pagina] || '1'),
      empresa: String(first[ix.empresa] || ''), solicitante: String(first[ix.solicitante] || ''), telefono: String(first[ix.telefono] || ''),
      zona: String(first[ix.zona] || ''), calle: String(first[ix.calle] || ''),
      computos: matches.map(function(row) {
        return {
          detalle: String(row[ix.detalle] || ''), cantidad: numberOrBlank_(row[ix.cantidad]),
          longitud: numberOrBlank_(row[ix.longitud]), ancho: numberOrBlank_(row[ix.ancho]), alto: numberOrBlank_(row[ix.alto]),
          unidad: String(row[ix.unidad] || ''), resultado: numberOrBlank_(row[ix.resultado]), observaciones: String(row[ix.observaciones] || '')
        };
      })
    };
    if (!data.fecha) throw new Error('La cotización no tiene una fecha válida.');
    if (!data.empresa) throw new Error('La cotización no tiene empresa/propietario.');

    var controlSheet = ensureControlSheet_(ss);
    var pdfHistorySheet = ensurePdfHistorySheet_(ss);
    var hash = hashPayload_(data);
    var control = findControlRecord_(controlSheet, quote);
    if (control && control.hash === hash && control.estado === 'GENERADO' && control.pdfId && fileExists_(control.pdfId)) {
      return { status: 'ok', reused: true, cotizacion: quote, pdfUrl: control.pdfUrl, pdfId: control.pdfId, version: control.version, totalComputos: data.computos.length, totalPaginas: Math.ceil(data.computos.length / CONFIG.ROWS_PER_PAGE) };
    }
    var sameRetry = !!(control && control.hash === hash);
    var version = control ? (sameRetry ? Number(control.version || 1) : Number(control.version || 0) + 1) : 1;
    var inspectionId = control ? control.inspectionId : Utilities.getUuid();
    upsertControlRecord_(controlSheet, { inspectionId: inspectionId, cotizacion: quote, version: version, hash: hash, totalComputos: data.computos.length, totalPaginas: Math.ceil(data.computos.length / CONFIG.ROWS_PER_PAGE), estado: 'PROCESANDO', pdfId: control ? control.pdfId : '', pdfUrl: control ? control.pdfUrl : '', mensaje: 'Regeneración desde registros históricos.' });
    var pdf = generarPdfDesdePlantilla_(data, version);
    if (control) appendPdfHistory_(pdfHistorySheet, control, 'REGENERACION_DESDE_SHEETS');
    upsertControlRecord_(controlSheet, { inspectionId: inspectionId, cotizacion: quote, version: version, hash: hash, totalComputos: data.computos.length, totalPaginas: Math.ceil(data.computos.length / CONFIG.ROWS_PER_PAGE), estado: 'GENERADO', pdfId: pdf.getId(), pdfUrl: pdf.getUrl(), mensaje: 'PDF regenerado desde los registros existentes en Sheets.' });
    return { status: 'ok', reused: false, cotizacion: quote, pdfUrl: pdf.getUrl(), pdfId: pdf.getId(), version: version, totalComputos: data.computos.length, totalPaginas: Math.ceil(data.computos.length / CONFIG.ROWS_PER_PAGE) };
  } catch (err) {
    throw new Error('No se pudo regenerar ' + quote + ': ' + safeError_(err));
  } finally {
    lock.releaseLock();
  }
}

function dateToIsoUCO_(value) {
  if (!value) return '';
  if (Object.prototype.toString.call(value) === '[object Date]' && !isNaN(value.getTime())) {
    return Utilities.formatDate(value, Session.getScriptTimeZone(), 'yyyy-MM-dd');
  }
  var s = String(value).trim();
  var m = s.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (m) return m[3] + '-' + m[2] + '-' + m[1];
  return s;
}

function pruebaRegenerarCotizacion0012026() {
  return regenerarPDFDesdeHoja('001/2026');
}

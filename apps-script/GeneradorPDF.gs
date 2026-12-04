/** Generador multipágina basado en una copia de la plantilla institucional Google Docs. */

function generarPdfDesdePlantilla_(data, version) {
  if (!CONFIG.TEMPLATE_DOC_ID || CONFIG.TEMPLATE_DOC_ID === 'PEGAR_ID_DE_LA_PLANTILLA_GOOGLE_DOCS') {
    throw new Error('Falta configurar el ID de la plantilla original de Google Docs en CONFIG.TEMPLATE_DOC_ID.');
  }

  var templateFile = DriveApp.getFileById(CONFIG.TEMPLATE_DOC_ID);
  if (templateFile.getMimeType() !== MimeType.GOOGLE_DOCS) {
    throw new Error('La plantilla "' + templateFile.getName() + '" no es un documento de Google Docs nativo (' +
      templateFile.getMimeType() + '). Ábrela en Docs, usa Archivo → Guardar como documento de Google y configura el ID nuevo.');
  }
  var folder = getDestinationFolder_();
  var totalPages = Math.ceil(data.computos.length / CONFIG.ROWS_PER_PAGE);
  var safeQuote = data.cotizacion.replace(/[^A-Za-z0-9_-]/g, '_');
  var docName = 'TMP_UCO_' + safeQuote + '_V' + version + '_' + new Date().getTime();
  var workingFile = templateFile.makeCopy(docName);
  var workingDoc = DocumentApp.openById(workingFile.getId());
  var targetBody = workingDoc.getBody();
  var sourceDoc = DocumentApp.openById(CONFIG.TEMPLATE_DOC_ID);
  var sourceBody = sourceDoc.getBody();

  try {
    for (var page = 0; page < totalPages; page++) {
      if (page > 0) {
        targetBody.appendPageBreak();
        appendTemplateBody_(targetBody, sourceBody);
      }

      replaceMetadata_(targetBody, data);
      var pageCell = findLastPageCell_(targetBody);
      // La celda del marcador trae guiones de relleno ("__<<Página>>__ de __") y la etiqueta
      // "PAGINA:" está en la celda anterior: se reemplaza la celda completa solo con "1 de N".
      if (pageCell) setCellText_(pageCell, (page + 1) + ' de ' + totalPages);

      var detailTable = findLastDetailTable_(targetBody);
      if (!detailTable) throw new Error('No se encontró en la plantilla la tabla que contiene el encabezado DETALLE / LONGITUD (M).');

      var start = page * CONFIG.ROWS_PER_PAGE;
      var pageItems = data.computos.slice(start, start + CONFIG.ROWS_PER_PAGE);
      fillDetailTable_(detailTable, pageItems);
    }

    workingDoc.saveAndClose();
    var pdfName = 'UCO.P01.R02_' + safeQuote + '_V' + version + '.pdf';
    var pdfBlob = DriveApp.getFileById(workingFile.getId()).getAs(MimeType.PDF).setName(pdfName);
    var pdfFile = folder.createFile(pdfBlob);
    workingFile.setTrashed(true);
    return pdfFile;
  } catch (err) {
    try { workingDoc.saveAndClose(); } catch (ignored) {}
    // Se conserva el documento temporal cuando hay error para facilitar el diagnóstico.
    throw err;
  }
}

function getDestinationFolder_() {
  if (CONFIG.DESTINATION_FOLDER_ID) return DriveApp.getFolderById(CONFIG.DESTINATION_FOLDER_ID);
  var it = DriveApp.getFoldersByName(CONFIG.DESTINATION_FOLDER_NAME);
  if (!it.hasNext()) throw new Error('No existe la carpeta de Drive "' + CONFIG.DESTINATION_FOLDER_NAME + '". Verifica el nombre o configura DESTINATION_FOLDER_ID.');
  var folder = it.next();
  if (it.hasNext()) throw new Error('Hay más de una carpeta llamada "' + CONFIG.DESTINATION_FOLDER_NAME + '". Para evitar guardar en la carpeta equivocada, configura DESTINATION_FOLDER_ID.');
  return folder;
}

function appendTemplateBody_(targetBody, sourceBody) {
  for (var i = 0; i < sourceBody.getNumChildren(); i++) {
    var element = sourceBody.getChild(i).copy();
    var type = element.getType();
    if (type === DocumentApp.ElementType.PARAGRAPH) targetBody.appendParagraph(element.asParagraph());
    else if (type === DocumentApp.ElementType.TABLE) targetBody.appendTable(element.asTable());
    else if (type === DocumentApp.ElementType.LIST_ITEM) targetBody.appendListItem(element.asListItem());
    else if (type === DocumentApp.ElementType.HORIZONTAL_RULE) targetBody.appendHorizontalRule();
    else if (type === DocumentApp.ElementType.PAGE_BREAK) targetBody.appendPageBreak();
    else throw new Error('La plantilla contiene un elemento no soportado al duplicar páginas: ' + type);
  }
}

function replaceMetadata_(body, data) {
  var values = {
    '<<Fecha>>': formatDateUCO_(data.fecha),
    '<<N° Cotización>>': data.cotizacion,
    '<<Empresa>>': data.empresa,
    '<<Solicitante>>': data.solicitante,
    '<<Teléfono>>': data.telefono,
    '<<Zona>>': data.zona,
    '<<Calle / Av.>>': data.calle
  };
  Object.keys(values).forEach(function(key) {
    body.replaceText(escapeRegex_(key), String(values[key] || ''));
  });
}

function findLastPageCell_(body) {
  var tables = body.getTables();
  for (var t = tables.length - 1; t >= 0; t--) {
    var table = tables[t];
    for (var r = 0; r < table.getNumRows(); r++) {
      var row = table.getRow(r);
      for (var c = 0; c < row.getNumCells(); c++) {
        if (row.getCell(c).getText().indexOf('<<Página>>') >= 0) return row.getCell(c);
      }
    }
  }
  return null;
}

function findLastDetailTable_(body) {
  var tables = body.getTables();
  for (var t = tables.length - 1; t >= 0; t--) {
    var table = tables[t];
    for (var r = 0; r < table.getNumRows(); r++) {
      var row = table.getRow(r);
      var text = '';
      for (var c = 0; c < row.getNumCells(); c++) text += ' ' + row.getCell(c).getText().toUpperCase();
      if (text.indexOf('DETALLE') >= 0 && text.indexOf('LONGITUD') >= 0 && text.indexOf('ANCHO') >= 0) return table;
    }
  }
  return null;
}

function fillDetailTable_(table, items) {
  var headerRow = -1;
  for (var r = 0; r < table.getNumRows(); r++) {
    var rowText = '';
    for (var c = 0; c < table.getRow(r).getNumCells(); c++) rowText += ' ' + table.getRow(r).getCell(c).getText().toUpperCase();
    if (rowText.indexOf('DETALLE') >= 0 && rowText.indexOf('LONGITUD') >= 0) { headerRow = r; break; }
  }
  if (headerRow < 0) throw new Error('No se encontró la fila de encabezados de cómputos métricos.');

  var firstDataRow = headerRow + 1;
  var requiredRows = CONFIG.ROWS_PER_PAGE;
  while (table.getNumRows() - firstDataRow < requiredRows) {
    var modelRow = table.getRow(firstDataRow);
    table.appendTableRow(modelRow.copy());
  }
  while (table.getNumRows() - firstDataRow > requiredRows) table.removeRow(table.getNumRows() - 1);

  // En la plantilla, la primera fila de datos tiene un estilo propio (negrita, letra menor)
  // y las demás otro. Se toma el tamaño y la fuente de la primera fila para todas, sin negrita.
  var styles = [];
  for (var c = 0; c < 5; c++) styles.push(cellTextStyle_(table.getRow(firstDataRow).getCell(c)));

  for (var i = 0; i < requiredRows; i++) {
    var item = items[i] || {};
    var row = table.getRow(firstDataRow + i);
    if (row.getNumCells() < 5) throw new Error('La tabla de cómputos debe tener cinco columnas: detalle, longitud, ancho, alto y observaciones.');
    var values = [item.detalle || '', formatNumberUCO_(item.longitud), formatNumberUCO_(item.ancho), formatNumberUCO_(item.alto), item.observaciones || ''];
    for (var k = 0; k < 5; k++) {
      setCellText_(row.getCell(k), values[k]);
      applyCellTextStyle_(row.getCell(k), styles[k]);
    }
  }
}

function cellTextStyle_(cell) {
  var style = { size: null, family: null };
  if (cell.getNumChildren() > 0 && cell.getChild(0).getType() === DocumentApp.ElementType.PARAGRAPH) {
    var text = cell.getChild(0).asParagraph().editAsText();
    if (text.getText().length > 0) {
      style.size = text.getFontSize(0);
      style.family = text.getFontFamily(0);
    } else {
      var attrs = cell.getChild(0).asParagraph().getAttributes();
      style.size = attrs[DocumentApp.Attribute.FONT_SIZE] || null;
      style.family = attrs[DocumentApp.Attribute.FONT_FAMILY] || null;
    }
  }
  return style;
}

function applyCellTextStyle_(cell, style) {
  if (!(cell.getNumChildren() > 0 && cell.getChild(0).getType() === DocumentApp.ElementType.PARAGRAPH)) return;
  var text = cell.getChild(0).asParagraph().editAsText();
  if (text.getText().length === 0) return;
  text.setBold(false);
  if (style && style.size) text.setFontSize(style.size);
  if (style && style.family) text.setFontFamily(style.family);
}

function setCellText_(cell, value) {
  value = String(value === null || typeof value === 'undefined' ? '' : value);
  if (cell.getNumChildren() > 0 && cell.getChild(0).getType() === DocumentApp.ElementType.PARAGRAPH) {
    cell.getChild(0).asParagraph().editAsText().setText(value);
    for (var i = cell.getNumChildren() - 1; i >= 1; i--) cell.removeChild(cell.getChild(i));
  } else {
    cell.setText(value);
  }
}

function escapeRegex_(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
function formatDateUCO_(value) {
  if (!value) return '';
  var s = String(value);
  var m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? m[3] + '/' + m[2] + '/' + m[1] : s;
}
function formatNumberUCO_(value) {
  if (value === '' || value === null || typeof value === 'undefined') return '';
  var n = Number(value);
  if (!isFinite(n)) return String(value);
  // La app envía 0 cuando la medida no se llenó: en el formulario impreso se deja en blanco.
  return n === 0 ? '' : n.toFixed(2);
}

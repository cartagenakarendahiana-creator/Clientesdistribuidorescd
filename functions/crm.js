// API del CRM: buscar, crear y editar contactos, y anotar seguimientos.
//
//   GET   /crm/contactos        ?segmento&tipo&etapa&responsable&ciudad&q&seguimientoHasta=AAAA-MM-DD
//   GET   /crm/contactos/{id}
//   POST  /crm/contactos        crea un contacto (409 si ya hay uno con el mismo WhatsApp o correo,
//                               salvo ?permitirDuplicado=1)
//   PATCH /crm/contactos/{id}   cambia solo los campos enviados ("" o null borra el campo)
//   POST  /crm/contactos/{id}/notas  { texto, fecha?, proxSeguimiento? } agrega una nota con fecha
//                               al inicio de "notas" y actualiza "ultimoContacto"
//
// Los contactos se guardan en crm/contactos con el mismo formato que usa la página (lista de
// objetos con id, segmento, tipo y los campos de CRM_CAMPOS; otras columnas en "extra").
// Todas las escrituras van en una transacción sobre crm/contactos, así no se pisan entre sí.

const { ErrorApi } = require('./errores');

const SEGMENTOS = ['Hoteles', 'Dotación', 'Servicio', 'Distribución'];
const TIPOS = ['Prospecto', 'Cliente activo'];
const CAMPOS = ['nombre', 'cargo', 'whatsapp', 'correo', 'empresa', 'ciudad', 'barrio', 'direccion', 'web', 'etapa', 'temperatura', 'potencial', 'responsable', 'nivel', 'ultimoContacto', 'proxSeguimiento', 'notas', 'productos', 'ultimaCompra', 'fechaUltimaCompra', 'totalAcumulado'];
const FECHAS = ['ultimoContacto', 'proxSeguimiento', 'fechaUltimaCompra'];
const DINERO = ['ultimaCompra', 'totalAcumulado'];
const PERMITIDOS = ['segmento', 'tipo', ...CAMPOS, 'extra'];
const FECHA = /^\d{4}-\d{2}-\d{2}$/;

const norm = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
const lista = (v) => Array.isArray(v) ? v.filter(Boolean) : Object.values(v || {}).filter(Boolean);
const hoy = () => new Date(Date.now() - 5 * 3600000).toISOString().slice(0, 10); // hora de Colombia
const digitos = (t) => String(t || '').split('/')[0].replace(/\D/g, '').slice(-10);
const fechaValida = (f) => FECHA.test(f) && !Number.isNaN(Date.parse(f + 'T00:00:00Z')) && new Date(f + 'T00:00:00Z').toISOString().slice(0, 10) === f;
// Firebase no acepta . / $ # [ ] en las claves (igual que hace la página al importar).
const claveExtra = (k) => String(k).trim().replace(/\//g, '∕').replace(/\./g, '·').replace(/[$#[\]]/g, '');

function elegir(valor, opciones, nombre) {
  const o = opciones.find((x) => norm(x) === norm(valor));
  if (!o) throw new ErrorApi(400, `"${nombre}" debe ser uno de: ${opciones.join(', ')}.`);
  return o;
}

// Revisa y limpia los campos que manda la otra app. Devuelve { poner, borrar, extra }.
function limpiar(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ErrorApi(400, 'Envía un objeto JSON con los datos del contacto.');
  const raros = Object.keys(body).filter((k) => !PERMITIDOS.includes(k));
  if (raros.length) throw new ErrorApi(400, `Campos no reconocidos: ${raros.join(', ')}. Se pueden usar: ${PERMITIDOS.join(', ')}. Para otros datos usa "extra": { "columna": "valor" }.`);
  const poner = {}, borrar = [];
  for (const [k, v] of Object.entries(body)) {
    if (k === 'extra') continue;
    if (v === null || v === '') { borrar.push(k); continue; }
    if (typeof v !== 'string' && typeof v !== 'number') throw new ErrorApi(400, `"${k}" debe ser texto.`);
    let t = String(v).trim();
    if (!t) { borrar.push(k); continue; }
    if (t.length > (k === 'notas' ? 20000 : 1000)) throw new ErrorApi(400, `"${k}" es demasiado largo.`);
    if (k === 'segmento') t = elegir(t, SEGMENTOS, k);
    else if (k === 'tipo') t = elegir(t, TIPOS, k);
    else if (FECHAS.includes(k) && !fechaValida(t)) throw new ErrorApi(400, `"${k}" debe ser una fecha AAAA-MM-DD.`);
    else if (DINERO.includes(k)) {
      const n = Number(t.replace(/[$\s.]/g, '').replace(',', '.'));
      if (!Number.isFinite(n) || n < 0) throw new ErrorApi(400, `"${k}" debe ser un valor en pesos (solo números).`);
      t = String(Math.round(n));
    }
    poner[k] = t;
  }
  if (['segmento', 'tipo'].some((k) => borrar.includes(k))) throw new ErrorApi(400, 'El segmento y el tipo no se pueden borrar.');
  let extra = null;
  if (body.extra !== undefined && body.extra !== null) {
    if (typeof body.extra !== 'object' || Array.isArray(body.extra)) throw new ErrorApi(400, '"extra" debe ser un objeto { "columna": "valor" }.');
    extra = {};
    for (const [k, v] of Object.entries(body.extra)) {
      const kk = claveExtra(k);
      if (!kk) throw new ErrorApi(400, 'Hay una columna de "extra" sin nombre.');
      if (v !== null && typeof v !== 'string' && typeof v !== 'number') throw new ErrorApi(400, `"extra.${k}" debe ser texto.`);
      extra[kk] = v === null ? null : String(v).trim().slice(0, 1000);
    }
  }
  return { poner, borrar, extra };
}

function aplicarExtra(c, extra) {
  if (!extra) return;
  const ex = { ...(c.extra || {}) };
  for (const [k, v] of Object.entries(extra)) { if (v) ex[k] = v; else delete ex[k]; }
  if (Object.keys(ex).length) c.extra = ex; else delete c.extra;
}

// Cambia crm/contactos en una transacción. "cambiar" recibe la lista y devuelve la respuesta;
// si lanza un ErrorApi, no se guarda nada.
async function enTransaccion(db, cambiar) {
  let respuesta, error;
  await db.ref('crm/contactos').transaction((actual) => {
    error = null; respuesta = undefined;
    const contactos = lista(actual);
    try { respuesta = cambiar(contactos); } catch (e) {
      error = e;
      // Firebase puede llamar primero sin datos (null) aunque en el servidor sí haya: devolver null
      // no cambia nada y hace que reintente con lo real. Con datos, undefined cancela sin guardar.
      return actual === null ? null : undefined;
    }
    return contactos;
  });
  if (error) throw error;
  return respuesta;
}

const buscarIndice = (contactos, id) => {
  const i = contactos.findIndex((c) => c.id === id);
  if (i < 0) throw new ErrorApi(404, 'No existe un contacto con ese id en el CRM.');
  return i;
};

async function listarContactos(db, query) {
  if (query.seguimientoHasta && !fechaValida(query.seguimientoHasta)) throw new ErrorApi(400, '"seguimientoHasta" debe tener el formato AAAA-MM-DD.');
  const seg = query.segmento ? elegir(query.segmento, SEGMENTOS, 'segmento') : null;
  const tipo = query.tipo ? elegir(query.tipo, TIPOS, 'tipo') : null;
  const palabras = norm(query.q).split(/\s+/).filter(Boolean);
  const texto = (c) => norm([c.nombre, c.cargo, c.empresa, c.ciudad, c.barrio, c.whatsapp, c.correo, c.etapa, c.responsable, c.notas, c.productos, ...Object.values(c.extra || {})].join(' '));
  const contactos = lista((await db.ref('crm/contactos').once('value')).val()).filter((c) =>
    (!seg || c.segmento === seg) && (!tipo || c.tipo === tipo)
    && ['etapa', 'responsable', 'ciudad'].every((k) => !query[k] || norm(c[k]) === norm(query[k]))
    && (!query.seguimientoHasta || (FECHA.test(c.proxSeguimiento || '') && c.proxSeguimiento <= query.seguimientoHasta))
    && palabras.every((w) => texto(c).includes(w)));
  if (query.seguimientoHasta) contactos.sort((a, b) => a.proxSeguimiento.localeCompare(b.proxSeguimiento));
  return { total: contactos.length, contactos };
}

async function crearContacto(db, body, query = {}) {
  const { poner, extra } = limpiar(body);
  if (!poner.segmento) throw new ErrorApi(400, `Falta "segmento" (${SEGMENTOS.join(', ')}).`);
  if (!poner.nombre && !poner.empresa) throw new ErrorApi(400, 'Escribe "nombre" (del contacto) o "empresa".');
  const contacto = { id: 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5), segmento: poner.segmento, tipo: poner.tipo || 'Prospecto', origen: 'API', ...poner };
  aplicarExtra(contacto, extra);
  return enTransaccion(db, (contactos) => {
    if (!query.permitirDuplicado) {
      const tel = digitos(contacto.whatsapp), mail = norm(contacto.correo);
      const igual = contactos.find((c) => (tel.length === 10 && digitos(c.whatsapp) === tel) || (mail.includes('@') && norm(c.correo) === mail));
      if (igual) {
        throw new ErrorApi(409, `Ya existe un contacto con ese WhatsApp o correo (id ${igual.id}). Usa PATCH /crm/contactos/${igual.id} para actualizarlo, o ?permitirDuplicado=1 para crearlo igual.`, { existente: igual });
      }
    }
    contactos.unshift(contacto); // la página también pone los nuevos de primeros
    return { creado: true, contacto };
  });
}

async function editarContacto(db, id, body) {
  const { poner, borrar, extra } = limpiar(body);
  if (!Object.keys(poner).length && !borrar.length && !extra) throw new ErrorApi(400, 'No enviaste ningún campo para cambiar.');
  return enTransaccion(db, (contactos) => {
    const i = buscarIndice(contactos, id);
    const c = { ...contactos[i], ...poner };
    borrar.forEach((k) => delete c[k]);
    aplicarExtra(c, extra);
    if (!c.nombre && !c.empresa) throw new ErrorApi(400, 'El contacto debe quedar con "nombre" o "empresa".');
    contactos[i] = c;
    return { actualizado: true, contacto: c };
  });
}

async function agregarNota(db, id, body) {
  const b = body && typeof body === 'object' ? body : {};
  const texto = typeof b.texto === 'string' ? b.texto.trim() : '';
  if (!texto) throw new ErrorApi(400, 'Falta "texto" con la nota del seguimiento.');
  if (texto.length > 5000) throw new ErrorApi(400, '"texto" es demasiado largo (máximo 5000 caracteres).');
  const fecha = b.fecha || hoy();
  if (!fechaValida(fecha)) throw new ErrorApi(400, '"fecha" debe tener el formato AAAA-MM-DD.');
  if (b.proxSeguimiento && !fechaValida(b.proxSeguimiento)) throw new ErrorApi(400, '"proxSeguimiento" debe tener el formato AAAA-MM-DD.');
  return enTransaccion(db, (contactos) => {
    const i = buscarIndice(contactos, id);
    const c = { ...contactos[i] };
    c.notas = `${fecha}: ${texto}` + (c.notas ? '\n' + c.notas : '');
    if (!FECHA.test(c.ultimoContacto || '') || c.ultimoContacto < fecha) c.ultimoContacto = fecha;
    if (b.proxSeguimiento) c.proxSeguimiento = b.proxSeguimiento;
    contactos[i] = c;
    return { agregada: true, contacto: c };
  });
}

// Rutas /crm/contactos… Devuelve null si la ruta no es del CRM.
async function atenderCrm({ db, metodo, partes, query, body }) {
  if (partes[0] !== 'crm' || partes[1] !== 'contactos') return null;
  const id = partes[2];
  if (partes.length === 2 && metodo === 'GET') return { status: 200, json: await listarContactos(db, query || {}) };
  if (partes.length === 2 && metodo === 'POST') return { status: 201, json: await crearContacto(db, body, query || {}) };
  if (partes.length === 3 && metodo === 'GET') {
    const c = lista((await db.ref('crm/contactos').once('value')).val()).find((x) => x.id === id);
    if (!c) throw new ErrorApi(404, 'No existe un contacto con ese id en el CRM.');
    return { status: 200, json: { contacto: c } };
  }
  if (partes.length === 3 && metodo === 'PATCH') return { status: 200, json: await editarContacto(db, id, body) };
  if (partes.length === 4 && partes[3] === 'notas' && metodo === 'POST') return { status: 201, json: await agregarNota(db, id, body) };
  return null;
}

module.exports = { atenderCrm, crearContacto, editarContacto, agregarNota, listarContactos, SEGMENTOS, TIPOS, CAMPOS };

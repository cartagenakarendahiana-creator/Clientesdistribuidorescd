const test = require('node:test');
const assert = require('node:assert');
const { atender } = require('../pedidos');

// Base falsa como firebase-admin. Firebase puede llamar a la transacción primero con null.
function dbFalsa(inicial, { primeroNull = false } = {}) {
  const datos = structuredClone(inicial);
  const partes = (r) => r.split('/').filter(Boolean);
  const leer = (r) => partes(r).reduce((o, k) => (o ? o[k] : undefined), datos) ?? null;
  const escribir = (r, v) => {
    const ps = partes(r); let o = datos;
    for (const p of ps.slice(0, -1)) o = o[p] ||= {};
    if (v === null || v === undefined) delete o[ps.at(-1)]; else o[ps.at(-1)] = v;
  };
  const ref = (r = '') => ({
    once: async () => ({ val: () => structuredClone(leer(r)) }),
    transaction: async (fn) => {
      if (primeroNull) { const v = fn(null); if (v === undefined) return { committed: false }; if (leer(r) === null) { escribir(r, v); return { committed: true }; } }
      const v = fn(structuredClone(leer(r)));
      if (v === undefined) return { committed: false };
      escribir(r, v); return { committed: true };
    },
  });
  return { datos, ref };
}
const base = (op) => dbFalsa({ crm: { importado: 'x', contactos: [
  { id: 'c1', segmento: 'Hoteles', tipo: 'Prospecto', nombre: 'Laura', empresa: 'Hotel Sol', whatsapp: '300 123 4567', ciudad: 'Medellín', proxSeguimiento: '2026-12-01', notas: 'Primera visita', extra: { Estrellas: '4' } },
  { id: 'c2', segmento: 'Dotación', tipo: 'Cliente activo', empresa: 'Obra Norte', correo: 'Compras@Norte.co', proxSeguimiento: '2026-12-20' },
] } }, op);
const llamar = (db, metodo, ruta, { query = {}, body } = {}) => atender({ db, catalogo: { distribuidores: [], productos: [] }, metodo, ruta, query, body });
const falla = (p, status, re) => assert.rejects(p, (e) => e.status === status && (!re || re.test(e.message)));

test('busca contactos con filtros', async () => {
  const db = base();
  assert.equal((await llamar(db, 'GET', '/crm/contactos')).json.total, 2);
  assert.deepEqual((await llamar(db, 'GET', '/crm/contactos', { query: { segmento: 'dotacion' } })).json.contactos.map((c) => c.id), ['c2']);
  assert.deepEqual((await llamar(db, 'GET', '/crm/contactos', { query: { q: 'hotel medellin' } })).json.contactos.map((c) => c.id), ['c1']);
  assert.deepEqual((await llamar(db, 'GET', '/crm/contactos', { query: { seguimientoHasta: '2026-12-10' } })).json.contactos.map((c) => c.id), ['c1']);
  assert.equal((await llamar(db, 'GET', '/crm/contactos/c2')).json.contacto.empresa, 'Obra Norte');
  await falla(llamar(db, 'GET', '/crm/contactos/nada'), 404);
  await falla(llamar(db, 'GET', '/crm/contactos', { query: { tipo: 'Otro' } }), 400);
});

test('crea un contacto con el formato de la página y lo pone de primero', async () => {
  const db = base();
  const r = await llamar(db, 'POST', '/crm/contactos', { body: { segmento: 'hoteles', nombre: ' Pedro ', empresa: 'Hotel Luna', whatsapp: '3109876543', totalAcumulado: '$1.500.000', extra: { 'Hab. totales': 80 } } });
  assert.equal(r.status, 201);
  const c = db.datos.crm.contactos[0];
  assert.match(c.id, /^c[a-z0-9]+$/);
  assert.deepEqual({ ...c, id: 'x' }, { id: 'x', segmento: 'Hoteles', tipo: 'Prospecto', origen: 'API', nombre: 'Pedro', empresa: 'Hotel Luna', whatsapp: '3109876543', totalAcumulado: '1500000', extra: { 'Hab· totales': '80' } });
  assert.equal(db.datos.crm.contactos.length, 3);
  assert.equal(db.datos.crm.importado, 'x', 'no toca el resto del CRM');
});

test('crear: valida y avisa de duplicados', async () => {
  const db = base();
  await falla(llamar(db, 'POST', '/crm/contactos', { body: { nombre: 'X' } }), 400, /segmento/);
  await falla(llamar(db, 'POST', '/crm/contactos', { body: { segmento: 'Hoteles' } }), 400, /nombre/);
  await falla(llamar(db, 'POST', '/crm/contactos', { body: { segmento: 'Hoteles', nombre: 'X', telefono: '1' } }), 400, /no reconocidos/);
  await falla(llamar(db, 'POST', '/crm/contactos', { body: { segmento: 'Hoteles', nombre: 'X', proxSeguimiento: '2026-02-30' } }), 400, /fecha/);
  await assert.rejects(llamar(db, 'POST', '/crm/contactos', { body: { segmento: 'Hoteles', nombre: 'Otra', whatsapp: '+57 300-123-4567' } }), (e) => e.status === 409 && e.datos.existente.id === 'c1');
  await falla(llamar(db, 'POST', '/crm/contactos', { body: { segmento: 'Servicio', empresa: 'Y', correo: 'compras@norte.co' } }), 409);
  assert.equal(db.datos.crm.contactos.length, 2, 'no guardó nada');
  await llamar(db, 'POST', '/crm/contactos', { query: { permitirDuplicado: '1' }, body: { segmento: 'Hoteles', nombre: 'Otra', whatsapp: '3001234567' } });
  assert.equal(db.datos.crm.contactos.length, 3);
});

test('edita solo lo enviado y borra con null', async () => {
  const db = base();
  const r = await llamar(db, 'PATCH', '/crm/contactos/c1', { body: { etapa: 'Cotización', ciudad: null, tipo: 'cliente activo', extra: { Estrellas: null, Habitaciones: '40' } } });
  assert.equal(r.status, 200);
  const c = db.datos.crm.contactos[0];
  assert.equal(c.etapa, 'Cotización'); assert.equal(c.tipo, 'Cliente activo'); assert.equal(c.ciudad, undefined); assert.equal(c.nombre, 'Laura');
  assert.deepEqual(c.extra, { Habitaciones: '40' });
  await falla(llamar(db, 'PATCH', '/crm/contactos/c1', { body: {} }), 400);
  await falla(llamar(db, 'PATCH', '/crm/contactos/c1', { body: { segmento: null } }), 400);
  await falla(llamar(db, 'PATCH', '/crm/contactos/c2', { body: { empresa: '' } }), 400, /nombre/);
  await falla(llamar(db, 'PATCH', '/crm/contactos/nada', { body: { etapa: 'x' } }), 404);
  assert.equal(db.datos.crm.contactos[1].empresa, 'Obra Norte');
});

test('agrega notas con fecha arriba y actualiza el último contacto', async () => {
  const db = base();
  await llamar(db, 'POST', '/crm/contactos/c1/notas', { body: { texto: 'Pidió cotización de sábanas', fecha: '2026-12-10', proxSeguimiento: '2026-12-15' } });
  const c = db.datos.crm.contactos[0];
  assert.equal(c.notas, '2026-12-10: Pidió cotización de sábanas\nPrimera visita');
  assert.equal(c.ultimoContacto, '2026-12-10'); assert.equal(c.proxSeguimiento, '2026-12-15');
  await llamar(db, 'POST', '/crm/contactos/c1/notas', { body: { texto: 'Nota vieja', fecha: '2026-11-01' } });
  assert.equal(db.datos.crm.contactos[0].ultimoContacto, '2026-12-10', 'una nota vieja no retrocede el último contacto');
  await falla(llamar(db, 'POST', '/crm/contactos/c1/notas', { body: {} }), 400);
  await falla(llamar(db, 'POST', '/crm/contactos/zz/notas', { body: { texto: 'x' } }), 404);
});

test('si Firebase llama primero con null, reintenta con los datos reales', async () => {
  const db = base({ primeroNull: true });
  await llamar(db, 'PATCH', '/crm/contactos/c2', { body: { etapa: 'Ganado' } });
  assert.equal(db.datos.crm.contactos[1].etapa, 'Ganado');
  assert.equal(db.datos.crm.contactos.length, 2);
  await llamar(db, 'POST', '/crm/contactos', { body: { segmento: 'Servicio', nombre: 'Nuevo' } });
  assert.equal(db.datos.crm.contactos.length, 3);
});

test('CRM vacío: se puede crear el primer contacto', async () => {
  const db = dbFalsa({});
  await llamar(db, 'POST', '/crm/contactos', { body: { segmento: 'Distribución', empresa: 'Tienda' } });
  assert.equal(db.datos.crm.contactos.length, 1);
});

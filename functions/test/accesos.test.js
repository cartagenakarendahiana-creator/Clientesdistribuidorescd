const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { asegurarAccesos, restablecerClave, limpiarClavesAntiguas, gestionarUsuarios, emailDe, claveDe, ErrorAcceso } = require('../accesos');

function dbFalsa(inicial = {}) {
  const datos = structuredClone(inicial);
  const ref = (ruta = '') => ({
    once: async () => ({ val: () => ruta.split('/').filter(Boolean).reduce((o, k) => (o ? o[k] : undefined), datos) ?? null }),
    update: async (cambios) => {
      for (const [k, v] of Object.entries(cambios)) {
        const partes = [...ruta.split('/'), ...k.split('/')].filter(Boolean);
        let o = datos;
        for (const p of partes.slice(0, -1)) o = o[p] ||= {};
        if (v === null) delete o[partes.at(-1)]; else o[partes.at(-1)] = v;
      }
    },
  });
  return { datos, ref };
}

// Firebase Auth falso: cuentas por uid, tokens = "tok:<uid>".
function authFalso() {
  const cuentas = {};
  let n = 0;
  const err = (code) => Object.assign(new Error(code), { code });
  return {
    cuentas,
    async createUser({ email, password }) {
      if (Object.values(cuentas).some((c) => c.email === email)) throw err('auth/email-already-exists');
      const uid = 'uid' + (++n);
      cuentas[uid] = { email, password };
      return { uid };
    },
    async updateUser(uid, { password }) {
      if (!cuentas[uid]) throw err('auth/user-not-found');
      cuentas[uid].password = password;
    },
    async getUserByEmail(email) {
      const uid = Object.keys(cuentas).find((u) => cuentas[u].email === email);
      if (!uid) throw err('auth/user-not-found');
      return { uid };
    },
    async deleteUser(uid) { delete cuentas[uid]; },
    async setCustomUserClaims(uid, claims) { cuentas[uid].claims = claims; },
    async verifyIdToken(t) {
      const uid = String(t).replace('tok:', '');
      if (!cuentas[uid]) throw err('auth/invalid-id-token');
      return { uid };
    },
  };
}

const tokenDe = (auth, usuario) => 'tok:' + Object.keys(auth.cuentas).find((u) => auth.cuentas[u].email === emailDe(usuario));

// Base vieja: usuarios con contraseña cifrada dentro de casaDoradaDatos (visibles para cualquiera con sesión).
function baseLegada() {
  return dbFalsa({
    casaDoradaDatos: {
      clientes: { a: 1 },
      auth: { usuario: 'admin', salt: 's1', hash: 'h1' },
      usuarios: [{ usuario: 'maria', rol: 'trabajador', salt: 's2', hash: 'h2', activo: true }],
    },
  });
}

// Base actual: todos migrados, pero con restos de contraseñas antiguas en algunas filas.
function baseMigrada() {
  const fila = (usuario, rol, uid, extra = {}) => ({ usuario, rol, activo: true, uid, creado: '2026-10-02', ...extra });
  const db = dbFalsa({
    casaDoradaDatos: { clientes: { a: 1 } },
    accesos: {
      migrado: '2026-10-02',
      usuarios: {
        [claveDe('admin')]: fila('admin', 'admin', 'uidA', { principal: true, salt: 's1', hash: 'h1' }),
        [claveDe('maria')]: fila('maria', 'trabajador', 'uidB', { password: 'vieja' }),
        [claveDe('pedro')]: fila('pedro', 'trabajador', 'uidC'),
      },
      uids: { uidA: { usuario: 'admin', rol: 'admin' }, uidB: { usuario: 'maria', rol: 'trabajador' }, uidC: { usuario: 'pedro', rol: 'trabajador' } },
    },
  });
  const auth = authFalso();
  // Cuentas de Firebase ya existentes con esos uid.
  auth.cuentas.uidA = { email: emailDe('admin'), password: 'adminActual1' };
  auth.cuentas.uidB = { email: emailDe('maria'), password: 'mariaActual1' };
  auth.cuentas.uidC = { email: emailDe('pedro'), password: 'pedroActual1' };
  return { db, auth };
}

test('ya no existe migrarAcceso ni hay contraseña de fábrica en el código', () => {
  const accesos = require('../accesos');
  assert.equal(accesos.migrarAcceso, undefined);
  assert.equal(accesos.hashLegado, undefined);
  const raiz = path.join(__dirname, '..', '..');
  const fuente = fs.readFileSync(path.join(__dirname, '..', 'accesos.js'), 'utf8');
  assert.doesNotMatch(fuente, /password:\s*'[^']+'/, 'accesos.js no debe traer contraseñas escritas');
  assert.doesNotMatch(fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8'), /exports\.migrarAcceso/);
  assert.doesNotMatch(fs.readFileSync(path.join(raiz, 'index.html'), 'utf8'), /migrarAcceso/);
});

test('base vieja: asegurarAccesos borra los usuarios a la vista y NO crea ningún usuario', async () => {
  const db = baseLegada();
  await asegurarAccesos(db);
  assert.equal(db.datos.casaDoradaDatos.auth, undefined, 'ya no queda la contraseña cifrada a la vista');
  assert.equal(db.datos.casaDoradaDatos.usuarios, undefined);
  assert.deepEqual(db.datos.casaDoradaDatos.clientes, { a: 1 }, 'no toca los demás datos');
  assert.ok(db.datos.accesos.migrado);
  assert.equal(db.datos.accesos.usuarios, undefined, 'no crea un administrador de fábrica');
});

test('base vacía: asegurarAccesos no crea ningún administrador', async () => {
  const db = dbFalsa({});
  await asegurarAccesos(db);
  assert.ok(db.datos.accesos.migrado);
  assert.equal(db.datos.accesos.usuarios, undefined);
});

test('base ya migrada: asegurarAccesos no cambia nada', async () => {
  const { db } = baseMigrada();
  const antes = structuredClone(db.datos);
  await asegurarAccesos(db);
  assert.deepEqual(db.datos, antes);
});

test('restablecer: cambia la contraseña de un usuario existente y borra sus campos antiguos', async () => {
  const { db, auth } = baseMigrada();
  const r = await restablecerClave({ db, auth, usuario: 'admin', clave: 'nuevaAdmin1' });
  assert.deepEqual([r.creado, r.antes, r.rol], [false, true, 'admin']);
  assert.equal(auth.cuentas.uidA.password, 'nuevaAdmin1');
  const fila = db.datos.accesos.usuarios[claveDe('admin')];
  assert.ok(fila.uid === 'uidA' && fila.principal && !fila.salt && !fila.hash);
  assert.equal(Object.keys(auth.cuentas).length, 3, 'no crea cuentas nuevas');
});

test('restablecer: con administradores existentes, un usuario desconocido da error y no se crea', async () => {
  const { db, auth } = baseMigrada();
  await assert.rejects(restablecerClave({ db, auth, usuario: 'intruso', clave: 'abcdef1' }), (e) => e instanceof ErrorAcceso && e.status === 404);
  assert.equal(db.datos.accesos.usuarios[claveDe('intruso')], undefined);
  assert.equal(Object.keys(auth.cuentas).length, 3);
  await assert.rejects(restablecerClave({ db, auth, usuario: 'admin', clave: '123' }), (e) => e.status === 400);
});

test('restablecer: en una base sin administradores crea el primero (contraseña del secreto)', async () => {
  const db = baseLegada(), auth = authFalso();
  const r = await restablecerClave({ db, auth, usuario: 'admin', clave: 'Secreto99' });
  assert.equal(r.creado, true);
  const fila = db.datos.accesos.usuarios[claveDe('admin')];
  assert.ok(fila.uid && fila.principal && fila.rol === 'admin');
  assert.equal(auth.cuentas[fila.uid].password, 'Secreto99');
  assert.deepEqual(db.datos.accesos.uids[fila.uid], { usuario: 'admin', rol: 'admin' });
  assert.deepEqual(auth.cuentas[fila.uid].claims, { rol: 'admin', usuario: 'admin' });
  assert.equal(db.datos.casaDoradaDatos.auth, undefined);
  // Ya hay administrador: un segundo usuario desconocido no se crea.
  await assert.rejects(restablecerClave({ db, auth, usuario: 'otro', clave: 'Secreto99' }), (e) => e.status === 404);
});

test('limpiar: por defecto solo informa; con aplicar borra salt/hash/password de los migrados', async () => {
  const { db } = baseMigrada();
  db.datos.accesos.usuarios[claveDe('sinCuenta')] = { usuario: 'sinCuenta', rol: 'trabajador', activo: true, hash: 'h9', salt: 's9' };
  db.datos.casaDoradaDatos.auth = { usuario: 'admin', hash: 'x' };
  const antes = structuredClone(db.datos);

  const r1 = await limpiarClavesAntiguas({ db });
  assert.equal(r1.aplicado, false);
  assert.deepEqual(db.datos, antes, 'en modo revisar no cambia nada');
  assert.deepEqual(r1.conCampos.map((x) => `${x.usuario}:${x.campos.join('+')}`).sort(), ['admin:salt+hash', 'maria:password']);
  assert.deepEqual(r1.sinUid, ['sinCuenta']);
  assert.deepEqual(r1.nodosLegado, ['casaDoradaDatos/auth']);

  const r2 = await limpiarClavesAntiguas({ db, aplicar: true });
  assert.equal(r2.aplicado, true);
  const u = db.datos.accesos.usuarios;
  for (const n of ['admin', 'maria', 'pedro']) {
    const f = u[claveDe(n)];
    assert.ok(f.uid && f.salt === undefined && f.hash === undefined && f.password === undefined, n + ' limpio');
  }
  assert.equal(u[claveDe('admin')].principal, true, 'conserva el resto de la fila');
  assert.equal(u[claveDe('sinCuenta')].hash, 'h9', 'no toca a usuarios sin cuenta');
  assert.equal(db.datos.casaDoradaDatos.auth, undefined);
  assert.deepEqual(db.datos.casaDoradaDatos.clientes, { a: 1 });

  const r3 = await limpiarClavesAntiguas({ db, aplicar: true });
  assert.deepEqual([r3.aplicado, r3.conCampos.length, r3.nodosLegado.length], [false, 0, 0], 'segunda vez: nada que hacer');
});

test('administración de usuarios: solo administradores, crear, cambiar clave y eliminar', async () => {
  const { db, auth } = baseMigrada();
  const tAdmin = tokenDe(auth, 'admin'), tMaria = tokenDe(auth, 'maria');

  await assert.rejects(gestionarUsuarios({ db, auth, idToken: tMaria, accion: 'listar' }), (e) => e.status === 403);
  await assert.rejects(gestionarUsuarios({ db, auth, idToken: null, accion: 'listar' }), (e) => e.status === 401);

  await gestionarUsuarios({ db, auth, idToken: tAdmin, accion: 'crear', usuario: 'reportes', clave: 'lectura1', rol: 'lector' });
  await assert.rejects(gestionarUsuarios({ db, auth, idToken: tAdmin, accion: 'crear', usuario: 'reportes', clave: 'otra123', rol: 'lector' }), (e) => e.status === 409);
  await assert.rejects(gestionarUsuarios({ db, auth, idToken: tAdmin, accion: 'crear', usuario: 'x', clave: '123', rol: 'admin' }), (e) => e.status === 400);
  const { usuarios } = await gestionarUsuarios({ db, auth, idToken: tAdmin, accion: 'listar' });
  assert.deepEqual(usuarios.map((u) => `${u.usuario}:${u.rol}:${u.pendiente}`), ['admin:admin:false', 'maria:trabajador:false', 'pedro:trabajador:false', 'reportes:lector:false']);

  // Botón "Contraseña" de la ventana Usuarios: cambia la contraseña y deja la fila sin campos antiguos.
  await gestionarUsuarios({ db, auth, idToken: tAdmin, accion: 'clave', usuario: 'maria', clave: 'nueva123' });
  assert.equal(auth.cuentas.uidB.password, 'nueva123');
  assert.equal(db.datos.accesos.usuarios[claveDe('maria')].password, undefined);
  await gestionarUsuarios({ db, auth, idToken: tAdmin, accion: 'clave', usuario: 'admin', clave: 'adminNueva1' });
  assert.equal(auth.cuentas.uidA.password, 'adminNueva1');
  assert.equal(db.datos.accesos.usuarios[claveDe('admin')].principal, true);

  await assert.rejects(gestionarUsuarios({ db, auth, idToken: tAdmin, accion: 'eliminar', usuario: 'admin' }), (e) => e.status === 400);
  await gestionarUsuarios({ db, auth, idToken: tAdmin, accion: 'eliminar', usuario: 'maria' });
  assert.equal(auth.cuentas.uidB, undefined);
  assert.equal(db.datos.accesos.uids.uidB, undefined, 'las reglas ya no la dejan entrar');
  await assert.rejects(gestionarUsuarios({ db, auth, idToken: tMaria, accion: 'listar' }), (e) => e.status === 401);
});

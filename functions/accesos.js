// Accesos de Casa Dorada con Firebase Authentication.
//
// Cada usuario de la app (ej. "maria") es una cuenta de Firebase Auth con un correo interno que nadie
// usa para escribir: u<40 letras del SHA-256 del usuario>@usuarios.casadorada.app. La app calcula el
// mismo correo y entra con su contraseña.
//
// Lo privado vive en el nodo `accesos/` (las reglas no dejan leerlo desde la app):
//   accesos/usuarios/{clave} = { usuario, rol, activo, uid, principal?, creado }
//   accesos/uids/{uid}       = { usuario, rol }   ← lo que miran las reglas; cada quien lee solo el suyo
// Las contraseñas solo existen en Firebase Authentication: aquí no hay ninguna contraseña de fábrica ni
// se guardan contraseñas en la base de datos. Las filas antiguas que aún tengan salt/hash/password (de
// antes del paso a Firebase Authentication) ya no sirven para entrar; limpiarClavesAntiguas las borra.

const crypto = require('crypto');

const DOMINIO = 'usuarios.casadorada.app';
const ROLES = ['admin', 'trabajador', 'lector'];
const CAMPOS_ANTIGUOS = ['salt', 'hash', 'password'];

const sha256 = (s) => crypto.createHash('sha256').update(String(s), 'utf8').digest('hex');
const claveDe = (usuario) => sha256(String(usuario).trim()).slice(0, 40);
const emailDe = (usuario) => `u${claveDe(usuario)}@${DOMINIO}`;

class ErrorAcceso extends Error {
  constructor(status, mensaje) { super(mensaje); this.status = status; }
}

// Base vieja (de antes de Firebase Authentication): borra los usuarios y contraseñas que estaban dentro de
// casaDoradaDatos y deja la marca accesos/migrado. NUNCA crea usuarios ni copia contraseñas: el primer
// administrador de una base nueva se crea con el workflow "Restablecer contraseña de un usuario"
// (restablecerClave, con la contraseña del secreto CLAVE_RESTABLECER).
async function asegurarAccesos(db) {
  const migrado = (await db.ref('accesos/migrado').once('value')).val();
  if (migrado) return;
  await db.ref().update({
    'accesos/migrado': new Date().toISOString(),
    'casaDoradaDatos/auth': null,
    'casaDoradaDatos/usuarios': null,
  });
}

async function leerUsuario(db, usuario) {
  const c = claveDe(usuario);
  return { c, x: (await db.ref(`accesos/usuarios/${c}`).once('value')).val() };
}

// Crea (o actualiza) la cuenta de Firebase de un usuario con esa contraseña y deja su rol para las reglas.
async function guardarCuenta({ db, auth, c, x, clave }) {
  const email = emailDe(x.usuario);
  let uid = x.uid;
  if (uid) {
    try { await auth.updateUser(uid, { password: clave, disabled: false }); } catch (err) {
      if (err.code !== 'auth/user-not-found') throw err;
      uid = null;
    }
  }
  if (!uid) {
    try { uid = (await auth.createUser({ email, password: clave, displayName: x.usuario })).uid; } catch (err) {
      if (err.code !== 'auth/email-already-exists') throw err;
      uid = (await auth.getUserByEmail(email)).uid;
      await auth.updateUser(uid, { password: clave, disabled: false });
    }
  }
  // El rol viaja en la sesión (la app lo lee de ahí); las reglas además lo confirman en accesos/uids.
  await auth.setCustomUserClaims(uid, { rol: x.rol, usuario: x.usuario });
  await db.ref().update({
    [`accesos/usuarios/${c}`]: { usuario: x.usuario, rol: x.rol, activo: true, uid, ...(x.principal ? { principal: true } : {}), creado: x.creado || new Date().toISOString() },
    [`accesos/uids/${uid}`]: { usuario: x.usuario, rol: x.rol },
  });
  return uid;
}

// Workflow "Restablecer contraseña de un usuario": pone una contraseña nueva a un usuario que ya existe.
// Si la base no tiene NINGÚN administrador activo (base nueva o vacía), crea ese usuario como administrador
// principal; así nunca hace falta una contraseña de fábrica escrita en el código.
async function restablecerClave({ db, auth, usuario, clave }) {
  usuario = String(usuario || '').trim();
  clave = String(clave || '');
  if (!usuario) throw new ErrorAcceso(400, 'Falta el usuario.');
  if (clave.length < 6) throw new ErrorAcceso(400, 'La contraseña debe tener mínimo 6 caracteres.');
  await asegurarAccesos(db);
  const { c, x } = await leerUsuario(db, usuario);
  if (x && x.activo !== false) {
    await guardarCuenta({ db, auth, c, x, clave });
    return { ok: true, creado: false, antes: !!x.uid, usuario: x.usuario, rol: x.rol };
  }
  const todos = Object.values((await db.ref('accesos/usuarios').once('value')).val() || {}).filter((u) => u && u.activo !== false);
  if (todos.some((u) => u.rol === 'admin')) {
    throw new ErrorAcceso(404, `No existe el usuario "${usuario}". Usuarios guardados: ${todos.map((u) => u.usuario).join(', ')}`);
  }
  const nuevo = { usuario, rol: 'admin', principal: true };
  await guardarCuenta({ db, auth, c, x: nuevo, clave });
  return { ok: true, creado: true, antes: false, usuario, rol: 'admin' };
}

// Borra los campos de contraseñas antiguas (salt, hash, password) de los usuarios que ya tienen cuenta de
// Firebase (uid). Por defecto solo informa (aplicar = false). Los usuarios SIN uid no se tocan: se listan
// para que un administrador les ponga contraseña nueva (ventana Usuarios) o los elimine.
async function limpiarClavesAntiguas({ db, aplicar = false }) {
  const todos = (await db.ref('accesos/usuarios').once('value')).val() || {};
  const conCampos = [], sinUid = [], updates = {};
  for (const [c, x] of Object.entries(todos)) {
    if (!x) continue;
    const campos = CAMPOS_ANTIGUOS.filter((k) => x[k] !== undefined);
    if (!x.uid) { sinUid.push(x.usuario || c); continue; }
    if (!campos.length) continue;
    conCampos.push({ usuario: x.usuario || c, campos });
    for (const k of campos) updates[`accesos/usuarios/${c}/${k}`] = null;
  }
  const legado = await Promise.all(['casaDoradaDatos/auth', 'casaDoradaDatos/usuarios'].map((r) => db.ref(r).once('value').then((s) => (s.val() != null ? r : null))));
  for (const r of legado) if (r) updates[r] = null;
  if (aplicar && Object.keys(updates).length) await db.ref().update(updates);
  return { aplicado: !!aplicar && Object.keys(updates).length > 0, conCampos, sinUid, nodosLegado: legado.filter(Boolean) };
}

async function usuarioDelToken({ db, auth, idToken }) {
  if (!idToken) throw new ErrorAcceso(401, 'Inicia sesión otra vez.');
  let dec;
  try { dec = await auth.verifyIdToken(idToken); } catch (err) { throw new ErrorAcceso(401, 'La sesión venció: inicia sesión otra vez.'); }
  const yo = (await db.ref(`accesos/uids/${dec.uid}`).once('value')).val();
  if (!yo) throw new ErrorAcceso(403, 'Este usuario ya no tiene acceso.');
  return { uid: dec.uid, ...yo };
}

// Usuarios (solo administradores): listar, crear, cambiar contraseña, eliminar.
async function gestionarUsuarios({ db, auth, idToken, accion, usuario, clave, rol }) {
  const yo = await usuarioDelToken({ db, auth, idToken });
  if (yo.rol !== 'admin') throw new ErrorAcceso(403, 'Solo un administrador puede manejar usuarios.');
  await asegurarAccesos(db);
  const todos = (await db.ref('accesos/usuarios').once('value')).val() || {};
  if (accion === 'listar') {
    const usuarios = Object.values(todos)
      .filter((x) => x && x.activo !== false)
      .map((x) => ({ usuario: x.usuario, rol: x.rol, principal: !!x.principal, pendiente: !x.uid }))
      .sort((a, b) => (b.principal - a.principal) || a.usuario.localeCompare(b.usuario));
    return { ok: true, usuarios };
  }
  usuario = String(usuario || '').trim();
  if (!usuario) throw new ErrorAcceso(400, 'Escribe el usuario.');
  const { c, x } = await leerUsuario(db, usuario);
  if (accion === 'crear') {
    if (x && x.activo !== false) throw new ErrorAcceso(409, 'Ese usuario ya existe.');
    if (!ROLES.includes(rol)) throw new ErrorAcceso(400, 'Rol no válido.');
    if (String(clave || '').length < 6) throw new ErrorAcceso(400, 'La contraseña debe tener mínimo 6 caracteres.');
    await guardarCuenta({ db, auth, c, x: { usuario, rol, uid: x && x.uid }, clave: String(clave) });
    return { ok: true };
  }
  if (!x || x.activo === false) throw new ErrorAcceso(404, 'Ese usuario no existe.');
  if (accion === 'clave') {
    if (String(clave || '').length < 6) throw new ErrorAcceso(400, 'La contraseña debe tener mínimo 6 caracteres.');
    await guardarCuenta({ db, auth, c, x, clave: String(clave) });
    return { ok: true };
  }
  if (accion === 'eliminar') {
    if (x.principal) throw new ErrorAcceso(400, 'El administrador principal no se puede eliminar.');
    if (x.uid && x.uid === yo.uid) throw new ErrorAcceso(400, 'No te puedes eliminar a ti mismo.');
    if (x.uid) {
      try { await auth.deleteUser(x.uid); } catch (err) { if (err.code !== 'auth/user-not-found') throw err; }
    }
    await db.ref().update({ [`accesos/usuarios/${c}`]: null, ...(x.uid ? { [`accesos/uids/${x.uid}`]: null } : {}) });
    return { ok: true };
  }
  throw new ErrorAcceso(400, 'Acción no válida.');
}

module.exports = { guardarCuenta, emailDe, claveDe, asegurarAccesos, restablecerClave, limpiarClavesAntiguas, gestionarUsuarios, usuarioDelToken, ErrorAcceso, ROLES, CAMPOS_ANTIGUOS };

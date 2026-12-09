// Pone una contraseña nueva a un usuario de la app y prueba que con ella se pueda entrar.
// Lo usa el workflow "Restablecer contraseña de un usuario" (la clave llega por el secreto de GitHub
// CLAVE_RESTABLECER; nunca se imprime). En una base sin administradores crea el primero.
//
//   GOOGLE_APPLICATION_CREDENTIALS=... CLAVE_RESTABLECER=... node scripts/restablecer-clave.js admin

const admin = require('firebase-admin');
const { restablecerClave, emailDe } = require('../accesos');

const API_KEY = 'AIzaSyBj9rIuZdfCFf0GoEUWelGEx9MRJ-CX9uc';
const SITIO = 'https://registros-casa-dorada.web.app/';

async function main() {
  const usuario = String(process.argv[2] || '').trim();
  const clave = process.env.CLAVE_RESTABLECER || '';
  if (!usuario) throw new Error('Falta el usuario.');
  if (clave.length < 6) throw new Error('El secreto CLAVE_RESTABLECER no existe o tiene menos de 6 caracteres.');
  admin.initializeApp({ databaseURL: 'https://pedidos-nuevo-default-rtdb.firebaseio.com' });
  const db = admin.database(), auth = admin.auth();
  // Si la base no tiene ningún administrador, crea este usuario como administrador principal.
  const x = await restablecerClave({ db, auth, usuario, clave });
  if (x.creado) console.log(`::notice::No había ningún administrador: se creó "${x.usuario}" como administrador principal.`);
  else console.log(`::notice::Usuario "${x.usuario}" (${x.rol}). Cuenta de Firebase antes: ${x.antes ? 'sí' : 'no (aún no había entrado)'}.`);
  console.log('Contraseña nueva guardada.');

  // Prueba de ingreso igual que la app (con el sitio como origen, por si la clave de API tiene restricciones).
  const r = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${API_KEY}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Referer: SITIO, Origin: SITIO.slice(0, -1) },
    body: JSON.stringify({ email: emailDe(x.usuario), password: clave, returnSecureToken: true }),
  });
  const j = await r.json().catch(() => ({}));
  if (r.ok && j.idToken) console.log(`::notice::Prueba de ingreso OK: "${x.usuario}" ya puede entrar con la contraseña nueva.`);
  else {
    console.log(`::error::Prueba de ingreso FALLÓ: ${(j.error && j.error.message) || 'HTTP ' + r.status}`);
    process.exitCode = 1;
  }
}

// firebase-admin deja la conexión abierta: se cierra el proceso al terminar.
main().then(() => process.exit(process.exitCode || 0)).catch((err) => { console.error('::error::' + err.message); process.exit(1); });

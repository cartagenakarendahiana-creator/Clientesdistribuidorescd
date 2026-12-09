// Borra de la base las contraseñas antiguas (campos salt, hash, password de accesos/usuarios) de los
// usuarios que ya tienen cuenta de Firebase Authentication, y los nodos viejos casaDoradaDatos/auth y
// casaDoradaDatos/usuarios si todavía existen. No toca a usuarios sin cuenta (solo los lista).
//
// Por defecto SOLO INFORMA (no cambia nada). Para borrar de verdad hay que pasar --aplicar.
//
//   GOOGLE_APPLICATION_CREDENTIALS=... node scripts/limpiar-claves-antiguas.js            ← solo revisa
//   GOOGLE_APPLICATION_CREDENTIALS=... node scripts/limpiar-claves-antiguas.js --aplicar  ← borra
//
// Lo usa el workflow "Limpiar contraseñas antiguas de la base". Nunca imprime valores, solo nombres de campos.

const admin = require('firebase-admin');
const { limpiarClavesAntiguas } = require('../accesos');

async function main() {
  const aplicar = process.argv.includes('--aplicar');
  admin.initializeApp({ databaseURL: process.env.FIREBASE_DB_URL || 'https://pedidos-nuevo-default-rtdb.firebaseio.com' });
  const r = await limpiarClavesAntiguas({ db: admin.database(), aplicar });
  console.log(aplicar ? 'Modo: APLICAR (borra).' : 'Modo: solo revisar (no cambia nada). Usa --aplicar para borrar.');
  if (!r.conCampos.length && !r.nodosLegado.length) console.log('::notice::No hay contraseñas antiguas que borrar.');
  for (const x of r.conCampos) console.log(`- "${x.usuario}": ${x.campos.join(', ')}${aplicar ? ' → borrado' : ' → se borraría'}`);
  for (const n of r.nodosLegado) console.log(`- nodo ${n}${aplicar ? ' → borrado' : ' → se borraría'}`);
  if (r.sinUid.length) {
    console.log(`::warning::Usuarios SIN cuenta de Firebase (no se tocaron; ya no pueden entrar hasta que un administrador les ponga contraseña nueva o los elimine): ${r.sinUid.join(', ')}`);
  }
}

// firebase-admin deja la conexión abierta: se cierra el proceso al terminar.
main().then(() => process.exit(0)).catch((err) => { console.error('::error::' + err.message); process.exit(1); });

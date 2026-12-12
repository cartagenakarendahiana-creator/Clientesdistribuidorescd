// Error con código HTTP para responderle a la otra app (400 datos, 401 clave, 404 no existe, 503 apagada).
class ErrorApi extends Error {
  constructor(status, mensaje, datos) { super(mensaje); this.status = status; if (datos) this.datos = datos; }
}
module.exports = { ErrorApi };

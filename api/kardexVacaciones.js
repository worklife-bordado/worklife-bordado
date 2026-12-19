// api/kardexVacaciones.js
// Envía por correo al trabajador su kardex de vacaciones (saldo de días pendientes y detalle).
//
// Lo llama la app (módulo Vacaciones → "Enviar kardex por correo") SOLO un administrador:
// la función verifica el token de Firebase del usuario y que su rol sea "admin".
// El saldo se recalcula aquí, con los datos guardados en Firestore (config/usuarios y la
// colección vacaciones), para que el correo nunca dependa de lo que mande el navegador.
// Cada envío queda registrado en la colección "kardexEnviados".
//
// Variables de entorno (las mismas de notificarEstatus.js):
//   RESEND_API_KEY, FIREBASE_SERVICE_ACCOUNT

// Se usa la forma modular de firebase-admin (igual que firma.js, checada.js y ruta-movil.js).
// La forma antigua (admin.apps / admin.firestore()) truena en la versión instalada en Vercel:
// "Cannot read properties of undefined (reading 'length')".
const { initializeApp, getApps, cert } = require("firebase-admin/app");
const { getFirestore } = require("firebase-admin/firestore");
// OJO: NO se usa "firebase-admin/auth". Esa parte depende de la librería "jose", que ya solo
// viene como módulo ES y truena en Vercel con ERR_REQUIRE_ESM al arrancar la función.
// En su lugar el token se valida con el servicio oficial de Google (Identity Toolkit
// accounts:lookup): Google revisa firma y vigencia, y solo responde si el token es válido.
// La clave web es la misma pública que trae App.js (firebaseConfig.apiKey); se puede
// sobrescribir con la variable FIREBASE_WEB_API_KEY.
const WEB_API_KEY = process.env.FIREBASE_WEB_API_KEY || "AIzaSyAXCwSRQiIr4otv6I3kJVz7IzdgvV8yxxA";
async function verificarToken(idToken) {
  const r = await fetch("https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=" + encodeURIComponent(WEB_API_KEY), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ idToken }),
  });
  const d = await r.json().catch(() => ({}));
  const u = r.ok && d && Array.isArray(d.users) ? d.users[0] : null;
  if (!u || !u.email) {
    const e = new Error("Sesión no válida o vencida. Cierra sesión y vuelve a entrar.");
    e.status = 401;
    throw e;
  }
  return { email: u.email, name: u.displayName || "" };
}

// La conexión a Firebase se abre DENTRO del manejador: si la cuenta de servicio falta o está
// mal pegada en Vercel, la app recibe el motivo exacto en vez de un "Error 500" sin explicación.
let db = null;
function conectar() {
  if (db) return db;
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) throw new Error("Falta la variable FIREBASE_SERVICE_ACCOUNT en Vercel");
  let cred;
  try { cred = JSON.parse(raw); } catch (e) { throw new Error("FIREBASE_SERVICE_ACCOUNT no es un JSON válido"); }
  if (!getApps().length) initializeApp({ credential: cert(cred) });
  db = getFirestore();
  return db;
}

const emailValido = (s) => /^\S+@\S+\.\S+$/.test(String(s || "").trim());
const esc = (s) => String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const MESES = ["enero","febrero","marzo","abril","mayo","junio","julio","agosto","septiembre","octubre","noviembre","diciembre"];

// ── Misma regla que la app (art. 76 LFT) ──
function diasVacLey(anios) {
  const n = Math.floor(Number(anios) || 0);
  if (n < 1) return 0;
  if (n <= 5) return 10 + 2 * n;
  return 22 + 2 * Math.floor((n - 6) / 5);
}
function hoyMX() {
  // Fecha de hoy en Ciudad de México (YYYY-MM-DD)
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Mexico_City", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}
function aniosServicio(ingreso, ref) {
  if (!ingreso) return 0;
  const [ay, am, ad] = ingreso.split("-").map(Number);
  const [ry, rm, rd] = ref.split("-").map(Number);
  let n = ry - ay;
  if (rm < am || (rm === am && rd < ad)) n--;
  return Math.max(0, n);
}
function aniversario(ingreso, n) {
  const [y, m, d] = ingreso.split("-");
  return (Number(y) + n) + "-" + m + "-" + d;
}
function fechaLarga(iso) {
  if (!iso) return "—";
  const [y, m, d] = String(iso).slice(0, 10).split("-").map(Number);
  return d + " de " + MESES[m - 1] + " de " + y;
}
const cuenta = (s) => s && s.estado !== "rechazada" && s.estado !== "cancelada";
function estadoTxt(s, hoy) {
  if (s.estado === "autorizada") return s.fin && s.fin < hoy ? "Disfrutada" : "Autorizada";
  return { solicitada: "Pendiente de autorizar", rechazada: "Rechazada", cancelada: "Cancelada" }[s.estado] || s.estado;
}

// Saldo: MISMA lógica que infoVacaciones() de App.js (dos modos de arranque).
//  a) "Saldo al día" (vacSaldoInicial + vacSaldoFecha): ese saldo ya incluye todo lo anterior;
//     se suman los aniversarios cumplidos DESPUÉS de la fecha de captura y se restan las
//     solicitudes que empiezan en o después de esa fecha.
//  b) Antiguo (vacArrastre + vacInicioPeriodo): arrastre + derechos desde el periodo inicial
//     − solicitudes de esos periodos.
function calcSaldo(persona, sols, hoy) {
  const N = aniosServicio(persona.fechaIngreso, hoy);
  if (persona.vacSaldoFecha && persona.vacSaldoInicial !== "" && persona.vacSaldoInicial != null) {
    const corte = String(persona.vacSaldoFecha).slice(0, 10);
    const N0 = aniosServicio(persona.fechaIngreso, corte);
    let derechoNuevo = 0;
    for (let n = N0 + 1; n <= N; n++) derechoNuevo += diasVacLey(n);
    const inicial = Number(persona.vacSaldoInicial) || 0;
    const consideradas = sols.filter(s => cuenta(s) && String(s.inicio || "") >= corte);
    const usados = consideradas.reduce((t, s) => t + (Number(s.dias) || 0), 0);
    return { modo: "saldo", N, corte, inicial, derechoNuevo, usados, consideradas, pendientes: inicial + derechoNuevo - usados };
  }
  const nIni = Math.max(1, Number(persona.vacInicioPeriodo) || N || 1);
  let derecho = 0;
  for (let n = nIni; n <= N; n++) derecho += diasVacLey(n);
  const arrastre = Number(persona.vacArrastre) || 0;
  const consideradas = sols.filter(s => cuenta(s) && (Number(s.periodo) || 0) >= nIni);
  const usados = consideradas.reduce((t, s) => t + (Number(s.dias) || 0), 0);
  return { modo: "periodos", N, arrastre, derecho, usados, consideradas, pendientes: arrastre + derecho - usados };
}

module.exports = async (req, res) => {
  if (req.method !== "POST") return res.status(405).json({ error: "Método no permitido" });
  try {
    conectar();
    // 1) Solo administración
    const m = String(req.headers.authorization || "").match(/^Bearer (.+)$/);
    if (!m) return res.status(401).json({ error: "Falta autenticación" });
    const tok = await verificarToken(m[1]);
    const email = String(tok.email || "").toLowerCase();
    const usSnap = await db.collection("config").doc("usuarios").get();
    const us = usSnap.exists ? usSnap.data() : {};
    const rol = email === "gerencia@worklife.com.mx" ? "admin" : ((us.roles || {})[email] || null);
    if (rol !== "admin") return res.status(403).json({ error: "Solo administración puede enviar el kardex" });

    const { personaId, para, saludo } = req.body || {};
    if (!personaId) return res.status(400).json({ error: "Falta la persona" });
    if (!emailValido(para)) return res.status(400).json({ error: "Correo de destino inválido" });
    const persona = (us.lista || []).find(p => p.id === personaId);
    if (!persona) return res.status(404).json({ error: "Persona no encontrada" });
    if (!persona.fechaIngreso) return res.status(400).json({ error: "La persona no tiene fecha de ingreso" });

    // 2) Saldo (misma lógica que la app)
    const hoy = hoyMX();
    const vSnap = await db.collection("vacaciones").where("personaId", "==", personaId).get();
    const sols = vSnap.docs.map(d => d.data());
    const k = calcSaldo(persona, sols, hoy);
    const { N, usados, pendientes } = k;
    const proxAniv = aniversario(persona.fechaIngreso, N + 1);

    // 3) Correo
    const nombreCorto = String(saludo || "").trim() || String(persona.nombre || "").split(" ")[0];
    const firmante = String(tok.name || "").trim();
    const filas = k.consideradas.slice().sort((a, b) => String(b.inicio).localeCompare(String(a.inicio))).map(s => `
      <tr>
        <td style="padding:6px 8px;border-bottom:1px solid #e5e7eb">${esc(fechaLarga(s.inicio))} al ${esc(fechaLarga(s.fin))}</td>
        <td style="padding:6px 8px;border-bottom:1px solid #e5e7eb;text-align:center">${esc(s.dias)}</td>
        <td style="padding:6px 8px;border-bottom:1px solid #e5e7eb">${esc(estadoTxt(s, hoy))}</td>
      </tr>`).join("");
    const p = (t) => `<p style="margin:0 0 14px">${t}</p>`;
    const html = `<!doctype html><html><body style="margin:0;background:#f3f4f6;font-family:Arial,Helvetica,sans-serif;color:#111827">
      <div style="max-width:600px;margin:0 auto;padding:24px 16px">
        <div style="background:#ffffff;border-radius:12px;padding:28px 26px;font-size:15px;line-height:1.6">
          ${p("Hola " + esc(nombreCorto) + ":")}
          ${p("Con la finalidad de mantenerte informado y facilitar la planificación de tus vacaciones, te compartimos tu saldo de días pendientes por disfrutar:")}
          <div style="margin:18px 0;padding:16px 18px;background:#ecfdf5;border:1px solid #a7f3d0;border-radius:10px;font-size:17px">
            <b>Días de vacaciones pendientes: ${esc(pendientes)}</b>
          </div>
          ${p("Te invitamos a programar oportunamente tus vacaciones en coordinación con tu jefe inmediato, considerando tanto tus necesidades personales como la continuidad de nuestras operaciones.")}
          ${p("En Worklife reconocemos la importancia del descanso y del equilibrio entre la vida laboral y personal, por lo que te alentamos a disfrutar de este tiempo.")}
          ${p("Si tienes alguna duda sobre tu saldo de vacaciones o el proceso de solicitud, por favor, acércate a tu jefe inmediato.")}
          <p style="margin:22px 0 0">Saludos cordiales,<br>${firmante ? esc(firmante) + "<br>" : ""}WORK-LIFE Uniformes</p>
        </div>
        <div style="background:#ffffff;border-radius:12px;padding:20px 22px;margin-top:14px;font-size:13px;line-height:1.55;color:#374151">
          <div style="font-weight:bold;font-size:14px;color:#111827;margin-bottom:8px">Tu kardex de vacaciones al ${esc(fechaLarga(hoy))}</div>
          Fecha de ingreso: ${esc(fechaLarga(persona.fechaIngreso))} · Años de servicio cumplidos: ${esc(N)}<br>
          ${k.modo === "saldo"
            ? "Saldo pendiente registrado al " + esc(fechaLarga(k.corte)) + ": " + esc(k.inicial) + " día(s)<br>"
              + (k.derechoNuevo ? "Días generados por aniversarios posteriores: " + esc(k.derechoNuevo) + "<br>" : "")
              + "Días tomados o solicitados desde el " + esc(fechaLarga(k.corte)) + ": " + esc(usados) + "<br>"
            : "Días que te corresponden en tu periodo actual (art. 76 LFT): " + esc(diasVacLey(N)) + "<br>"
              + (k.arrastre ? "Días pendientes de años anteriores: " + esc(k.arrastre) + "<br>" : "")
              + "Días tomados o solicitados: " + esc(usados) + "<br>"}
          Tu próximo aniversario es el ${esc(fechaLarga(proxAniv))} (te corresponderán ${esc(diasVacLey(N + 1))} días).
          ${filas ? `<table style="width:100%;border-collapse:collapse;margin-top:12px;font-size:13px">
            <tr style="background:#f3f4f6"><th style="text-align:left;padding:6px 8px">Periodo</th><th style="padding:6px 8px">Días</th><th style="text-align:left;padding:6px 8px">Estatus</th></tr>
            ${filas}</table>` : ""}
        </div>
      </div></body></html>`;

    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) return res.status(500).json({ error: "RESEND_API_KEY no configurada" });
    const payload = {
      from: "WORK-LIFE Uniformes <avisos@notificaciones.worklife.com.mx>",
      to: [String(para).trim()],
      subject: "Tu saldo de vacaciones: " + pendientes + " día(s) pendientes",
      html,
      reply_to: email,
    };
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: "Bearer " + apiKey, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) return res.status(502).json({ error: "Resend rechazó el correo (" + r.status + "): " + (data.message || data.name || "sin detalle"), detalle: data });

    // 4) Registro del envío
    // El correo ya salió: si el registro falla, no se reporta como error de envío.
    await db.collection("kardexEnviados").add({
      personaId, nombre: persona.nombre || "", para: String(para).trim(), pendientes,
      enviadoPor: email, enviadoPorNombre: firmante, resendId: data.id || "", fecha: new Date().toISOString(),
    }).catch(e => console.error("kardexVacaciones registro:", e));
    return res.status(200).json({ ok: true, pendientes, to: para });
  } catch (e) {
    console.error("kardexVacaciones:", e);
    return res.status((e && e.status) || 500).json({ error: String((e && e.message) || e) });
  }
};

const crypto = require("crypto");
const express = require("express");
const router = express.Router();
const { procesarMensaje } = require("./bot/estados");
const supabase = require("./database/db");

// ─── Rate limiting por teléfono ───────────────────────────────────────────────
const MAX_MENSAJES  = 10
const VENTANA_MS    = 60_000   // 60 segundos
const _rateLimitMap = new Map()

function excedeLimite(telefono) {
  const ahora = Date.now()
  let registro = _rateLimitMap.get(telefono)

  if (!registro || ahora - registro.inicio >= VENTANA_MS) {
    registro = { inicio: ahora, count: 0 }
  }

  registro.count++
  _rateLimitMap.set(telefono, registro)
  return registro.count > MAX_MENSAJES
}

// Limpieza periódica para no acumular entradas de números inactivos
setInterval(() => {
  const ahora = Date.now()
  for (const [tel, reg] of _rateLimitMap) {
    if (ahora - reg.inicio >= VENTANA_MS) _rateLimitMap.delete(tel)
  }
}, VENTANA_MS)

// Verificación del webhook
router.get("/", (req, res) => {
  const mode      = req.query["hub.mode"];
  const token     = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  if (mode === "subscribe" && token === process.env.VERIFY_TOKEN) {
    console.log("✅ Webhook verificado!");
    res.status(200).send(challenge);
  } else {
    res.sendStatus(403);
  }
});

// ─── Firma de Meta (X-Hub-Signature-256) ──────────────────────────────────────
// Meta firma cada POST con HMAC-SHA256 del cuerpo usando el App Secret.
// Sin APP_SECRET configurado se acepta todo (con aviso) para no tumbar el bot.
if (!process.env.APP_SECRET) {
  console.warn("⚠️ APP_SECRET no configurado: los POST del webhook NO se verifican.");
}

function firmaValida(req) {
  const secreto = process.env.APP_SECRET;
  if (!secreto) return true;

  const cabecera = req.get("x-hub-signature-256") || "";
  if (!cabecera.startsWith("sha256=") || !req.rawBody) return false;

  const esperada = crypto.createHmac("sha256", secreto).update(req.rawBody).digest();
  let recibida;
  try {
    recibida = Buffer.from(cabecera.slice(7), "hex");
  } catch {
    return false;
  }
  return recibida.length === esperada.length && crypto.timingSafeEqual(recibida, esperada);
}

// ─── Deduplicación por id de mensaje (wamid) ──────────────────────────────────
// Meta reintenta si no recibe un 200 a tiempo. En memoria: se pierde al reiniciar.
const DEDUP_TTL_MS  = 60 * 60_000   // 1 hora
const _procesados   = new Map()      // wamid -> timestamp

function yaProcesado(wamid) {
  if (!wamid) return false;
  if (_procesados.has(wamid)) return true;
  _procesados.set(wamid, Date.now());
  return false;
}

setInterval(() => {
  const limite = Date.now() - DEDUP_TTL_MS
  for (const [id, t] of _procesados) {
    if (t < limite) _procesados.delete(id)
  }
}, 5 * 60_000).unref()

// ─── Cola por teléfono ────────────────────────────────────────────────────────
// Procesa en orden los mensajes de un mismo cliente para no pisar su sesión.
const _colas = new Map()   // telefono -> Promise

function encolar(telefono, tarea) {
  const anterior = _colas.get(telefono) || Promise.resolve();
  const actual = anterior.then(tarea).catch((err) => {
    console.error(`❌ Error procesando mensaje de ${ocultar(telefono)}:`, err?.message || err);
  });
  _colas.set(telefono, actual);
  actual.finally(() => {
    if (_colas.get(telefono) === actual) _colas.delete(telefono);
  });
}

// Para logs: no mostrar el teléfono completo
function ocultar(telefono) {
  const t = String(telefono || "");
  return t.length > 4 ? `***${t.slice(-4)}` : "***";
}

function textoDeMensaje(msg) {
  if (msg.type === "interactive") {
    return msg.interactive?.button_reply?.id || msg.interactive?.list_reply?.id || "";
  }
  if (msg.type === "button") return msg.button?.payload || msg.button?.text || "";
  return msg.text?.body || "";
}

async function obtenerEmpresa(phoneNumId) {
  const { data: empresa, error } = await supabase
    .from("empresas")
    .select("id, nombre, activo, whatsapp_number")
    .eq("whatsapp_phone_number_id", phoneNumId)
    .single();

  if (!empresa || !empresa.activo) {
    console.warn(
      `⚠️ phone_number_id no reconocido o empresa inactiva: ${phoneNumId}` +
      (error ? ` (Supabase ${error.code})` : "")
    );
    return null;
  }
  return empresa;
}

async function procesarCambio(value) {
  const messages = value?.messages;
  if (!messages?.length) return;   // estados de entrega, etc.

  const phoneNumId = value?.metadata?.phone_number_id;
  const empresa = await obtenerEmpresa(phoneNumId);
  if (!empresa) return;

  for (const msg of messages) {
    if (yaProcesado(msg.id)) continue;

    const telefono = msg.from;
    if (excedeLimite(telefono)) {
      console.warn(`⚠️ Rate limit alcanzado para ${ocultar(telefono)}`);
      continue;
    }

    const texto = textoDeMensaje(msg);
    console.log(`📩 [${empresa.nombre}] ${msg.type} de ${ocultar(telefono)}`);
    encolar(telefono, () => procesarMensaje(telefono, texto, empresa));
  }
}

// Recibir mensajes: se responde 200 al momento y se procesa después
router.post("/", (req, res) => {
  if (!firmaValida(req)) {
    console.warn("⚠️ POST al webhook con firma inválida: rechazado");
    return res.sendStatus(401);
  }

  res.sendStatus(200);

  const body = req.body;
  if (body?.object !== "whatsapp_business_account") return;

  for (const entry of body.entry || []) {
    for (const change of entry.changes || []) {
      if (change.field !== "messages") continue;
      procesarCambio(change.value).catch((err) => {
        console.error("❌ Error en webhook:", err?.message || err);
      });
    }
  }
});

module.exports = router;

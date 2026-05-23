const https = require("https");

const ONESIGNAL_APP_ID = "d2917159-fdc9-41ad-ab22-f6e172d1677d";
const ONESIGNAL_API_KEY = "os_v2_app_2kixcwp5zfa23kzc63qxfulhpxtl24pegwse3buglgtg4snvj2wj5sja5pa64hdpt4dwhnzvbrb775vta7y33ljwibznvz42zjobn5a";
const FIREBASE_PROJECT = "eunoia-shop-hn";
const FIREBASE_API_KEY = "AIzaSyCK6G6h0UzSLO2e57PZHbxUEOS2hAfnwbU";
const APP_URL = "https://whimsical-marigold-dd4664.netlify.app";
const FIRESTORE_BASE = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT}/databases/(default)/documents`;

exports.handler = async function(event) {
  try {
    // Obtener todos los pedidos En Camino
    const docs = await getPedidosEnCamino();
    const ahora = Date.now();
    const HOY = new Date(); HOY.setHours(0,0,0,0);
    const TRES_DIAS = 3 * 86400000;

    const notifs = [];

    // ── PEDIDOS RETRASADOS (+3 días) ──────────────────────────────────
    const retrasados = docs.filter(d => {
      const fecha = getNum(d, 'fecha');
      return fecha && (ahora - fecha) > TRES_DIAS;
    });

    for (const d of retrasados) {
      const nombre = getStr(d, 'nombre');
      const docId = d.name.split('/').pop();
      const guia = getStr(d, 'guia');
      const dias = Math.floor((ahora - getNum(d, 'fecha')) / 86400000);
      notifs.push({
        headings: { es: `⚠️ Pedido retrasado — ${dias} días` },
        contents: { es: `📦 ${nombre} · ${guia} lleva ${dias} días sin entrega` },
        url: `${APP_URL}?pedido=${docId}&tab=p-s`
      });
    }

    // ── CAMBIOS EN BOX FULL (comparar último estado guardado) ─────────
    for (const d of docs) {
      const docId = d.name.split('/').pop();
      const nombre = getStr(d, 'nombre');
      const guia = getStr(d, 'guiaTracking') || getStr(d, 'guia');
      const estadoGuardado = getStr(d, 'ultimoEstadoBF');

      // Consultar Box Full
      try {
        const html = await fetchHtml(`https://tracking.goboxful.com/?shipment=${guia}`);
        const pasos = ['Creado','Registrado','Recolectado','Ruta a destino','Entregado'];
        let ultimoPasoActual = '';
        for (const paso of pasos) {
          if (html.includes(paso)) ultimoPasoActual = paso;
        }

        if (ultimoPasoActual && ultimoPasoActual !== estadoGuardado) {
          // Guardar nuevo estado en Firestore
          await patchFirestore(docId, { ultimoEstadoBF: ultimoPasoActual });

          const esEntregado = ultimoPasoActual === 'Entregado';
          const tab = esEntregado ? 'p-h' : 'p-s';
          const emoji = esEntregado ? '✅' : ultimoPasoActual === 'Ruta a destino' ? '🚚' : '📦';

          notifs.push({
            headings: { es: `${emoji} ${nombre}` },
            contents: { es: `Estado actualizado: ${ultimoPasoActual}` },
            url: `${APP_URL}?pedido=${docId}&tab=${tab}`
          });

          // Si fue entregado, actualizar estado en Firebase
          if (esEntregado) {
            await patchFirestore(docId, { estado: 'Entregado', fechaCierre: ahora, entregadoAutoBoxFull: true });
          }
        }
      } catch(e) { /* Box Full no respondió, continuar */ }
    }

    // ── RESUMEN DIARIO ────────────────────────────────────────────────
    if (docs.length > 0) {
      notifs.push({
        headings: { es: `📊 Flash Tracking — Resumen` },
        contents: { es: `${docs.length} envío${docs.length>1?'s':''} activo${docs.length>1?'s':''}${retrasados.length>0?` · ⚠️ ${retrasados.length} retrasado${retrasados.length>1?'s':''}`:' · Todo al día ✅'}` },
        url: APP_URL
      });
    }

    // Enviar notificaciones (máx 5 para no spamear)
    const paraEnviar = notifs.slice(0, 5);
    const resultados = [];
    for (const notif of paraEnviar) {
      try {
        const r = await pushOneSignal(notif);
        resultados.push(r);
        await sleep(800);
      } catch(e) {}
    }

    return {
      statusCode: 200,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ok: true, enviadas: paraEnviar.length, retrasados: retrasados.length, total: docs.length })
    };

  } catch(err) {
    return { statusCode: 500, body: JSON.stringify({ error: err.message }) };
  }
};

// ── HELPERS ───────────────────────────────────────────────────────────
function getStr(doc, field) {
  return doc.fields?.[field]?.stringValue || '';
}
function getNum(doc, field) {
  return Number(doc.fields?.[field]?.integerValue || doc.fields?.[field]?.doubleValue || 0);
}

async function getPedidosEnCamino() {
  const url = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT}/databases/(default)/documents:runQuery?key=${FIREBASE_API_KEY}`;
  const res = await postJson(url, {
    structuredQuery: {
      from: [{ collectionId: "pedidos" }],
      where: { fieldFilter: { field: { fieldPath: "estado" }, op: "EQUAL", value: { stringValue: "En Camino" } } }
    }
  });
  return JSON.parse(res).filter(d => d.document).map(d => d.document);
}

async function patchFirestore(docId, fields) {
  const body = { fields: {} };
  for (const [k, v] of Object.entries(fields)) {
    if (typeof v === 'string') body.fields[k] = { stringValue: v };
    else if (typeof v === 'number') body.fields[k] = { integerValue: String(v) };
    else if (typeof v === 'boolean') body.fields[k] = { booleanValue: v };
  }
  const fieldPaths = Object.keys(fields).join(',');
  const url = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT}/databases/(default)/documents/pedidos/${docId}?updateMask.fieldPaths=${fieldPaths}&key=${FIREBASE_API_KEY}`;
  return fetch(url, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}

async function pushOneSignal(notif) {
  return postJson("https://onesignal.com/api/v1/notifications", {
    app_id: ONESIGNAL_APP_ID,
    included_segments: ["All"],
    headings: notif.headings,
    contents: notif.contents,
    url: notif.url || APP_URL,
    android_accent_color: "F97316"
  }, { "Authorization": `Key ${ONESIGNAL_API_KEY}` });
}

function fetchHtml(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      headers: { "User-Agent": "Mozilla/5.0 Chrome/120.0.0.0 Safari/537.36" },
      timeout: 8000
    }, res => {
      const chunks = [];
      res.on("data", c => chunks.push(c));
      res.on("end", () => resolve(Buffer.concat(chunks).toString("utf-8")));
    });
    req.on("error", reject);
    req.on("timeout", () => { req.destroy(); reject(new Error("Timeout")); });
  });
}

function postJson(url, body, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const u = new URL(url);
    const req = https.request({
      hostname: u.hostname, path: u.pathname + u.search, method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data), ...extraHeaders }
    }, res => {
      let out = '';
      res.on('data', c => out += c);
      res.on('end', () => resolve(out));
    });
    req.on('error', reject);
    req.write(data); req.end();
  });
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

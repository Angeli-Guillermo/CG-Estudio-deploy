/**
 * Recibe las consultas del formulario de contacto (#contacto en index.html)
 * y las manda por email vía Resend.
 *
 * Reemplaza a Netlify Forms: ese mecanismo dependía de que Netlify sirviera
 * el sitio y parseara un <form> estático — desde la migración a Vercel, el
 * POST a "/" que hacía el JS devolvía 405 siempre, así que el 100% de las
 * consultas del sitio se perdían (el usuario veía el error y tenía que
 * escribir por WhatsApp/mail a mano). Ver auditoría 06-sep-2026.
 *
 * cgestudioasociados.com.ar todavía no está verificado como dominio propio en
 * Resend (límite de dominios del plan) — se manda desde el dominio ya
 * verificado de El Tano Design, con reply-to a quien completó el formulario.
 * El sitio ya acredita "Diseñado por El Tano Design" en el footer.
 *
 * Función serverless "plana" (sin @vercel/node) — Vercel detecta cualquier
 * archivo bajo /api como función Node y parsea el body JSON solo si el
 * Content-Type es application/json, que es lo que manda el front.
 */

export const config = { runtime: 'edge' };

const AREAS = ['', 'Derecho Civil', 'Derecho Corporativo', 'Derecho Laboral', 'Contratos', 'Otra'];
// Los mismos topes que los maxlength del formulario en index.html.
const MAX = { nombre: 100, email: 254, telefono: 40, mensaje: 4000 };
const MAX_BODY = 20_000; // bytes
const EMAIL_RE = /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]{2,}$/;
const TIMEOUT_MS = 8_000;

interface LeadRequestBody {
  nombre?: unknown;
  email?: unknown;
  telefono?: unknown;
  area?: unknown;
  mensaje?: unknown;
  consentimiento?: unknown;
  botField?: unknown;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function json(data: object, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers },
  });
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

// Lee el cuerpo por partes y corta apenas pasa el tope, sin cargarlo entero en memoria.
// Devuelve null si es demasiado grande.
async function readLimited(req: Request, max: number): Promise<string | null> {
  if (Number(req.headers.get('content-length')) > max) return null;
  if (!req.body) return '';
  const reader = req.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
}

export default async function handler(req: Request): Promise<Response> {
  if (req.method !== 'POST') {
    return json({ error: 'Method not allowed' }, 405, { Allow: 'POST' });
  }

  const apiKey = process.env.RESEND_API_KEY;
  const notifyEmail = process.env.LEADS_NOTIFY_EMAIL;
  if (!apiKey || !notifyEmail) {
    console.error('[api/leads] Falta RESEND_API_KEY o LEADS_NOTIFY_EMAIL en las env vars de Vercel');
    return json({ error: 'Servidor no configurado' }, 500);
  }

  if (!(req.headers.get('content-type') || '').toLowerCase().startsWith('application/json')) {
    return json({ error: 'Formato no admitido' }, 415);
  }

  let parsed: unknown;
  try {
    const raw = await readLimited(req, MAX_BODY);
    if (raw === null) return json({ error: 'La consulta es demasiado larga' }, 413);
    parsed = JSON.parse(raw);
  } catch {
    return json({ error: 'Body inválido' }, 400);
  }
  // "null", números y listas son JSON válido pero no son una consulta.
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return json({ error: 'Body inválido' }, 400);
  }
  const body = parsed as LeadRequestBody;

  // Honeypot: si el campo trampa viene completo, es un bot. Respondemos 200
  // igual (para no darle información al bot) pero no mandamos el mail.
  if (asString(body.botField)) {
    return json({ ok: true });
  }

  // Nombre, email, teléfono y área van en una sola línea (terminan en el asunto o en cabeceras).
  const oneLine = (v: unknown) => asString(v).replace(/[\u0000-\u001F\u007F]+/g, ' ');
  const nombre = oneLine(body.nombre);
  const email = oneLine(body.email);
  const telefono = oneLine(body.telefono);
  const area = oneLine(body.area);
  const mensaje = asString(body.mensaje);
  const consentimiento = body.consentimiento === true || body.consentimiento === 'si';

  if (!nombre || !email || !mensaje || !consentimiento) {
    return json({ error: 'Faltan campos obligatorios' }, 400);
  }
  if (!EMAIL_RE.test(email)) {
    return json({ error: 'El email no es válido' }, 400);
  }
  if (!AREAS.includes(area)) {
    return json({ error: 'El área de consulta no es válida' }, 400);
  }
  if (
    nombre.length > MAX.nombre ||
    email.length > MAX.email ||
    telefono.length > MAX.telefono ||
    mensaje.length > MAX.mensaje
  ) {
    return json({ error: 'Algún campo supera el largo permitido' }, 400);
  }

  // Sin fecha ni hora en el HTML: el mismo envío repetido tiene que generar el
  // mismo cuerpo, así Resend lo reconoce por Idempotency-Key y no lo duplica (24 h).
  const html = `
    <h2>Nueva consulta — CG Estudio Asociados</h2>
    <p><strong>Nombre:</strong> ${escapeHtml(nombre)}</p>
    <p><strong>Email:</strong> ${escapeHtml(email)}</p>
    ${telefono ? `<p><strong>Teléfono:</strong> ${escapeHtml(telefono)}</p>` : ''}
    ${area ? `<p><strong>Área de consulta:</strong> ${escapeHtml(area)}</p>` : ''}
    <p><strong>Mensaje:</strong><br>${escapeHtml(mensaje).replace(/\n/g, '<br>')}</p>
    <hr />
    <p style="color:#888;font-size:12px">Enviado desde cgestudioasociados.com.ar</p>
  `;

  const email_payload = JSON.stringify({
    from: 'CG Estudio Asociados <notificaciones@eltanodesign.com.ar>',
    to: [notifyEmail],
    reply_to: email,
    subject: `Nueva consulta: ${area || 'Sin área'} — ${nombre}`,
    html,
  });

  try {
    const resendRes = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': `cg-lead/${await sha256(email_payload)}`,
      },
      body: email_payload,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });

    if (!resendRes.ok) {
      // Solo el estado: el cuerpo del error puede repetir datos de la consulta.
      console.error('[api/leads] Resend devolvió estado', resendRes.status);
      return json({ error: 'No se pudo enviar el email' }, 502);
    }
  } catch (err) {
    console.error('[api/leads] No se pudo contactar a Resend:', err instanceof Error ? err.name : 'error');
    return json({ error: 'No se pudo enviar el email' }, 502);
  }

  return json({ ok: true });
}

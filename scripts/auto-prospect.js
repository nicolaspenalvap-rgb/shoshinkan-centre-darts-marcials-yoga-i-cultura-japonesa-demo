#!/usr/bin/env node
'use strict';

require('dotenv').config();

const readline       = require('readline');
const fs             = require('fs');
const path           = require('path');
const { spawn, execSync } = require('child_process');

const ROOT      = path.resolve(__dirname, '..');
const NO_DEPLOY = process.argv.includes('--local');

// Consultas de búsqueda por sector
const SECTOR_QUERIES = {
  peluqueria:  'peluquería salón de belleza',
  gimnasio:    'gimnasio fitness crossfit',
  clinica:     'clínica médica centro de salud privado',
  academia:    'academia clases particulares idiomas',
  restaurante: 'restaurante bar cafetería',
  dojo:        'dojo artes marciales karate judo',
};

const SECTOR_LABELS = {
  peluqueria:  { items: 'clientes',  desc: 'servicios y cobros'      },
  gimnasio:    { items: 'socios',    desc: 'cuotas y asistencias'     },
  clinica:     { items: 'pacientes', desc: 'tratamientos y pagos'     },
  academia:    { items: 'alumnos',   desc: 'matrículas y clases'      },
  restaurante: { items: 'clientes',  desc: 'reservas y pagos'         },
  dojo:        { items: 'alumnos',   desc: 'cuotas y asistencias'     },
};

// ── Helpers base ──────────────────────────────────────────────────────────────

function loadEnvVar(name) {
  const p = path.join(ROOT, '.env');
  if (!fs.existsSync(p)) return process.env[name] || null;
  try {
    const m = fs.readFileSync(p, 'utf8').match(new RegExp(`^${name}=(.+)$`, 'm'));
    return (m ? m[1].trim().replace(/^['"]|['"]$/g, '') : null) || process.env[name] || null;
  } catch { return process.env[name] || null; }
}

function slugify(text) {
  return text.toLowerCase().normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-');
}

function ask(rl, q) { return new Promise(r => rl.question(q, r)); }
function sleep(ms)  { return new Promise(r => setTimeout(r, ms)); }

async function ensurePackages() {
  const needed = {
    '@googlemaps/google-maps-services-js': 'Google Places API',
    '@sendgrid/mail': 'envío de emails',
    'pdfkit':  'generación de PDFs',
    'exceljs': 'generación de Excel',
  };
  for (const [pkg, label] of Object.entries(needed)) {
    try { require.resolve(pkg); }
    catch {
      console.log(`  → Instalando ${pkg} (${label})...`);
      execSync(`npm install ${pkg} --no-save`, { cwd: ROOT, stdio: 'inherit' });
    }
  }
}

// ── Google Places ─────────────────────────────────────────────────────────────

async function searchPlaces(query, maxCount, apiKey) {
  const { Client } = require('@googlemaps/google-maps-services-js');
  const client = new Client({});
  const all    = [];
  let pageToken;

  do {
    const params = { query, key: apiKey, language: 'es' };
    if (pageToken) { params.pagetoken = pageToken; await sleep(2200); } // Google requiere delay

    const res = await client.textSearch({ params });
    all.push(...(res.data.results || []));
    pageToken = all.length < maxCount ? res.data.next_page_token : null;
  } while (pageToken && all.length < maxCount);

  return all.slice(0, maxCount);
}

async function getPlaceDetails(placeId, apiKey) {
  const { Client } = require('@googlemaps/google-maps-services-js');
  try {
    const res = await new Client({}).placeDetails({
      params: {
        place_id: placeId,
        fields:   ['formatted_phone_number', 'website', 'rating', 'name', 'formatted_address'],
        key:      apiKey,
        language: 'es',
      },
    });
    return res.data.result || {};
  } catch { return {}; }
}

async function extractEmailFromWebsite(website) {
  if (!website) return null;
  try {
    const ctrl  = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 6000);
    const res   = await fetch(website, {
      signal:  ctrl.signal,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; demo-bot/1.0)' },
    });
    clearTimeout(timer);
    if (!res.ok) return null;

    const html = await res.text();

    // Primero buscar mailto: (más fiable)
    const ml = html.match(/mailto:([a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,})/);
    if (ml) return ml[1];

    // Fallback: regex en texto plano
    const em = html.match(/\b([a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,})\b/);
    if (em && !/example|sentry|noreply|wix|pixel|wordpress|schema/i.test(em[1])) return em[1];

    return null;
  } catch { return null; }
}

// ── Demo generation ───────────────────────────────────────────────────────────

function generateDemoViaScript(nombre, sectorKey, ciudad, phone) {
  const slug    = slugify(nombre);
  const bizum   = (phone || '').replace(/\D/g, '').slice(0, 9) || '000000000';
  const demoDir = path.join(ROOT, 'demos', slug);

  // Si la demo ya existe localmente, reutilizarla
  if (fs.existsSync(demoDir)) {
    return Promise.resolve({ demoUrl: `https://${slug}-demo.vercel.app`, skipped: true });
  }

  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    if (NO_DEPLOY) { env.GITHUB_TOKEN = ''; env.VERCEL_TOKEN = ''; }

    const child = spawn('node', ['scripts/generate-demo.js'], {
      cwd: ROOT, stdio: ['pipe', 'pipe', 'pipe'], env,
    });

    // Timeout: 1 min local, 5 min con deploy
    const TIMEOUT = NO_DEPLOY ? 60_000 : 5 * 60_000;
    const timer   = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error('Timeout esperando generate-demo'));
    }, TIMEOUT);

    let   output = '';
    const sent   = { nombre: false, sector: false, ciudad: false, bizum: false };

    child.stdout.on('data', d => {
      output += d.toString();
      // Detectar cada prompt por su emoji y responder exactamente una vez
      if (!sent.nombre && output.includes('📛')) { sent.nombre = true; child.stdin.write(nombre    + '\n'); }
      if (!sent.sector && output.includes('🏢')) { sent.sector = true; child.stdin.write(sectorKey + '\n'); }
      if (!sent.ciudad && output.includes('🏙')) { sent.ciudad = true; child.stdin.write(ciudad    + '\n'); }
      if (!sent.bizum  && output.includes('📱')) { sent.bizum  = true; child.stdin.write(bizum     + '\n'); }
    });

    child.on('close', code => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`generate-demo salió con código ${code}`));

      const deployMatch = output.match(/Deploy listo:\s*(https?:\/\/[^\s\n]+)/);
      const urlMatch    = output.match(/URL prevista:\s*(https?:\/\/[^\s\n]+)/);
      const demoUrl     = deployMatch?.[1] || urlMatch?.[1] || `https://${slug}-demo.vercel.app`;
      resolve({ demoUrl });
    });

    child.on('error', err => { clearTimeout(timer); reject(err); });
  });
}

// ── PDF ───────────────────────────────────────────────────────────────────────

function generatePDF(biz) {
  const pdfBasePath = path.join(ROOT, 'propuesta-base.pdf');
  const pdfsDir     = path.join(ROOT, 'pdfs');
  const pdfDestPath = path.join(pdfsDir, `${slugify(biz.name)}-demo.pdf`);

  if (!fs.existsSync(pdfBasePath)) {
    throw new Error('propuesta-base.pdf no encontrado en la raíz del proyecto');
  }

  fs.mkdirSync(pdfsDir, { recursive: true });
  fs.copyFileSync(pdfBasePath, pdfDestPath);
  return pdfDestPath;
}

// ── Email via SendGrid ────────────────────────────────────────────────────────

async function sendEmail({ biz, demoUrl, pdfPath, apiKey, fromEmail, sectorKey, ciudad }) {
  const sgMail = require('@sendgrid/mail');
  sgMail.setApiKey(apiKey);

  const html = `<!DOCTYPE html>
<html>
<body style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:0;color:#222">

  <!-- Cabecera -->
  <div style="background:#B23A48;padding:28px 24px;text-align:center">
    <h1 style="color:white;margin:0;font-size:22px;font-weight:bold">${biz.name}</h1>
    <p style="color:#ffd0d5;margin:8px 0 0;font-size:14px">Tu nueva "oficina" en el móvil</p>
  </div>

  <!-- Cuerpo -->
  <div style="padding:28px 24px;background:#ffffff">

    <!-- Bloque 1: Panel móvil -->
    <h2 style="font-size:16px;color:#B23A48;margin:0 0 10px">📱 Tu nueva "oficina" en el móvil</h2>
    <p style="margin:0 0 8px;font-size:14px;line-height:1.6">
      Olvídate de la agenda de papel. Te vamos a crear un panel de control directo en tu móvil donde podrás ver:
    </p>
    <ul style="margin:0 0 20px;padding-left:20px;font-size:14px;line-height:1.8">
      <li>Toda tu lista de clientes organizada y a mano.</li>
      <li>Quién ha pagado y quién no, para que sepas el estado de los pagos al segundo.</li>
      <li>Tus números claros: facturación mensual, porcentajes de crecimiento y métricas de cómo va el negocio.</li>
      <li>Control de servicios: verás la ocupación de cada franja horaria y quiénes están viniendo realmente.</li>
    </ul>

    <!-- Bloque 2: WhatsApp automático -->
    <h2 style="font-size:16px;color:#B23A48;margin:0 0 10px">💬 WhatsApp Automático (Tu nuevo asistente)</h2>
    <p style="margin:0 0 8px;font-size:14px;line-height:1.6">
      El sistema se encargará de comunicarse con tus clientes por ti:
    </p>
    <ul style="margin:0 0 20px;padding-left:20px;font-size:14px;line-height:1.8">
      <li><strong>Avisos de pago:</strong> recordarles cuándo les toca abonar o facilitarles el número para un Bizum directo.</li>
      <li><strong>Recordatorios de citas y servicios:</strong> avisarles de fechas importantes de forma automática.</li>
      <li><strong>Tu reputación en Google:</strong> enviamos un mensaje tras cada servicio para que nos valoren con 5 estrellas — así cuando alguien busque "${sectorKey} en ${ciudad}", sales tú el primero en Google Maps.</li>
    </ul>

    <!-- Bloque 3: Prueba gratis -->
    <div style="background:#fff8f8;border-left:4px solid #B23A48;padding:16px 20px;margin-bottom:24px;border-radius:0 6px 6px 0">
      <h2 style="font-size:16px;color:#B23A48;margin:0 0 8px">🎁 La prueba: 100% gratis y sin líos</h2>
      <p style="margin:0;font-size:14px;line-height:1.7">
        Queremos que veas los resultados de verdad, así que te lo vamos a instalar todo
        <strong>totalmente gratis</strong>. Tendrás entre 15 y 20 días de prueba sin compromiso.<br><br>
        Si en ese tiempo ves que te ahorra trabajo y que el sistema funciona, hablamos de seguir.<br>
        Si no te convence, lo quitamos y aquí no ha pasado nada.
      </p>
    </div>

    <!-- CTA -->
    <p style="font-size:14px;margin:0 0 20px;line-height:1.6">
      Échale un ojo a las capturas que te adjuntamos para que veas lo sencillo que es.
      También puedes probar la demo directamente:
    </p>
    <p style="text-align:center;margin:0 0 28px">
      <a href="${demoUrl}"
         style="background:#B23A48;color:white;padding:14px 32px;border-radius:6px;
                text-decoration:none;font-weight:bold;font-size:15px;display:inline-block">
        Ver mi demo →
      </a>
    </p>

    <!-- Pie -->
    <p style="color:#999;font-size:12px;border-top:1px solid #eee;padding-top:16px;margin:0;line-height:1.6">
      Te adjuntamos el PDF con toda la información.<br>
      La demo es gratuita y está lista para usar desde el móvil, sin instalar nada.
    </p>

  </div>
</body>
</html>`;

  const text = `Hola,

📱 Tu nueva "oficina" en el móvil
Olvídate de la agenda de papel. Te creamos un panel de control en el móvil: lista de clientes, estado de pagos, facturación y control de servicios.

💬 WhatsApp Automático
Avisos de pago, recordatorios de citas y servicios, y solicitudes de reseñas Google — todo automático.

🎁 100% gratis, 15-20 días sin compromiso.
Si funciona, seguimos. Si no, lo quitamos y aquí no ha pasado nada.

Ver la demo: ${demoUrl}`;

  const msg = {
    from:    fromEmail,
    to:      biz.email,
    bcc:     'info.rutinia@gmail.com',
    subject: 'Tu negocio, automatizado con RutinIA',
    text,
    html,
  };

  if (pdfPath && fs.existsSync(pdfPath)) {
    msg.attachments = [{
      content:     fs.readFileSync(pdfPath).toString('base64'),
      filename:    `${slugify(biz.name)}-demo.pdf`,
      type:        'application/pdf',
      disposition: 'attachment',
    }];
  }

  await sgMail.send(msg);
}

// ── Excel ─────────────────────────────────────────────────────────────────────

async function generateExcel(results, outPath) {
  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Auto-Prospect';

  const ws = wb.addWorksheet('Prospección');
  ws.columns = [
    { header: 'Nombre',        key: 'name',      width: 30 },
    { header: 'Dirección',     key: 'address',   width: 40 },
    { header: 'Teléfono',      key: 'phone',     width: 16 },
    { header: 'Email',         key: 'email',     width: 35 },
    { header: 'Website',       key: 'website',   width: 35 },
    { header: 'Rating',        key: 'rating',    width: 8  },
    { header: 'Demo URL',      key: 'demoUrl',   width: 55 },
    { header: 'Email enviado', key: 'emailSent', width: 14 },
    { header: 'Fecha',         key: 'date',      width: 14 },
  ];

  // Estilo cabecera
  const hRow = ws.getRow(1);
  hRow.font      = { bold: true, color: { argb: 'FFFFFFFF' }, size: 11 };
  hRow.fill      = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFB23A48' } };
  hRow.alignment = { vertical: 'middle', horizontal: 'center' };
  hRow.height    = 22;

  results.forEach((r, i) => {
    const row = ws.addRow({
      name:      r.name,
      address:   r.address   || '',
      phone:     r.phone     || '',
      email:     r.email     || '',
      website:   r.website   || '',
      rating:    r.rating    || '',
      demoUrl:   r.demoUrl   || '',
      emailSent: r.emailSent ? 'Sí' : 'No',
      date:      new Date(r.date).toLocaleDateString('es-ES'),
    });

    // Filas alternas
    row.fill = {
      type: 'pattern', pattern: 'solid',
      fgColor: { argb: i % 2 === 0 ? 'FFF8F8F8' : 'FFFFFFFF' },
    };

    // Hyperlink en demo URL
    if (r.demoUrl) {
      row.getCell('demoUrl').value = { text: r.demoUrl, hyperlink: r.demoUrl };
      row.getCell('demoUrl').font  = { color: { argb: 'FF0070F3' }, underline: true };
    }

    // Marcar emails enviados en verde
    if (r.emailSent) {
      row.getCell('emailSent').font = { color: { argb: 'FF16A34A' }, bold: true };
    }
  });

  ws.autoFilter = { from: 'A1', to: 'I1' };
  await wb.xlsx.writeFile(outPath);
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  console.log('\n🎯  Auto-Prospect — prospección 100% automática\n');

  // Instalar dependencias si faltan
  process.stdout.write('⚙️   Verificando dependencias...');
  await ensurePackages();
  console.log(' ✓');

  // Leer tokens del .env
  const googleKey   = loadEnvVar('GOOGLE_MAPS_API_KEY');
  const resendKey   = process.env.SENDGRID_API_KEY;
  const emailFrom   = loadEnvVar('EMAIL_FROM');

  const ok = v => v ? '✓' : '○';
  console.log(`
  ${ok(googleKey)}  GOOGLE_MAPS_API_KEY  ${googleKey  ? '(encontrada)' : '→ console.cloud.google.com  [obligatoria]'}
  ${ok(loadEnvVar('GITHUB_TOKEN'))}  GITHUB_TOKEN         ${loadEnvVar('GITHUB_TOKEN') ? '(encontrada)' : '→ github.com/settings/tokens  (scope: repo)'}
  ${ok(loadEnvVar('VERCEL_TOKEN'))}  VERCEL_TOKEN         ${loadEnvVar('VERCEL_TOKEN') ? '(encontrada)' : '→ vercel.com/account/tokens'}
  ${ok(resendKey)}  SENDGRID_API_KEY     ${resendKey  ? '(encontrada)' : '→ app.sendgrid.com/settings/api_keys'}
  ${ok(emailFrom)}  EMAIL_FROM           ${emailFrom  ? `(${emailFrom})` : '→ hola@tudominio.com'}
`);

  if (!googleKey) {
    console.error('❌  GOOGLE_MAPS_API_KEY es obligatoria para buscar negocios.');
    console.error('   1. Ve a: https://console.cloud.google.com/apis/library/places-backend.googleapis.com');
    console.error('   2. Activa la "Places API"');
    console.error('   3. Crea una API key y añade al .env:  GOOGLE_MAPS_API_KEY=tu_key');
    process.exit(1);
  }

  // Preguntas
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

  const sectorKeys = Object.keys(SECTOR_QUERIES);
  console.log('Sectores disponibles: ' + sectorKeys.join(', ') + '\n');

  let sectorKey;
  while (!sectorKey) {
    const input = (await ask(rl, '🏢  Sector: ')).trim().toLowerCase();
    if (SECTOR_QUERIES[input]) sectorKey = input;
    else console.log('  ⚠  Opción no válida. Elige: ' + sectorKeys.join(', '));
  }

  const ciudad   = (await ask(rl, '🏙️   Ciudad: ')).trim() || 'Madrid';
  const cantStr  = (await ask(rl, '🔢  Cantidad de negocios (20, max 50): ')).trim();
  const cantidad = Math.min(Math.max(parseInt(cantStr) || 20, 1), 50);
  rl.close();

  // Info previa
  const minsEst = NO_DEPLOY ? Math.ceil(cantidad * 0.3) : Math.ceil(cantidad * 4);
  console.log(`\n  → ${cantidad} negocios · ~${minsEst} min estimados`);
  if (NO_DEPLOY) console.log('  → Modo --local (sin GitHub/Vercel)');
  if (!resendKey) console.log('  → Sin SENDGRID_API_KEY: emails omitidos');
  console.log();

  // Buscar en Google Places
  const query = `${SECTOR_QUERIES[sectorKey]} en ${ciudad}`;
  console.log(`⚙️   Google Places: "${query}"...`);

  let rawPlaces;
  try {
    rawPlaces = await searchPlaces(query, cantidad, googleKey);
  } catch (err) {
    console.error(`\n❌  Google Places API falló: ${err.message}`);
    console.error('   Comprueba que la "Places API" está activa en Google Cloud Console.');
    process.exit(1);
  }
  console.log(`  ✓ ${rawPlaces.length} negocios encontrados`);

  // Enriquecer: teléfono, web, email
  console.log('⚙️   Obteniendo detalles y buscando emails...');
  const businesses = [];
  for (const place of rawPlaces) {
    const details = await getPlaceDetails(place.place_id, googleKey);
    const website = details.website || null;
    const email   = await extractEmailFromWebsite(website);
    businesses.push({
      name:    details.name    || place.name,
      address: details.formatted_address || place.formatted_address || '',
      phone:   details.formatted_phone_number || null,
      website,
      email,
      rating:  details.rating || place.rating || null,
    });
    process.stdout.write('.');
    await sleep(250); // Evitar rate limit de Places API
  }
  console.log(' ✓');
  console.log(`  ✓ Emails encontrados: ${businesses.filter(b => b.email).length}/${businesses.length}`);

  // Guardar negocios_encontrados.json
  const jsonPath = path.join(ROOT, 'negocios_encontrados.json');
  fs.writeFileSync(jsonPath, JSON.stringify(businesses, null, 2), 'utf8');
  console.log(`  ✓ negocios_encontrados.json guardado`);

  // Procesar cada negocio
  const results = [];
  const fecha   = new Date().toISOString().slice(0, 10);

  console.log(`\n${'─'.repeat(60)}`);
  console.log(`  Procesando ${businesses.length} negocios...`);
  console.log('─'.repeat(60));

  for (let i = 0; i < businesses.length; i++) {
    const biz = businesses[i];
    const tag = `[${i + 1}/${businesses.length}]`;
    console.log(`\n${tag} ${biz.name}`);
    if (biz.address) console.log(`${''.padStart(tag.length + 1)}${biz.address.slice(0, 60)}`);

    const result = {
      ...biz,
      demoUrl:   null,
      pdfPath:   null,
      emailSent: false,
      date:      new Date().toISOString(),
    };

    // ── Generar demo
    process.stdout.write('  → demo...');
    try {
      const { demoUrl, skipped } = await generateDemoViaScript(biz.name, sectorKey, ciudad, biz.phone);
      result.demoUrl = demoUrl;
      console.log(`${skipped ? ' (ya existía)' : ' ✓'} ${demoUrl}`);
    } catch (err) {
      console.log(` ✗ ${err.message.split('\n')[0]}`);
    }

    // ── Generar PDF
    if (result.demoUrl) {
      process.stdout.write('  → PDF...');
      try {
        result.pdfPath = generatePDF(biz);
        console.log(` ✓ ${path.basename(result.pdfPath)}`);
      } catch (err) {
        console.log(` ✗ ${err.message}`);
      }
    }

    // ── Enviar email
    if (result.demoUrl && biz.email && resendKey && emailFrom) {
      process.stdout.write(`  → email → ${biz.email}...`);
      try {
        await sendEmail({
          biz, demoUrl: result.demoUrl, pdfPath: result.pdfPath,
          apiKey: resendKey, fromEmail: emailFrom,
          sectorKey, ciudad,
        });
        result.emailSent = true;
        console.log(' ✓ enviado');
        await sleep(5000); // Rate limit: 1 email cada 5 s
      } catch (err) {
        console.log(` ✗ ${err.message}`);
      }
    } else if (result.demoUrl && !biz.email) {
      console.log('  ℹ  email no encontrado en su web');
    }

    results.push(result);
  }

  // Generar Excel
  const xlsPath = path.join(ROOT, `prospect_report_${fecha}.xlsx`);
  console.log('\n⚙️   Generando reporte Excel...');
  try {
    await generateExcel(results, xlsPath);
    console.log(`  ✓ ${path.basename(xlsPath)}`);
  } catch (err) {
    console.log(`  ⚠  Excel: ${err.message}`);
  }

  // Resumen final
  const demoOk  = results.filter(r => r.demoUrl).length;
  const pdfOk   = results.filter(r => r.pdfPath).length;
  const emailOk = results.filter(r => r.emailSent).length;

  console.log(`
${'═'.repeat(60)}
  ✓  Negocios procesados:   ${String(results.length).padEnd(3)}
  ✓  Demos generadas:       ${demoOk}/${results.length}
  ✓  PDFs creados:          ${pdfOk}/${results.length}
  ✓  Emails enviados:       ${emailOk}/${results.length}
  ✓  JSON:                  negocios_encontrados.json
  ✓  Excel:                 ${path.basename(xlsPath)}
${'═'.repeat(60)}
`);
}

main().catch(err => {
  console.error('\n❌ Error:', err.message);
  process.exit(1);
});

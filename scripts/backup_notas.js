const fs = require('fs');
const path = require('path');
const os = require('os');
const sqlite3 = require('sqlite3').verbose();
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const SITE_URL = (process.env.SITE_URL || 'https://intlax.com').replace(/\/$/, '');
const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
if (!ADMIN_PASSWORD) {
    throw new Error('Define ADMIN_PASSWORD en tu archivo .env antes de ejecutar backup_notas.js');
}

// Carpeta aislada fuera del proyecto y fuera de Git/Deploy
const BACKUP_DIR = process.env.INTLAX_BACKUP_DIR || path.join(os.homedir(), 'Documents', 'INTLAX_BACKUP');
const SNAPSHOTS_DIR = path.join(BACKUP_DIR, 'snapshots');
const BACKUP_DB_PATH = path.join(BACKUP_DIR, 'notas_backup.db');

function ensureSecureDirs() {
    if (!fs.existsSync(BACKUP_DIR)) fs.mkdirSync(BACKUP_DIR, { recursive: true, mode: 0o700 });
    if (!fs.existsSync(SNAPSHOTS_DIR)) fs.mkdirSync(SNAPSHOTS_DIR, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(BACKUP_DIR, 0o700); } catch {}
    try { fs.chmodSync(SNAPSHOTS_DIR, 0o700); } catch {}
}

function openBackupDb() {
    return new Promise((resolve, reject) => {
        const db = new sqlite3.Database(BACKUP_DB_PATH, (err) => {
            if (err) return reject(err);
            db.run(`
                CREATE TABLE IF NOT EXISTS notas_respaldo (
                    id TEXT PRIMARY KEY,
                    titulo TEXT NOT NULL,
                    resumen TEXT,
                    imageUrl TEXT,
                    linkOriginal TEXT,
                    fuente TEXT,
                    autor TEXT,
                    categoria_impacto TEXT,
                    municipio_tag TEXT,
                    slug TEXT,
                    fecha_publicacion TEXT,
                    fecha_captura TEXT,
                    vistas INTEGER DEFAULT 0,
                    puntuacion INTEGER DEFAULT 50,
                    respaldado_en TEXT NOT NULL
                )
            `, (e) => (e ? reject(e) : resolve(db)));
        });
    });
}

async function runBackup() {
    ensureSecureDirs();
    console.log(`🔐 Conectando a ${SITE_URL} para respaldar notas...`);

    const loginRes = await fetch(`${SITE_URL}/api/v1/admin/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: ADMIN_USER, password: ADMIN_PASSWORD })
    });
    if (!loginRes.ok) {
        throw new Error(`Login fallido (${loginRes.status}). Verifica ADMIN_USER/ADMIN_PASSWORD.`);
    }

    const cookie = (loginRes.headers.get('set-cookie') || '').split(';')[0];
    const exportRes = await fetch(`${SITE_URL}/api/v1/admin/export-notas`, {
        headers: { Cookie: cookie }
    });
    if (!exportRes.ok) {
        throw new Error(`Error al exportar notas (${exportRes.status}).`);
    }

    const payload = await exportRes.json();
    const notas = payload.notas || [];
    const nowIso = new Date().toISOString();

    const db = await openBackupDb();
    await new Promise((resolve, reject) => {
        db.serialize(() => {
            const stmt = db.prepare(`
                INSERT INTO notas_respaldo (
                    id, titulo, resumen, imageUrl, linkOriginal, fuente, autor,
                    categoria_impacto, municipio_tag, slug, fecha_publicacion,
                    fecha_captura, vistas, puntuacion, respaldado_en
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    titulo = excluded.titulo,
                    resumen = excluded.resumen,
                    imageUrl = excluded.imageUrl,
                    linkOriginal = excluded.linkOriginal,
                    fuente = excluded.fuente,
                    autor = excluded.autor,
                    categoria_impacto = excluded.categoria_impacto,
                    municipio_tag = excluded.municipio_tag,
                    slug = excluded.slug,
                    fecha_publicacion = excluded.fecha_publicacion,
                    vistas = excluded.vistas,
                    puntuacion = excluded.puntuacion,
                    respaldado_en = excluded.respaldado_en
            `);
            for (const n of notas) {
                stmt.run([
                    String(n.id),
                    n.titulo || '',
                    n.resumen || '',
                    n.imageUrl || '',
                    n.linkOriginal || '',
                    n.fuente || 'Intlax',
                    n.autor || 'INTLAX',
                    n.categoria_impacto || 'GENERAL',
                    n.municipio_tag || 'OTRO',
                    n.slug || '',
                    n.fecha_publicacion || '',
                    n.fecha_captura || '',
                    n.vistas || 0,
                    n.puntuacion || 50,
                    nowIso
                ]);
            }
            stmt.finalize((err) => (err ? reject(err) : resolve()));
        });
    });

    await new Promise((resolve) => db.close(resolve));
    try { fs.chmodSync(BACKUP_DB_PATH, 0o600); } catch {}

    const snapshotPath = path.join(SNAPSHOTS_DIR, `notas_${nowIso.slice(0, 10)}.json`);
    fs.writeFileSync(snapshotPath, JSON.stringify({ total: notas.length, exported_at: nowIso, notas }, null, 2), { mode: 0o600 });

    console.log(`✅ Respaldo completado: ${notas.length} nota(s) guardadas.`);
    console.log(`🗄️  Base aislada: ${BACKUP_DB_PATH}`);
    console.log(`📄 Snapshot JSON: ${snapshotPath}`);
}

runBackup().catch((err) => {
    console.error('❌ Error en backup:', err.message);
    process.exit(1);
});

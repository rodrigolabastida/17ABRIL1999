const fs = require('fs');
const path = require('path');
const os = require('os');
const sqlite3 = require('sqlite3').verbose();
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const SITE_URL = (process.env.SITE_URL || 'https://intlax.com').replace(/\/$/, '');
const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
if (!ADMIN_PASSWORD) {
    throw new Error('Define ADMIN_PASSWORD en tu archivo .env antes de ejecutar restore_notas.js');
}
const BACKUP_DB_PATH = process.env.INTLAX_BACKUP_DB || path.join(os.homedir(), 'Documents', 'INTLAX_BACKUP', 'notas_backup.db');

async function runRestore() {
    if (!fs.existsSync(BACKUP_DB_PATH)) {
        throw new Error(`No existe la base de respaldo en ${BACKUP_DB_PATH}`);
    }

    const db = new sqlite3.Database(BACKUP_DB_PATH, sqlite3.OPEN_READONLY);
    const notas = await new Promise((resolve, reject) => {
        db.all('SELECT * FROM notas_respaldo ORDER BY fecha_publicacion ASC', (err, rows) => {
            if (err) reject(err);
            else resolve(rows || []);
        });
    });
    db.close();

    console.log(`📦 Notas encontradas en respaldo: ${notas.length}`);
    if (notas.length === 0) return;

    const loginRes = await fetch(`${SITE_URL}/api/v1/admin/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: ADMIN_USER, password: ADMIN_PASSWORD })
    });
    if (!loginRes.ok) throw new Error(`Login fallido (${loginRes.status})`);
    const cookie = (loginRes.headers.get('set-cookie') || '').split(';')[0];

    const exportRes = await fetch(`${SITE_URL}/api/v1/admin/export-notas`, {
        headers: { Cookie: cookie }
    });
    const current = await exportRes.json();
    const existingTitles = new Set((current.notas || []).map(n => (n.titulo || '').trim().toLowerCase()));

    let restored = 0;
    for (const n of notas) {
        if (existingTitles.has((n.titulo || '').trim().toLowerCase())) continue;
        const postRes = await fetch(`${SITE_URL}/api/v1/admin/noticias`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: cookie },
            body: JSON.stringify({
                titulo: n.titulo,
                resumen: n.resumen,
                imageUrl: n.imageUrl,
                fuente: n.fuente || 'Intlax',
                autor: n.autor || 'INTLAX',
                categoria_impacto: n.categoria_impacto || 'GENERAL',
                municipio_tag: n.municipio_tag || 'OTRO',
                slug: n.slug || undefined,
                fecha_publicacion: n.fecha_publicacion || undefined,
                vistas: n.vistas || 0,
                puntuacion: n.puntuacion || 50
            })
        });
        if (postRes.ok) restored++;
    }

    console.log(`✅ Restauración terminada: ${restored} nota(s) restauradas en ${SITE_URL}.`);
}

runRestore().catch((err) => {
    console.error('❌ Error en restauración:', err.message);
    process.exit(1);
});

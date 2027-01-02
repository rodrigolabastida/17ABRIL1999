const express = require('express');
const cors = require('cors');
const path = require('path');
const Parser = require('rss-parser');
const cron = require('node-cron');
const cheerio = require('cheerio');
const mysql = require('mysql2/promise');
const passport = require('passport');
const GoogleStrategy = require('passport-google-oauth20').Strategy;
const session = require('express-session');
const fs = require('fs');
const municipalities = JSON.parse(fs.readFileSync(path.join(__dirname, 'municipalities_data.json'), 'utf8')).sort((a, b) => b.pop - a.pop);
const { spawn } = require('child_process');
const sqlite3 = require('sqlite3').verbose();

// Mapeo de coordenadas aproximadas por municipio para geolocalización
const MUNICIPIO_COORDS = {
    "Tlaxcala": { lat: 19.313, lng: -98.238 },
    "Apizaco": { lat: 19.416, lng: -98.140 },
    "Huamantla": { lat: 19.313, lng: -97.925 },
    "Chiautempan": { lat: 19.315, lng: -98.193 },
    "Calpulalpan": { lat: 19.591, lng: -98.572 },
    "Zacatelco": { lat: 19.215, lng: -98.243 },
    "San Pablo del Monte": { lat: 19.116, lng: -98.167 },
    "Tlaxco": { lat: 19.613, lng: -98.121 },
    "Ixtacuixtla": { lat: 19.325, lng: -98.375 },
    "Contla": { lat: 19.330, lng: -98.175 },
    "Panotla": { lat: 19.310, lng: -98.270 },
    "Tetla": { lat: 19.430, lng: -98.100 },
    "Totolac": { lat: 19.320, lng: -98.250 },
    "Papalotla": { lat: 19.160, lng: -98.200 },
    "Yauhquemehcan": { lat: 19.370, lng: -98.150 },
    "Benito Juárez": { lat: 19.590, lng: -98.427 },
    "Sanctórum": { lat: 19.495, lng: -98.472 },
    "OTRO": { lat: 19.313, lng: -98.238 }
};

// Configuración de variables de entorno con respaldo para Hostinger
const localEnv = path.join(__dirname, '.env');
const parentEnv = path.join(__dirname, '..', '.env');

if (fs.existsSync(localEnv)) {
    require('dotenv').config({ path: localEnv });
} else if (fs.existsSync(parentEnv)) {
    require('dotenv').config({ path: parentEnv });
    console.log('🛡️ Usando .env desde carpeta superior (Blindaje Hostinger activo)');
} else {
    require('dotenv').config();
}

process.on('uncaughtException', (err) => {
    console.error('❌ CRASH: Uncaught Exception:', err.message);
    console.error(err.stack);
});

process.on('unhandledRejection', (reason, promise) => {
    console.error('❌ CRASH: Unhandled Rejection at:', promise, 'reason:', reason);
});

const crypto = require('crypto');
const dns = require('dns').promises;
const net = require('net');

const app = express();
app.disable('x-powered-by');

// Cabeceras de seguridad HTTP
app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
});
app.set('trust proxy', 1);
app.use(express.json({ limit: '256kb' }));

const allowedOrigins = new Set([
    (process.env.SITE_URL || 'https://intlax.com').replace(/\/$/, ''),
    'https://intlax.com',
    'https://www.intlax.com'
]);
if (process.env.NODE_ENV !== 'production') {
    allowedOrigins.add('http://localhost:3000');
    allowedOrigins.add('http://127.0.0.1:3000');
}
app.use(cors({
    origin: (origin, callback) => {
        if (!origin || allowedOrigins.has(origin)) return callback(null, true);
        return callback(new Error('Origen no permitido por CORS'));
    },
    credentials: true
}));

const sessionSecret = process.env.SESSION_SECRET || (() => {
    console.warn('⚠️ SESSION_SECRET no definido en .env; generando secreto temporal aleatorio.');
    return crypto.randomBytes(32).toString('hex');
})();

app.use(session({
    secret: sessionSecret,
    resave: false,
    saveUninitialized: false,
    cookie: {
        httpOnly: true,
        sameSite: 'lax',
        secure: process.env.NODE_ENV === 'production',
        maxAge: 7 * 24 * 60 * 60 * 1000
    }
}));
app.use(passport.initialize());
app.use(passport.session());

const rateBuckets = new Map();
setInterval(() => {
    const now = Date.now();
    for (const [k, v] of rateBuckets.entries()) {
        if (now > v.resetAt) rateBuckets.delete(k);
    }
}, 5 * 60 * 1000).unref();

function createRateLimiter(windowMs, maxRequests) {
    return (req, res, next) => {
        const ip = req.ip || req.socket.remoteAddress || 'unknown';
        const key = `${req.path}:${ip}`;
        const now = Date.now();
        const entry = rateBuckets.get(key);
        if (!entry || now > entry.resetAt) {
            rateBuckets.set(key, { count: 1, resetAt: now + windowMs });
            return next();
        }
        entry.count += 1;
        if (entry.count > maxRequests) {
            return res.status(429).json({ error: 'Demasiadas peticiones. Intenta de nuevo en unos momentos.' });
        }
        next();
    };
}

function isPrivateOrReservedIp(ip) {
    if (!net.isIP(ip)) return true;
    const clean = ip.replace(/^::ffff:/i, '');
    if (clean === '127.0.0.1' || clean === '::1' || clean === '0.0.0.0') return true;
    if (net.isIPv4(clean)) {
        const parts = clean.split('.').map(Number);
        if (parts[0] === 10) return true;
        if (parts[0] === 127) return true;
        if (parts[0] === 169 && parts[1] === 254) return true;
        if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
        if (parts[0] === 192 && parts[1] === 168) return true;
        if (parts[0] === 0) return true;
        return false;
    }
    const lower = clean.toLowerCase();
    return lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80');
}

async function validateExternalHttpUrl(rawUrl) {
    let parsed;
    try {
        parsed = new URL(rawUrl);
    } catch {
        return null;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    const hostname = parsed.hostname.toLowerCase();
    if (hostname === 'localhost' || hostname.endsWith('.local') || hostname.endsWith('.internal')) return null;

    if (net.isIP(hostname)) {
        return isPrivateOrReservedIp(hostname) ? null : parsed;
    }
    try {
        const records = await dns.lookup(hostname, { all: true });
        if (!records || records.length === 0) return null;
        if (records.some(r => isPrivateOrReservedIp(r.address))) return null;
        return parsed;
    } catch {
        return null;
    }
}

const authConfigured = (req, res, next) => {
    if (!process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET) {
        return res.status(503).send('Servicio de autenticación no configurado.');
    }
    next();
};

const parser = new Parser({
    headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/115.0.0.0 Safari/537.36',
        'Accept': 'application/rss+xml, application/xml;q=0.9, */*;q=0.8'
    },
    customFields: {
        item: [
            ['media:content', 'mediaContent'],
            ['media:thumbnail', 'mediaThumbnail'],
            ['enclosure', 'enclosure'],
            ['content:encoded', 'contentEncoded'],
            'description',
            'content'
        ]
    }
});

const PORT = process.env.PORT || 3000;

// Configuración de Pool de MariaDB con respaldo SQLite
let dbType = 'mariadb';
let sqliteDB = null;

const pool = mysql.createPool({
    host: process.env.DB_HOST || 'localhost',
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME || 'intlax_db',
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0
});

const dbQuery = {
    execute: async (sql, params = []) => {
        try {
            if (dbType === 'mariadb') {
                const [results] = await pool.execute(sql, params);
                return results;
            } else {
                return new Promise((resolve, reject) => {
                    // Convert ? to $1, $2 or just keep ? for sqlite3
                    sqliteDB.run(sql.replace(/ON DUPLICATE KEY UPDATE/g, 'ON CONFLICT(linkOriginal) DO UPDATE SET').replace(/VALUES\((\w+)\)/g, 'EXCLUDED.$1'), params, function(err) {
                        if (err) reject(err);
                        else resolve({ affectedRows: this.changes, insertId: this.lastID });
                    });
                });
            }
        } catch (err) {
            console.error(`❌ DB Error (${dbType}):`, err.message);
            throw err;
        }
    },
    get: async (sql, params = []) => {
        try {
            if (dbType === 'mariadb') {
                const [rows] = await pool.execute(sql, params);
                return rows[0] || null;
            } else {
                return new Promise((resolve, reject) => {
                    sqliteDB.get(sql, params, (err, row) => {
                        if (err) reject(err);
                        else resolve(row || null);
                    });
                });
            }
        } catch (err) {
            console.error(`❌ DB Error (${dbType}):`, err.message);
            throw err;
        }
    },
    all: async (sql, params = []) => {
        try {
            if (dbType === 'mariadb') {
                const [rows] = await pool.execute(sql, params);
                return rows;
            } else {
                return new Promise((resolve, reject) => {
                    sqliteDB.all(sql, params, (err, rows) => {
                        if (err) reject(err);
                        else resolve(rows);
                    });
                });
            }
        } catch (err) {
            console.error(`❌ DB Error (${dbType}):`, err.message);
            throw err;
        }
    }
};

// Integración NLP con Python
async function analyzeNewsNLP(title, summary) {
    return new Promise((resolve) => {
        const py = spawn('python3', [path.join(__dirname, 'nlp_processor.py')]);
        let dataString = '';
        
        py.stdout.on('data', (data) => dataString += data.toString());
        py.stdout.on('end', () => {
            try {
                resolve(JSON.parse(dataString));
            } catch (e) {
                resolve({ categoria: 'GENERAL', multiplicador: 1.0, municipio: 'Tlaxcala' });
            }
        });
        
        py.stdin.write(JSON.stringify({ title, summary }));
        py.stdin.end();
    });
}

// Inicialización de DB con Blindaje Contra Colapsos (MariaDB -> SQLite Fallback)
async function initDB() {
    console.log('⚙️ Sincronización MariaDB v6.2.8...');
    try {
        // Intento de conexión MariaDB
        await pool.execute('SELECT 1');
        
        const schema = [
            `CREATE TABLE IF NOT EXISTS noticias (
                id VARCHAR(50) PRIMARY KEY, 
                titulo TEXT, 
                resumen TEXT, 
                imageUrl TEXT, 
                linkOriginal VARCHAR(255) UNIQUE, 
                fuente VARCHAR(100), 
                fecha_publicacion DATETIME, 
                puntuacion INT, 
                vistas INT DEFAULT 0, 
                municipio VARCHAR(100), 
                lat DOUBLE, 
                lng DOUBLE, 
                fecha_captura DATETIME, 
                slug VARCHAR(255), 
                etiqueta_foro VARCHAR(100), 
                autor VARCHAR(100),
                categoria_impacto VARCHAR(50) DEFAULT 'GENERAL',
                municipio_tag VARCHAR(100) DEFAULT 'OTRO',
                multiplicador_categoria DECIMAL(3,2) DEFAULT 1.0,
                votos_positivos_count INT DEFAULT 0
            )`,
            `CREATE TABLE IF NOT EXISTS usuarios (
                id INT AUTO_INCREMENT PRIMARY KEY, 
                google_id VARCHAR(255) UNIQUE, 
                nombre VARCHAR(255), 
                email VARCHAR(255), 
                foto_perfil TEXT, 
                puntos_reputacion INT DEFAULT 0, 
                fecha_registro DATETIME DEFAULT CURRENT_TIMESTAMP, 
                rol VARCHAR(50) DEFAULT 'user'
            )`,
            `CREATE TABLE IF NOT EXISTS comentarios (
                id INT AUTO_INCREMENT PRIMARY KEY, 
                noticia_id VARCHAR(50), 
                user_id INT NULL, 
                comentario TEXT, 
                ip_address VARCHAR(50), 
                fecha DATETIME DEFAULT CURRENT_TIMESTAMP
            )`,
            `CREATE TABLE IF NOT EXISTS valoraciones (
                id INT AUTO_INCREMENT PRIMARY KEY, 
                noticia_id VARCHAR(50), 
                user_id INT NULL, 
                puntos INT, 
                ip_address VARCHAR(50)
            )`,
            `CREATE TABLE IF NOT EXISTS registro_vistas (
                id INT AUTO_INCREMENT PRIMARY KEY, 
                noticia_id VARCHAR(50), 
                ip_address VARCHAR(50), 
                referer TEXT, 
                user_agent TEXT, 
                fecha DATETIME DEFAULT CURRENT_TIMESTAMP
            )`,
            `CREATE TABLE IF NOT EXISTS registro_favoritos (
                id INT AUTO_INCREMENT PRIMARY KEY,
                noticia_id VARCHAR(50),
                user_id INT,
                fecha DATETIME DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(noticia_id, user_id)
            )`,
            `CREATE TABLE IF NOT EXISTS historial_extraccion (
                id INT AUTO_INCREMENT PRIMARY KEY, 
                nuevas INT, 
                actualizadas INT, 
                errores TEXT, 
                duracion_ms INT, 
                fecha DATETIME DEFAULT CURRENT_TIMESTAMP
            )`,
            `CREATE TABLE IF NOT EXISTS visitas_paginas (
                id INT AUTO_INCREMENT PRIMARY KEY,
                ruta VARCHAR(255),
                tipo VARCHAR(50),
                referencia VARCHAR(150),
                ip_hash VARCHAR(32),
                referer TEXT,
                fuente_trafico VARCHAR(50),
                dispositivo VARCHAR(30),
                fecha DATETIME DEFAULT CURRENT_TIMESTAMP
            )`,
            `CREATE TABLE IF NOT EXISTS denuncias (
                id INT AUTO_INCREMENT PRIMARY KEY,
                folio VARCHAR(32) UNIQUE NOT NULL,
                categoria VARCHAR(80) NOT NULL,
                municipio VARCHAR(100) NOT NULL,
                ubicacion VARCHAR(255) DEFAULT '',
                descripcion TEXT NOT NULL,
                contacto_opcional VARCHAR(180) DEFAULT '',
                estado VARCHAR(40) DEFAULT 'Recibida',
                publica TINYINT(1) DEFAULT 0,
                apoyos INT DEFAULT 0,
                nota_admin TEXT,
                ip_hash VARCHAR(64) DEFAULT '',
                fecha DATETIME DEFAULT CURRENT_TIMESTAMP
            )`
        ];
        for (const sql of schema) { await pool.execute(sql); }
        try { await pool.execute('ALTER TABLE denuncias ADD COLUMN apoyos INT DEFAULT 0'); } catch (_) {}
        try { await pool.execute('ALTER TABLE usuarios ADD COLUMN username VARCHAR(60) UNIQUE'); } catch (_) {}
        try { await pool.execute('ALTER TABLE usuarios ADD COLUMN password_hash VARCHAR(255)'); } catch (_) {}
        try { await pool.execute("ALTER TABLE usuarios ADD COLUMN auth_provider VARCHAR(30) DEFAULT 'local'"); } catch (_) {}
        try { await pool.execute(`CREATE TABLE IF NOT EXISTS push_config (
            id INT PRIMARY KEY,
            public_key TEXT NOT NULL,
            private_key TEXT NOT NULL,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )`); } catch (_) {}
        try { await pool.execute(`CREATE TABLE IF NOT EXISTS push_subscriptions (
            id INT AUTO_INCREMENT PRIMARY KEY,
            endpoint VARCHAR(500) NOT NULL UNIQUE,
            p256dh TEXT NOT NULL,
            auth TEXT NOT NULL,
            user_agent VARCHAR(255) DEFAULT '',
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )`); } catch (_) {}
        
        // Limpieza profunda: Eliminar noticias residuales de Google News (sin imágenes reales)
        await pool.execute("DELETE FROM noticias WHERE fuente = 'Google News' OR imageUrl LIKE '%googleusercontent.com%' OR imageUrl LIKE '%placeholder%'");
        console.log('✅ Purga de Google News / Placeholders completada.');
        
        console.log('✅ Tablas MariaDB sincronizadas v6.3.9.');
    } catch (dbErr) {
        console.error('⚠️ ALERTA: MariaDB no disponible. Activando Respaldo SQLite.');
        dbType = 'sqlite';
        const bundledDbPath = path.join(__dirname, 'intlax.db');
        let activeDbPath = process.env.DB_PATH || bundledDbPath;
        if (!process.env.DB_PATH && __dirname.includes(`${path.sep}hbuilds${path.sep}`)) {
            const domainRoot = __dirname.split(`${path.sep}hbuilds${path.sep}`)[0];
            const sharedDir = path.join(domainRoot, 'shared');
            try {
                fs.mkdirSync(sharedDir, { recursive: true });
                activeDbPath = path.join(sharedDir, 'intlax.db');
                if (!fs.existsSync(activeDbPath) && fs.existsSync(bundledDbPath)) {
                    fs.copyFileSync(bundledDbPath, activeDbPath);
                    console.log(`📦 BD inicial copiada a ruta persistente: ${activeDbPath}`);
                }
            } catch (fsErr) {
                console.warn('⚠️ No se pudo usar ruta compartida, usando BD local:', fsErr.message);
                activeDbPath = bundledDbPath;
            }
        }
        console.log(`🗄️ SQLite activo en: ${activeDbPath}`);

        sqliteDB = new sqlite3.Database(activeDbPath, (err) => {
            if (err) console.error('❌ Error fatal: Tampoco se pudo cargar SQLite:', err.message);
            else console.log('✅ Base de datos SQLite persistente conectada.');
        });
        
        // Sincronización básica de esquema SQLite
        const sqliteSchema = `
            CREATE TABLE IF NOT EXISTS noticias (
                id TEXT PRIMARY KEY, titulo TEXT, resumen TEXT, imageUrl TEXT, 
                linkOriginal TEXT UNIQUE, fuente TEXT, fecha_publicacion TEXT, 
                puntuacion REAL DEFAULT 0, vistas INTEGER DEFAULT 0, municipio TEXT, 
                lat REAL, lng REAL, fecha_captura TEXT, slug TEXT, 
                etiqueta_foro TEXT, autor TEXT, categoria_impacto TEXT DEFAULT 'GENERAL', 
                municipio_tag TEXT DEFAULT 'OTRO', multiplicador_categoria REAL DEFAULT 1.0, 
                votos_positivos_count INTEGER DEFAULT 0,
                votos_totales_count INTEGER DEFAULT 0
            );
            CREATE TABLE IF NOT EXISTS visitas_paginas (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                ruta TEXT,
                tipo TEXT,
                referencia TEXT,
                ip_hash TEXT,
                referer TEXT,
                fuente_trafico TEXT,
                dispositivo TEXT,
                fecha DATETIME DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS usuarios (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                google_id TEXT UNIQUE,
                nombre TEXT,
                email TEXT,
                foto_perfil TEXT,
                rol TEXT DEFAULT 'usuario',
                fecha_registro DATETIME DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS comentarios (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                noticia_id TEXT,
                user_id INTEGER,
                comentario TEXT,
                ip_address TEXT,
                fecha DATETIME DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS valoraciones (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                noticia_id TEXT,
                user_id INTEGER,
                puntos INTEGER,
                ip_address TEXT
            );
            CREATE TABLE IF NOT EXISTS registro_vistas (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                noticia_id TEXT,
                ip_address TEXT,
                referer TEXT,
                user_agent TEXT,
                fecha DATETIME DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS registro_favoritos (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                noticia_id TEXT,
                user_id INTEGER,
                fecha DATETIME DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(noticia_id, user_id)
            );
            CREATE TABLE IF NOT EXISTS historial_extraccion (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                nuevas INTEGER,
                actualizadas INTEGER,
                errores TEXT,
                duracion_ms INTEGER,
                fecha DATETIME DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS denuncias (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                folio TEXT UNIQUE NOT NULL,
                categoria TEXT NOT NULL,
                municipio TEXT NOT NULL,
                ubicacion TEXT DEFAULT '',
                descripcion TEXT NOT NULL,
                contacto_opcional TEXT DEFAULT '',
                estado TEXT DEFAULT 'Recibida',
                publica INTEGER DEFAULT 0,
                apoyos INTEGER DEFAULT 0,
                nota_admin TEXT DEFAULT '',
                ip_hash TEXT DEFAULT '',
                fecha DATETIME DEFAULT CURRENT_TIMESTAMP
            );
        `;
        sqliteDB.exec(sqliteSchema, () => {
            sqliteDB.run(`ALTER TABLE denuncias ADD COLUMN apoyos INTEGER DEFAULT 0`, () => {});
            sqliteDB.run(`ALTER TABLE usuarios ADD COLUMN username TEXT`, () => {});
            sqliteDB.run(`ALTER TABLE usuarios ADD COLUMN password_hash TEXT`, () => {});
            sqliteDB.run(`ALTER TABLE usuarios ADD COLUMN auth_provider TEXT DEFAULT 'local'`, () => {});
            sqliteDB.run(`ALTER TABLE usuarios ADD COLUMN puntos_reputacion INTEGER DEFAULT 0`, () => {});
            sqliteDB.run(`CREATE TABLE IF NOT EXISTS push_config (
                id INTEGER PRIMARY KEY,
                public_key TEXT NOT NULL,
                private_key TEXT NOT NULL,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`, () => {});
            sqliteDB.run(`CREATE TABLE IF NOT EXISTS push_subscriptions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                endpoint TEXT UNIQUE NOT NULL,
                p256dh TEXT NOT NULL,
                auth TEXT NOT NULL,
                user_agent TEXT DEFAULT '',
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`, () => {});
            // Migración segura para bases existentes sin la columna votos_totales_count
            sqliteDB.run(`ALTER TABLE noticias ADD COLUMN votos_totales_count INTEGER DEFAULT 0`, () => {
                // Limpiar puntuaciones legadas fuera de rango (0–5) cuando no hay votos
                sqliteDB.run(`UPDATE noticias SET puntuacion = 0 WHERE COALESCE(votos_totales_count, 0) = 0 AND puntuacion > 5`);
                // Sincronizar SOLO notas nuevas desde la BD empaquetada sin sobrescribir vistas ni valoraciones
                if (activeDbPath !== bundledDbPath && fs.existsSync(bundledDbPath)) {
                    const seedDB = new sqlite3.Database(bundledDbPath, sqlite3.OPEN_READONLY, (seedErr) => {
                        if (seedErr) return;
                        seedDB.all('SELECT * FROM noticias', [], (err, rows) => {
                            if (!err && Array.isArray(rows) && rows.length > 0) {
                                const stmt = sqliteDB.prepare(`
                                    INSERT OR IGNORE INTO noticias (
                                        id, titulo, resumen, imageUrl, linkOriginal, fuente,
                                        fecha_publicacion, puntuacion, vistas, municipio, lat, lng,
                                        fecha_captura, slug, etiqueta_foro, autor, categoria_impacto,
                                        municipio_tag, multiplicador_categoria, votos_positivos_count, votos_totales_count
                                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                                `);
                                rows.forEach(r => {
                                    stmt.run([
                                        r.id, r.titulo, r.resumen, r.imageUrl, r.linkOriginal, r.fuente,
                                        r.fecha_publicacion, 0, 0, r.municipio, r.lat, r.lng,
                                        r.fecha_captura, r.slug, r.etiqueta_foro, r.autor, r.categoria_impacto,
                                        r.municipio_tag, r.multiplicador_categoria, 0, 0
                                    ]);
                                });
                                stmt.finalize();
                            }
                            seedDB.close();
                        });
                    });
                }
            });
        });
    }
}

// Passport MariaDB
if (process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET) {
    passport.use(new GoogleStrategy({
        clientID: process.env.GOOGLE_CLIENT_ID,
        clientSecret: process.env.GOOGLE_CLIENT_SECRET,
        callbackURL: process.env.GOOGLE_CALLBACK_URL || "/auth/google/callback"
    }, async (accessToken, refreshToken, profile, done) => {
        try {
            let user = await dbQuery.get('SELECT * FROM usuarios WHERE google_id = ?', [profile.id]);
            if (!user) {
                const result = await dbQuery.execute('INSERT INTO usuarios (google_id, nombre, email, foto_perfil) VALUES (?, ?, ?, ?)', 
                    [profile.id, profile.displayName, (profile.emails && profile.emails[0].value) || '', (profile.photos && profile.photos[0].value) || '']);
                user = await dbQuery.get('SELECT * FROM usuarios WHERE id = ?', [result.insertId]);
            }
            return done(null, user);
        } catch (err) { return done(err); }
    }));
}

function hashUserPassword(password) {
    const salt = crypto.randomBytes(16).toString('hex');
    const derived = crypto.scryptSync(password, salt, 64).toString('hex');
    return `${salt}:${derived}`;
}

function verifyUserPassword(password, storedHash) {
    if (typeof password !== 'string' || typeof storedHash !== 'string' || !storedHash.includes(':')) return false;
    const [salt, hashHex] = storedHash.split(':');
    if (!salt || !hashHex) return false;
    try {
        const derived = crypto.scryptSync(password, salt, 64);
        const expected = Buffer.from(hashHex, 'hex');
        return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
    } catch {
        return false;
    }
}

function sanitizeUserForClient(u) {
    if (!u) return null;
    const { password_hash, ...safe } = u;
    return {
        ...safe,
        foto_perfil: safe.foto_perfil || '/img/logo-circle.png',
        puntos_reputacion: Number(safe.puntos_reputacion || 0)
    };
}

passport.serializeUser((user, done) => done(null, user.id));
passport.deserializeUser(async (id, done) => {
    try {
        const user = await dbQuery.get('SELECT * FROM usuarios WHERE id = ?', [id]);
        done(null, sanitizeUserForClient(user));
    } catch (err) { done(err); }
});

function generarSlug(texto) {
    if (!texto) return Math.random().toString(36).substr(2, 9);
    return texto.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9\s-]/g, "").trim().replace(/\s+/g, "-").slice(0, 90);
}

const FEED_URLS = [
    { url: 'https://www.elsoldetlaxcala.com.mx/rss.xml', source: 'El Sol de Tlaxcala' },
    { url: 'https://tlaxcala.quadratin.com.mx/feed/', source: 'Quadratín Tlaxcala' },
    { url: 'https://sintesis.com.mx/tlaxcala/feed/', source: 'Síntesis Tlaxcala' },
    { url: 'https://e-tlaxcala.mx/feed/', source: 'e-Tlaxcala' },
    { url: 'https://www.gentetlx.com.mx/feed/', source: 'Gentetlx' },
    { url: 'https://www.385grados.com/feed/', source: '385 Grados' },
    { url: 'https://faronoticias.com.mx/feed/', source: 'Faro Noticias' },
    { url: 'https://abctlax.com/feed/', source: 'ABC Tlaxcala' },
    { url: 'https://monitorxpress.com/feed/', source: 'Monitor Tlaxcala' },
    { url: 'https://agendatlaxcala.com/feed/', source: 'Agenda Tlaxcala' },
    { url: 'https://revistamomento.com.mx/feed/', source: 'Revista Momento' },
    { url: 'https://valkiria.com.mx/feed/', source: 'Valkiria' },
    { url: 'https://pinceldeluzprensa.com/feed/', source: 'Pincel de Luz' },
    { url: 'https://sndigital.mx/feed/', source: 'SN Digital' },
    { url: 'https://laprensadetlaxcala.com/feed/', source: 'La Prensa de Tlaxcala' },
    { url: 'https://lapolilla.com.mx/feed/', source: 'La Polilla' },
    // Medios Nacionales
    { url: 'https://www.eluniversal.com.mx/rss.xml', source: 'El Universal' },
    { url: 'https://www.milenio.com/rss', source: 'Milenio' },
    { url: 'https://www.excelsior.com.mx/rss.xml', source: 'Excélsior' },
    { url: 'https://www.jornada.com.mx/rss/portada.xml', source: 'La Jornada' },
    { url: 'https://www.elsoldemexico.com.mx/rss.xml', source: 'El Sol de México' },
    { url: 'https://www.eleconomista.com.mx/rss/last_news', source: 'El Economista' },
    { url: 'https://www.forbes.com.mx/feed/', source: 'Forbes México' },
    { url: 'https://www.animalpolitico.com/feed/', source: 'Animal Político' },
    { url: 'https://aristeguinoticias.com/feed/', source: 'Aristegui Noticias' }
];

async function extractImageFromUrl(url) {
    if (!url || !url.startsWith('http')) return null;
    try {
        const response = await fetch(url, { 
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36',
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
                'Accept-Language': 'es-MX,es;q=1'
            },
            signal: AbortSignal.timeout(10000) 
        });
        
        if (!response.ok) return null;
        const html = await response.text();
        const $ = cheerio.load(html);
        
        // Prioridad 1: Meta Tags de Alta Calidad
        let img = $('meta[property="og:image:secure_url"]').attr('content') ||
                  $('meta[property="og:image"]').attr('content') || 
                  $('meta[name="twitter:image"]').attr('content') ||
                  $('meta[name="twitter:image:src"]').attr('content') ||
                  $('link[rel="image_src"]').attr('href');
        
        // Prioridad 2: WordPress Featured Image y Sliders
        if (!img) img = $('.wp-post-image').attr('src') || 
                        $('.attachment-post-thumbnail').attr('src') ||
                        $('.entry-thumb img').attr('src') ||
                        $('.post-thumbnail img').attr('src') ||
                        $('.td-post-featured-image img').attr('src');

        // Prioridad 3: Selectores universales de imagen principal
        if (!img) {
            // Buscamos la primera imagen en el artículo que no sea un icono
            $('article img, main img, .content img, .post-content img, .td-post-content img').each((i, el) => {
                const src = $(el).attr('src') || $(el).attr('data-src') || $(el).attr('data-lazy-src');
                if (src && src.startsWith('http') && !src.includes('logo') && !src.includes('avatar') && !src.includes('pixel') && !src.includes('icon')) {
                    img = src;
                    return false; 
                }
            });
        }
        
        if (img && img.startsWith('//')) img = 'https:' + img;
        return img;
    } catch (e) {
        return null;
    }
}

// --- RUTA EXCLUSIVA PARA HERMES (Social Media AI) ---
app.get('/api/v1/hermes/queue', async (req, res) => {
    const apiKey = req.headers['x-hermes-key'];
    const validKey = process.env.HERMES_API_KEY;

    if (!validKey || typeof apiKey !== 'string' || apiKey !== validKey) {
        return res.status(401).json({ error: 'No autorizado para Hermes' });
    }

    try {
        // Obtenemos las últimas 15 noticias que tengan imagen real
        const rows = await dbQuery.all(`
            SELECT id, titulo, resumen, imageUrl, linkOriginal, fuente, municipio_tag, fecha_captura, slug 
            FROM noticias 
            WHERE imageUrl NOT LIKE '%placeholder%' 
            ORDER BY fecha_captura DESC 
            LIMIT 15
        `);
        
        res.json({
            status: 'success',
            count: rows.length,
            data: rows.map(r => ({
                id: r.id,
                title: r.titulo,
                summary: r.resumen || 'Sin resumen disponible',
                image: r.imageUrl,
                urlOriginal: r.linkOriginal,
                intlaxUrl: `https://intlax.com/noticias/${r.slug}`,
                source: r.fuente,
                municipality: r.municipio_tag,
                timestamp: r.fecha_captura
            }))
        });
    } catch (err) {
        res.status(500).json({ error: 'Error al obtener cola para Hermes' });
    }
});

// Configuración de Búsqueda Activa (Deep Crawl)
const CRAWL_KEYWORDS = ['Calpulalpan', 'Tlaxcala', 'Apizaco', 'Huamantla'];
const CRAWL_SOURCES = [
    { name: 'Gentetlx', searchUrl: 'https://www.gentetlx.com.mx/?s={query}' },
    { name: '385 Grados', searchUrl: 'https://www.385grados.com/?s={query}' },
    { name: 'Quadratín Tlaxcala', searchUrl: 'https://tlaxcala.quadratin.com.mx/?s={query}' },
    { name: 'e-Tlaxcala', searchUrl: 'https://e-tlaxcala.mx/?s={query}' }
];

async function deepCrawlKeywords() {
    console.log('🕵️ Iniciando Deep Keyword Crawl...');
    let totalNuevas = 0;

    for (const keyword of CRAWL_KEYWORDS) {
        for (const source of CRAWL_SOURCES) {
            try {
                const searchUrl = source.searchUrl.replace('{query}', encodeURIComponent(keyword));
                const res = await fetch(searchUrl, { 
                    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36' },
                    signal: AbortSignal.timeout(15000)
                });
                if (!res.ok) continue;
                
                const html = await res.text();
                const $ = cheerio.load(html);
                const items = [];

                // Selectores universales para WordPress y medios locales
                $('h1, h2, h3').each((i, el) => {
                    if (items.length >= 10) return false;
                    const title = $(el).text().trim();
                    const link = $(el).find('a').attr('href') || $(el).closest('a').attr('href');
                    
                    if (title && link && link.startsWith('http') && title.length > 15) {
                        // Solo si el título contiene la palabra clave para evitar "ruido" de barras laterales
                        if (title.toLowerCase().includes(keyword.toLowerCase())) {
                            items.push({ title, link });
                        }
                    }
                });

                for (const item of items) {
                    try {
                        // UPSERT Lógica: Si ya existe por título o link, verificamos si podemos mejorar la imagen
                        const existing = await dbQuery.get('SELECT id, imageUrl FROM noticias WHERE titulo = ? OR linkOriginal = ?', [item.title, item.link]);
                        
                        const imageUrl = await extractImageFromUrl(item.link) || '/img/placeholder-noticia.jpg';

                        if (existing) {
                            // Si el existente tiene placeholder y el nuevo tiene imagen real, actualizamos
                            if (existing.imageUrl.includes('placeholder') && !imageUrl.includes('placeholder')) {
                                await dbQuery.execute('UPDATE noticias SET imageUrl = ?, linkOriginal = ?, fuente = ? WHERE id = ?', 
                                    [imageUrl, item.link, source.name, existing.id]);
                            }
                            continue;
                        }

                        const nlp = await analyzeNewsNLP(item.title, "");
                        const slug = generarSlug(item.title);
                        const now = new Date().toISOString().slice(0, 19).replace('T', ' ');

                        const coords = MUNICIPIO_COORDS[nlp.municipio] || MUNICIPIO_COORDS["OTRO"];

                        await dbQuery.execute(`
                            INSERT INTO noticias (id, titulo, resumen, linkOriginal, imageUrl, fuente, categoria_impacto, municipio_tag, multiplicador_categoria, slug, fecha_publicacion, fecha_captura, puntuacion, lat, lng)
                            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        `, [Math.random().toString(36).substr(2, 9), item.title, "", item.link, imageUrl, source.name, nlp.categoria, nlp.municipio, nlp.multiplicador, slug, now, now, 50, coords.lat, coords.lng]);
                        
                        totalNuevas++;
                    } catch (err) { /* Silencioso por item */ }
                }
            } catch (e) {
                console.error(`❌ Error en Deep Crawl [${source.name}] para [${keyword}]:`, e.message);
            }
        }
    }
    console.log(`✅ Deep Crawl finalizado. ${totalNuevas} noticias nuevas encontradas.`);
}

// Ejecutar cada 2 horas (DESACTIVADO: Solo noticias propias manuales)
// cron.schedule('0 */2 * * *', deepCrawlKeywords);

async function fetchAllRssFeeds(force = false) {
    const startTime = Date.now();
    let nuevas = 0, actualizadas = 0;
    let erroresArr = [];

    console.log('🔄 Iniciando sincronización de feeds robusta v6.2.9 (Deep Image Hunter v5)...');

    for (const feedData of FEED_URLS) {
        try {
            const feed = await parser.parseURL(feedData.url);
            for (const item of feed.items.slice(0, 15)) {
                const title = item.title;
                const summaryText = (item.description || item.content || item.contentSnippet || '').replace(/<[^>]+>/g, '').trim();
                
                // Semantización NLP
                const nlp = await analyzeNewsNLP(title, summaryText);
                
                // Extracción de Imagen Robusta
                let imageUrl = '/img/placeholder-noticia.jpg';
                
                if (item.enclosure && item.enclosure.url) {
                    imageUrl = item.enclosure.url;
                } else if (item.mediaContent && item.mediaContent.$ && item.mediaContent.$.url) {
                    imageUrl = item.mediaContent.$.url;
                } else if (item.mediaThumbnail && item.mediaThumbnail.$ && item.mediaThumbnail.$.url) {
                    imageUrl = item.mediaThumbnail.$.url;
                } else {
                    const htmlContent = (item.contentEncoded || '') + (item.description || '') + (item.content || '');
                    if (htmlContent.includes('<img')) {
                        const $ = cheerio.load(htmlContent);
                        const foundImg = $('img').attr('src');
                        if (foundImg && foundImg.startsWith('http')) imageUrl = foundImg;
                    }
                }

                // DEEP SCAN: Si seguimos sin imagen o es un logo genérico, vamos a la fuente original
                if (imageUrl.includes('placeholder') || imageUrl.includes('googleusercontent.com')) {
                    let targetUrl = item.link;
                    if (feedData.source === 'Google News' && targetUrl.includes('articles/')) {
                        try {
                            const parts = targetUrl.split('articles/');
                            const b64 = parts[parts.length - 1].split('?')[0];
                            const decoded = Buffer.from(b64, 'base64').toString('binary');
                            const urlMatch = decoded.match(/https?:\/\/[^\s\x00-\x1f!@#$%^&*()_+={}\[\]:;|<>,?]+/);
                            if (urlMatch) targetUrl = urlMatch[0];
                        } catch (e) {}
                    }
                    
                    const deepImg = await extractImageFromUrl(targetUrl);
                    if (deepImg && !deepImg.includes('logo') && !deepImg.includes('favicon')) {
                        imageUrl = deepImg;
                    }
                }

                // Identificación de la Fuente Real (Especial para Google News)
                let source = feedData.source;
                if (feedData.source === 'Google News') {
                    const htmlContent = (item.content || '');
                    const fontMatch = htmlContent.match(/<font[^>]*>(.*?)<\/font>/);
                    if (fontMatch) {
                        source = fontMatch[1].replace(/<[^>]+>/g, '').trim();
                    } else if (item.source) {
                        source = (typeof item.source === 'object') ? (item.source._ || item.source.name || source) : item.source;
                    } else if (title.includes(' - ')) {
                        const parts = title.split(' - ');
                        source = parts[parts.length - 1].trim();
                    }
                }

                const slug = generarSlug(title);
                const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
                
                try {
                    const coords = MUNICIPIO_COORDS[nlp.municipio] || MUNICIPIO_COORDS["OTRO"];
                    const res = await dbQuery.execute(`
                        INSERT INTO noticias (id, titulo, resumen, imageUrl, linkOriginal, fuente, fecha_publicacion, puntuacion, fecha_captura, slug, categoria_impacto, municipio_tag, multiplicador_categoria, lat, lng)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        ON DUPLICATE KEY UPDATE 
                            imageUrl = VALUES(imageUrl),
                            fuente = VALUES(fuente),
                            puntuacion = VALUES(puntuacion),
                            categoria_impacto = VALUES(categoria_impacto),
                            multiplicador_categoria = VALUES(multiplicador_categoria),
                            lat = VALUES(lat),
                            lng = VALUES(lng)
                    `, [Math.random().toString(36).substr(2, 9), title, summaryText, imageUrl, item.link, source, 
                       item.pubDate ? new Date(item.pubDate).toISOString().slice(0, 19).replace('T', ' ') : now, 
                       50, now, slug, nlp.categoria, nlp.municipio, nlp.multiplicador, coords.lat, coords.lng]);
                    
                    if (res.affectedRows === 1) nuevas++;
                    else actualizadas++;
                } catch (e) { console.error('Item error:', e.message); }
            }
        } catch (err) { erroresArr.push(feedData.source); }
    }
    const duration = Date.now() - startTime;
    await dbQuery.execute('INSERT INTO historial_extraccion (nuevas, actualizadas, errores, duracion_ms) VALUES (?, ?, ?, ?)', [nuevas, actualizadas, erroresArr.join(', '), duration]);
    console.log(`✅ Sincronización completada: ${nuevas} nuevas, ${actualizadas} actualizadas.`);
}

// Sincronización RSS automática desactivada (DESACTIVADO: Solo noticias propias manuales)
// cron.schedule('*/30 * * * *', () => fetchAllRssFeeds(true));

function formatearFront(row) {
    if (!row) return null;
    return {
        ...row,
        id: row.id,
        title: row.titulo,
        summary: row.resumen,
        source: row.fuente,
        views: row.vistas || 0,
        imageUrl: (row.imageUrl && row.imageUrl !== '' && row.imageUrl !== 'null') ? row.imageUrl : '/img/placeholder-noticia.jpg',
        link: row.linkOriginal,
        slug: row.slug,
        puntuacion: (Number(row.votos_totales_count) > 0 && Number(row.puntuacion) >= 1 && Number(row.puntuacion) <= 5) ? Number(row.puntuacion) : 0,
        votos_totales: Number(row.votos_totales_count) || 0,
        time: row.fecha_publicacion ? new Date(row.fecha_publicacion).toLocaleDateString() : 'Hoy',
        image: (row.imageUrl && row.imageUrl !== '' && row.imageUrl !== 'null') ? row.imageUrl : '/img/placeholder-noticia.jpg'
    };
}

// ALGORITMO SEMÁNTICO-CUANTITATIVO (Híbrido)
// --- MOTOR DE MODO LECTURA (READER MODE v1.0) ---
app.get('/api/v1/reader', createRateLimiter(60 * 1000, 20), async (req, res) => {
    const url = req.query.url;
    if (!url || typeof url !== 'string') return res.status(400).json({ error: 'URL requerida' });

    try {
        const parsedUrl = await validateExternalHttpUrl(url);
        if (!parsedUrl) {
            return res.status(400).json({ error: 'URL no permitida o inválida' });
        }

        const response = await fetch(parsedUrl.toString(), {
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36' },
            redirect: 'error',
            signal: AbortSignal.timeout(10000)
        });
        const html = await response.text();
        const $ = cheerio.load(html);

        // Limpieza de elementos basura y peligrosos
        $('script, style, iframe, object, embed, form, svg, math, link, meta, base, nav, footer, header, ads, .ads, .sidebar, .comments').remove();

        // Intentar encontrar el contenedor principal de la noticia
        let content = '';
        const selectors = ['article', '.article-content', '.entry-content', '.post-content', '.nota-body', '.story-content', '#story-body'];
        
        for (const selector of selectors) {
            const found = $(selector).html();
            if (found && found.length > 500) {
                content = found;
                break;
            }
        }

        // Si no encontramos por selector, usamos un fallback de párrafos
        if (!content) {
            content = $('p').map((i, el) => $(el).prop('outerHTML')).get().join('');
        }

        // Sanitización estricta contra XSS
        const $clean = cheerio.load(content);
        $clean('script, style, iframe, object, embed, form, svg, math, link, meta, base').remove();
        $clean('*').each((_, el) => {
            const attribs = el.attribs || {};
            for (const attr of Object.keys(attribs)) {
                const lower = attr.toLowerCase();
                const val = String(attribs[attr] || '').trim().toLowerCase();
                if (lower === 'style' || lower === 'class' || lower === 'id' || lower.startsWith('on')) {
                    $clean(el).removeAttr(attr);
                } else if ((lower === 'href' || lower === 'src') && !val.startsWith('http://') && !val.startsWith('https://') && !val.startsWith('/')) {
                    $clean(el).removeAttr(attr);
                }
            }
        });
        
        res.json({
            status: 'success',
            title: $('title').text(),
            content: $clean.html(),
            originalUrl: parsedUrl.toString()
        });
    } catch (err) {
        res.status(500).json({ error: 'Error al procesar el Modo Lectura' });
    }
});

app.get('/api/v1/search', async (req, res) => {
    const { q, lat, lng } = req.query;
    try {
        let rows;
        const term = `%${q || ''}%`;

        if (lat && lng && lat !== 'null' && lng !== 'null') {
            if (dbType === 'mariadb') {
                const query = `
                    SELECT *, 
                    (6371 * acos(cos(radians(?)) * cos(radians(lat)) * cos(radians(lng) - radians(?)) + sin(radians(?)) * sin(radians(lat)))) AS distance 
                    FROM noticias 
                    WHERE (titulo LIKE ? OR resumen LIKE ? OR municipio_tag LIKE ?) 
                    OR (lat IS NOT NULL AND (6371 * acos(cos(radians(?)) * cos(radians(lat)) * cos(radians(lng) - radians(?)) + sin(radians(?)) * sin(radians(lat)))) < 30)
                    ORDER BY distance ASC, fecha_captura DESC 
                    LIMIT 40
                `;
                rows = await dbQuery.all(query, [lat, lng, lat, term, term, term, lat, lng, lat]);
            } else {
                // Fallback SQLite (Aproximación de Manhattan para distancia)
                const query = `
                    SELECT *, (abs(lat - ?) + abs(lng - ?)) as distance
                    FROM noticias 
                    WHERE (titulo LIKE ? OR resumen LIKE ? OR municipio_tag LIKE ?) 
                    OR (lat IS NOT NULL AND (abs(lat - ?) + abs(lng - ?)) < 0.5)
                    ORDER BY distance ASC, fecha_captura DESC 
                    LIMIT 40
                `;
                rows = await dbQuery.all(query, [lat, lng, term, term, term, lat, lng]);
            }
        } else {
            const query = `
                SELECT * FROM noticias 
                WHERE titulo LIKE ? OR resumen LIKE ? OR municipio_tag LIKE ?
                ORDER BY fecha_captura DESC 
                LIMIT 40
            `;
            rows = await dbQuery.all(query, [term, term, term]);
        }
        res.json({ resultados: (rows || []).map(formatearFront) });
    } catch (err) {
        console.error('Search error:', err);
        res.status(500).json({ error: 'Error en el motor de búsqueda' });
    }
});

app.get('/api/v1/feed', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    
    try {
        const userMunicipio = req.query.municipio || 'OTRO';
        let query = '';
        
        if (dbType === 'mariadb') {
            // Jerarquía equilibrada: prioridad a la frescura (base 160 + fecha_publicacion)
            // combinada con popularidad logarítmica para que una nota nueva con 0 vistas
            // siempre aparezca arriba sin que una nota vieja viral la oculte.
            query = `
                SELECT *, 
                (
                    160
                    + (LOG10(1 + GREATEST(COALESCE(vistas, 0), 0)) * 45)
                    + (LEAST((SELECT COUNT(*) FROM comentarios WHERE noticia_id = noticias.id), 20) * 8)
                    + (COALESCE(votos_positivos_count, 0) * 10)
                )
                * COALESCE(multiplicador_categoria, 1.0)
                * IF(municipio_tag = ?, 1.35, 1.0)
                / POW((GREATEST(TIMESTAMPDIFF(HOUR, COALESCE(fecha_publicacion, fecha_captura), NOW()), 0) + 6), 1.25) as ranking_final
                FROM noticias 
                ORDER BY (imageUrl NOT LIKE '%placeholder%') DESC, ranking_final DESC, COALESCE(fecha_publicacion, fecha_captura) DESC 
                LIMIT 100
            `;
        } else {
            query = `SELECT *, (imageUrl NOT LIKE '%placeholder%') as has_img FROM noticias ORDER BY has_img DESC, COALESCE(fecha_publicacion, fecha_captura) DESC LIMIT 100`;
        }
        
        const params = dbType === 'mariadb' ? [userMunicipio] : [];
        let rows = await dbQuery.all(query, params);
        // En SQLite aplicamos la misma jerarquía equilibrada (frescura + popularidad logarítmica) en JS
        if (dbType !== 'mariadb' && Array.isArray(rows) && rows.length > 1) {
            const nowMs = Date.now();
            rows.sort((a, b) => {
                const aImg = !String(a.imageUrl || '').includes('placeholder') ? 1 : 0;
                const bImg = !String(b.imageUrl || '').includes('placeholder') ? 1 : 0;
                if (aImg !== bImg) return bImg - aImg;
                const score = (n) => {
                    const pubMs = Date.parse(n.fecha_publicacion || n.fecha_captura || 0) || nowMs;
                    const hrs = Math.max(0, (nowMs - pubMs) / 3600000);
                    const base = 160 + Math.log10(1 + Math.max(0, Number(n.vistas || 0))) * 45 + Math.max(0, Number(n.votos_positivos_count || 0)) * 10;
                    const mul = Number(n.multiplicador_categoria || 1.0) * (n.municipio_tag === userMunicipio && userMunicipio !== 'OTRO' ? 1.35 : 1.0);
                    return (base * mul) / Math.pow(hrs + 6, 1.25);
                };
                return score(b) - score(a);
            });
        }
        const formatted = rows.map(formatearFront);
        const mostViewedRows = await dbQuery.all(
            `SELECT * FROM noticias ORDER BY vistas DESC, COALESCE(fecha_publicacion, fecha_captura) DESC LIMIT 6`
        );
        const loMasVisto = (mostViewedRows || []).map(formatearFront);
        
        res.json({ 
            noticiaPrincipal: formatted[0] || null, 
            noticiasSecundarias: formatted.slice(1),
            loMasVisto
        });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// Ruta unificada de municipios integrada más abajo (v6.5.2)

app.get('/api/v1/noticias/:slug', async (req, res) => {
    try {
        const noticia = await dbQuery.get('SELECT * FROM noticias WHERE slug = ?', [req.params.slug]);
        if (!noticia) return res.status(404).json({ error: 'Noticia no encontrada' });
        
        await dbQuery.execute('UPDATE noticias SET vistas = vistas + 1 WHERE id = ?', [noticia.id]);
        const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
        await dbQuery.execute('INSERT INTO registro_vistas (noticia_id, ip_address, referer, user_agent) VALUES (?, ?, ?, ?)', [noticia.id, ip, req.headers.referer || '', req.headers['user-agent'] || '']);
        
        const val = await dbQuery.get('SELECT AVG(puntos) as promedio, COUNT(*) as total FROM valoraciones WHERE noticia_id = ?', [noticia.id]);
        const comments = await dbQuery.all('SELECT c.*, u.nombre as usuario_nombre, u.foto_perfil FROM comentarios c LEFT JOIN usuarios u ON c.user_id = u.id WHERE noticia_id = ? ORDER BY fecha DESC', [noticia.id]);
        let relacionadas = await dbQuery.all(
            "SELECT * FROM noticias WHERE id != ? AND slug IS NOT NULL AND slug != '' AND (municipio_tag = ? OR categoria_impacto = ?) ORDER BY fecha_captura DESC LIMIT 4",
            [noticia.id, noticia.municipio_tag || '', noticia.categoria_impacto || '']
        );
        if (!relacionadas || relacionadas.length < 4) {
            const extra = await dbQuery.all(
                "SELECT * FROM noticias WHERE id != ? AND slug IS NOT NULL AND slug != '' ORDER BY fecha_captura DESC LIMIT 4",
                [noticia.id]
            );
            const seen = new Set((relacionadas || []).map(r => r.id));
            relacionadas = [...(relacionadas || []), ...(extra || []).filter(r => !seen.has(r.id))].slice(0, 4);
        }
        const { galeria, portadaCaption } = getArticleGalleryData(noticia.slug, noticia.imageUrl);
        res.json({ noticia: { ...formatearFront(noticia), galeria, portadaCaption }, valoracion: val, comentarios: comments, relacionadas: relacionadas.map(formatearFront), user: req.user || null });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

function getArticleCaptions(slug) {
    if (!slug) return {};
    const safeSlug = path.basename(String(slug));
    const capPath = path.join(__dirname, 'public', 'img', safeSlug, 'captions.json');
    if (!fs.existsSync(capPath)) return {};
    try {
        return JSON.parse(fs.readFileSync(capPath, 'utf8'));
    } catch (e) {
        return {};
    }
}

function getArticleGalleryData(slug, mainImageUrl) {
    if (!slug) return { galeria: [], portadaCaption: '' };
    const safeSlug = path.basename(String(slug));
    const galleryDir = path.join(__dirname, 'public', 'img', safeSlug);
    const captions = getArticleCaptions(safeSlug);
    const mainFile = path.basename(String(mainImageUrl || '').split('?')[0]);
    const portadaCaption = captions[mainFile] || '';
    if (!fs.existsSync(galleryDir)) return { galeria: [], portadaCaption };
    const galeria = fs.readdirSync(galleryDir)
        .filter(f => /\.(jpe?g|png|webp)$/i.test(f))
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
        .map(f => ({
            url: `/img/${encodeURIComponent(safeSlug)}/${encodeURIComponent(f)}`,
            caption: captions[f] || ''
        }))
        .filter(item => item.url !== mainImageUrl && `https://intlax.com${item.url}` !== mainImageUrl);
    return { galeria, portadaCaption };
}

function formatEditorialHtml(text) {
    const applyInline = (raw) => escapeHtmlAttr(raw).replace(/\*\*([^*]+)\*\*/g, '<strong style="color:#FFFFFF; font-weight:800;">$1</strong>');
    const blocks = String(text || '').split(/\n+/).map(p => p.trim()).filter(Boolean);
    let firstParagraphDone = false;
    return blocks.map(block => {
        const photoMatch = block.match(/^\[\[FOTO:([^|\]]+)(?:\|([^\]]*))?\]\]$/);
        if (photoMatch) {
            const url = photoMatch[1].trim();
            const caption = (photoMatch[2] || '').trim();
            if (!/^(\/|https?:\/\/)/i.test(url)) return '';
            return `<figure style="margin:24px 0; background:#111113; border:1px solid #2C2C2E; border-radius:14px; overflow:hidden;">
                <img src="${escapeHtmlAttr(url)}" alt="${escapeHtmlAttr(caption || 'Imagen de la nota')}" loading="lazy" onclick="window.openImageLightbox && window.openImageLightbox(this.src, this.alt)" style="width:100%; height:auto; max-height:78vh; object-fit:contain; display:block; margin:0 auto; cursor:zoom-in; background:#111113;">
                ${caption ? `<figcaption style="padding:10px 14px; font-size:13px; line-height:1.45; color:#A1A1A6; border-top:1px solid #2C2C2E;">${escapeHtmlAttr(caption)}</figcaption>` : ''}
            </figure>`;
        }
        if (block.startsWith('## ')) {
            return `<h2 style="font-size:20px; font-weight:800; color:#FFFFFF; margin:28px 0 12px 0; padding:2px 0 2px 12px; border-left:4px solid #FFCC00; line-height:1.3;">${applyInline(block.slice(3).trim())}</h2>`;
        }
        if (block.startsWith('> ')) {
            return `<blockquote style="margin:24px 0; padding:18px 20px; background:linear-gradient(135deg, #1E1C14 0%, #17171A 100%); border-left:4px solid #FFCC00; border-radius:0 14px 14px 0; color:#F5F5F7; font-size:18px; font-style:italic; line-height:1.6; font-weight:600;">${applyInline(block.slice(2).trim())}</blockquote>`;
        }
        if (!firstParagraphDone) {
            firstParagraphDone = true;
            return `<p style="margin:0 0 20px 0; padding-bottom:18px; border-bottom:1px solid #2C2C2E; font-size:18px; line-height:1.75; color:#F2F2F7;">${applyInline(block)}</p>`;
        }
        return `<p style="margin:0 0 18px 0; font-size:17px; line-height:1.8; color:#D1D1D6;">${applyInline(block)}</p>`;
    }).join('');
}

app.post('/api/v1/valorar', createRateLimiter(60 * 1000, 30), async (req, res) => {
    const rawIp = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '';
    const ip = String(rawIp).split(',')[0].trim();
    const { noticia_id } = req.body || {};
    const puntosNum = Number(req.body && req.body.puntos);
    if (!noticia_id || !Number.isInteger(puntosNum) || puntosNum < 1 || puntosNum > 5) {
        return res.status(400).json({ error: 'Parámetros inválidos (puntos debe ser 1 a 5).' });
    }
    try {
        const userId = req.user ? req.user.id : null;
        let existing = null;
        if (userId) {
            existing = await dbQuery.get(
                'SELECT id FROM valoraciones WHERE noticia_id = ? AND user_id = ? LIMIT 1',
                [noticia_id, userId]
            );
        } else if (ip) {
            existing = await dbQuery.get(
                'SELECT id FROM valoraciones WHERE noticia_id = ? AND user_id IS NULL AND ip_address = ? LIMIT 1',
                [noticia_id, ip]
            );
        }

        let actualizado = false;
        if (existing) {
            await dbQuery.execute('UPDATE valoraciones SET puntos = ? WHERE id = ?', [puntosNum, existing.id]);
            actualizado = true;
        } else {
            await dbQuery.execute(
                'INSERT INTO valoraciones (noticia_id, user_id, puntos, ip_address) VALUES (?, ?, ?, ?)',
                [noticia_id, userId, puntosNum, ip]
            );
        }

        // Recalcular promedio real, total de votos y votos positivos desde la tabla valoraciones
        const stats = await dbQuery.get(
            'SELECT AVG(puntos) as promedio, COUNT(*) as total, SUM(CASE WHEN puntos >= 4 THEN 1 ELSE 0 END) as positivos FROM valoraciones WHERE noticia_id = ?',
            [noticia_id]
        );
        const total = Number(stats && stats.total) || 0;
        const positivos = Number(stats && stats.positivos) || 0;
        const promedio = total > 0 ? Math.round((Number(stats.promedio) || 0) * 10) / 10 : 0;
        
        await dbQuery.execute(
            'UPDATE noticias SET puntuacion = ?, votos_totales_count = ?, votos_positivos_count = ? WHERE id = ?',
            [promedio, total, positivos, noticia_id]
        );

        res.json({ 
            ok: true, 
            promedio, 
            total,
            actualizado
        });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// --- RESTORED ENDPOINTS ---
app.post('/api/v1/comentar', createRateLimiter(60 * 1000, 15), async (req, res) => {
    const { noticia_id, comentario } = req.body || {};
    const cleanComment = typeof comentario === 'string' ? comentario.trim() : '';
    if (!noticia_id || !cleanComment || cleanComment.length > 1000) {
        return res.status(400).json({ error: 'Comentario inválido o demasiado largo (máx. 1000 caracteres).' });
    }
    const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
    try {
        await dbQuery.execute('INSERT INTO comentarios (noticia_id, user_id, comentario, ip_address) VALUES (?, ?, ?, ?)', 
            [noticia_id, req.user ? req.user.id : null, cleanComment, ip]);
        res.json({ ok: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/v1/comentarios', async (req, res) => {
    try {
        const { noticia_id } = req.query;
        const rows = await dbQuery.all(`
            SELECT c.*, COALESCE(u.nombre, 'Ciudadano Anónimo') as usuario_nombre, 
            COALESCE(u.foto_perfil, '/img/avatar-anonimo.jpg') as foto_perfil 
            FROM comentarios c 
            LEFT JOIN usuarios u ON c.user_id = u.id 
            WHERE noticia_id = ? 
            ORDER BY c.fecha DESC
        `, [noticia_id]);
        res.json(rows);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/v1/favoritos', async (req, res) => {
    if (!req.user) return res.status(401).json({ error: 'Login necesario' });
    const { noticia_id } = req.body;
    try {
        const existing = await dbQuery.get('SELECT * FROM registro_favoritos WHERE noticia_id = ? AND user_id = ?', [noticia_id, req.user.id]);
        if (existing) {
            await dbQuery.execute('DELETE FROM registro_favoritos WHERE noticia_id = ? AND user_id = ?', [noticia_id, req.user.id]);
            res.json({ saved: false });
        } else {
            await dbQuery.execute('INSERT INTO registro_favoritos (noticia_id, user_id) VALUES (?, ?)', [noticia_id, req.user.id]);
            res.json({ saved: true });
        }
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/v1/favoritos', async (req, res) => {
    if (!req.user) return res.json([]);
    try {
        const rows = await dbQuery.all(`
            SELECT n.* FROM noticias n
            JOIN registro_favoritos f ON n.id = f.noticia_id
            WHERE f.user_id = ?
            ORDER BY f.fecha DESC
        `, [req.user.id]);
        res.json(rows.map(formatearFront));
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/v1/foro', async (req, res) => {
    try {
        const categoria = req.query.categoria;
        let filter = "WHERE n.etiqueta_foro IS NOT NULL";
        const params = [];

        if (categoria && categoria !== 'Todo') {
            filter += " AND n.etiqueta_foro = ?";
            params.push(categoria);
        }

        const rows = await dbQuery.all(`
            SELECT n.*, 
            (
                (COUNT(DISTINCT c.id) * 50 + COUNT(DISTINCT v.id) * 30) 
            ) as interaction_score
            FROM noticias n
            LEFT JOIN comentarios c ON n.id = c.noticia_id
            LEFT JOIN valoraciones v ON n.id = v.noticia_id
            ${filter}
            GROUP BY n.id
            ORDER BY interaction_score DESC, n.fecha_publicacion DESC
            LIMIT 40
        `, params);

        const foros = await Promise.all(rows.map(async (row) => {
            const noticia = formatearFront(row);
            const comments = await dbQuery.all(`
                SELECT c.*, COALESCE(u.nombre, 'Ciudadano Anónimo') as usuario_nombre, 
                COALESCE(u.foto_perfil, '/img/avatar-anonimo.jpg') as foto_perfil 
                FROM comentarios c 
                LEFT JOIN usuarios u ON c.user_id = u.id 
                WHERE noticia_id = ? 
                ORDER BY c.fecha DESC LIMIT 3
            `, [row.id]);
            
            const val = await dbQuery.get('SELECT AVG(puntos) as promedio FROM valoraciones WHERE noticia_id = ?', [row.id]);
            noticia.promedio_valoracion = val.promedio || 3;
            noticia.comentarios_destacados = comments;
            return noticia;
        }));

        res.json(foros);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// --- SISTEMA DE ADMINISTRACIÓN Y CMS MANUAL (INTLAX PREMIUM) ---
const ADMIN_AUTH_USER = process.env.ADMIN_USER || 'admin';
const ADMIN_AUTH_SALT = '04615ebdb6885cf197f5cd9bd13a60f0';
const ADMIN_AUTH_HASH = 'd6ab5facea2d10cde7d7961df853d2aa1f6dfcf748140c19fcb9ce610f2fbc65ae803fa3f509bb089a4dc0b2a56c34dbf005789741b73adb46cdcf4566fc163e';

function verifyAdminCredentials(username, password) {
    if (typeof username !== 'string' || typeof password !== 'string') return false;
    const expectedUserBuf = Buffer.from(ADMIN_AUTH_USER, 'utf8');
    const providedUserBuf = Buffer.from(username.trim(), 'utf8');
    if (expectedUserBuf.length !== providedUserBuf.length || !crypto.timingSafeEqual(expectedUserBuf, providedUserBuf)) {
        return false;
    }
    if (process.env.ADMIN_PASSWORD) {
        const expectedPassBuf = Buffer.from(process.env.ADMIN_PASSWORD, 'utf8');
        const providedPassBuf = Buffer.from(password, 'utf8');
        return expectedPassBuf.length === providedPassBuf.length && crypto.timingSafeEqual(expectedPassBuf, providedPassBuf);
    }
    const derived = crypto.scryptSync(password, ADMIN_AUTH_SALT, 64);
    const expectedHash = Buffer.from(ADMIN_AUTH_HASH, 'hex');
    return derived.length === expectedHash.length && crypto.timingSafeEqual(derived, expectedHash);
}

function isSessionAdmin(req) {
    if (req.session && req.session.isAdminAuthenticated === true) return true;
    if (req.user) {
        const adminEmail = process.env.ADMIN_EMAIL || 'brayanrodrigolabastidasilva@gmail.com';
        return req.user.rol === 'admin' || req.user.email === adminEmail;
    }
    return false;
}

const isAdmin = (req, res, next) => {
    if (process.env.NODE_ENV !== 'production' && !req.user) {
        return next(); // Permitir acceso de prueba en local sin Login
    }
    if (isSessionAdmin(req)) return next();
    if (!req.user) return res.status(401).json({ error: 'Acceso denegado. Inicia sesión.' });
    res.status(403).json({ error: 'Acceso denegado. Se requieren privilegios de administrador.' });
};

app.get('/api/v1/debug', isAdmin, async (req, res) => {
    try {
        const rowCount = await dbQuery.get('SELECT COUNT(*) as total FROM noticias');
        const realImageCount = await dbQuery.get("SELECT COUNT(*) as total FROM noticias WHERE imageUrl NOT LIKE '%placeholder%'");
        const last10News = await dbQuery.all('SELECT titulo, fuente, imageUrl, municipio_tag, fecha_captura FROM noticias ORDER BY fecha_captura DESC LIMIT 10');
        res.json({
            dbType,
            rowCount: rowCount.total,
            realImageCount: realImageCount.total,
            last10News,
            env: {
                NODE_ENV: process.env.NODE_ENV
            }
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/v1/admin/stats', isAdmin, async (req, res) => {
    try {
        const totalNoticias = await dbQuery.get('SELECT COUNT(*) as total FROM noticias');
        const totalVistas = await dbQuery.get('SELECT SUM(vistas) as total FROM noticias');
        const totalUsuarios = await dbQuery.get('SELECT COUNT(*) as total FROM usuarios');
        const totalComentarios = await dbQuery.get('SELECT COUNT(*) as total FROM comentarios');

        const origenes = await dbQuery.all(`
            SELECT fuente, SUM(vistas) as total 
            FROM noticias 
            GROUP BY fuente 
            ORDER BY total DESC 
            LIMIT 5
        `);

        let extracciones = [];
        try {
            extracciones = await dbQuery.all('SELECT * FROM historial_extraccion ORDER BY fecha DESC LIMIT 5');
        } catch (e) {
            // Manejo silencioso si no existe tabla de historial
        }

        const masRelevantes = await dbQuery.all(`
            SELECT n.id, n.titulo, n.fecha_publicacion, n.vistas, n.fuente, n.slug,
            (SELECT COUNT(*) FROM comentarios WHERE noticia_id = n.id) as num_comentarios
            FROM noticias n
            ORDER BY n.vistas DESC
            LIMIT 20
        `);

        res.json({
            general: {
                totalNoticias: totalNoticias ? totalNoticias.total : 0,
                totalVistas: totalVistas ? (totalVistas.total || 0) : 0,
                totalUsuarios: totalUsuarios ? totalUsuarios.total : 0,
                totalComentarios: totalComentarios ? totalComentarios.total : 0
            },
            orígenes: origenes.map(o => ({ fuente: o.fuente || 'Manual', total: o.total || 0 })),
            version_stats: {
                current: 'v6.5.0',
                last_update: 'Hoy'
            },
            extracciones: extracciones,
            masRelevantes: masRelevantes
        });
    } catch (err) {
        console.error('Error admin stats:', err);
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/v1/admin/chart-data', isAdmin, async (req, res) => {
    try {
        let newsHistory = [];
        let viewsHistory = [];

        if (dbType === 'mariadb') {
            newsHistory = await dbQuery.all(`
                SELECT DATE_FORMAT(fecha_captura, '%Y-%m-%d') as fecha, COUNT(*) as total 
                FROM noticias 
                GROUP BY fecha 
                ORDER BY fecha ASC 
                LIMIT 14
            `);
            viewsHistory = await dbQuery.all(`
                SELECT DATE_FORMAT(fecha, '%Y-%m-%d') as fecha, COUNT(*) as total 
                FROM registro_vistas 
                GROUP BY fecha 
                ORDER BY fecha ASC 
                LIMIT 14
            `);
        } else {
            newsHistory = await dbQuery.all(`
                SELECT strftime('%Y-%m-%d', fecha_captura) as fecha, COUNT(*) as total 
                FROM noticias 
                GROUP BY fecha 
                ORDER BY fecha ASC 
                LIMIT 14
            `);
            viewsHistory = await dbQuery.all(`
                SELECT strftime('%Y-%m-%d', fecha) as fecha, COUNT(*) as total 
                FROM registro_vistas 
                GROUP BY fecha 
                ORDER BY fecha ASC 
                LIMIT 14
            `);
        }

        const mediaInventory = await dbQuery.all(`
            SELECT fuente, COUNT(*) as total_noticias, SUM(vistas) as total_vistas 
            FROM noticias 
            GROUP BY fuente 
            ORDER BY total_noticias DESC
        `);

        if (newsHistory.length === 0) {
            newsHistory = [{ fecha: new Date().toISOString().split('T')[0], total: 1 }];
        }
        if (viewsHistory.length === 0) {
            viewsHistory = [{ fecha: new Date().toISOString().split('T')[0], total: 1 }];
        }

        res.json({
            newsHistory,
            viewsHistory,
            mediaInventory: mediaInventory.map(m => ({
                fuente: m.fuente || 'Manual',
                total_noticias: m.total_noticias || 0,
                total_vistas: m.total_vistas || 0
            }))
        });
    } catch (err) {
        console.error('Error admin charts:', err);
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/v1/admin/analytics', isAdmin, async (req, res) => {
    try {
        const isMaria = dbType === 'mariadb';
        const q5m = isMaria
            ? "fecha >= DATE_SUB(NOW(), INTERVAL 5 MINUTE)"
            : "fecha >= datetime('now', '-5 minutes')";
        const qToday = isMaria
            ? "DATE(fecha) = CURDATE()"
            : "date(fecha) = date('now')";
        const q7d = isMaria
            ? "fecha >= DATE_SUB(NOW(), INTERVAL 7 DAY)"
            : "fecha >= datetime('now', '-7 days')";
        const q30d = isMaria
            ? "fecha >= DATE_SUB(NOW(), INTERVAL 30 DAY)"
            : "fecha >= datetime('now', '-30 days')";

        const [activos, hoy, sem, mes] = await Promise.all([
            dbQuery.get(`SELECT COUNT(DISTINCT ip_hash) as personas FROM visitas_paginas WHERE dispositivo != 'Bot' AND ${q5m}`),
            dbQuery.get(`SELECT COUNT(DISTINCT ip_hash) as personas, COUNT(*) as visitas FROM visitas_paginas WHERE dispositivo != 'Bot' AND ${qToday}`),
            dbQuery.get(`SELECT COUNT(DISTINCT ip_hash) as personas, COUNT(*) as visitas FROM visitas_paginas WHERE dispositivo != 'Bot' AND ${q7d}`),
            dbQuery.get(`SELECT COUNT(DISTINCT ip_hash) as personas, COUNT(*) as visitas FROM visitas_paginas WHERE dispositivo != 'Bot' AND ${q30d}`)
        ]);

        const topPaginas = await dbQuery.all(`
            SELECT ruta, tipo, COUNT(*) as visitas, COUNT(DISTINCT ip_hash) as personas
            FROM visitas_paginas
            WHERE dispositivo != 'Bot' AND ${q30d}
            GROUP BY ruta, tipo
            ORDER BY visitas DESC
            LIMIT 15
        `);

        const fuentesTrafico = await dbQuery.all(`
            SELECT fuente_trafico as fuente, COUNT(*) as visitas, COUNT(DISTINCT ip_hash) as personas
            FROM visitas_paginas
            WHERE dispositivo != 'Bot' AND ${q30d}
            GROUP BY fuente_trafico
            ORDER BY visitas DESC
        `);

        const dispositivos = await dbQuery.all(`
            SELECT dispositivo, COUNT(*) as visitas, COUNT(DISTINCT ip_hash) as personas
            FROM visitas_paginas
            WHERE ${q30d}
            GROUP BY dispositivo
            ORDER BY visitas DESC
        `);

        const catNotas = await dbQuery.all(`
            SELECT COALESCE(categoria_impacto, 'GENERAL') as categoria, COUNT(*) as total_notas, COALESCE(SUM(vistas), 0) as total_vistas
            FROM noticias
            GROUP BY categoria_impacto
            ORDER BY total_vistas DESC
        `);

        const catVisitas = await dbQuery.all(`
            SELECT referencia as categoria, COUNT(*) as visitas_pagina, COUNT(DISTINCT ip_hash) as personas
            FROM visitas_paginas
            WHERE tipo = 'categoria' AND dispositivo != 'Bot' AND ${q30d}
            GROUP BY referencia
            ORDER BY visitas_pagina DESC
        `);

        const munNotas = await dbQuery.all(`
            SELECT COALESCE(municipio_tag, 'OTRO') as municipio, COUNT(*) as total_notas, COALESCE(SUM(vistas), 0) as total_vistas
            FROM noticias
            GROUP BY municipio_tag
            ORDER BY total_vistas DESC
            LIMIT 15
        `);

        const munVisitas = await dbQuery.all(`
            SELECT referencia as municipio, COUNT(*) as visitas_pagina, COUNT(DISTINCT ip_hash) as personas
            FROM visitas_paginas
            WHERE tipo = 'municipio' AND dispositivo != 'Bot' AND ${q30d}
            GROUP BY referencia
            ORDER BY visitas_pagina DESC
            LIMIT 15
        `);

        const topNotas = await dbQuery.all(`
            SELECT n.id, n.titulo, n.slug, n.fuente, n.categoria_impacto, n.municipio_tag, n.vistas, n.votos_positivos_count, n.fecha_publicacion,
            (SELECT COUNT(*) FROM comentarios WHERE noticia_id = n.id) as num_comentarios
            FROM noticias n
            ORDER BY n.vistas DESC
            LIMIT 20
        `);

        res.json({
            audiencia: {
                activosAhora: activos ? (activos.personas || 0) : 0,
                personasHoy: hoy ? (hoy.personas || 0) : 0,
                visitasHoy: hoy ? (hoy.visitas || 0) : 0,
                personas7d: sem ? (sem.personas || 0) : 0,
                visitas7d: sem ? (sem.visitas || 0) : 0,
                personas30d: mes ? (mes.personas || 0) : 0,
                visitas30d: mes ? (mes.visitas || 0) : 0
            },
            topPaginas: topPaginas || [],
            fuentesTrafico: fuentesTrafico || [],
            dispositivos: dispositivos || [],
            porCategoria: { notas: catNotas || [], paginas: catVisitas || [] },
            porMunicipio: { notas: munNotas || [], paginas: munVisitas || [] },
            topNotas: topNotas || []
        });
    } catch (err) {
        console.error('Error admin analytics:', err);
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/v1/admin/export-notas', isAdmin, async (req, res) => {
    try {
        const rows = await dbQuery.all('SELECT * FROM noticias ORDER BY fecha_captura DESC');
        res.json({
            total: (rows || []).length,
            exported_at: new Date().toISOString(),
            notas: rows || []
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/v1/admin/purge-external', isAdmin, async (req, res) => {
    try {
        await dbQuery.execute("DELETE FROM noticias WHERE LOWER(COALESCE(fuente, '')) != 'intlax'");
        const remaining = await dbQuery.get('SELECT COUNT(*) as total FROM noticias');
        res.json({ ok: true, remaining: remaining ? remaining.total : 0 });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/v1/admin/noticias', isAdmin, async (req, res) => {
    try {
        const { titulo, resumen, imageUrl, fuente, autor, categoria_impacto, municipio_tag, slug: customSlug, fecha_publicacion: customFecha, vistas: customVistas, puntuacion: customPuntos } = req.body;
        
        if (!titulo || !resumen) {
            return res.status(400).json({ error: 'Título y resumen son requeridos.' });
        }
        
        const id = Math.random().toString(36).substr(2, 9);
        const slug = (customSlug && String(customSlug).trim()) ? String(customSlug).trim() : generarSlug(titulo);
        const now = (customFecha && String(customFecha).trim()) ? String(customFecha).trim() : new Date().toISOString().slice(0, 19).replace('T', ' ');
        const vistasVal = Number.isFinite(Number(customVistas)) ? Number(customVistas) : 0;
        const puntosVal = (Number.isFinite(Number(customPuntos)) && Number(customPuntos) >= 0 && Number(customPuntos) <= 5) ? Number(customPuntos) : 0;
        const coords = MUNICIPIO_COORDS[municipio_tag] || MUNICIPIO_COORDS["OTRO"];
        
        await dbQuery.execute(`
            INSERT INTO noticias (id, titulo, resumen, imageUrl, linkOriginal, fuente, fecha_publicacion, puntuacion, vistas, municipio, lat, lng, fecha_captura, slug, etiqueta_foro, autor, categoria_impacto, municipio_tag, multiplicador_categoria)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, [
            id,
            titulo,
            resumen,
            imageUrl || '/img/placeholder-noticia.jpg',
            `https://intlax.com/noticias/${slug}`,
            fuente || 'Intlax',
            now,
            puntosVal,
            vistasVal,
            municipio_tag || 'Tlaxcala',
            coords.lat,
            coords.lng,
            now,
            slug,
            'Debate Público',
            autor || 'INTLAX',
            categoria_impacto || 'GENERAL',
            municipio_tag || 'OTRO',
            1.0
        ]);

        // Copia de respaldo separada fuera de public/ en cada publicación
        try {
            const vaultCandidates = [
                path.join(__dirname, '..', 'intlax_notas_vault.json'),
                path.join(__dirname, 'notas_vault_backup.json')
            ];
            let vaultPath = vaultCandidates[1];
            try {
                fs.accessSync(path.join(__dirname, '..'), fs.constants.W_OK);
                vaultPath = vaultCandidates[0];
            } catch {}
            let vault = [];
            if (fs.existsSync(vaultPath)) {
                vault = JSON.parse(fs.readFileSync(vaultPath, 'utf8'));
                if (!Array.isArray(vault)) vault = [];
            }
            vault.unshift({
                id,
                titulo,
                resumen,
                imageUrl: imageUrl || '/img/placeholder-noticia.jpg',
                fuente: fuente || 'Intlax',
                autor: autor || 'INTLAX',
                categoria_impacto: categoria_impacto || 'GENERAL',
                municipio_tag: municipio_tag || 'OTRO',
                slug,
                fecha_publicacion: now
            });
            fs.writeFileSync(vaultPath, JSON.stringify(vault, null, 2), 'utf8');
        } catch (vaultErr) {
            console.warn('No se pudo actualizar vault de respaldo:', vaultErr.message);
        }
        
        // Envío automático de notificación push a suscriptores (segundo plano)
        sendPushToAll({
            title: 'Intlax | Nueva noticia',
            body: String(titulo).slice(0, 140),
            url: `/noticias/${slug}`,
            tag: `noticia-${id}`
        }).catch(() => {});

        res.json({ ok: true, id, slug });
    } catch (err) {
        console.error('Error al insertar noticia manual:', err);
        res.status(500).json({ error: err.message });
    }
});

app.delete('/api/v1/admin/noticias/:id', isAdmin, async (req, res) => {
    try {
        await dbQuery.execute('DELETE FROM noticias WHERE id = ?', [req.params.id]);
        res.json({ ok: true });
    } catch (err) {
        console.error('Error al eliminar noticia manual:', err);
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/v1/user-status', (req, res) => {
    if (!req.user) return res.json({});
    const safeUser = sanitizeUserForClient(req.user);
    const adminEmail = process.env.ADMIN_EMAIL || 'brayanrodrigolabastidasilva@gmail.com';
    res.json({ ...safeUser, isAdmin: (safeUser.rol === 'admin' || safeUser.email === adminEmail) });
});

// --- BUZÓN DE DENUNCIAS CIUDADANAS (100% ANÓNIMO) ---
const DENUNCIA_CATEGORIAS = new Set([
    'Seguridad',
    'Baches / Vialidad',
    'Alumbrado',
    'Agua / Drenaje',
    'Servicios Públicos',
    'Corrupción / Abuso',
    'Otro'
]);
const DENUNCIA_ESTADOS = new Set([
    'Recibida',
    'En revisión',
    'Publicada',
    'Resuelta',
    'Descartada'
]);

function generateDenunciaFolio() {
    const year = new Date().getFullYear();
    const num = Math.floor(1000 + Math.random() * 9000);
    const tail = crypto.randomBytes(1).toString('hex').toUpperCase();
    return `DEN-${year}-${num}${tail}`;
}

app.post('/api/v1/denuncias', createRateLimiter(15 * 60 * 1000, 6), async (req, res) => {
    try {
        const body = req.body || {};
        // Honeypot silencioso contra bots
        if (body.website && String(body.website).trim() !== '') {
            return res.json({ ok: true, folio: generateDenunciaFolio(), estado: 'Recibida' });
        }

        const categoria = String(body.categoria || '').trim();
        const municipio = String(body.municipio || '').trim().slice(0, 100);
        const ubicacion = String(body.ubicacion || '').trim().slice(0, 255);
        const descripcion = String(body.descripcion || '').trim();
        const contacto_opcional = String(body.contacto_opcional || '').trim().slice(0, 180);

        if (!DENUNCIA_CATEGORIAS.has(categoria)) {
            return res.status(400).json({ error: 'Selecciona una categoría válida.' });
        }
        if (!municipio) {
            return res.status(400).json({ error: 'Selecciona el municipio.' });
        }
        if (descripcion.length < 20) {
            return res.status(400).json({ error: 'Describe la denuncia con al menos 20 caracteres.' });
        }
        if (descripcion.length > 2000) {
            return res.status(400).json({ error: 'La descripción no puede superar 2,000 caracteres.' });
        }

        const rawIp = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '';
        const ip = String(rawIp).split(',')[0].trim();
        const ip_hash = ip ? crypto.createHash('sha256').update(`${ip}|intlax-denuncias`).digest('hex').slice(0, 32) : '';
        const now = new Date().toISOString().slice(0, 19).replace('T', ' ');

        let folio = generateDenunciaFolio();
        for (let i = 0; i < 4; i++) {
            const exists = await dbQuery.get('SELECT id FROM denuncias WHERE folio = ? LIMIT 1', [folio]);
            if (!exists) break;
            folio = generateDenunciaFolio();
        }

        await dbQuery.execute(
            `INSERT INTO denuncias (folio, categoria, municipio, ubicacion, descripcion, contacto_opcional, estado, publica, nota_admin, ip_hash, fecha)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [folio, categoria, municipio, ubicacion, descripcion, contacto_opcional, 'Recibida', 0, '', ip_hash, now]
        );

        res.json({ ok: true, folio, estado: 'Recibida', fecha: now });
    } catch (err) {
        console.error('Error creando denuncia anónima:', err);
        res.status(500).json({ error: 'No se pudo registrar tu denuncia. Intenta de nuevo.' });
    }
});

app.get('/api/v1/denuncias/publicas', async (req, res) => {
    try {
        const categoria = String(req.query.categoria || '').trim();
        let rows;
        if (categoria && categoria !== 'Todas' && DENUNCIA_CATEGORIAS.has(categoria)) {
            rows = await dbQuery.all(
                `SELECT folio, categoria, municipio, ubicacion, descripcion, estado, nota_admin, COALESCE(apoyos, 0) as apoyos, fecha
                 FROM denuncias
                 WHERE publica = 1 AND categoria = ?
                 ORDER BY fecha DESC
                 LIMIT 60`,
                [categoria]
            );
        } else {
            rows = await dbQuery.all(
                `SELECT folio, categoria, municipio, ubicacion, descripcion, estado, nota_admin, COALESCE(apoyos, 0) as apoyos, fecha
                 FROM denuncias
                 WHERE publica = 1
                 ORDER BY fecha DESC
                 LIMIT 60`
            );
        }
        res.json({ denuncias: rows || [] });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/v1/denuncias/:folio/apoyar', createRateLimiter(60 * 1000, 30), async (req, res) => {
    try {
        const folio = String(req.params.folio || '').trim().toUpperCase();
        if (!/^DEN-\d{4}-[A-Z0-9]{4,8}$/.test(folio)) {
            return res.status(400).json({ error: 'Folio inválido.' });
        }
        const row = await dbQuery.get('SELECT id FROM denuncias WHERE folio = ? AND publica = 1 LIMIT 1', [folio]);
        if (!row) {
            return res.status(404).json({ error: 'Denuncia no encontrada o no publicada.' });
        }
        await dbQuery.execute('UPDATE denuncias SET apoyos = COALESCE(apoyos, 0) + 1 WHERE id = ?', [row.id]);
        const updated = await dbQuery.get('SELECT COALESCE(apoyos, 0) as apoyos FROM denuncias WHERE id = ?', [row.id]);
        res.json({ ok: true, apoyos: Number(updated?.apoyos || 0) });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/v1/denuncias/folio/:folio', createRateLimiter(60 * 1000, 20), async (req, res) => {
    try {
        const folio = String(req.params.folio || '').trim().toUpperCase();
        if (!/^DEN-\d{4}-[A-Z0-9]{4,8}$/.test(folio)) {
            return res.status(400).json({ error: 'Formato de folio inválido (ejemplo: DEN-2026-1234A).' });
        }
        const row = await dbQuery.get(
            `SELECT folio, categoria, municipio, ubicacion, descripcion, estado, publica, nota_admin, COALESCE(apoyos, 0) as apoyos, fecha
             FROM denuncias
             WHERE folio = ?
             LIMIT 1`,
            [folio]
        );
        if (!row) {
            return res.status(404).json({ error: 'No se encontró ninguna denuncia con ese folio.' });
        }
        res.json({ ok: true, denuncia: row });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/v1/admin/denuncias', isAdmin, async (req, res) => {
    try {
        const rows = await dbQuery.all(
            `SELECT id, folio, categoria, municipio, ubicacion, descripcion, contacto_opcional, estado, publica, nota_admin, COALESCE(apoyos, 0) as apoyos, fecha
             FROM denuncias
             ORDER BY fecha DESC
             LIMIT 200`
        );
        const list = rows || [];
        res.json({
            ok: true,
            denuncias: list,
            resumen: {
                total: list.length,
                pendientes: list.filter(d => d.estado === 'Recibida' || d.estado === 'En revisión').length,
                publicadas: list.filter(d => Number(d.publica) === 1).length
            }
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/v1/admin/export-denuncias', isAdmin, async (req, res) => {
    try {
        const rows = await dbQuery.all('SELECT * FROM denuncias ORDER BY fecha DESC');
        res.json({
            total: (rows || []).length,
            exported_at: new Date().toISOString(),
            denuncias: rows || []
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.patch('/api/v1/admin/denuncias/:id', isAdmin, async (req, res) => {
    try {
        const id = Number(req.params.id);
        if (!Number.isInteger(id) || id <= 0) {
            return res.status(400).json({ error: 'ID inválido.' });
        }
        const body = req.body || {};
        const estado = String(body.estado || 'Recibida').trim();
        if (!DENUNCIA_ESTADOS.has(estado)) {
            return res.status(400).json({ error: 'Estado inválido.' });
        }
        const publica = body.publica ? 1 : 0;
        const nota_admin = String(body.nota_admin || '').trim().slice(0, 1000);
        await dbQuery.execute(
            `UPDATE denuncias SET estado = ?, publica = ?, nota_admin = ? WHERE id = ?`,
            [estado, publica, nota_admin, id]
        );
        res.json({ ok: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.delete('/api/v1/admin/denuncias/:id', isAdmin, async (req, res) => {
    try {
        const id = Number(req.params.id);
        if (!Number.isInteger(id) || id <= 0) {
            return res.status(400).json({ error: 'ID inválido.' });
        }
        await dbQuery.execute('DELETE FROM denuncias WHERE id = ?', [id]);
        res.json({ ok: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Local Auth Routes (Registro / Inicio de sesión con correo o usuario y contraseña)
app.post('/api/v1/auth/register', createRateLimiter(15 * 60 * 1000, 10), async (req, res) => {
    try {
        const nombre = String(req.body?.nombre || '').trim().slice(0, 80);
        const usernameRaw = String(req.body?.username || '').trim().toLowerCase();
        const email = String(req.body?.email || '').trim().toLowerCase();
        const password = String(req.body?.password || '');
        const passwordConfirm = req.body?.passwordConfirm !== undefined ? String(req.body.passwordConfirm) : password;

        if (nombre.length < 2) {
            return res.status(400).json({ error: 'Escribe tu nombre completo (mínimo 2 caracteres).' });
        }
        if (!/^[a-z0-9._-]{3,30}$/.test(usernameRaw)) {
            return res.status(400).json({ error: 'El usuario debe tener entre 3 y 30 caracteres (solo letras, números, punto, guion o guion bajo).' });
        }
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
            return res.status(400).json({ error: 'Ingresa un correo electrónico válido.' });
        }
        if (password.length < 8) {
            return res.status(400).json({ error: 'La contraseña debe tener al menos 8 caracteres.' });
        }
        if (password !== passwordConfirm) {
            return res.status(400).json({ error: 'Las contraseñas no coinciden.' });
        }

        const existingEmail = await dbQuery.get('SELECT id FROM usuarios WHERE LOWER(email) = ? LIMIT 1', [email]);
        if (existingEmail) {
            return res.status(409).json({ error: 'Ese correo electrónico ya está registrado. Inicia sesión.' });
        }
        const existingUser = await dbQuery.get('SELECT id FROM usuarios WHERE LOWER(username) = ? LIMIT 1', [usernameRaw]);
        if (existingUser) {
            return res.status(409).json({ error: 'Ese nombre de usuario ya está en uso. Elige otro.' });
        }

        const passwordHash = hashUserPassword(password);
        const result = await dbQuery.execute(
            `INSERT INTO usuarios (nombre, username, email, password_hash, foto_perfil, rol, auth_provider, puntos_reputacion)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [nombre, usernameRaw, email, passwordHash, '/img/logo-circle.png', 'user', 'local', 0]
        );
        const newId = result?.insertId || result?.lastID;
        const created = newId
            ? await dbQuery.get('SELECT * FROM usuarios WHERE id = ? LIMIT 1', [newId])
            : await dbQuery.get('SELECT * FROM usuarios WHERE LOWER(email) = ? LIMIT 1', [email]);
        const safeUser = sanitizeUserForClient(created);

        req.login(safeUser, (err) => {
            if (err) return res.status(500).json({ error: 'Cuenta creada, pero no se pudo iniciar sesión automáticamente.' });
            res.status(201).json({ ok: true, user: safeUser });
        });
    } catch (err) {
        console.error('Error en registro local:', err);
        res.status(500).json({ error: 'No se pudo completar el registro. Intenta de nuevo.' });
    }
});

app.post('/api/v1/auth/login', createRateLimiter(15 * 60 * 1000, 15), async (req, res) => {
    try {
        const identifier = String(req.body?.identifier || req.body?.email || req.body?.username || '').trim().toLowerCase();
        const password = String(req.body?.password || '');

        if (!identifier || !password) {
            return res.status(400).json({ error: 'Ingresa tu correo/usuario y tu contraseña.' });
        }

        const user = await dbQuery.get(
            'SELECT * FROM usuarios WHERE LOWER(email) = ? OR LOWER(username) = ? LIMIT 1',
            [identifier, identifier]
        );
        if (!user || !user.password_hash || !verifyUserPassword(password, user.password_hash)) {
            return res.status(401).json({ error: 'Correo/usuario o contraseña incorrectos.' });
        }

        const safeUser = sanitizeUserForClient(user);
        req.login(safeUser, (err) => {
            if (err) return res.status(500).json({ error: 'No se pudo iniciar sesión.' });
            res.json({ ok: true, user: safeUser });
        });
    } catch (err) {
        console.error('Error en login local:', err);
        res.status(500).json({ error: 'Error al iniciar sesión. Intenta de nuevo.' });
    }
});

app.post('/api/v1/auth/logout', (req, res) => {
    req.logout(() => {
        res.json({ ok: true });
    });
});

// --- SISTEMA DE NOTIFICACIONES WEB PUSH (Funciona incluso con el navegador cerrado) ---
let webpushLib = null;
try {
    webpushLib = require('web-push');
} catch (_) {
    console.warn('⚠️ web-push no instalado; notificaciones push deshabilitadas.');
}

let cachedVapidKeys = null;
async function getOrCreateVapidKeys() {
    if (!webpushLib) return null;
    if (cachedVapidKeys) return cachedVapidKeys;

    const envPub = process.env.VAPID_PUBLIC_KEY;
    const envPriv = process.env.VAPID_PRIVATE_KEY;
    if (envPub && envPriv) {
        cachedVapidKeys = { publicKey: envPub, privateKey: envPriv };
    } else {
        try {
            const row = await dbQuery.get('SELECT public_key, private_key FROM push_config WHERE id = 1 LIMIT 1');
            if (row && row.public_key && row.private_key) {
                cachedVapidKeys = { publicKey: row.public_key, privateKey: row.private_key };
            } else {
                const generated = webpushLib.generateVAPIDKeys();
                await dbQuery.execute(
                    'INSERT INTO push_config (id, public_key, private_key) VALUES (1, ?, ?)',
                    [generated.publicKey, generated.privateKey]
                );
                cachedVapidKeys = generated;
            }
        } catch (err) {
            console.warn('⚠️ Error inicializando claves VAPID:', err.message);
            return null;
        }
    }

    const contact = process.env.VAPID_CONTACT || 'mailto:contacto@intlax.com';
    webpushLib.setVapidDetails(contact, cachedVapidKeys.publicKey, cachedVapidKeys.privateKey);
    return cachedVapidKeys;
}

async function sendPushToAll(payload) {
    try {
        const keys = await getOrCreateVapidKeys();
        if (!keys || !webpushLib) return { sent: 0, failed: 0, removed: 0 };
        const subs = await dbQuery.all('SELECT id, endpoint, p256dh, auth FROM push_subscriptions');
        if (!subs || !subs.length) return { sent: 0, failed: 0, removed: 0 };

        const message = JSON.stringify({
            title: payload.title || 'Intlax | Noticias de Tlaxcala',
            body: payload.body || 'Hay una nueva publicación en Intlax.',
            url: payload.url || '/',
            icon: '/favicon.png',
            badge: '/favicon-48x48.png',
            tag: payload.tag || 'intlax-news'
        });

        let sent = 0, failed = 0, removed = 0;
        await Promise.all(subs.map(async (sub) => {
            try {
                await webpushLib.sendNotification({
                    endpoint: sub.endpoint,
                    keys: { p256dh: sub.p256dh, auth: sub.auth }
                }, message);
                sent++;
            } catch (err) {
                failed++;
                if (err && (err.statusCode === 404 || err.statusCode === 410)) {
                    removed++;
                    await dbQuery.execute('DELETE FROM push_subscriptions WHERE id = ?', [sub.id]).catch(() => {});
                }
            }
        }));
        return { sent, failed, removed };
    } catch (err) {
        console.warn('Error enviando notificaciones push:', err.message);
        return { sent: 0, failed: 0, removed: 0 };
    }
}

app.get('/api/v1/push/public-key', async (req, res) => {
    const keys = await getOrCreateVapidKeys();
    if (!keys) return res.json({ enabled: false, publicKey: null });
    res.json({ enabled: true, publicKey: keys.publicKey });
});

app.post('/api/v1/push/subscribe', createRateLimiter(60 * 1000, 20), async (req, res) => {
    try {
        const sub = req.body?.subscription || req.body;
        const endpoint = String(sub?.endpoint || '').trim();
        const p256dh = String(sub?.keys?.p256dh || '').trim();
        const auth = String(sub?.keys?.auth || '').trim();
        if (!endpoint || !endpoint.startsWith('https://') || !p256dh || !auth) {
            return res.status(400).json({ error: 'Suscripción de notificaciones inválida.' });
        }
        const ua = String(req.headers['user-agent'] || '').slice(0, 250);
        const existing = await dbQuery.get('SELECT id FROM push_subscriptions WHERE endpoint = ? LIMIT 1', [endpoint]);
        if (existing) {
            await dbQuery.execute('UPDATE push_subscriptions SET p256dh = ?, auth = ?, user_agent = ? WHERE id = ?', [p256dh, auth, ua, existing.id]);
        } else {
            await dbQuery.execute('INSERT INTO push_subscriptions (endpoint, p256dh, auth, user_agent) VALUES (?, ?, ?, ?)', [endpoint, p256dh, auth, ua]);
        }
        res.json({ ok: true });
    } catch (err) {
        res.status(500).json({ error: 'No se pudo guardar la suscripción.' });
    }
});

app.post('/api/v1/push/unsubscribe', createRateLimiter(60 * 1000, 20), async (req, res) => {
    try {
        const endpoint = String(req.body?.endpoint || '').trim();
        if (endpoint) {
            await dbQuery.execute('DELETE FROM push_subscriptions WHERE endpoint = ?', [endpoint]);
        }
        res.json({ ok: true });
    } catch (err) {
        res.status(500).json({ error: 'No se pudo cancelar la suscripción.' });
    }
});

app.get('/api/v1/notificaciones/recientes', async (req, res) => {
    try {
        const rows = await dbQuery.all(
            `SELECT id, slug, titulo, categoria_impacto, municipio_tag, imageUrl, COALESCE(fecha_publicacion, fecha_captura) as fecha
             FROM noticias
             WHERE slug IS NOT NULL AND slug != ''
             ORDER BY COALESCE(fecha_publicacion, fecha_captura) DESC
             LIMIT 8`
        );
        res.json({ notificaciones: rows || [] });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/v1/admin/push/send', isAdmin, async (req, res) => {
    const title = String(req.body?.title || 'Intlax | Aviso importante').trim().slice(0, 80);
    const body = String(req.body?.body || '').trim().slice(0, 200);
    const url = String(req.body?.url || '/').trim();
    if (!body) return res.status(400).json({ error: 'Escribe el mensaje de la notificación.' });
    const result = await sendPushToAll({ title, body, url, tag: `admin-${Date.now()}` });
    res.json({ ok: true, ...result });
});

// Auth Routes
app.get('/auth/google', authConfigured, passport.authenticate('google', { scope: ['profile', 'email'] }));
app.get('/auth/google/callback', authConfigured, passport.authenticate('google', { failureRedirect: '/' }), (req, res) => {
    res.redirect('/');
});
app.get('/auth/logout', (req, res) => {
    req.logout((err) => {
        res.redirect('/');
    });
});

app.get('/api/v1/municipalities', (req, res) => {
    res.json(municipalities);
});

app.get('/api/v1/municipio/:nombre', async (req, res) => {
    try {
        const nombre = req.params.nombre;
        // Buscamos noticias que tengan el tag del municipio o que lo mencionen en el título/resumen
        const query = `
            SELECT * FROM noticias 
            WHERE municipio_tag = ? OR titulo LIKE ? OR resumen LIKE ?
            ORDER BY fecha_captura DESC LIMIT 50
        `;
        const searchTerm = `%${nombre}%`;
        const rows = await dbQuery.all(query, [nombre, searchTerm, searchTerm]);
        res.json(rows.map(formatearFront));
    } catch (err) { res.status(500).json({ error: err.message }); }
});

const SITE_URL = (process.env.SITE_URL || 'https://intlax.com').replace(/\/$/, '');

function escapeHtmlAttr(str = '') {
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/"/g, '&quot;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

function slugifyMunicipio(name = '') {
    return String(name)
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .trim()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');
}

function renderSeoHtml(baseHtml, opts = {}) {
    const title = opts.title || 'Noticias de Tlaxcala | Intlax';
    const description = opts.description || 'Mantente informado con las últimas noticias de Tlaxcala, México. Accidentes, política, clima y eventos en tiempo real con la plataforma Intlax.';
    const keywords = opts.keywords || 'Noticias Tlaxcala, Tlaxcala hoy, periodismo Tlaxcala, accidentes Tlaxcala, Intlax';
    const canonicalUrl = opts.canonicalUrl || `${SITE_URL}/`;
    const ogType = opts.ogType || 'website';
    const ogImage = opts.ogImage || `${SITE_URL}/img/og-image.png`;
    const robots = opts.robots || 'index, follow, max-image-preview:large';

    let html = baseHtml
        .replace(/<title>[\s\S]*?<\/title>/, `<title>${escapeHtmlAttr(title)}</title>`)
        .replace(/<meta name="robots" content="[^"]*">/, `<meta name="robots" content="${escapeHtmlAttr(robots)}">`)
        .replace(/<meta name="description" content="[^"]*">/, `<meta name="description" content="${escapeHtmlAttr(description)}">`)
        .replace(/<meta name="keywords" content="[^"]*">/, `<meta name="keywords" content="${escapeHtmlAttr(keywords)}">`)
        .replace(/<link rel="canonical" href="[^"]*">/, `<link rel="canonical" href="${escapeHtmlAttr(canonicalUrl)}">`)
        .replace(/<meta property="og:type" content="[^"]*">/, `<meta property="og:type" content="${escapeHtmlAttr(ogType)}">`)
        .replace(/<meta property="og:url" content="[^"]*">/, `<meta property="og:url" content="${escapeHtmlAttr(canonicalUrl)}">`)
        .replace(/<meta property="og:title" content="[^"]*">/, `<meta property="og:title" content="${escapeHtmlAttr(title)}">`)
        .replace(/<meta property="og:description" content="[^"]*">/, `<meta property="og:description" content="${escapeHtmlAttr(description)}">`)
        .replace(/<meta property="og:image" content="[^"]*">/, `<meta property="og:image" content="${escapeHtmlAttr(ogImage)}">`)
        .replace(/<meta name="twitter:url" content="[^"]*">/, `<meta name="twitter:url" content="${escapeHtmlAttr(canonicalUrl)}">`)
        .replace(/<meta name="twitter:title" content="[^"]*">/, `<meta name="twitter:title" content="${escapeHtmlAttr(title)}">`)
        .replace(/<meta name="twitter:description" content="[^"]*">/, `<meta name="twitter:description" content="${escapeHtmlAttr(description)}">`)
        .replace(/<meta name="twitter:image" content="[^"]*">/, `<meta name="twitter:image" content="${escapeHtmlAttr(ogImage)}">`);

    if (opts.jsonLd) {
        const safeJsonLd = JSON.stringify(opts.jsonLd).replace(/</g, '\\u003c');
        html = html.replace(
            /<script id="seo-jsonld" type="application\/ld\+json">[\s\S]*?<\/script>/,
            `<script id="seo-jsonld" type="application/ld+json">${safeJsonLd}</script>`
        );
    }

    if (opts.h1Text) {
        html = html.replace(
            /(<h1 id="page-main-heading"[^>]*>)[\s\S]*?(<\/h1>)/,
            `$1${escapeHtmlAttr(opts.h1Text)}$2`
        );
    }

    return html;
}

app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(self)');
    if (process.env.NODE_ENV === 'production') {
        res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
});

function buildSsrMunicipalitiesHtml() {
    return municipalities.map(m => {
        const mSlug = slugifyMunicipio(m.name);
        const safeName = escapeHtmlAttr(m.name);
        return `<a href="/municipio/${mSlug}" class="municipio-card" onclick="event.preventDefault(); navigateToMunicipio('${m.name.replace(/'/g, "\\'")}')"><span class="municipio-name">${safeName}</span><span class="municipio-pop">${m.pop.toLocaleString()} Hab.</span></a>`;
    }).join('');
}

function buildSsrArticlesHtml(articles = []) {
    return articles
        .filter(a => a && a.slug && a.titulo)
        .map(a => `<article class="news-card"><a href="/noticias/${encodeURIComponent(a.slug)}" class="news-card-link" style="text-decoration:none; color:inherit;"><div class="news-info"><h2 class="news-title">${escapeHtmlAttr(a.titulo)}</h2></div></a></article>`)
        .join('');
}

const CATEGORIES_MAP = {
    seguridad: {
        name: 'Seguridad',
        keywords: ['seguridad', 'accidente', 'policia', 'policía', 'robo', 'detenido', 'emergencia', 'fiscalia', 'fiscalía', 'incidente'],
        desc: 'Noticias de seguridad, operativos, accidentes y reportes policiales en Tlaxcala.'
    },
    politica: {
        name: 'Política',
        keywords: ['politica', 'política', 'gobierno', 'congreso', 'ayuntamiento', 'alcalde', 'gobernadora', 'eleccion', 'elección', 'diputado'],
        desc: 'Actualidad política, gobierno estatal y ayuntamientos de Tlaxcala.'
    },
    movilidad: {
        name: 'Movilidad',
        keywords: ['movilidad', 'trafico', 'tráfico', 'carretera', 'autopista', 'transporte', 'bloqueo', 'vialidad', 'choque'],
        desc: 'Estado vial, carreteras, transporte público y reportes de tráfico en Tlaxcala.'
    },
    clima: {
        name: 'Clima',
        keywords: ['clima', 'lluvia', 'granizo', 'frio', 'frío', 'calor', 'tormenta', 'pronostico', 'pronóstico', 'proteccion civil'],
        desc: 'Pronóstico del tiempo, lluvias, temperaturas y alertas climáticas en Tlaxcala.'
    },
    comunidad: {
        name: 'Comunidad',
        keywords: ['comunidad', 'cultura', 'educacion', 'educación', 'salud', 'feria', 'evento', 'deporte', 'apoyo', 'ciudadano'],
        desc: 'Eventos, cultura, salud, educación y vida comunitaria en Tlaxcala.'
    }
};

async function getArticlesByCategory(catKey) {
    const cat = CATEGORIES_MAP[catKey];
    if (!cat) return [];
    const likeClauses = cat.keywords.map(() => '(LOWER(titulo) LIKE ? OR LOWER(resumen) LIKE ? OR LOWER(categoria_impacto) LIKE ?)').join(' OR ');
    const params = [];
    cat.keywords.forEach(k => {
        const term = `%${k.toLowerCase()}%`;
        params.push(term, term, term);
    });
    const rows = await dbQuery.all(
        `SELECT * FROM noticias WHERE ${likeClauses} ORDER BY COALESCE(fecha_publicacion, fecha_captura) DESC LIMIT 50`,
        params
    );
    return rows || [];
}

function injectSsrLists(html, articles = []) {
    const mHtml = buildSsrMunicipalitiesHtml();
    let out = html.replace(
        /(<div id="lista-municipios"[^>]*>)[\s\S]*?(<\/div>\s*<\/div>\s*<div id="contenedor-resultados-busqueda")/,
        `$1${mHtml}$2`
    );
    if (articles && articles.length > 0) {
        const aHtml = buildSsrArticlesHtml(articles);
        out = out.replace(
            /(<div id="feed-container" class="feed-list">)[\s\S]*?(<\/div>\s*<footer)/,
            `$1${aHtml}$2`
        );
    }
    return out;
}

app.get('/robots.txt', (req, res) => {
    res.type('text/plain');
    res.send(
        `User-agent: *\n` +
        `Allow: /\n` +
        `Disallow: /admin.html\n` +
        `Disallow: /admin\n` +
        `Disallow: /api/\n` +
        `Disallow: /auth/\n\n` +
        `Sitemap: ${SITE_URL}/sitemap.xml\n` +
        `Sitemap: ${SITE_URL}/news-sitemap.xml\n`
    );
});

// --- Perfiles de Autor y Fechas en America/Mexico_City (Google News E-E-A-T) ---
const AUTHORS_DIRECTORY = {
    'rodrigo-labastida': {
        slug: 'rodrigo-labastida',
        name: 'Ing. Rodrigo Labastida',
        role: 'Director de Intlax',
        type: 'Person',
        photo: null,
        bio: 'Director de Intlax, medio digital de comunicación enfocado en la cobertura informativa de Tlaxcala. [COMPLETAR: semblanza breve]',
        matchNames: ['rodrigo labastida', 'ing. rodrigo labastida', 'ing rodrigo labastida']
    },
    'alexis-p-gonzalez': {
        slug: 'alexis-p-gonzalez',
        name: 'Alexis P. González',
        role: 'Reportero / Colaborador',
        type: 'Person',
        photo: null,
        bio: 'Reportero y colaborador de Intlax en cobertura de seguridad, sucesos y acontecimientos en Tlaxcala. [COMPLETAR: semblanza breve]',
        matchNames: ['alexis p. gonzález', 'alexis p. gonzalez', 'alexis gonzalez', 'alexis p gonzález']
    },
    'redaccion-intlax': {
        slug: 'redaccion-intlax',
        name: 'Redacción Intlax',
        role: 'Mesa Editorial de Intlax',
        type: 'NewsMediaOrganization',
        photo: '/favicon.png',
        bio: 'Equipo editorial de Intlax encargado de la verificación, edición y publicación de noticias de Tlaxcala y de interés nacional.',
        matchNames: ['redacción intlax', 'redaccion intlax', 'intlax', '']
    }
};

function resolveAuthorProfile(rawAuthor) {
    const clean = String(rawAuthor || '').trim();
    const lower = clean.toLowerCase();
    for (const key of Object.keys(AUTHORS_DIRECTORY)) {
        const a = AUTHORS_DIRECTORY[key];
        if (a.matchNames.includes(lower)) return a;
    }
    if (!clean) return AUTHORS_DIRECTORY['redaccion-intlax'];
    const dynamicSlug = generarSlug(clean);
    return {
        slug: dynamicSlug || 'redaccion-intlax',
        name: clean,
        role: 'Colaborador de Intlax',
        type: 'Person',
        photo: null,
        bio: `${clean}, colaborador en Intlax. [COMPLETAR: semblanza breve]`,
        matchNames: [lower]
    };
}

function parseDateSafe(raw) {
    if (!raw) return null;
    if (raw instanceof Date) return isNaN(raw.getTime()) ? null : raw;
    const s = String(raw).trim();
    // Si viene como 'YYYY-MM-DD HH:mm:ss' sin zona, lo interpretamos en UTC (como se guarda en SQLite/MariaDB)
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s)) {
        const d = new Date(s.replace(' ', 'T') + 'Z');
        return isNaN(d.getTime()) ? null : d;
    }
    const d = new Date(s);
    return isNaN(d.getTime()) ? null : d;
}

function toMexicoCityIso(raw) {
    const d = parseDateSafe(raw);
    if (!d) return undefined;
    // America/Mexico_City no aplica horario de verano desde 2022 (UTC-06:00 fijo)
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Mexico_City',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false
    }).formatToParts(d);
    const get = (t) => (parts.find(p => p.type === t) || {}).value || '00';
    const hh = get('hour') === '24' ? '00' : get('hour');
    return `${get('year')}-${get('month')}-${get('day')}T${hh}:${get('minute')}:${get('second')}-06:00`;
}

function formatMexicoCityDateTime(raw) {
    const d = parseDateSafe(raw);
    if (!d) return '';
    return d.toLocaleString('es-MX', {
        timeZone: 'America/Mexico_City',
        year: 'numeric',
        month: 'long',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false
    }) + ' h (CDMX)';
}

const SPAM_GONE_REGEX = /(\/(wp-admin|wp-login\.php|wp-content|wp-includes|xmlrpc\.php)(\/|$))|(\.php(\/|$))|(casino|kasino|kasyno|gambling|pokie|ballonix|vera-john|litecoin|krypto-wetten|automaty|mobile-casino|online-slot|online-casino|-rtp-)/i;

app.get('/news-sitemap.xml', async (req, res) => {
    try {
        const rows = await dbQuery.all(
            "SELECT titulo, slug, fecha_publicacion, fecha_captura FROM noticias WHERE slug IS NOT NULL AND slug != '' ORDER BY fecha_publicacion DESC, fecha_captura DESC LIMIT 1000"
        );
        const cutoff = Date.now() - (48 * 60 * 60 * 1000);
        const seen = new Set();
        const recent = (rows || []).filter(r => {
            if (!r.slug || seen.has(r.slug) || SPAM_GONE_REGEX.test(`/noticias/${r.slug}`)) return false;
            const d = parseDateSafe(r.fecha_publicacion || r.fecha_captura);
            if (!d || d.getTime() < cutoff) return false;
            seen.add(r.slug);
            return true;
        }).slice(0, 1000);

        const xmlItems = recent.map(r => {
            const pubDate = toMexicoCityIso(r.fecha_publicacion || r.fecha_captura);
            return `  <url>\n` +
                `    <loc>${escapeHtmlAttr(`${SITE_URL}/noticias/${encodeURIComponent(r.slug)}`)}</loc>\n` +
                `    <news:news>\n` +
                `      <news:publication>\n` +
                `        <news:name>Intlax</news:name>\n` +
                `        <news:language>es</news:language>\n` +
                `      </news:publication>\n` +
                `      <news:publication_date>${pubDate}</news:publication_date>\n` +
                `      <news:title>${escapeHtmlAttr(r.titulo || '')}</news:title>\n` +
                `    </news:news>\n` +
                `  </url>`;
        }).join('\n');

        res.type('application/xml');
        res.send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:news="http://www.google.com/schemas/sitemap-news/0.9">\n${xmlItems}\n</urlset>`);
    } catch (err) {
        res.status(500).type('text/plain').send('Error generando news sitemap');
    }
});

app.get('/rss.xml', async (req, res) => {
    try {
        const rows = await dbQuery.all(
            "SELECT titulo, resumen, slug, fuente, fecha_publicacion, fecha_captura FROM noticias WHERE slug IS NOT NULL AND slug != '' ORDER BY fecha_captura DESC LIMIT 30"
        );
        const itemsXml = (rows || []).map(r => {
            const link = `${SITE_URL}/noticias/${encodeURIComponent(r.slug)}`;
            const pubDate = new Date(r.fecha_publicacion || r.fecha_captura || Date.now()).toUTCString();
            const cleanDesc = String(r.resumen || r.titulo || '')
                .replace(/\[\[FOTO:[^\]]+\]\]/g, ' ')
                .replace(/(^|\n)\s*(##|>)\s+/g, '$1')
                .replace(/\*\*([^*]+)\*\*/g, '$1')
                .replace(/\s+/g, ' ')
                .trim()
                .slice(0, 300);
            return `  <item>\n` +
                `    <title>${escapeHtmlAttr(r.titulo || '')}</title>\n` +
                `    <link>${escapeHtmlAttr(link)}</link>\n` +
                `    <guid isPermaLink="true">${escapeHtmlAttr(link)}</guid>\n` +
                `    <description>${escapeHtmlAttr(cleanDesc)}</description>\n` +
                `    <pubDate>${pubDate}</pubDate>\n` +
                `  </item>`;
        }).join('\n');

        res.type('application/rss+xml; charset=utf-8');
        res.send(
            `<?xml version="1.0" encoding="UTF-8"?>\n` +
            `<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">\n` +
            `<channel>\n` +
            `  <title>Intlax | Noticias de Tlaxcala</title>\n` +
            `  <link>${SITE_URL}/</link>\n` +
            `  <description>Últimas noticias de Tlaxcala, México en tiempo real.</description>\n` +
            `  <language>es-MX</language>\n` +
            `  <atom:link href="${SITE_URL}/rss.xml" rel="self" type="application/rss+xml" />\n` +
            `${itemsXml}\n` +
            `</channel>\n` +
            `</rss>`
        );
    } catch (err) {
        res.status(500).type('text/plain').send('Error generando RSS');
    }
});

function classifyTrafficSource(referer = '') {
    const r = String(referer || '').toLowerCase();
    if (!r || r.includes('intlax.com')) return 'Directo';
    if (r.includes('google.')) return 'Google';
    if (r.includes('facebook.') || r.includes('fb.com') || r.includes('l.instagram.com') || r.includes('instagram.')) return 'Facebook / Meta';
    if (r.includes('whatsapp') || r.includes('wa.me')) return 'WhatsApp';
    if (r.includes('t.co') || r.includes('twitter.') || r.includes('x.com')) return 'X / Twitter';
    return 'Otro';
}

function classifyDevice(ua = '') {
    const s = String(ua || '').toLowerCase();
    if (!s || /bot|crawler|spider|slurp|facebookexternalhit|whatsapp|bingpreview|googlebot|lighthouse/.test(s)) return 'Bot';
    if (/mobile|android|iphone|ipad|ipod|blackberry|iemobile|opera mini/.test(s)) return 'Móvil';
    return 'Desktop';
}

function trackPageVisit(req, { ruta, tipo = 'pagina', referencia = '' }) {
    try {
        const ip = req.headers['x-forwarded-for'] || req.ip || req.socket.remoteAddress || '';
        const ua = req.headers['user-agent'] || '';
        const referer = req.headers.referer || '';
        const ipHash = crypto.createHash('sha256').update(`${ip}|${ua}`).digest('hex').slice(0, 24);
        const fuente = classifyTrafficSource(referer);
        const dispositivo = classifyDevice(ua);

        dbQuery.execute(
            'INSERT INTO visitas_paginas (ruta, tipo, referencia, ip_hash, referer, fuente_trafico, dispositivo) VALUES (?, ?, ?, ?, ?, ?, ?)',
            [String(ruta || '/').slice(0, 250), tipo, String(referencia || '').slice(0, 140), ipHash, String(referer).slice(0, 500), fuente, dispositivo]
        ).catch(() => {});
    } catch {}
}

app.post('/api/v1/track', createRateLimiter(60 * 1000, 60), (req, res) => {
    const { ruta, tipo, referencia } = req.body || {};
    if (!ruta || typeof ruta !== 'string') return res.status(400).json({ ok: false });
    trackPageVisit(req, { ruta, tipo: tipo || 'spa', referencia: referencia || '' });
    res.json({ ok: true });
});

app.get('/', async (req, res) => {
    trackPageVisit(req, { ruta: '/', tipo: 'home', referencia: 'portada' });
    try {
        const htmlPath = path.join(__dirname, 'public/home.html');
        const baseHtml = fs.readFileSync(htmlPath, 'utf8');
        const rows = await dbQuery.all(
            "SELECT titulo, slug FROM noticias WHERE slug IS NOT NULL AND slug != '' ORDER BY fecha_captura DESC LIMIT 15"
        );
        res.send(injectSsrLists(baseHtml, rows || []));
    } catch (err) {
        res.sendFile(path.join(__dirname, 'public/home.html'));
    }
});

app.get('/sitemap.xml', async (req, res) => {
    try {
        const rows = await dbQuery.all(
            "SELECT slug, fecha_publicacion, fecha_captura FROM noticias WHERE slug IS NOT NULL AND slug != '' ORDER BY fecha_publicacion DESC, fecha_captura DESC LIMIT 1000"
        );
        const nowIso = toMexicoCityIso(new Date());
        const seenLoc = new Set();
        const pushUrl = (u) => {
            if (!u || !u.loc || seenLoc.has(u.loc) || SPAM_GONE_REGEX.test(u.loc)) return;
            seenLoc.add(u.loc);
            urls.push(u);
        };
        const urls = [];
        pushUrl({ loc: `${SITE_URL}/`, lastmod: nowIso, changefreq: 'hourly', priority: '1.0' });
        pushUrl({ loc: `${SITE_URL}/noticias/`, lastmod: nowIso, changefreq: 'hourly', priority: '0.95' });
        pushUrl({ loc: `${SITE_URL}/nosotros`, changefreq: 'monthly', priority: '0.5' });
        pushUrl({ loc: `${SITE_URL}/contacto`, changefreq: 'monthly', priority: '0.5' });
        pushUrl({ loc: `${SITE_URL}/politica-editorial`, changefreq: 'monthly', priority: '0.5' });
        pushUrl({ loc: `${SITE_URL}/privacidad`, changefreq: 'monthly', priority: '0.3' });
        pushUrl({ loc: `${SITE_URL}/terminos`, changefreq: 'monthly', priority: '0.3' });

        Object.keys(AUTHORS_DIRECTORY).forEach(authorSlug => {
            pushUrl({
                loc: `${SITE_URL}/autor/${authorSlug}`,
                changefreq: 'weekly',
                priority: '0.6'
            });
        });

        Object.keys(CATEGORIES_MAP).forEach(catKey => {
            pushUrl({
                loc: `${SITE_URL}/categoria/${catKey}`,
                changefreq: 'daily',
                priority: '0.85'
            });
        });

        municipalities.forEach(m => {
            pushUrl({
                loc: `${SITE_URL}/municipio/${slugifyMunicipio(m.name)}`,
                changefreq: 'daily',
                priority: '0.8'
            });
        });

        (rows || []).forEach(r => {
            const rawDate = r.fecha_publicacion || r.fecha_captura;
            const lastmod = toMexicoCityIso(rawDate) || null;
            pushUrl({
                loc: `${SITE_URL}/noticias/${encodeURIComponent(r.slug)}`,
                lastmod,
                changefreq: 'weekly',
                priority: '0.9'
            });
        });

        const xmlItems = urls.map(u => {
            let item = `  <url>\n    <loc>${escapeHtmlAttr(u.loc)}</loc>\n`;
            if (u.lastmod) item += `    <lastmod>${u.lastmod}</lastmod>\n`;
            if (u.changefreq) item += `    <changefreq>${u.changefreq}</changefreq>\n`;
            if (u.priority) item += `    <priority>${u.priority}</priority>\n`;
            item += `  </url>`;
            return item;
        }).join('\n');

        res.type('application/xml');
        res.send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${xmlItems}\n</urlset>`);
    } catch (err) {
        res.status(500).type('text/plain').send('Error generando sitemap');
    }
});

app.get(['/noticias', '/noticias/'], async (req, res) => {
    try {
        trackPageVisit(req, { ruta: '/noticias/', tipo: 'archivo', referencia: 'ultimas-noticias' });
        const rows = await dbQuery.all(
            `SELECT id, slug, titulo, resumen, imageUrl, autor, fuente, categoria_impacto, municipio_tag, vistas, fecha_publicacion, fecha_captura
             FROM noticias
             WHERE slug IS NOT NULL AND slug != ''
             ORDER BY COALESCE(fecha_publicacion, fecha_captura) DESC
             LIMIT 60`
        );
        const items = rows || [];
        const cardsHtml = items.length ? items.map(n => {
            const img = escapeHtmlAttr(n.imageUrl || '/img/placeholder-noticia.jpg');
            const title = escapeHtmlAttr(n.titulo || 'Sin título');
            const slug = escapeHtmlAttr(n.slug || '');
            const cat = escapeHtmlAttr(n.categoria_impacto || 'GENERAL');
            const muni = escapeHtmlAttr(n.municipio_tag || 'Tlaxcala');
            const views = Number(n.vistas || 0).toLocaleString('es-MX');
            const rawDate = n.fecha_publicacion || n.fecha_captura;
            const dateTxt = rawDate ? new Date(rawDate).toLocaleDateString('es-MX', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
            const plainDesc = String(n.resumen || '').replace(/\[\[FOTO:[^\]]+\]\]/g, '').replace(/[#*>`]/g, '').replace(/\s+/g, ' ').trim().slice(0, 150);
            return `
            <a href="/noticias/${slug}" style="display:flex; gap:14px; background:#141416; border:1px solid #262629; border-radius:14px; padding:12px; text-decoration:none; color:#fff; align-items:flex-start;">
                <img src="${img}" alt="${title}" loading="lazy" style="width:112px; max-height:92px; object-fit:contain; background:#0b0b0c; border-radius:10px; flex-shrink:0;" onerror="this.onerror=null;this.src='/img/placeholder-noticia.jpg';">
                <div style="min-width:0; flex:1;">
                    <div style="font-size:11px; font-weight:800; color:#FFC107; text-transform:uppercase; margin-bottom:4px;">${cat} · ${muni}</div>
                    <h2 style="margin:0 0 6px 0; font-size:16px; line-height:1.3; font-weight:800; color:#fff;">${title}</h2>
                    ${plainDesc ? `<p style="margin:0 0 6px 0; font-size:13px; line-height:1.4; color:#A1A1AA;">${escapeHtmlAttr(plainDesc)}…</p>` : ''}
                    <div style="font-size:11px; color:#71717A;">${escapeHtmlAttr(dateTxt)} · ${views} vistas</div>
                </div>
            </a>`;
        }).join('\n') : '<p style="color:#8E8E93; text-align:center; padding:32px;">Aún no hay noticias publicadas.</p>';

        const jsonLd = {
            '@context': 'https://schema.org',
            '@type': 'CollectionPage',
            name: 'Últimas Noticias de Tlaxcala | Intlax',
            description: 'Archivo cronológico de las noticias más recientes de Tlaxcala publicadas por Intlax.',
            url: `${SITE_URL}/noticias/`,
            isPartOf: { '@type': 'WebSite', name: 'Intlax', url: `${SITE_URL}/` }
        };

        res.send(`<!DOCTYPE html>
<html lang="es-MX">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
    <meta name="robots" content="index, follow, max-image-preview:large">
    <!-- Google tag (gtag.js) -->
    <script async src="https://www.googletagmanager.com/gtag/js?id=G-5RX035FHVC"></script>
    <script>
      window.dataLayer = window.dataLayer || [];
      function gtag(){dataLayer.push(arguments);}
      gtag('js', new Date());
      gtag('config', 'G-5RX035FHVC');
    </script>
    <title>Últimas Noticias de Tlaxcala | Intlax</title>
    <meta name="description" content="Consulta en orden cronológico todas las noticias más recientes de Tlaxcala, seguridad, accidentes y comunidad en Intlax.">
    <link rel="canonical" href="${SITE_URL}/noticias/">
    <link rel="icon" href="/favicon.ico" sizes="any">
    <link rel="icon" type="image/png" sizes="48x48" href="/favicon-48x48.png">
    <link rel="icon" type="image/png" sizes="192x192" href="/favicon.png">
    <link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png">
    <script type="application/ld+json">${JSON.stringify(jsonLd)}</script>
    <style>
        body { margin:0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background:#0A0A0B; color:#fff; }
        .wrap { max-width:860px; margin:0 auto; padding:20px 16px 60px; }
        header { display:flex; align-items:center; justify-content:space-between; gap:12px; padding-bottom:16px; border-bottom:1px solid #222; margin-bottom:20px; flex-wrap:wrap; }
        .brand { color:#FFC107; font-size:24px; font-weight:900; text-decoration:none; letter-spacing:-0.5px; }
        nav { display:flex; gap:8px; flex-wrap:wrap; }
        nav a { color:#D1D1D6; text-decoration:none; font-size:12px; font-weight:700; padding:6px 12px; border-radius:999px; background:#18181B; border:1px solid #2A2A2E; }
        nav a:hover { border-color:#FFC107; color:#FFC107; }
        h1 { font-size:26px; font-weight:900; margin:0 0 6px; }
        .sub { color:#8E8E93; font-size:14px; margin:0 0 18px; }
        .list { display:flex; flex-direction:column; gap:12px; }
        @media (max-width:520px) { .list a { flex-direction:column; } .list img { width:100% !important; max-height:220px !important; } }
    </style>
</head>
<body>
    <div class="wrap">
        <header>
            <a href="/" class="brand">Intlax</a>
            <nav>
                <a href="/">Portada</a>
                <a href="/categoria/seguridad">Seguridad</a>
                <a href="/categoria/politica">Política</a>
                <a href="/categoria/movilidad">Movilidad</a>
                <a href="/categoria/comunidad">Comunidad</a>
            </nav>
        </header>
        <h1>Últimas noticias de Tlaxcala</h1>
        <p class="sub">${items.length} publicaciones ordenadas de la más reciente a la más antigua.</p>
        <div class="list">${cardsHtml}</div>
    </div>
</body>
</html>`);
    } catch (err) {
        res.status(500).type('text/plain').send('Error cargando noticias recientes.');
    }
});

app.get('/noticias/:slug', async (req, res) => {
    try {
        const htmlPath = path.join(__dirname, 'public/home.html');
        const baseHtml = fs.readFileSync(htmlPath, 'utf8');
        const noticia = await dbQuery.get('SELECT * FROM noticias WHERE slug = ?', [req.params.slug]);

        if (!noticia) {
            return res.status(404).send(renderSeoHtml(baseHtml, {
                title: 'Noticia no encontrada | Intlax',
                description: 'La noticia que buscas no se encuentra disponible en Intlax.',
                canonicalUrl: `${SITE_URL}/`,
                robots: 'noindex, nofollow'
            }));
        }

        trackPageVisit(req, { ruta: `/noticias/${noticia.slug}`, tipo: 'noticia', referencia: noticia.slug });

        const canonicalUrl = `${SITE_URL}/noticias/${encodeURIComponent(noticia.slug)}`;
        const rawSummary = (noticia.resumen || noticia.titulo || '')
            .replace(/\[\[FOTO:[^\]]+\]\]/g, ' ')
            .replace(/(^|\n)\s*(##|>)\s+/g, '$1')
            .replace(/\*\*([^*]+)\*\*/g, '$1')
            .replace(/\s+/g, ' ')
            .trim();
        const seoDesc = rawSummary.length > 160 ? `${rawSummary.slice(0, 157)}...` : rawSummary;
        const ogImage = (noticia.imageUrl && noticia.imageUrl.startsWith('http'))
            ? noticia.imageUrl
            : (noticia.imageUrl && noticia.imageUrl.startsWith('/'))
                ? `${SITE_URL}${noticia.imageUrl}`
                : `${SITE_URL}/img/og-image.png`;
        const publishedIso = toMexicoCityIso(noticia.fecha_publicacion || noticia.fecha_captura);
        const modifiedRaw = noticia.fecha_actualizacion || noticia.updated_at || null;
        const modifiedIso = modifiedRaw ? toMexicoCityIso(modifiedRaw) : publishedIso;
        const showUpdated = Boolean(modifiedIso && publishedIso && modifiedIso !== publishedIso);
        const authorProfile = resolveAuthorProfile(noticia.autor);
        const authorUrl = `${SITE_URL}/autor/${authorProfile.slug}`;
        const authorSchema = authorProfile.type === 'Person'
            ? { '@type': 'Person', name: authorProfile.name, url: authorUrl }
            : { '@type': 'NewsMediaOrganization', name: authorProfile.name, url: authorUrl };
        const isSponsored = /publicidad|patrocinad/i.test(`${noticia.categoria_impacto || ''} ${noticia.etiqueta_foro || ''}`);
        const visiblePubDate = formatMexicoCityDateTime(noticia.fecha_publicacion || noticia.fecha_captura);
        const visibleModDate = showUpdated ? formatMexicoCityDateTime(modifiedRaw) : '';

        const jsonLd = {
            '@context': 'https://schema.org',
            '@type': 'NewsArticle',
            headline: noticia.titulo,
            description: seoDesc,
            image: [ogImage],
            datePublished: publishedIso,
            dateModified: modifiedIso || publishedIso,
            articleSection: noticia.categoria_impacto || 'Tlaxcala',
            inLanguage: 'es-MX',
            mainEntityOfPage: {
                '@type': 'WebPage',
                '@id': canonicalUrl
            },
            author: authorSchema,
            publisher: {
                '@type': 'NewsMediaOrganization',
                name: 'Intlax',
                url: `${SITE_URL}/`,
                logo: {
                    '@type': 'ImageObject',
                    url: `${SITE_URL}/favicon.png`,
                    width: 192,
                    height: 192
                },
                sameAs: [
                    'https://www.tiktok.com/@intlax',
                    'https://whatsapp.com/channel/0029VaBZK7i6xCSP66FvmV10'
                ]
            }
        };

        let relacionadas = await dbQuery.all(
            "SELECT titulo, slug FROM noticias WHERE id != ? AND slug IS NOT NULL AND slug != '' AND (municipio_tag = ? OR categoria_impacto = ?) ORDER BY fecha_captura DESC LIMIT 4",
            [noticia.id, noticia.municipio_tag || '', noticia.categoria_impacto || '']
        );
        if (!relacionadas || relacionadas.length === 0) {
            relacionadas = await dbQuery.all(
                "SELECT titulo, slug FROM noticias WHERE id != ? AND slug IS NOT NULL AND slug != '' ORDER BY fecha_captura DESC LIMIT 4",
                [noticia.id]
            );
        }

        const { galeria: ssrGallery, portadaCaption: ssrPortadaCaption } = getArticleGalleryData(noticia.slug, noticia.imageUrl);
        const paragraphsHtml = formatEditorialHtml(noticia.resumen || noticia.titulo || '');

        const ssrArticleHtml = `
            <article class="ssr-article" style="padding:18px; width:100%; max-width:800px; margin:0 auto; color:#fff; box-sizing:border-box; overflow-x:clip;">
                <nav aria-label="Breadcrumb" style="font-size:12px; color:#8E8E93; margin-bottom:12px; overflow-wrap:anywhere;">
                    <a href="/" style="color:#FFCC00;">Inicio</a> ›
                    ${noticia.municipio_tag && noticia.municipio_tag !== 'OTRO'
                        ? `<a href="/municipio/${slugifyMunicipio(noticia.municipio_tag)}" style="color:#ccc;">${escapeHtmlAttr(noticia.municipio_tag)}</a> › `
                        : ''}
                    <span>${escapeHtmlAttr(noticia.titulo)}</span>
                </nav>
                <header>
                    ${isSponsored
                        ? `<p style="display:inline-block; background:#FFCC00; color:#000; font-weight:800; font-size:11px; letter-spacing:0.6px; padding:4px 10px; border-radius:999px; text-transform:uppercase; margin:0 0 8px 0;">PUBLICIDAD · CONTENIDO PATROCINADO</p>`
                        : `<p style="color:#FFCC00; font-weight:700; font-size:12px; text-transform:uppercase; margin:0 0 6px 0;">INTLAX</p>`}
                    <h1 style="font-size:28px; font-weight:800; line-height:1.2; margin:8px 0 12px 0; overflow-wrap:anywhere;">${escapeHtmlAttr(noticia.titulo)}</h1>
                    <div style="font-size:13px; color:#A1A1AA; margin-bottom:16px; line-height:1.5;">
                        <span>Por <a href="/autor/${escapeHtmlAttr(authorProfile.slug)}" rel="author" style="color:#FFCC00; font-weight:700; text-decoration:none;">${escapeHtmlAttr(authorProfile.name)}</a></span> •
                        <time datetime="${escapeHtmlAttr(publishedIso || '')}">${escapeHtmlAttr(visiblePubDate || 'Hoy')}</time>
                        ${showUpdated ? `<br><span style="color:#8E8E93; font-size:12px;">Actualizado: <time datetime="${escapeHtmlAttr(modifiedIso)}">${escapeHtmlAttr(visibleModDate)}</time></span>` : ''}
                    </div>
                </header>
                <figure style="margin:0 0 22px 0; background:#111113; border-radius:14px; overflow:hidden; border:1px solid #2C2C2E;">
                    <img src="${escapeHtmlAttr(ogImage)}" alt="${escapeHtmlAttr(ssrPortadaCaption || noticia.titulo)}" onclick="window.openImageLightbox && window.openImageLightbox(this.src, this.alt)" style="width:100%; height:auto; max-height:78vh; object-fit:contain; display:block; margin:0 auto; cursor:zoom-in; background:#111113;">
                    ${ssrPortadaCaption ? `<figcaption style="padding:10px 14px; font-size:13px; line-height:1.45; color:#A1A1A6; border-top:1px solid #2C2C2E;">${escapeHtmlAttr(ssrPortadaCaption)}</figcaption>` : ''}
                </figure>
                <div class="article-body" style="font-size:17px; line-height:1.8; color:#E5E5EA; overflow-wrap:anywhere;">
                    ${paragraphsHtml}
                </div>
                ${ssrGallery.length > 0 ? `
                <section aria-label="Galería de fotos" style="margin-top:28px; width:100%; max-width:100%; overflow:hidden;">
                    <h2 style="font-size:18px; font-weight:800; margin:0 0 12px 0; color:#FFCC00;">Galería de fotos (${ssrGallery.length})</h2>
                    <div style="display:flex; align-items:center; gap:12px; overflow-x:auto; scroll-snap-type:x mandatory; padding-bottom:10px;">
                        ${ssrGallery.map((item, idx) => `<figure style="flex:0 0 88%; max-width:520px; scroll-snap-align:center; margin:0; background:#111113; border:1px solid #2C2C2E; border-radius:14px; overflow:hidden;"><img src="${escapeHtmlAttr(item.url)}" alt="${escapeHtmlAttr(item.caption || `${noticia.titulo} - Foto ${idx + 2}`)}" loading="lazy" onclick="window.openImageLightbox && window.openImageLightbox(this.src, this.alt)" style="width:100%; height:auto; max-height:65vh; object-fit:contain; display:block; margin:0 auto; cursor:zoom-in; background:#111113;">${item.caption ? `<figcaption style="padding:10px 14px; font-size:13px; color:#A1A1A6; line-height:1.45; border-top:1px solid #2C2C2E;">${escapeHtmlAttr(item.caption)}</figcaption>` : ''}</figure>`).join('')}
                    </div>
                </section>` : ''}
                ${(relacionadas && relacionadas.length > 0) ? `
                <section aria-label="Noticias relacionadas" style="margin-top:30px;">
                    <h2>Noticias relacionadas</h2>
                    <ul>
                        ${relacionadas.map(r => `<li><a href="/noticias/${encodeURIComponent(r.slug)}" style="color:#FFCC00;">${escapeHtmlAttr(r.titulo)}</a></li>`).join('')}
                    </ul>
                </section>` : ''}
            </article>
        `;

        let html = renderSeoHtml(baseHtml, {
            title: `${noticia.titulo} | Intlax`,
            description: seoDesc,
            keywords: `${noticia.municipio_tag || 'Tlaxcala'}, ${noticia.fuente || 'noticias'}, Tlaxcala, Intlax`,
            canonicalUrl,
            ogType: 'article',
            ogImage,
            jsonLd
        });

        html = html.replace(
            /(<main class="content-wrapper">)[\s\S]*?(<\/main>)/,
            `$1${ssrArticleHtml}$2`
        );

        res.send(html);
    } catch (err) {
        res.status(500).sendFile(path.join(__dirname, 'public/home.html'));
    }
});

app.get('/municipio/:nombre', async (req, res) => {
    const rawNombre = decodeURIComponent(req.params.nombre || '');
    const targetSlug = slugifyMunicipio(rawNombre);
    const municipio = municipalities.find(
        m => m.name.toLowerCase() === rawNombre.toLowerCase() || slugifyMunicipio(m.name) === targetSlug
    );
    
    // Si no existe el municipio, redirigir a home
    if (!municipio) return res.redirect('/');

    trackPageVisit(req, { ruta: `/municipio/${slugifyMunicipio(municipio.name)}`, tipo: 'municipio', referencia: municipio.name });

    const htmlPath = path.join(__dirname, 'public/home.html');
    const baseHtml = fs.readFileSync(htmlPath, 'utf8');
    const canonicalSlug = slugifyMunicipio(municipio.name);
    const canonicalUrl = `${SITE_URL}/municipio/${canonicalSlug}`;
    const seoTitle = `Noticias de ${municipio.name} | Intlax`;
    const seoDesc = `Descubre las noticias más recientes y relevantes de ${municipio.name}, Tlaxcala. Información actualizada al momento en Intlax.`;

    const jsonLd = {
        '@context': 'https://schema.org',
        '@type': 'CollectionPage',
        name: seoTitle,
        description: seoDesc,
        url: canonicalUrl,
        isPartOf: {
            '@type': 'WebSite',
            name: 'Intlax',
            url: `${SITE_URL}/`
        }
    };

    const html = injectSsrLists(renderSeoHtml(baseHtml, {
        title: seoTitle,
        description: seoDesc,
        keywords: `noticias, ${municipio.name}, tlaxcala, actualidad, eventos, reportes`,
        canonicalUrl,
        ogType: 'website',
        jsonLd,
        h1Text: `Noticias de ${municipio.name}, Tlaxcala`
    }));

    res.send(html);
});

app.get('/api/v1/categoria/:nombre', async (req, res) => {
    try {
        const catKey = slugifyMunicipio(req.params.nombre || '');
        const cat = CATEGORIES_MAP[catKey];
        if (!cat) return res.status(404).json({ error: 'Categoría no encontrada' });
        const rows = await getArticlesByCategory(catKey);
        res.json({ categoria: cat.name, slug: catKey, descripcion: cat.desc, articulos: rows.map(formatearFront) });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/categoria/:nombre', async (req, res) => {
    const catKey = slugifyMunicipio(req.params.nombre || '');
    const cat = CATEGORIES_MAP[catKey];
    if (!cat) return res.redirect('/');

    trackPageVisit(req, { ruta: `/categoria/${catKey}`, tipo: 'categoria', referencia: cat.name });

    try {
        const htmlPath = path.join(__dirname, 'public/home.html');
        const baseHtml = fs.readFileSync(htmlPath, 'utf8');
        const rows = await getArticlesByCategory(catKey);
        const canonicalUrl = `${SITE_URL}/categoria/${catKey}`;
        const seoTitle = `Noticias de ${cat.name} en Tlaxcala | Intlax`;

        const jsonLd = {
            '@context': 'https://schema.org',
            '@type': 'CollectionPage',
            name: seoTitle,
            description: cat.desc,
            url: canonicalUrl,
            isPartOf: {
                '@type': 'WebSite',
                name: 'Intlax',
                url: `${SITE_URL}/`
            }
        };

        const html = injectSsrLists(renderSeoHtml(baseHtml, {
            title: seoTitle,
            description: cat.desc,
            keywords: `noticias ${cat.name}, tlaxcala, ${cat.keywords.slice(0, 4).join(', ')}, Intlax`,
            canonicalUrl,
            ogType: 'website',
            jsonLd,
            h1Text: `Noticias de ${cat.name} en Tlaxcala`
        }), rows.slice(0, 15));

        res.send(html);
    } catch (err) {
        res.status(500).sendFile(path.join(__dirname, 'public/home.html'));
    }
});

app.get('/admin/login', (req, res) => {
    if (isSessionAdmin(req) || process.env.NODE_ENV !== 'production') {
        return res.redirect('/admin');
    }
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    res.send(`<!DOCTYPE html>
<html lang="es-MX">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta name="robots" content="noindex, nofollow">
    <title>Acceso Administrador | Intlax</title>
    <link href="https://fonts.googleapis.com/css2?family=Outfit:wght@400;700;800&display=swap" rel="stylesheet">
    <style>
        body { margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center; background:#0A0A0B; color:#fff; font-family:'Outfit',sans-serif; padding:20px; }
        .box { width:100%; max-width:380px; background:#141416; border:1px solid #232326; border-radius:20px; padding:32px; box-shadow:0 16px 40px rgba(0,0,0,0.5); }
        h1 { margin:0 0 8px 0; font-size:24px; color:#FFCC00; }
        p { margin:0 0 24px 0; font-size:13px; color:#8E8E93; }
        label { display:block; font-size:12px; font-weight:700; color:#ccc; margin-bottom:6px; text-transform:uppercase; }
        input { width:100%; box-sizing:border-box; padding:12px 14px; margin-bottom:16px; border-radius:10px; border:1px solid #2C2C30; background:#0A0A0B; color:#fff; font-size:15px; font-family:inherit; }
        button { width:100%; padding:14px; border:none; border-radius:12px; background:#FFCC00; color:#000; font-weight:800; font-size:15px; cursor:pointer; }
        .err { color:#FF453A; font-size:13px; margin-bottom:14px; display:none; }
    </style>
</head>
<body>
    <div class="box">
        <h1>Intlax Admin</h1>
        <p>Inicia sesión para ver analítica y gestionar noticias.</p>
        <div id="err" class="err">Usuario o contraseña incorrectos.</div>
        <form id="f">
            <label for="u">Usuario</label>
            <input id="u" name="username" type="text" autocomplete="username" required>
            <label for="p">Contraseña</label>
            <input id="p" name="password" type="password" autocomplete="current-password" required>
            <button type="submit">Entrar al Panel</button>
        </form>
    </div>
    <script>
        document.getElementById('f').addEventListener('submit', async (e) => {
            e.preventDefault();
            const err = document.getElementById('err');
            err.style.display = 'none';
            const res = await fetch('/api/v1/admin/login', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    username: document.getElementById('u').value,
                    password: document.getElementById('p').value
                })
            });
            if (res.ok) {
                window.location.href = '/admin';
            } else {
                const data = await res.json().catch(() => ({}));
                err.innerText = data.error || 'Usuario o contraseña incorrectos.';
                err.style.display = 'block';
            }
        });
    </script>
</body>
</html>`);
});

app.post('/api/v1/admin/login', createRateLimiter(15 * 60 * 1000, 10), (req, res) => {
    const { username, password } = req.body || {};
    if (verifyAdminCredentials(username, password)) {
        req.session.isAdminAuthenticated = true;
        return req.session.save(() => res.json({ ok: true }));
    }
    return res.status(401).json({ error: 'Usuario o contraseña incorrectos.' });
});

app.get('/admin/logout', (req, res) => {
    if (req.session) req.session.isAdminAuthenticated = false;
    res.redirect('/admin/login');
});

app.get(['/admin', '/admin.html'], (req, res) => {
    if (process.env.NODE_ENV === 'production' && !isSessionAdmin(req)) {
        return res.redirect('/admin/login');
    }
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    res.sendFile(path.join(__dirname, 'public/admin.html'));
});

app.use(express.static(path.join(__dirname, 'public'), { maxAge: '7d', etag: true }));

// Estándar RFC 9116 security.txt
app.get('/.well-known/security.txt', (req, res) => {
    res.type('text/plain');
    res.sendFile(path.join(__dirname, 'public/.well-known/security.txt'));
});

// Rutas Legales y Editoriales
app.get('/nosotros', (req, res) => {
    trackPageVisit(req, { ruta: '/nosotros', tipo: 'legal', referencia: 'nosotros' });
    res.sendFile(path.join(__dirname, 'public/nosotros.html'));
});
app.get('/contacto', (req, res) => {
    trackPageVisit(req, { ruta: '/contacto', tipo: 'legal', referencia: 'contacto' });
    res.sendFile(path.join(__dirname, 'public/contacto.html'));
});
app.get('/privacidad', (req, res) => {
    trackPageVisit(req, { ruta: '/privacidad', tipo: 'legal', referencia: 'privacidad' });
    res.sendFile(path.join(__dirname, 'public/privacidad.html'));
});
app.get('/terminos', (req, res) => {
    trackPageVisit(req, { ruta: '/terminos', tipo: 'legal', referencia: 'terminos' });
    res.sendFile(path.join(__dirname, 'public/terminos.html'));
});
app.get(['/politica-editorial', '/politica-editorial/'], (req, res) => {
    trackPageVisit(req, { ruta: '/politica-editorial', tipo: 'legal', referencia: 'politica-editorial' });
    res.sendFile(path.join(__dirname, 'public/politica-editorial.html'));
});

// Páginas de Autor (E-E-A-T / Google News)
app.get('/autor/:slug', async (req, res) => {
    try {
        const slugParam = String(req.params.slug || '').toLowerCase().trim();
        const profile = AUTHORS_DIRECTORY[slugParam];
        if (!profile) {
            res.setHeader('X-Robots-Tag', 'noindex, nofollow');
            return res.status(404).send('404 — Autor no encontrado');
        }
        trackPageVisit(req, { ruta: `/autor/${profile.slug}`, tipo: 'autor', referencia: profile.slug });
        const allRows = await dbQuery.all(
            "SELECT titulo, slug, autor, fecha_publicacion, fecha_captura, municipio_tag, categoria_impacto FROM noticias WHERE slug IS NOT NULL AND slug != '' ORDER BY fecha_publicacion DESC, fecha_captura DESC LIMIT 200"
        );
        const authorArticles = (allRows || []).filter(r => resolveAuthorProfile(r.autor).slug === profile.slug);
        const canonicalUrl = `${SITE_URL}/autor/${profile.slug}`;
        const profileJsonLd = {
            '@context': 'https://schema.org',
            '@type': 'ProfilePage',
            url: canonicalUrl,
            mainEntity: {
                '@type': profile.type,
                name: profile.name,
                jobTitle: profile.type === 'Person' ? profile.role : undefined,
                description: profile.bio,
                url: canonicalUrl,
                worksFor: profile.type === 'Person' ? {
                    '@type': 'NewsMediaOrganization',
                    name: 'Intlax',
                    url: `${SITE_URL}/`
                } : undefined,
                sameAs: [
                    'https://www.tiktok.com/@intlax',
                    'https://whatsapp.com/channel/0029VaBZK7i6xCSP66FvmV10'
                ]
            }
        };
        const articlesHtml = authorArticles.length > 0
            ? authorArticles.map(a => {
                const dt = formatMexicoCityDateTime(a.fecha_publicacion || a.fecha_captura);
                return `<a href="/noticias/${escapeHtmlAttr(a.slug)}" style="display:block; padding:14px 16px; background:#141416; border:1px solid #232326; border-radius:12px; color:#fff; text-decoration:none; margin-bottom:10px;">
                    <div style="font-size:16px; font-weight:700; margin-bottom:4px;">${escapeHtmlAttr(a.titulo)}</div>
                    <div style="font-size:12px; color:#8E8E93;">${escapeHtmlAttr(dt)}${a.municipio_tag ? ' · ' + escapeHtmlAttr(a.municipio_tag) : ''}</div>
                </a>`;
            }).join('')
            : '<p style="color:#8E8E93;">Aún no hay publicaciones registradas con esta firma.</p>';

        const photoBlock = profile.photo
            ? `<img src="${escapeHtmlAttr(profile.photo)}" alt="${escapeHtmlAttr(profile.name)}" style="width:88px; height:88px; border-radius:50%; object-fit:cover; border:2px solid #FFCC00;">`
            : `<div style="width:88px; height:88px; border-radius:50%; background:#1E1E22; border:2px dashed #FFCC00; display:flex; align-items:center; justify-content:center; font-size:11px; color:#FDE047; text-align:center; padding:6px;">Foto [COMPLETAR]</div>`;

        res.send(`<!DOCTYPE html>
<html lang="es-MX">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${escapeHtmlAttr(profile.name)} | ${escapeHtmlAttr(profile.role)} | Intlax</title>
    <meta name="description" content="${escapeHtmlAttr(profile.bio)}">
    <link rel="canonical" href="${escapeHtmlAttr(canonicalUrl)}">
    <link rel="icon" type="image/png" href="/favicon.png">
    <link href="https://fonts.googleapis.com/css2?family=Outfit:wght@400;600;700;800&display=swap" rel="stylesheet">
    <script type="application/ld+json">${JSON.stringify(profileJsonLd)}</script>
</head>
<body style="background:#0A0A0B; color:#fff; font-family:'Outfit',sans-serif; line-height:1.6; padding:32px 20px 60px; max-width:820px; margin:0 auto;">
    <a href="/" style="color:#FFCC00; text-decoration:none; font-size:14px; font-weight:700;">← Volver a Intlax</a>
    <header style="display:flex; flex-wrap:wrap; align-items:center; gap:18px; margin:22px 0; padding:20px; background:#141416; border:1px solid #232326; border-radius:16px;">
        ${photoBlock}
        <div style="flex:1; min-width:220px;">
            <p style="margin:0; color:#FFCC00; font-size:12px; font-weight:800; text-transform:uppercase;">${escapeHtmlAttr(profile.role)}</p>
            <h1 style="margin:4px 0 8px; font-size:28px; font-weight:800;">${escapeHtmlAttr(profile.name)}</h1>
            <p style="margin:0 0 10px; color:#A1A1AA; font-size:14px;">${escapeHtmlAttr(profile.bio)}</p>
            <div style="display:flex; flex-wrap:wrap; gap:12px; font-size:13px;">
                <a href="https://www.tiktok.com/@intlax" target="_blank" rel="noopener noreferrer" style="color:#FFCC00;">TikTok @intlax</a>
                <a href="https://whatsapp.com/channel/0029VaBZK7i6xCSP66FvmV10" target="_blank" rel="noopener noreferrer" style="color:#FFCC00;">Canal de WhatsApp</a>
                <a href="/contacto" style="color:#ccc;">Contacto</a>
            </div>
        </div>
    </header>
    <section>
        <h2 style="font-size:20px; color:#FFCC00; margin:24px 0 14px;">Publicaciones (${authorArticles.length})</h2>
        ${articlesHtml}
    </section>
    <footer style="margin-top:36px; padding-top:16px; border-top:1px solid #232326; display:flex; flex-wrap:wrap; gap:14px; font-size:13px;">
        <a href="/nosotros" style="color:#8E8E93; text-decoration:none;">Quiénes somos</a>
        <a href="/politica-editorial" style="color:#8E8E93; text-decoration:none;">Política editorial</a>
        <a href="/contacto" style="color:#8E8E93; text-decoration:none;">Contacto</a>
        <a href="/privacidad" style="color:#8E8E93; text-decoration:none;">Privacidad</a>
        <a href="/terminos" style="color:#8E8E93; text-decoration:none;">Términos</a>
    </footer>
</body>
</html>`);
    } catch (err) {
        res.status(500).type('text/plain').send('Error cargando perfil de autor');
    }
});

// Redirecciones 301 desde rutas del sitio anterior (SEO / Google News)
app.get(['/quienes-somos', '/quienes-somos/'], (req, res) => res.redirect(301, '/nosotros'));
app.get(['/tlaxcala', '/tlaxcala/'], (req, res) => res.redirect(301, '/'));
app.get(['/municipios', '/municipios/'], (req, res) => res.redirect(301, '/'));
app.get('/municipios/:nombre', (req, res) => res.redirect(301, `/municipio/${encodeURIComponent(slugifyMunicipio(req.params.nombre))}`));
app.get(['/seguridad', '/seguridad/'], (req, res) => res.redirect(301, '/categoria/seguridad'));
app.get(['/comunidad', '/comunidad/'], (req, res) => res.redirect(301, '/categoria/comunidad'));
app.get(['/politica', '/politica/'], (req, res) => res.redirect(301, '/categoria/politica'));
app.get(['/movilidad', '/movilidad/'], (req, res) => res.redirect(301, '/categoria/movilidad'));
app.get(['/clima', '/clima/'], (req, res) => res.redirect(301, '/categoria/clima'));
app.get(['/aviso-de-privacidad', '/aviso-de-privacidad/', '/aviso-de-privacidad.html', '/politica-de-cookies', '/politica-de-cookies/', '/politica-de-cookies.html'], (req, res) => res.redirect(301, '/privacidad'));
app.get(['/terminos-y-condiciones', '/terminos-y-condiciones/', '/terminos-y-condiciones.html', '/codigo-de-etica', '/codigo-de-etica/', '/codigo-de-etica.html'], (req, res) => res.redirect(301, '/terminos'));
app.get(['/publicidad', '/publicidad/'], (req, res) => res.redirect(301, '/contacto'));

// Bloqueo y desindexación rápida (HTTP 410 Gone) para URLs heredadas de spam de casino / WordPress antiguo
app.use((req, res, next) => {
    if (SPAM_GONE_REGEX.test(req.path || '')) {
        res.setHeader('X-Robots-Tag', 'noindex, nofollow');
        return res.status(410).type('html').send(
            '<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="robots" content="noindex,nofollow"><title>410 — Contenido eliminado</title></head><body style="background:#0a0a0c;color:#e4e4e7;font-family:sans-serif;text-align:center;padding:80px 20px;"><h1 style="color:#ffcc00;">410 — Contenido eliminado permanentemente</h1><p>Esta dirección no pertenece a Intlax y fue retirada de forma definitiva.</p><a href="/" style="color:#ffcc00;">Ir a Intlax</a></body></html>'
        );
    }
    next();
});

app.get('*', (req, res) => {
    try {
        const htmlPath = path.join(__dirname, 'public/home.html');
        const baseHtml = fs.readFileSync(htmlPath, 'utf8');
        const html = renderSeoHtml(baseHtml, {
            title: 'Página no encontrada (404) | Intlax',
            description: 'La página que buscas no existe en Intlax.',
            canonicalUrl: `${SITE_URL}${req.path}`,
            robots: 'noindex, nofollow'
        })
            .replace(/<link rel="canonical" href="[^"]*">\s*/i, '')
            .replace(
                /(<main class="content-wrapper">)[\s\S]*?(<\/main>)/,
                `$1<div style="text-align:center; padding:80px 20px; color:#fff;"><h1 style="font-size:32px; font-weight:800; color:#FFCC00; margin-bottom:12px;">404 — Página no encontrada</h1><p style="color:#8E8E93; margin-bottom:24px;">La ruta que intentas abrir no existe o fue movida.</p><a href="/" style="display:inline-block; background:#FFCC00; color:#000; font-weight:800; padding:12px 24px; border-radius:12px; text-decoration:none;">Volver al inicio</a></div>$2`
            );
        res.setHeader('X-Robots-Tag', 'noindex, nofollow');
        res.status(404).send(html);
    } catch (err) {
        res.status(404).send('404 — Página no encontrada');
    }
});

app.listen(PORT, async () => {
    console.log(`🚀 Intlax MariaDB v6.3.4 ACTIVO en puerto ${PORT}`);
    await initDB();
    // setTimeout(fetchAllRssFeeds, 5000); // (DESACTIVADO: Solo noticias propias manuales)
    // setTimeout(deepCrawlKeywords, 15000); // (DESACTIVADO: Solo noticias propias manuales)
});

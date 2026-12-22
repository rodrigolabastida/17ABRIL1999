# 📊 Guía de Migración y Operación del Sistema - INTLAX

Esta guía detalla la arquitectura del sistema, la estructura del proyecto, las variables de configuración y los pasos necesarios para migrar y desplegar con éxito la plataforma **INTLAX** en un nuevo entorno (como un servidor VPS, Hostinger o local).

---

## 🛠️ 1. Arquitectura del Sistema

INTLAX está diseñado bajo una arquitectura robusta de alto rendimiento con alta disponibilidad y tolerancia a fallos:

```mermaid
graph TD
    A[Cliente / Navegador] -->|HTTP / HTTPS| B(Servidor Express.js)
    B -->|Búsquedas / APIs / SSR| C{Base de Datos}
    C -->|Primaria: Pool de Conexiones| D[(MariaDB / MySQL)]
    C -->|Respaldo Local / Fallback| E[(SQLite - intlax.db)]
    F[Crawler / Ingesta Python] -->|Minería & Coordenadas| D
    F -->|Backup de Contingencia| E
    G[Cron Jobs / Scrapers] -->|Actualizaciones RSS & Google News| B
```

- **Backend (Express.js)**: Maneja las solicitudes de los usuarios, sirve el Single Page Application (SPA) para móviles, procesa la autenticación con Google OAuth 2.0 y expone APIs REST v1. Además, implementa Server-Side Rendering (SSR) dinámico para las vistas de noticias específicas, inyectando metadatos para optimizar la previsualización en redes sociales (Facebook Open Graph, Twitter Cards).
- **Esquema Híbrido de Base de Datos**:
  - **MariaDB / MySQL (Producción)**: Base de datos relacional robusta en producción.
  - **SQLite (Fallback local)**: Utilizada para desarrollo o como respaldo automático en caso de que el pool de MariaDB falle.
- **Sistema de Ingesta (Python)**:
  - Sistema asíncrono para descarga de noticias (`async_image_hunter.py`), procesamiento de lenguaje natural (`nlp_processor.py`) para etiquetado geográfico (municipios) y escaneo continuo.

---

## 📂 2. Estructura del Proyecto

Los elementos más importantes del proyecto que deben migrarse son:

```text
INTLAX.COM/
├── server.js                 # Servidor principal Node.js (API, SSR y Auth)
├── package.json              # Dependencias y scripts de Node.js
├── .env.example              # Plantilla de variables de entorno
├── run_migration.js          # Script para migrar estructura a MariaDB
├── public/                   # Frontend de la aplicación (SPA móvil)
│   ├── home.html             # HTML principal (SEO optimizado, preloader)
│   ├── favicon.png           # Favicon oficial de Intlax
│   ├── css/
│   │   └── style.css         # Hojas de estilo (diseño premium, dark mode)
│   ├── img/
│   │   ├── og-image.png      # Imagen de previsualización para redes sociales
│   │   └── placeholder...    # Assets y placeholders
│   └── js/
│       └── intlax_elite_v14.js # Lógica del cliente, renders e interactividad
├── ingesta/                  # Scripts en Python de crawlers y NLP
│   ├── main.py               # Ejecutor del crawler
│   ├── async_image_hunter.py # Descarga asíncrona de imágenes en alta calidad
│   ├── scanner.py            # Escaneo de feeds y procesamiento
│   ├── nlp_processor.py      # Procesador geográfico para Tlaxcala
│   └── requirements.txt      # Dependencias de Python
└── scripts/                  # Scripts SQL y utilidades de automatización
    ├── migrate_mariadb.sql   # Esquema y alteraciones para MariaDB
    ├── deploy.js             # Script auxiliar de despliegue
    └── hostinger_bridge.js   # Puente API Hostinger
```

---

## ⚙️ 3. Configuración del Entorno (.env)

El archivo `.env` controla el comportamiento de la app en desarrollo y producción. Crea una copia de `.env.example` y rellena los valores correspondientes en tu nuevo servidor:

| Variable | Descripción / Ejemplo | Requerido |
| :--- | :--- | :--- |
| `PORT` | Puerto de escucha de la app (ej. `3000`). | No (Default: 3000) |
| `NODE_ENV` | Modo de ejecución: `development` o `production`. | Sí |
| `SESSION_SECRET` | Llave secreta para cookies de sesión de usuarios. | Sí |
| `DB_HOST` | Host de MariaDB/MySQL (ej. `localhost` o IP del servidor). | Sí (Para prod) |
| `DB_USER` | Usuario de base de datos MariaDB (ej. `root`). | Sí (Para prod) |
| `DB_PASSWORD`| Contraseña del usuario de base de datos. | Sí (Para prod) |
| `DB_NAME` | Nombre de la base de datos (ej. `intlax_db`). | Sí (Para prod) |
| `GOOGLE_CLIENT_ID`| Client ID de Google Console para el Login OAuth. | Sí (Para login) |
| `GOOGLE_CLIENT_SECRET`| Clave secreta de Google Console. | Sí (Para login) |
| `GOOGLE_CALLBACK_URL`| Callback configurado en Google (ej. `https://intlax.com/auth/google/callback`). | Sí (Para login) |
| `ADMIN_EMAIL` | Correo del administrador para privilegios especiales. | No |
| `HOSTINGER_API_TOKEN`| Token de la API de Hostinger si se utiliza su puente de despliegue. | No |
| `TARGET_DOMAIN` | Dominio principal de la app (ej. `intlax.com`). | Sí |

---

## 🗄️ 4. Configuración y Migración de la Base de Datos

### A. Para Entorno Local / Desarrollo (SQLite)
La aplicación inicializará automáticamente el archivo local `intlax.db` si las variables de MariaDB no están configuradas en `.env`. No requiere configuraciones manuales.

### B. Para Entorno de Producción (MariaDB / MySQL)
1. **Crear la Base de Datos**:
   Entra a la consola de MariaDB o phpMyAdmin y crea la base de datos:
   ```sql
   CREATE DATABASE intlax_db CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
   ```
2. **Ejecutar la Migración**:
   El proyecto incluye un script automatizado para crear las tablas, índices y columnas necesarias:
   ```bash
   node run_migration.js
   ```
   *Nota: Esto leerá las credenciales del `.env` y aplicará las consultas de `scripts/migrate_mariadb.sql`.*

---

## 🚀 5. Pasos para la Migración al Nuevo Servidor

Sigue este orden paso a paso para migrar el proyecto a tu nuevo hosting/VPS:

### Paso 1: Clonar o Descomprimir los Archivos
Sube el archivo comprimido del proyecto (`intlax_migration.zip`) a la carpeta de destino en tu servidor (ej. `/var/www/intlax` o la carpeta provista por tu panel).
```bash
unzip intlax_migration.zip -d /var/www/intlax
cd /var/www/intlax
```

### Paso 2: Configurar Variables de Entorno
Crea el archivo `.env` a partir de `.env.example`:
```bash
cp .env.example .env
nano .env  # Edita las credenciales con tus accesos reales
```

### Paso 3: Instalar Dependencias de Node.js
Instala únicamente las dependencias de producción para mantener el entorno ligero y seguro:
```bash
npm install --omit=dev
```

### Paso 4: Preparar Entorno de Ingesta (Python)
Para que los crawlers automáticos geolocalicen y actualicen noticias, instala las dependencias de Python:
```bash
cd ingesta
pip install -r requirements.txt
cd ..
```

### Paso 5: Configurar Procesos en Segundo Plano (PM2)
Se recomienda utilizar **PM2** para mantener el servidor Node.js corriendo indefinidamente y que se reinicie automáticamente ante caídas del sistema o errores inesperados:
1. Instalar PM2 globalmente (si eres administrador):
   ```bash
   npm install -g pm2
   ```
2. Iniciar la aplicación con PM2:
   ```bash
   pm2 start server.js --name "intlax-backend"
   ```
3. Guardar el estado para reinicios del sistema:
   ```bash
   pm2 save
   pm2 startup
   ```

### Paso 6: Configurar Tareas Programadas (Cron)
Para que el sistema de ingesta en Python actualice las noticias automáticamente cada 30 minutos o cada hora:
1. Abre el editor de cron del servidor:
   ```bash
   crontab -e
   ```
2. Añade la siguiente línea para ejecutar el crawler principal cada 30 minutos:
   ```text
   */30 * * * * cd /var/www/intlax/ingesta && python3 main.py >> /var/www/intlax/ingesta/cron_log.log 2>&1
   ```

---

## 🔍 6. Monitoreo y Solución de Problemas

- **Ver logs del Backend**:
  ```bash
  pm2 logs intlax-backend
  ```
- **Error: "Servicio de autenticación no configurado"**:
  Asegúrate de que `GOOGLE_CLIENT_ID` y `GOOGLE_CLIENT_SECRET` estén correctamente definidos en tu archivo `.env` y que las URIs de redirección coincidan exactamente en la consola de desarrolladores de Google Cloud.
- **Fallback SQLite Activo**:
  Si el pool de MariaDB no puede conectarse por malas credenciales, la consola imprimirá un aviso de advertencia y redirigirá las operaciones a `intlax.db`. Revisa los datos de conexión en el `.env`.

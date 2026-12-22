# 📰 INTLAX - Noticias de Tlaxcala

Plataforma móvil moderna y optimizada (SPA) diseñada para ofrecer las noticias más relevantes y geolocalizadas del Estado de Tlaxcala en tiempo real. 

Este proyecto cuenta con un sistema híbrido de base de datos (MariaDB + SQLite de respaldo), un motor de scraping automatizado en Python con detección de municipios mediante NLP, y un backend interactivo en Node.js que ofrece APIs v1, login mediante Google OAuth 2.0 y Server-Side Rendering (SSR) dinámico optimizado para SEO (Facebook Open Graph & Twitter Cards).

---

## 🚀 Inicio Rápido (Local)

### 📋 Requisitos Previos
- **Node.js**: v22.0.0 o superior
- **Python**: 3.9 o superior (para los crawlers de ingesta)

### 🔧 Instalación y Despliegue Local
1. **Instalar Dependencias de Node.js**:
   ```bash
   npm install
   ```

2. **Configurar el Entorno**:
   Copia el archivo de ejemplo y configura tus variables:
   ```bash
   cp .env.example .env
   ```

3. **Iniciar el Servidor**:
   ```bash
   npm start
   ```
   *Nota: Por defecto, si no configuras MariaDB en el `.env`, el servidor inicializará automáticamente una base de datos local SQLite (`intlax.db`).*

4. **Instalar Dependencias de Python (Ingesta)**:
   ```bash
   cd ingesta
   pip install -r requirements.txt
   cd ..
   ```

5. **Ejecutar el Crawler (Ingesta)**:
   ```bash
   cd ingesta
   python3 main.py
   ```

---

## 📂 Guías del Proyecto

Para facilitar la migración a un entorno de producción (como un servidor VPS, Hostinger u otro), consulta las siguientes guías que hemos incluido en este paquete:

1. **[Guía de Migración y Operación (MIGRATION_GUIDE.md)](MIGRATION_GUIDE.md)**: Explicación detallada de la arquitectura híbrida, variables del `.env`, inicialización de MariaDB en producción, automatización con PM2 y tareas programadas (Cron).
2. **[Ejemplo de Configuración de Entorno (.env.example)](.env.example)**: Plantilla con todas las claves y accesos necesarios sin credenciales sensibles expuestas.

---

## 🎨 Características Destacadas
- **Diseño Premium**: Interfaz móvil oscura, ultra fluida, inspirada en las últimas tendencias y optimizada contra zoom involuntario.
- **Geolocalización Activa**: Emparejamiento de noticias con municipios tlaxcaltecas.
- **SEO de Alto Impacto**: Servido dinámico de metadatos Open Graph, Twitter Cards y Favicon optimizado basado en el logo oficial.

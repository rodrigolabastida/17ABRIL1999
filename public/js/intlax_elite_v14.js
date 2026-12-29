let globalArticles = []; // Para acceder a ellos rápido al hacer click
let currentGeoPolled = false;
let searchDebounceTimeout = null;

function escapeAttr(str = '') {
    return String(str).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function trackSpaView(ruta, tipo = 'spa', referencia = '') {
    try {
        fetch('/api/v1/track', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ruta, tipo, referencia }),
            keepalive: true
        }).catch(() => {});
        if (typeof window.gtag === 'function') {
            window.gtag('event', 'page_view', {
                page_path: ruta,
                page_location: window.location.origin + ruta,
                page_title: document.title
            });
        }
    } catch {}
}

function initCookieConsent() {
    const banner = document.getElementById('cookie-consent-banner');
    if (!banner) return;
    if (localStorage.getItem('intlax_cookie_consent')) return;
    banner.style.display = 'block';
    const acceptBtn = document.getElementById('btn-cookies-accept');
    const essentialBtn = document.getElementById('btn-cookies-essential');
    if (acceptBtn) {
        acceptBtn.addEventListener('click', () => {
            localStorage.setItem('intlax_cookie_consent', 'accepted');
            banner.style.display = 'none';
        });
    }
    if (essentialBtn) {
        essentialBtn.addEventListener('click', () => {
            localStorage.setItem('intlax_cookie_consent', 'essential');
            banner.style.display = 'none';
        });
    }
}

function safeUrl(url = '', fallback = '#') {
    const str = String(url || '').trim();
    if (str.startsWith('https://') || str.startsWith('http://') || (str.startsWith('/') && !str.startsWith('//'))) {
        return escapeAttr(str);
    }
    return fallback;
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

document.addEventListener('DOMContentLoaded', async () => {
    console.log('%c 🚀 Intlax v6.5.1 ACTIVO - Autonomous Intelligence Engine ', 'background: #FFCC00; color: #000; font-weight: bold; padding: 4px; border-radius: 4px;');
    localStorage.removeItem('intlax_loc_pref'); // Limpieza de rastro de versiones viejas
    initCookieConsent();
    
    setupBottomNav();
    initNotificationsSystem();
    
    // El Router toma el control si estamos en una noticia, categoría o municipio
    const isRouteHandled = await handleRouting();
    if (isRouteHandled) {
        console.log('⏹️ Modo Ruta Dedicada: Deteniendo carga de feed principal.');
        checkUserSession(); // Solo cargamos sesión para comentarios
        return; 
    }

    // Si no es ruta dedicada, flujo normal de portada
    fetchNews(); // Carga inmediata de noticias generales
    checkUserSession();
    setupDragScroll();
    setupGeoButton(); // Nueva función para el botón manual
    renderMunicipalities(); // Cargar municipios en la vista búsqueda

    // Timeout de seguridad: Si en 4s no cargan las noticias, forzamos la entrada
    setTimeout(() => {
        const preloader = document.getElementById('preloader');
        if (preloader && !preloader.classList.contains('preloader-hidden')) {
            console.log('⏱️ Timeout del preloader alcanzado. Forzando entrada.');
            preloader.classList.add('preloader-hidden');
        }
    }, 4000); 
});

function setupDragScroll() {
    const slider = document.getElementById('hero-container');
    if(!slider) return;

    let isDown = false;
    let startX;
    let scrollLeft;
    let moved = false;

    slider.style.cursor = 'grab';

    // Evitar que el navegador intente "arrastrar" las imágenes/links
    slider.querySelectorAll('img, a').forEach(el => {
        el.setAttribute('draggable', 'false');
    });

    slider.addEventListener('mousedown', (e) => {
        isDown = true;
        moved = false;
        slider.style.cursor = 'grabbing';
        slider.style.scrollBehavior = 'auto'; // Instantáneo pal arrastre
        slider.style.scrollSnapType = 'none'; 
        startX = e.pageX - slider.offsetLeft;
        scrollLeft = slider.scrollLeft;
    });

    slider.addEventListener('mouseleave', () => {
        isDown = false;
        slider.style.cursor = 'grab';
    });

    slider.addEventListener('mouseup', (e) => {
        isDown = false;
        slider.style.cursor = 'grab';
        slider.style.scrollSnapType = 'x mandatory';
        slider.style.scrollBehavior = 'smooth'; 
        
        // Si movimos más de 5px, bloqueamos el clic para que no entre a la noticia por error
        if (moved) {
            e.preventDefault();
        }
    });

    slider.addEventListener('mousemove', (e) => {
        if (!isDown) return;
        const x = e.pageX - slider.offsetLeft;
        const walk = (x - startX) * 1.8; 
        if (Math.abs(walk) > 5) moved = true;
        slider.scrollLeft = scrollLeft - walk;
    });

    // Bloqueador de links si hubo arrastre
    slider.addEventListener('click', (e) => {
        if (moved) {
            e.preventDefault();
            e.stopPropagation();
        }
    }, true);
}

// Router Inteligente para detectar si estamos en una noticia
async function handleRouting() {
    const path = window.location.pathname;
    if (path.startsWith('/noticias/')) {
        const slug = path.split('/').pop();
        if (slug) {
            console.log('🤖 Router: Detectada página de noticia para slug:', slug);
            await loadArticleBySlug(slug);
            return true;
        }
    } else if (path.startsWith('/categoria/')) {
        const catSlug = path.split('/').pop();
        if (catSlug) {
            console.log('🤖 Router: Detectada página de categoría:', catSlug);
            await loadCategoria(decodeURIComponent(catSlug));
            return true;
        }
    } else if (path.startsWith('/municipio/')) {
        const slug = path.split('/').pop();
        if (slug) {
            console.log('🤖 Router: Detectada página de municipio:', slug);
            try {
                const res = await fetch('/api/v1/municipalities');
                const municipalities = await res.json();
                const found = municipalities.find(m => slugifyMunicipio(m.name) === slugifyMunicipio(decodeURIComponent(slug)));
                await loadMunicipio(found ? found.name : decodeURIComponent(slug));
            } catch (e) {
                await loadMunicipio(decodeURIComponent(slug));
            }
            return true;
        }
    }
    return false;
}

async function loadArticleBySlug(slug) {
    // ELIMINACIÓN DE PRELOADER EN NOTICIAS (v21.0)
    // Lo ocultamos de inmediato para que la transición sea transparente
    if(window.hidePreloader) window.hidePreloader();

    try {
        const res2 = await fetch('/api/v1/noticias/' + encodeURIComponent(slug));
        const data2 = await res2.json();
        let article = data2 && data2.noticia ? data2.noticia : null;
        let relacionadas = data2 && Array.isArray(data2.relacionadas) ? data2.relacionadas : [];

        if (!article) {
            const res = await fetch('/api/v1/feed');
            const data = await res.json();
            const allArticles = [data.noticiaPrincipal, ...data.noticiasSecundarias].filter(Boolean);
            article = allArticles.find(a => a.slug === slug);
        }

        if (article) {
            renderArticleDetail(article, relacionadas);
        } else {
            console.error('❌ Noticia no encontrada.');
            window.location.href = '/';
        }
    } catch (e) { 
        console.error('Error en routing:', e);
    }
}

function renderArticleDetail(noticia, relacionadas = []) {
    document.title = `${noticia.title || 'Noticia'} | Intlax`;
    // Prevención estricta de desbordamiento horizontal en la vista de nota
    window.scrollTo(0, 0);
    document.body.style.overflowX = 'hidden';
    document.documentElement.style.overflowX = 'hidden';
    document.body.style.overflowY = 'auto';
    document.documentElement.style.overflowY = 'auto';
    document.body.style.height = 'auto';
    document.documentElement.style.height = 'auto';
    
    // Ocultar elementos globales y limpiar modales residuales
    document.querySelectorAll('.top-bar, .top-nav, .bottom-nav, .modal-overlay, .full-modal').forEach(el => {
        el.style.display = 'none';
        el.classList.add('hidden');
    });

    const mainContainer = document.querySelector('main') || document.body;
    mainContainer.style.padding = '0';
    mainContainer.style.width = '100%';
    mainContainer.style.maxWidth = '100%';
    mainContainer.style.overflowX = 'clip';

    window.__currentArticleGallery = [
        { url: noticia.imageUrl, caption: noticia.portadaCaption || noticia.title },
        ...((Array.isArray(noticia.galeria) ? noticia.galeria : []).map(item => (
            typeof item === 'string' ? { url: item, caption: '' } : { url: item.url, caption: item.caption || '' }
        )))
    ];
    
    const pct = Math.round((noticia.puntuacion || 3) / 5 * 100);
    const barCol = (noticia.puntuacion || 3) >= 4 ? '#22C55E' : '#FFCC00';

    mainContainer.innerHTML = `
        <div class="news-page-container" style="background:var(--bg-main); width:100%; max-width:820px; margin:0 auto; min-height:100vh; height:auto; position:relative; z-index:9000; padding-bottom:100px; display:block; overflow-x:clip; box-sizing:border-box;">
            <nav style="padding:14px 16px; background:rgba(18,18,18,0.95); backdrop-filter:blur(15px); position:sticky; top:0; border-bottom:1px solid #333; display:flex; align-items:center; z-index:9001;">
                <a href="/" style="color:#fff; font-size:32px; text-decoration:none; display:flex; align-items:center;"><i class='bx bx-chevron-left'></i></a>
                <span style="font-weight:800; font-size:18px; margin-left:8px;">Noticia en Vivo</span>
            </nav>
            
            <figure style="margin:0; background:#111113; border-bottom:1px solid #2C2C2E; width:100%; overflow:hidden;">
                <img src="${noticia.imageUrl}" alt="${escapeAttr(noticia.portadaCaption || noticia.title)}" onclick="window.openGalleryLightbox(0)" style="width:100%; height:auto; max-height:78vh; object-fit:contain; display:block; margin:0 auto; cursor:zoom-in; background:#111113;" onerror="this.src='/img/placeholder-noticia.jpg';">
                ${noticia.portadaCaption ? `<figcaption style="padding:10px 18px; font-size:13px; line-height:1.45; color:#A1A1A6;">${escapeAttr(noticia.portadaCaption)}</figcaption>` : ''}
            </figure>
            <div style="padding:20px 18px; color:#fff; width:100%; max-width:100%; min-width:0; box-sizing:border-box; overflow-wrap:anywhere;">
                <nav aria-label="Breadcrumb" style="font-size:12px; color:#8E8E93; margin-bottom:12px; display:flex; flex-wrap:wrap; align-items:center; gap:6px; max-width:100%;">
                    <a href="/" style="color:var(--accent); text-decoration:none; font-weight:600;">Inicio</a>
                    <span>›</span>
                    ${noticia.municipio_tag && noticia.municipio_tag !== 'OTRO'
                        ? `<a href="/municipio/${slugifyMunicipio(noticia.municipio_tag)}" style="color:#ccc; text-decoration:none;">${escapeAttr(noticia.municipio_tag)}</a><span>›</span>`
                        : ''}
                    <span style="color:#666; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; max-width:200px;">${escapeAttr(noticia.title)}</span>
                </nav>
                <div style="display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:8px; margin-bottom:12px;">
                    <span style="color:var(--accent); font-weight:800; font-size:12px; text-transform:uppercase; letter-spacing:1.5px;">${escapeAttr(noticia.source || 'Intlax')}</span>
                    <div style="color:#8E8E93; font-size:12px;">
                        <span>Por ${escapeAttr(noticia.autor || noticia.source || 'Redacción Intlax')}</span> •
                        <time>${noticia.fecha_publicacion ? new Date(noticia.fecha_publicacion).toLocaleDateString('es-MX', { year: 'numeric', month: 'short', day: 'numeric' }) : (noticia.time || 'Hoy')}</time>
                    </div>
                </div>
                <h1 style="font-size:26px; font-weight:800; margin-bottom:20px; line-height:1.22; letter-spacing:-0.4px; overflow-wrap:anywhere;">${escapeAttr(noticia.title)}</h1>
                <div style="color:var(--text-sec); font-size:17px; margin-bottom:26px; line-height:1.8; overflow-wrap:anywhere;">
                    ${formatEditorialHtml(noticia.summary || '')}
                </div>
                ${(Array.isArray(noticia.galeria) && noticia.galeria.length > 0) ? `
                <section aria-label="Galería de fotos" style="margin:0 0 32px 0; width:100%; max-width:100%; overflow:hidden;">
                    <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:12px;">
                        <h2 style="font-size:18px; font-weight:800; color:var(--accent); margin:0; display:flex; align-items:center; gap:8px;"><i class='bx bx-images'></i> Galería del evento</h2>
                        <span id="carousel-counter" style="font-size:12px; font-weight:700; color:#FFCC00; background:rgba(255,204,0,0.12); border:1px solid rgba(255,204,0,0.35); padding:4px 10px; border-radius:999px;">1 / ${noticia.galeria.length}</span>
                    </div>
                    <div style="position:relative; width:100%; max-width:100%;">
                        <button type="button" aria-label="Foto anterior" onclick="window.moveArticleCarousel(-1)" style="position:absolute; left:8px; top:42%; transform:translateY(-50%); z-index:5; width:38px; height:38px; border-radius:50%; border:1px solid rgba(255,204,0,0.5); background:rgba(12,12,14,0.85); color:#FFCC00; font-size:22px; display:flex; align-items:center; justify-content:center; cursor:pointer; backdrop-filter:blur(6px);"><i class='bx bx-chevron-left'></i></button>
                        <button type="button" aria-label="Foto siguiente" onclick="window.moveArticleCarousel(1)" style="position:absolute; right:8px; top:42%; transform:translateY(-50%); z-index:5; width:38px; height:38px; border-radius:50%; border:1px solid rgba(255,204,0,0.5); background:rgba(12,12,14,0.85); color:#FFCC00; font-size:22px; display:flex; align-items:center; justify-content:center; cursor:pointer; backdrop-filter:blur(6px);"><i class='bx bx-chevron-right'></i></button>
                        <div id="article-carousel-track" onscroll="window.syncArticleCarouselCounter()" style="display:flex; align-items:center; gap:14px; width:100%; max-width:100%; overflow-x:auto; scroll-snap-type:x mandatory; scroll-behavior:smooth; padding-bottom:8px; -webkit-overflow-scrolling:touch; scrollbar-width:none; box-sizing:border-box;">
                            ${noticia.galeria.map((item, idx) => {
                                const url = typeof item === 'string' ? item : item.url;
                                const caption = typeof item === 'string' ? '' : (item.caption || '');
                                return `<figure data-slide-idx="${idx}" style="flex:0 0 92%; max-width:560px; scroll-snap-align:center; margin:0; background:#141416; border:1px solid rgba(255,204,0,0.28); border-radius:16px; overflow:hidden; box-shadow:0 8px 24px rgba(0,0,0,0.35);">
                                    <div onclick="window.openGalleryLightbox(${idx + 1})" style="display:flex; align-items:center; justify-content:center; position:relative; background:#111113; cursor:zoom-in;">
                                        <img src="${safeUrl(url)}" alt="${escapeAttr(caption || `${noticia.title} - Foto ${idx + 2}`)}" loading="lazy" style="width:100%; height:auto; max-height:65vh; object-fit:contain; display:block; margin:0 auto;" onerror="this.closest('figure').style.display='none';">
                                        <span style="position:absolute; top:10px; right:10px; background:rgba(0,0,0,0.68); color:#fff; font-size:11px; font-weight:700; padding:3px 9px; border-radius:999px;"><i class='bx bx-expand'></i> Ampliar</span>
                                    </div>
                                    ${caption ? `<figcaption style="padding:12px 14px; font-size:13px; line-height:1.45; color:#E5E5EA; border-top:1px solid rgba(255,204,0,0.18);">${escapeAttr(caption)}</figcaption>` : ''}
                                </figure>`;
                            }).join('')}
                        </div>
                        <div style="display:flex; justify-content:center; gap:6px; margin-top:8px;">
                            ${noticia.galeria.map((_, idx) => `<button type="button" aria-label="Ir a foto ${idx + 1}" class="carousel-dot" data-dot-idx="${idx}" onclick="window.goToArticleSlide(${idx})" style="width:${idx === 0 ? '20px' : '8px'}; height:8px; border-radius:999px; border:none; background:${idx === 0 ? '#FFCC00' : '#48484A'}; padding:0; cursor:pointer; transition:all 0.2s;"></button>`).join('')}
                        </div>
                    </div>
                </section>` : ''}
                
                ${(noticia.link && !String(noticia.link).includes('intlax.com')) ? `<a href="${safeUrl(noticia.link)}" target="_blank" rel="noopener noreferrer" class="btn-primary" style="width:100%; display:block; text-align:center; text-decoration:none; border:none; margin-bottom:15px; padding:18px; font-size:17px; border-radius:15px; box-shadow:0 10px 30px rgba(255,204,0,0.2); color:#000; font-weight:800; box-sizing:border-box;">VER NOTA COMPLETA</a>` : ''}
                
                <div style="display:grid; grid-template-columns: 1fr 1fr; gap:12px; margin-bottom:20px;">
                    <button onclick="shareArticle('${(noticia.title || '').replace(/'/g, "\\\\'")}', window.location.origin + '/noticias/${noticia.slug}')" class="btn-secondary" style="display:flex; align-items:center; justify-content:center; gap:8px; padding:15px; border-radius:12px; font-size:15px; font-weight:700;">
                        <i class='bx bx-share-alt'></i> Compartir
                    </button>
                    <button id="save-btn-${noticia.id}" onclick="toggleFavorite('${noticia.id}')" class="btn-secondary" style="display:flex; align-items:center; justify-content:center; gap:8px; padding:15px; border-radius:12px; font-size:15px; font-weight:700;">
                        <i class='bx bx-bookmark'></i> Guardar
                    </button>
                </div>

                <a href="https://chat.whatsapp.com/KucaGJLrk0gLpxWjpxQV5E?s=sh&p=i&iam=2" target="_blank" rel="noopener noreferrer" style="display:flex; align-items:center; gap:12px; background:linear-gradient(135deg, rgba(37,211,102,0.12) 0%, rgba(28,28,30,0.95) 100%); border:1px solid rgba(37,211,102,0.35); border-radius:14px; padding:12px 16px; margin-bottom:24px; text-decoration:none; color:#fff;">
                    <i class='bx bxl-whatsapp' style="font-size:26px; color:#25D366; flex-shrink:0;"></i>
                    <div style="flex:1; min-width:0;">
                        <div style="font-size:13px; font-weight:800; color:#fff;">Únete a la comunidad en WhatsApp</div>
                        <div style="font-size:11px; color:#A1A1AA;">Entérate al instante de las noticias de Tlaxcala</div>
                    </div>
                    <span style="font-size:11px; font-weight:800; color:#25D366; white-space:nowrap;">Unirme ›</span>
                </a>

                <div class="card" style="margin-bottom:25px; padding:25px; background:#1C1C1E; border-radius:20px; border:1px solid #333;">
                    <h3 style="font-size:19px; font-weight:800; margin-bottom:10px; display:flex; align-items:center; gap:10px;"><i class='bx bxs-check-shield' style="color:var(--accent); font-size:24px;"></i> Confiabilidad Ciudadana</h3>
                    <p style="font-size:13px; color:var(--text-sec); margin-bottom:15px;">Pulsa una barra para calificar la nota:</p>
                    <div class="battery-container">
                        <div class="battery-bar" id="battery-rating" data-value="${(noticia.votos_totales > 0 && noticia.puntuacion > 0) ? Math.round(noticia.puntuacion) : 0}">
                            <div class="battery-segment" onclick="votarApp('${noticia.id}', 1)"></div>
                            <div class="battery-segment" onclick="votarApp('${noticia.id}', 2)"></div>
                            <div class="battery-segment" onclick="votarApp('${noticia.id}', 3)"></div>
                            <div class="battery-segment" onclick="votarApp('${noticia.id}', 4)"></div>
                            <div class="battery-segment" onclick="votarApp('${noticia.id}', 5)"></div>
                        </div>
                        <div class="battery-label">
                            <span>Poca Confianza</span>
                            <span>Alta Confianza</span>
                        </div>
                        <span class="battery-value-text" id="battery-status">${(noticia.votos_totales > 0 && noticia.puntuacion > 0) ? `${Number(noticia.puntuacion).toFixed(1)} de 5 Estrellas (${noticia.votos_totales} ${noticia.votos_totales === 1 ? 'voto' : 'votos'})` : 'Sin calificar aún — ¡sé el primero en votar!'}</span>
                    </div>
                </div>

                <div class="card" style="padding:25px; background:#1C1C1E; border-radius:20px; border:1px solid #333; margin-bottom:25px;">
                    <h3 style="font-size:19px; font-weight:800; margin-bottom:18px; display:flex; align-items:center; gap:10px;"><i class='bx bxs-group' style="color:var(--accent); font-size:24px;"></i> Comunidad</h3>
                    <div id="comments-router-box">
                        <p style="color:#666; font-size:14px; text-align:center; padding:20px;">Cargando opiniones...</p>
                    </div>
                    <div style="margin-top:20px; border-top:1px solid #333; padding-top:20px;">
                        <textarea id="nc-router" style="width:100%; background:#121212; border:1px solid #444; border-radius:12px; color:#fff; padding:15px; font-family:inherit; box-sizing:border-box;" placeholder="¿Qué opinas sobre esto?" rows="3"></textarea>
                        <button onclick="postCommentApp('${noticia.id}')" style="width:100%; background:var(--accent); border:none; padding:15px; border-radius:12px; font-weight:800; margin-top:15px; cursor:pointer;">Publicar opinión</button>
                    </div>
                </div>

                ${relacionadas && relacionadas.length > 0 ? `
                <section aria-label="Noticias relacionadas" style="margin-top:25px;">
                    <h2 style="font-size:18px; font-weight:800; margin-bottom:14px; color:#fff;">Noticias relacionadas</h2>
                    <div style="display:grid; gap:12px;">
                        ${relacionadas.map(rel => `
                            <a href="/noticias/${rel.slug}" style="display:flex; gap:12px; align-items:center; background:#1C1C1E; border:1px solid #2C2C2E; border-radius:14px; padding:10px; text-decoration:none; color:#fff;">
                                <img src="${rel.imageUrl}" alt="${escapeAttr(rel.title)}" loading="lazy" decoding="async" style="width:96px; height:auto; max-height:80px; object-fit:contain; background:#111113; border-radius:10px; flex-shrink:0;" onerror="this.onerror=null; this.src='/img/placeholder-noticia.jpg';">
                                <div style="min-width:0;">
                                    <span style="font-size:11px; color:var(--accent); font-weight:700; text-transform:uppercase;">${escapeAttr(rel.source || 'Intlax')}</span>
                                    <h3 style="font-size:14px; font-weight:700; line-height:1.3; margin:4px 0 0 0; color:#fff;">${escapeAttr(rel.title)}</h3>
                                </div>
                            </a>
                        `).join('')}
                    </div>
                </section>
                ` : ''}
            </div>
        </div>
    `;
    fetchCommentsForRouter(noticia.id);
    
    // LIBERACIÓN: Quitar preloader al finalizar el dibujo
    setTimeout(() => {
        if(window.hidePreloader) window.hidePreloader();
    }, 100);
}

async function votarApp(noticiaId, puntos) {
    try {
        const r = await fetch('/api/v1/valorar', {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({noticia_id: noticiaId, puntos: puntos})
        });
        const data = await r.json();
        if(r.ok){
            const avg = parseFloat(data.promedio || 0);
            const total = Number(data.total || 0);
            document.getElementById('battery-rating').setAttribute('data-value', Math.round(avg));
            document.getElementById('battery-status').innerText = `${avg.toFixed(1)} de 5 Estrellas (${total} ${total === 1 ? 'voto' : 'votos'})`;
            alert(data.actualizado ? '¡Tu calificación fue actualizada!' : '¡Gracias por tu voto ciudadano!');
        } else {
            alert(data.error || 'No se pudo registrar tu voto.');
        }
    } catch (e) { console.error('Error al votar:', e); }
}
window.votarApp = votarApp;

async function postCommentApp(noticiaId) {
    const t = document.getElementById('nc-router').value;
    if(!t) return;
    try {
        const r = await fetch('/api/v1/comentar', {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({noticia_id: noticiaId, comentario: t})
        });
        if(r.ok) {
            document.getElementById('nc-router').value = '';
            fetchCommentsForRouter(noticiaId);
        }
    } catch (e) { console.error('Error al comentar:', e); }
}
window.postCommentApp = postCommentApp;

function shareArticle(title, url) {
    if (navigator.share) {
        navigator.share({
            title: title,
            url: url
        }).then(() => console.log('Compartido con éxito'))
          .catch((error) => console.log('Error compartiendo', error));
    } else {
        navigator.clipboard.writeText(url).then(() => {
            alert('Enlace copiado al portapapeles');
        });
    }
}

async function toggleFavorite(noticiaId) {
    try {
        const r = await fetch('/api/v1/favoritos', {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({noticia_id: noticiaId})
        });
        const data = await r.json();
        if(r.ok) {
            const btn = document.getElementById(`save-btn-${noticiaId}`);
            if(data.saved) {
                btn.style.color = 'var(--accent)';
                btn.innerHTML = `<i class='bx bxs-bookmark'></i> Guardado`;
            } else {
                btn.style.color = '';
                btn.innerHTML = `<i class='bx bx-bookmark'></i> Guardar`;
            }
        } else {
            alert(data.error === 'Login necesario' ? 'Inicia sesión para guardar' : data.error);
        }
    } catch (e) { console.error('Error al guardar:', e); }
}

async function fetchCommentsForRouter(noticiaId) {
    try {
        const res = await fetch('/api/v1/comentarios?noticia_id=' + noticiaId);
        const comments = await res.json();
        const box = document.getElementById('comments-router-box');
        if (box && comments && comments.length) {
            let html = '';
            comments.forEach(c => {
                html += `
                    <div style="background:#252527; padding:12px; border-radius:12px; margin-bottom:12px; border-left:3px solid var(--accent);">
                        <div style="display:flex; align-items:center; gap:8px; font-weight:700; font-size:13px; margin-bottom:4px;">
                            <img src="${safeUrl(c.foto_perfil, '/favicon.png')}" alt="Avatar" style="width:22px; height:22px; border-radius:50%;">
                            <span>${escapeAttr(c.usuario_nombre || 'Ciudadano Anónimo')}</span>
                        </div>
                        <p style="font-size:14px; color:#ddd; margin:0;">${escapeAttr(c.comentario)}</p>
                    </div>
                `;
            });
            box.innerHTML = html;
        } else if(box) {
            box.innerHTML = '<p style="color:#666; font-size:14px; text-align:center; padding:10px;">¡Sé el primero en comentar!</p>';
        }
    } catch (e) { console.error('Error cargando comentarios routing:', e); }
}

async function checkUserSession() {
    try {
        const response = await fetch('/api/v1/user-status');
        const user = await response.json();
        const container = document.getElementById('user-auth-container');
        if (user && user.id) {
            const avatar = safeUrl(user.foto_perfil || '/img/logo-circle.png', '/img/logo-circle.png');
            container.innerHTML = `<img src="${avatar}" alt="${escapeAttr(user.nombre || 'Perfil')}" style="width:32px;height:32px;border-radius:50%;border:2px solid var(--accent);object-fit:cover;cursor:pointer;" onclick="document.getElementById('nav-profile')?.click()">`;
        } else {
            container.innerHTML = `<i class='bx bxs-user-circle' style="font-size: 32px; color: var(--text-sec); cursor:pointer;" title="Iniciar sesión" onclick="document.getElementById('nav-profile')?.click()"></i>`;
        }
    } catch (e) {}
}

// La lógica de ubicación automática ha sido eliminada en v2.1 para favorecer el Radar Premium bajo demanda.

function setupGeoButton() {
    const btn = document.getElementById('btn-geo-activate');
    if (btn) {
        btn.addEventListener('click', () => {
            btn.innerHTML = "<i class='bx bx-loader-alt bx-spin'></i> Obteniendo ubicación...";
            getLocationAndFetch();
        });
    }
}

function getLocationAndFetch() {
    const btn = document.getElementById('btn-geo-activate');
    if (navigator.geolocation) {
        navigator.geolocation.getCurrentPosition(
            (position) => {
                const lat = position.coords.latitude;
                const lng = position.coords.longitude;
                if (btn) {
                    btn.innerHTML = "<i class='bx bxs-map-pin' style='color:var(--accent);'></i> Noticias cercanas activas";
                    btn.style.background = "rgba(255,204,0,0.1)";
                    btn.style.borderColor = "var(--accent)";
                }
                fetchNews('?lat=' + lat + '&lng=' + lng);
            },
            () => {
                if (btn) btn.innerHTML = "<i class='bx bx-compass'></i> Ver noticias cerca de mí";
                fetchNews();
            }
        );
    } else {
        fetchNews();
    }
}

async function fetchNews(params = '') {
    try {
        const response = await fetch('/api/v1/feed' + params);
        if (!response.ok) throw new Error('Error en el servidor');
        const data = await response.json();
        
        const noticiasRaw = data.noticiasSecundarias || [];
        const principal = data.noticiaPrincipal || noticiasRaw[0];
        const secundarias = data.noticiaPrincipal ? noticiasRaw : noticiasRaw.slice(1);
        
        globalArticles = principal ? [principal, ...secundarias] : secundarias;
        
        // Carrusel principal: hasta 3 noticias destacadas
        const heroArticles = globalArticles.slice(0, 3);
        // Últimas noticias: siempre mostramos todas las notas recientes (evita pantalla vacía)
        const feedArticles = globalArticles;
        // Lo más visto: desde la API o ordenado por vistas
        const mostViewed = Array.isArray(data.loMasVisto) && data.loMasVisto.length > 0
            ? data.loMasVisto
            : [...globalArticles].sort((a, b) => (b.views || b.vistas || 0) - (a.views || a.vistas || 0)).slice(0, 6);

        renderHeroCarousel(heroArticles);
        renderFeed(feedArticles);
        renderMostViewed(mostViewed);
        attachClickBindings();

        // Ocultar preloader con clase suave
        const preloader = document.getElementById('preloader');
        if(preloader) preloader.classList.add('preloader-hidden');
    } catch (err) {
        console.error('Error cargando noticias:', err);
    }
}

function stripEditorialMarkers(text) {
    return String(text || '')
        .replace(/\[\[FOTO:[^\]]+\]\]/g, ' ')
        .replace(/(^|\n)\s*(##|>)\s+/g, '$1')
        .replace(/\*\*([^*]+)\*\*/g, '$1')
        .replace(/\s+/g, ' ')
        .trim();
}

function renderHeroCarousel(noticias) {
    const heroContainer = document.getElementById('hero-container');
    if(!heroContainer) return;
    if(!noticias || noticias.length === 0 || !noticias[0]) {
        heroContainer.innerHTML = '<div style="padding:20px; color:#666;">Cargando carrusel...</div>';
        return;
    }
    
    const validas = noticias.filter(n => n && n.title);
    
    let carouselHTML = '';
    validas.forEach(noticia => {
        const imgSrc = noticia.imageUrl || '/img/placeholder-noticia.jpg';
        const safeTitle = escapeAttr(noticia.title);
        const excerpt = stripEditorialMarkers(noticia.summary || '').slice(0, 120);
        carouselHTML += `
            <a href="/noticias/${noticia.slug}" class="hero-card-link" style="text-decoration:none; color:inherit;">
                <div class="hero-card" data-id="${noticia.id}">
                    <div class="hero-card-inner">
                        <div class="hero-img-wrapper">
                            <img src="${safeUrl(imgSrc)}" alt="${safeTitle}" loading="eager" decoding="async" onerror="this.onerror=null; this.src='/img/placeholder-noticia.jpg';">
                        </div>
                        <div class="hero-body">
                            <div class="hero-meta">
                                <span class="tag">${escapeAttr(noticia.municipio_tag && noticia.municipio_tag !== 'OTRO' ? `${noticia.source || 'Intlax'} · ${noticia.municipio_tag}` : (noticia.source || 'Intlax'))}</span>
                                <span style="background:rgba(255,204,0,0.16); color:var(--accent); padding:2px 8px; border-radius:10px; font-size:10px; font-weight:800; display:flex; align-items:center; gap:3px;">
                                    <i class='bx bxs-star'></i> ${(noticia.votos_totales > 0 && noticia.puntuacion > 0) ? Number(noticia.puntuacion).toFixed(1) : '—'}
                                </span>
                            </div>
                            <h2 class="hero-title">${safeTitle}</h2>
                            ${excerpt ? `<p class="news-excerpt">${escapeAttr(excerpt)}…</p>` : ''}
                        </div>
                    </div>
                </div>
            </a>
        `;
    });
    
    heroContainer.innerHTML = carouselHTML;
}

function renderFeed(noticias) {
    const feedContainer = document.getElementById('feed-container');
    if(!feedContainer) return;
    if(!noticias || noticias.length === 0) {
        feedContainer.innerHTML = '<div style="padding:20px; color:#8E8E93;">Aún no hay noticias publicadas.</div>';
        return;
    }
    let feedHTML = '';
    
    noticias.forEach((noticia, index) => {
        const imgSrc = noticia.imageUrl || '/img/placeholder-noticia.jpg';
        const safeTitle = escapeAttr(noticia.title || noticia.titulo || noticia.source || 'Noticia');
        const excerpt = stripEditorialMarkers(noticia.summary || '').slice(0, 140);
        const dateLabel = noticia.fecha_publicacion
            ? new Date(noticia.fecha_publicacion).toLocaleDateString('es-MX', { day: 'numeric', month: 'short' })
            : (noticia.time || 'Hoy');
        feedHTML += `
            <a href="/noticias/${noticia.slug}" class="news-card-link" style="text-decoration:none; color:inherit; display:block; min-width:0;">
                <article class="news-card" data-id="${noticia.id}" style="animation-delay: ${index * 0.04}s">
                    <div class="news-thumb-wrap">
                        <img class="news-thumb" loading="lazy" decoding="async" src="${safeUrl(imgSrc)}" alt="${safeTitle}" onerror="this.onerror=null; this.src='/img/placeholder-noticia.jpg';">
                    </div>
                    <div class="news-info" style="min-width:0; flex:1;">
                        <div class="news-meta" style="justify-content:space-between; width:100%; margin-bottom:4px;">
                            <span style="color:var(--accent); font-weight:800; text-transform:uppercase;">${escapeAttr(noticia.categoria_impacto || noticia.source || 'Intlax')}</span>
                            <span>${escapeAttr(dateLabel)}</span>
                        </div>
                        <h3 class="news-title">${safeTitle}</h3>
                        ${excerpt ? `<p class="news-excerpt">${escapeAttr(excerpt)}…</p>` : ''}
                        <div class="news-bottom">
                            <div class="news-meta" style="display:flex; align-items:center; gap:10px;">
                                <span style="display:flex; align-items:center; gap:3px; color:var(--accent); font-weight:800;"><i class='bx bxs-star'></i> ${(noticia.votos_totales > 0 && noticia.puntuacion > 0) ? Number(noticia.puntuacion).toFixed(1) : '—'}</span>
                                <span>${noticia.municipio_tag && noticia.municipio_tag !== 'OTRO' ? escapeAttr(noticia.municipio_tag) : `${noticia.views || 0} lecturas`}</span>
                            </div>
                            <div class="news-actions">
                                <i class='bx bx-share-alt' onclick="event.preventDefault(); event.stopPropagation(); shareArticle('${(noticia.title || '').replace(/'/g, "\\\\'")}', window.location.origin + '/noticias/${noticia.slug}')"></i>
                            </div>
                        </div>
                    </div>
                </article>
            </a>
        `;
    });
    
    feedContainer.innerHTML = feedHTML;
}

function renderMostViewed(noticias) {
    const container = document.getElementById('most-viewed-container');
    if(!container) return;
    if(!noticias || noticias.length === 0) {
        container.innerHTML = '<div style="padding:12px 0; color:#8E8E93;">Sin datos de lectura todavía.</div>';
        return;
    }
    container.innerHTML = noticias.map((noticia, idx) => {
        const imgSrc = noticia.imageUrl || '/img/placeholder-noticia.jpg';
        const safeTitle = escapeAttr(noticia.title || noticia.titulo || 'Noticia');
        const views = Number(noticia.views || noticia.vistas || 0);
        return `
            <a href="/noticias/${noticia.slug}" class="most-viewed-item">
                <span class="most-viewed-rank">${String(idx + 1).padStart(2, '0')}</span>
                <img class="most-viewed-thumb" loading="lazy" decoding="async" src="${safeUrl(imgSrc)}" alt="${safeTitle}" onerror="this.onerror=null; this.src='/img/placeholder-noticia.jpg';">
                <div class="most-viewed-info">
                    <div class="news-meta">
                        <span style="color:var(--accent); font-weight:800; text-transform:uppercase;">${escapeAttr(noticia.categoria_impacto || 'Intlax')}</span>
                        <span>${views} ${views === 1 ? 'lectura' : 'lecturas'}</span>
                    </div>
                    <h3>${safeTitle}</h3>
                </div>
            </a>
        `;
    }).join('');
}

function attachClickBindings() {
    // Ya no es estrictamente necesario por los links nativos, 
    // pero lo dejamos como respaldo para cualquier acción extra futura
    console.log('✅ Navegación nativa activada');
}

function setupBottomNav() {
    const homeBtn = document.getElementById('nav-home');
    const searchBtn = document.getElementById('nav-search');
    const profileBtn = document.getElementById('nav-profile');
    const forosBtn = document.getElementById('nav-foros');
    const denunciasBtn = document.getElementById('nav-denuncias');

    const feedView = document.getElementById('feed-view');
    const searchView = document.getElementById('search-view');
    const profileView = document.getElementById('profile-view');

    function showView(viewId) {
        // Ocultar todas
        feedView.classList.add('hidden');
        searchView.classList.add('hidden');
        profileView.classList.add('hidden');
        document.getElementById('foros-view').classList.add('hidden');
        document.getElementById('denuncias-view').classList.add('hidden');
        
        // Quitar activos de botones
        [homeBtn, searchBtn, profileBtn, forosBtn, denunciasBtn].forEach(btn => btn?.classList.remove('active'));

        // Mostrar seleccionada
        if (viewId === 'home') {
            feedView.classList.remove('hidden');
            homeBtn.classList.add('active');
        } else if (viewId === 'search') {
            searchView.classList.remove('hidden');
            searchBtn.classList.add('active');
            // Cargar municipios si no están cargados
            renderMunicipalities();
            // Si no hay búsqueda, mostramos los municipios
            const input = document.getElementById('input-busqueda');
            if(input && input.value.length === 0) {
                document.getElementById('municipios-section')?.classList.remove('hidden');
                document.getElementById('contenedor-resultados-busqueda').innerHTML = '';
            }
        } else if (viewId === 'profile') {
            profileView.classList.remove('hidden');
            profileBtn.classList.add('active');
            renderProfileView();
        } else if (viewId === 'foros') {
            document.getElementById('foros-view').classList.remove('hidden');
            forosBtn.classList.add('active');
            renderForosView();
            loadIntlaxTV(); // Carga de señal HLS 24/7 bajo demanda
        } else if (viewId === 'denuncias') {
            document.getElementById('denuncias-view').classList.remove('hidden');
            denunciasBtn.classList.add('active');
            if (typeof window.loadPublicDenuncias === 'function') window.loadPublicDenuncias();
        }
    }

    homeBtn.addEventListener('click', () => showView('home'));
    searchBtn.addEventListener('click', () => showView('search'));
    profileBtn.addEventListener('click', () => showView('profile'));
    forosBtn.addEventListener('click', () => showView('foros'));
    denunciasBtn.addEventListener('click', () => showView('denuncias'));

    const inputBusqueda = document.getElementById('input-busqueda');
    inputBusqueda.addEventListener('input', (e) => {
        const term = e.target.value;
        const municipiosSection = document.getElementById('municipios-section');
        const searchResults = document.getElementById('contenedor-resultados-busqueda');

        if (term.length === 0) {
            municipiosSection?.classList.remove('hidden');
            if(searchResults) searchResults.innerHTML = '';
        } else {
            municipiosSection?.classList.add('hidden');
        }

        if (searchDebounceTimeout) clearTimeout(searchDebounceTimeout);
        searchDebounceTimeout = setTimeout(() => {
            executeSearch(term);
        }, 300);
    });

    // Premium Geo-Search Listener
    const btnGeoPremium = document.getElementById('btn-geo-search-premium');
    if (btnGeoPremium) {
        btnGeoPremium.addEventListener('click', () => {
            triggerGeoSearch();
        });
    }
}

window.switchAuthTab = (tab) => {
    document.querySelectorAll('.auth-tab').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.tab === tab);
    });
    document.getElementById('auth-login-form')?.classList.toggle('hidden', tab !== 'login');
    document.getElementById('auth-register-form')?.classList.toggle('hidden', tab !== 'register');
    ['auth-login-error', 'auth-register-error'].forEach(id => {
        const el = document.getElementById(id);
        if (el) { el.classList.add('hidden'); el.textContent = ''; }
    });
};

window.toggleAuthPassword = (inputId, btn) => {
    const inp = document.getElementById(inputId);
    if (!inp) return;
    const isPass = inp.type === 'password';
    inp.type = isPass ? 'text' : 'password';
    if (btn) btn.innerHTML = `<i class='bx ${isPass ? 'bx-hide' : 'bx-show'}'></i>`;
};

window.submitLocalLogin = async (e) => {
    e.preventDefault();
    const errBox = document.getElementById('auth-login-error');
    const btn = document.getElementById('auth-login-submit');
    if (errBox) { errBox.classList.add('hidden'); errBox.textContent = ''; }
    const identifier = document.getElementById('auth-login-id')?.value.trim() || '';
    const password = document.getElementById('auth-login-pass')?.value || '';
    if (btn) { btn.disabled = true; btn.innerHTML = "<i class='bx bx-loader-alt bx-spin'></i> Entrando..."; }
    try {
        const res = await fetch('/api/v1/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ identifier, password })
        });
        const data = await res.json();
        if (!res.ok) {
            if (errBox) { errBox.textContent = data.error || 'Credenciales incorrectas.'; errBox.classList.remove('hidden'); }
            return;
        }
        await checkUserSession();
        await renderProfileView();
    } catch {
        if (errBox) { errBox.textContent = 'Error de conexión. Intenta de nuevo.'; errBox.classList.remove('hidden'); }
    } finally {
        if (btn) { btn.disabled = false; btn.innerHTML = "<i class='bx bx-log-in'></i> Iniciar sesión"; }
    }
};

window.submitLocalRegister = async (e) => {
    e.preventDefault();
    const errBox = document.getElementById('auth-register-error');
    const btn = document.getElementById('auth-register-submit');
    if (errBox) { errBox.classList.add('hidden'); errBox.textContent = ''; }
    const payload = {
        nombre: document.getElementById('auth-reg-nombre')?.value.trim() || '',
        username: document.getElementById('auth-reg-username')?.value.trim() || '',
        email: document.getElementById('auth-reg-email')?.value.trim() || '',
        password: document.getElementById('auth-reg-pass')?.value || '',
        passwordConfirm: document.getElementById('auth-reg-pass2')?.value || ''
    };
    if (payload.password !== payload.passwordConfirm) {
        if (errBox) { errBox.textContent = 'Las contraseñas no coinciden.'; errBox.classList.remove('hidden'); }
        return;
    }
    if (btn) { btn.disabled = true; btn.innerHTML = "<i class='bx bx-loader-alt bx-spin'></i> Creando cuenta..."; }
    try {
        const res = await fetch('/api/v1/auth/register', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
        const data = await res.json();
        if (!res.ok) {
            if (errBox) { errBox.textContent = data.error || 'No se pudo crear la cuenta.'; errBox.classList.remove('hidden'); }
            return;
        }
        await checkUserSession();
        await renderProfileView();
    } catch {
        if (errBox) { errBox.textContent = 'Error de conexión. Intenta de nuevo.'; errBox.classList.remove('hidden'); }
    } finally {
        if (btn) { btn.disabled = false; btn.innerHTML = "<i class='bx bx-user-plus'></i> Crear cuenta"; }
    }
};

window.logoutLocalUser = async () => {
    try {
        await fetch('/api/v1/auth/logout', { method: 'POST' });
    } catch {}
    await checkUserSession();
    await renderProfileView();
};

async function renderProfileView() {
    const container = document.getElementById('profile-content');
    container.innerHTML = `<div style="text-align:center; padding:50px;"><p>Cargando perfil...</p></div>`;

    try {
        const response = await fetch('/api/v1/user-status');
        const user = await response.json();

        if (user && user.id) {
            // Cargar favoritos
            const favRes = await fetch('/api/v1/favoritos');
            const favoritos = favRes.ok ? await favRes.json() : [];
            const avatar = safeUrl(user.foto_perfil || '/img/logo-circle.png', '/img/logo-circle.png');

            container.innerHTML = `
                <div class="profile-card">
                    <img src="${avatar}" alt="${escapeAttr(user.nombre || 'Usuario')}" style="width:100px; height:100px; border-radius:50%; border:4px solid var(--accent); margin-bottom:16px; object-fit:cover;">
                    <h2 style="font-size:24px; font-weight:800; margin-bottom:4px;">${escapeAttr(user.nombre || 'Usuario Intlax')}</h2>
                    ${user.username ? `<p style="color:var(--accent); font-size:13px; font-weight:700; margin:0 0 4px 0;">@${escapeAttr(user.username)}</p>` : ''}
                    <p style="color:var(--text-sec); margin-bottom:22px; font-size:14px;">${escapeAttr(user.email || '')}</p>
                    
                    <div class="profile-stats">
                        <div class="stat-box">
                            <span class="stat-value">${user.puntos_reputacion || 0}</span>
                            <span class="stat-label">Puntos</span>
                        </div>
                        <div class="stat-box">
                            <span class="stat-value">${favoritos.length}</span>
                            <span class="stat-label">Guardadas</span>
                        </div>
                    </div>

                    <div style="margin-top:20px; text-align:left;">
                        <h3 style="font-size:18px; margin-bottom:15px; display:flex; align-items:center; gap:8px;"><i class='bx bxs-bookmark' style="color:var(--accent)"></i> Mis Guardados</h3>
                        <div id="saved-news-list" style="display:flex; flex-direction:column; gap:12px;">
                            ${favoritos.length ? favoritos.map(f => `
                                <a href="/noticias/${escapeAttr(f.slug)}" style="text-decoration:none; color:inherit;">
                                    <div style="background:rgba(255,255,255,0.03); padding:10px; border-radius:12px; display:flex; gap:10px; align-items:center;">
                                        <img src="${safeUrl(f.imageUrl, '/img/placeholder-noticia.jpg')}" style="width:50px; height:50px; border-radius:8px; object-fit:cover;">
                                        <div style="flex:1;">
                                            <p style="font-size:13px; font-weight:700; line-height:1.2; display:-webkit-box; -webkit-line-clamp:2; overflow:hidden; -webkit-box-orient:vertical;">${escapeAttr(f.title)}</p>
                                        </div>
                                    </div>
                                </a>
                            `).join('') : '<p style="color:#666; font-size:14px; text-align:center;">No tienes noticias guardadas.</p>'}
                        </div>
                    </div>

                    ${user.rol === 'admin' || user.isAdmin ? `
                        <a href="/admin" class="btn-primary" style="display:block; text-decoration:none; padding:15px; border-radius:12px; font-weight:700; margin-top:20px; background:var(--accent); color:#000;">
                            <i class='bx bxs-dashboard'></i> Panel de Control
                        </a>
                    ` : ''}

                    <button type="button" onclick="window.logoutLocalUser()" class="btn-secondary" style="display:block; width:100%; border:none; cursor:pointer; padding:15px; border-radius:12px; font-weight:700; margin-top:10px;">Cerrar Sesión</button>
                </div>
            `;
        } else {
            container.innerHTML = `
                <div class="auth-card">
                    <div class="auth-card-header">
                        <i class='bx bxs-user-circle'></i>
                        <h2>Tu cuenta en Intlax</h2>
                        <p>Inicia sesión o regístrate para comentar, valorar noticias, guardar favoritos y sumar reputación.</p>
                    </div>

                    <div class="auth-tabs" role="tablist">
                        <button type="button" class="auth-tab active" data-tab="login" onclick="window.switchAuthTab('login')">Iniciar sesión</button>
                        <button type="button" class="auth-tab" data-tab="register" onclick="window.switchAuthTab('register')">Crear cuenta</button>
                    </div>

                    <form id="auth-login-form" class="auth-form" onsubmit="window.submitLocalLogin(event)">
                        <div class="auth-field">
                            <label for="auth-login-id">Correo o usuario</label>
                            <input type="text" id="auth-login-id" autocomplete="username" placeholder="Ej. correo@ejemplo.com o juan_perez" required>
                        </div>
                        <div class="auth-field">
                            <label for="auth-login-pass">Contraseña</label>
                            <div class="auth-input-wrap">
                                <input type="password" id="auth-login-pass" autocomplete="current-password" placeholder="Tu contraseña" required>
                                <button type="button" class="auth-eye-btn" onclick="window.toggleAuthPassword('auth-login-pass', this)" aria-label="Mostrar u ocultar contraseña"><i class='bx bx-show'></i></button>
                            </div>
                        </div>
                        <div id="auth-login-error" class="auth-error hidden"></div>
                        <button type="submit" id="auth-login-submit" class="auth-submit-btn"><i class='bx bx-log-in'></i> Iniciar sesión</button>
                    </form>

                    <form id="auth-register-form" class="auth-form hidden" onsubmit="window.submitLocalRegister(event)">
                        <div class="auth-field">
                            <label for="auth-reg-nombre">Nombre completo</label>
                            <input type="text" id="auth-reg-nombre" autocomplete="name" minlength="2" maxlength="80" placeholder="Ej. Ana López" required>
                        </div>
                        <div class="auth-field">
                            <label for="auth-reg-username">Nombre de usuario</label>
                            <input type="text" id="auth-reg-username" autocomplete="username" minlength="3" maxlength="30" pattern="[a-zA-Z0-9._-]{3,30}" placeholder="Ej. ana_lopez" required>
                        </div>
                        <div class="auth-field">
                            <label for="auth-reg-email">Correo electrónico</label>
                            <input type="email" id="auth-reg-email" autocomplete="email" placeholder="tu@correo.com" required>
                        </div>
                        <div class="auth-field">
                            <label for="auth-reg-pass">Contraseña (mínimo 8 caracteres)</label>
                            <div class="auth-input-wrap">
                                <input type="password" id="auth-reg-pass" autocomplete="new-password" minlength="8" placeholder="Crea una contraseña segura" required>
                                <button type="button" class="auth-eye-btn" onclick="window.toggleAuthPassword('auth-reg-pass', this)" aria-label="Mostrar u ocultar contraseña"><i class='bx bx-show'></i></button>
                            </div>
                        </div>
                        <div class="auth-field">
                            <label for="auth-reg-pass2">Confirmar contraseña</label>
                            <div class="auth-input-wrap">
                                <input type="password" id="auth-reg-pass2" autocomplete="new-password" minlength="8" placeholder="Repite tu contraseña" required>
                                <button type="button" class="auth-eye-btn" onclick="window.toggleAuthPassword('auth-reg-pass2', this)" aria-label="Mostrar u ocultar contraseña"><i class='bx bx-show'></i></button>
                            </div>
                        </div>
                        <div id="auth-register-error" class="auth-error hidden"></div>
                        <button type="submit" id="auth-register-submit" class="auth-submit-btn"><i class='bx bx-user-plus'></i> Crear cuenta</button>
                    </form>

                    <div class="auth-divider">o</div>
                    <a href="/auth/google" class="auth-google-btn"><i class='bx bxl-google' style="font-size:18px; color:var(--accent);"></i> Continuar con Google</a>
                </div>
            `;
        }
    } catch (e) {
        container.innerHTML = `<div style="text-align:center; padding:50px;"><p>Error al cargar el perfil. Intenta de nuevo.</p></div>`;
    }
}

async function executeSearch(term) {
    if (term.length < 2) return;
    try {
        const res = await fetch('/api/v1/search?q=' + encodeURIComponent(term));
        const data = await res.json();
        renderSearchResults(data.resultados);
    } catch (e) {
        console.error('Error en búsqueda:', e);
    }
}

function renderSearchResults(resultados) {
    const resultadosContainer = document.getElementById('contenedor-resultados-busqueda');
    const municipiosSection = document.getElementById('municipios-section');
    let feedHTML = '';
    
    // Ocultar sección de municipios si hay resultados o se intentó buscar
    if(municipiosSection) municipiosSection.classList.add('hidden');
    
    if (resultados && resultados.length > 0) {
        resultados.forEach((noticia, index) => {
            feedHTML += `
                <a href="/noticias/${noticia.slug}" class="news-card-link" style="text-decoration:none; color:inherit;">
                    <article class="news-card" data-id="${noticia.id}" style="animation-delay: ${index * 0.05}s">
                        <img class="news-thumb" loading="lazy" decoding="async" src="${noticia.imageUrl}" alt="${escapeAttr(noticia.title || noticia.titulo || noticia.source)}" onerror="this.onerror=null; this.src='/img/placeholder-noticia.jpg';">
                        <div class="news-info">
                            <h3 class="news-title">${noticia.title || noticia.titulo || 'Sin título'}</h3>
                            <div class="news-bottom">
                                <div class="news-meta">
                                     <span style="color:var(--accent); font-weight:700;">${noticia.source || noticia.fuente || 'Medio'}</span>
                                     <span>• ${((noticia.views || noticia.vistas || 0)/1000).toFixed(1)}K lecturas</span>
                                </div>
                            </div>
                        </div>
                    </article>
                </a>
            `;
        });
        
        resultadosContainer.innerHTML = feedHTML;
    } else {
        resultadosContainer.innerHTML = `
            <div id="empty-state-search" class="empty-state">
                <i class='bx bx-search-alt-2'></i>
                <p>No se encontraron resultados para tu búsqueda.</p>
            </div>
        `;
    }
}

window.fillSearch = function(term) {
    const input = document.getElementById('input-busqueda');
    input.value = term;
    executeSearch(term);
};

// --- LOGICA DE FOROS (INTLAX TV 24/7 EN VIVO HLS) ---
const INTLAX_TV_HLS_URL = 'https://srv2250592.hstgr.cloud/tv/hls/live.m3u8';
let intlaxHlsInstance = null;

function loadIntlaxTV(forceReload = false) {
    const container = document.getElementById('intlax-tv-player');
    if (!container) return;

    // Si ya está flotando o ya hay video activo y no se pidió recargar, no reiniciamos
    if (!forceReload && ((activeFloatingState && activeFloatingState.playerId === 'intlax-tv-player') || container.querySelector('video'))) {
        return;
    }

    if (intlaxHlsInstance) {
        try { intlaxHlsInstance.destroy(); } catch (e) {}
        intlaxHlsInstance = null;
    }

    container.innerHTML = `
        <video id="intlax-live-video" controls autoplay muted playsinline preload="auto"
               aria-label="Intlax TV 24/7 en vivo"
               style="width:100%; height:100%; background:#000; object-fit:contain;"></video>
    `;
    const video = document.getElementById('intlax-live-video');
    if (!video) return;

    const showStreamError = () => {
        if (activeFloatingState && activeFloatingState.playerId === 'intlax-tv-player') return;
        container.innerHTML = `
            <div class="video-placeholder" style="gap:10px; padding:20px; text-align:center;">
                <i class='bx bx-wifi-off' style="font-size:32px; color:#f87171;"></i>
                <span style="font-size:13px; color:#e4e4e7;">La señal en vivo se reconecta en unos segundos.</span>
                <button type="button" onclick="window.loadIntlaxTV(true)"
                        style="background:#dc2626; color:#fff; border:none; border-radius:999px; padding:7px 16px; font-size:12px; font-weight:700; cursor:pointer;">
                    Reintentar señal
                </button>
            </div>
        `;
    };

    if (window.Hls && window.Hls.isSupported()) {
        const hls = new window.Hls({
            lowLatencyMode: true,
            enableWorker: true,
            backBufferLength: 30
        });
        intlaxHlsInstance = hls;
        hls.loadSource(INTLAX_TV_HLS_URL);
        hls.attachMedia(video);
        hls.on(window.Hls.Events.MANIFEST_PARSED, () => {
            video.play().catch(() => {});
        });
        hls.on(window.Hls.Events.ERROR, (event, data) => {
            if (data && data.fatal) {
                if (data.type === window.Hls.ErrorTypes.NETWORK_ERROR) {
                    hls.startLoad();
                } else if (data.type === window.Hls.ErrorTypes.MEDIA_ERROR) {
                    hls.recoverMediaError();
                } else {
                    try { hls.destroy(); } catch (e) {}
                    intlaxHlsInstance = null;
                    showStreamError();
                }
            }
        });
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
        video.src = INTLAX_TV_HLS_URL;
        video.addEventListener('loadedmetadata', () => {
            video.play().catch(() => {});
        });
        video.addEventListener('error', showStreamError);
    } else {
        showStreamError();
    }

    console.log('📺 Señal en vivo cargada: Intlax TV 24/7 (HLS)');
}
window.loadIntlaxTV = loadIntlaxTV;
window.loadMilenioTV = loadIntlaxTV;

// --- Mini reproductor flotante (mantiene video y audio al navegar o bajar dentro de Intlax) ---
let activeFloatingState = null;

window.openFloatingTV = function(playerId, title) {
    const sourceContainer = document.getElementById(playerId);
    const widget = document.getElementById('intlax-floating-tv');
    const body = document.getElementById('intlax-floating-tv-body');
    const titleEl = document.getElementById('floating-tv-title-text');
    if (!sourceContainer || !widget || !body) return;

    // Asegura que el reproductor exista si el usuario toca Flotante antes de cargar
    loadIntlaxTV();

    // Si ya había otra señal flotando, la devolvemos a su lugar primero
    if (activeFloatingState && activeFloatingState.playerId !== playerId) {
        window.closeFloatingTV(false);
    }

    const mediaEl = sourceContainer.querySelector('video, iframe');
    if (!mediaEl) return;

    if (titleEl) titleEl.textContent = title || 'INTLAX TV 24/7';
    // Mover el nodo video/iframe real preserva reproducción y audio sin recargar
    body.innerHTML = '';
    body.appendChild(mediaEl);

    sourceContainer.innerHTML = `
        <div class="tv-floating-placeholder">
            <i class='bx bx-window-open' style="font-size:26px; color:var(--accent);"></i>
            <span>Reproduciendo en ventana flotante</span>
            <button type="button" onclick="window.closeFloatingTV(true)">Regresar aquí</button>
        </div>
    `;

    activeFloatingState = { playerId, mediaEl, title };
    widget.classList.remove('hidden');
    initFloatingTVDrag();
};

window.closeFloatingTV = function(scrollBack = false) {
    const widget = document.getElementById('intlax-floating-tv');
    if (!activeFloatingState) {
        if (widget) widget.classList.add('hidden');
        return;
    }
    const { playerId, mediaEl } = activeFloatingState;
    const sourceContainer = document.getElementById(playerId);
    if (sourceContainer && mediaEl) {
        sourceContainer.innerHTML = '';
        sourceContainer.appendChild(mediaEl);
    }
    activeFloatingState = null;
    if (widget) widget.classList.add('hidden');
    if (scrollBack) {
        const forosBtn = document.getElementById('nav-foros');
        if (forosBtn) forosBtn.click();
        setTimeout(() => {
            sourceContainer?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }, 80);
    }
};

let floatingDragBound = false;
function initFloatingTVDrag() {
    if (floatingDragBound) return;
    const widget = document.getElementById('intlax-floating-tv');
    const bar = document.getElementById('floating-tv-bar');
    if (!widget || !bar) return;
    floatingDragBound = true;

    let dragging = false;
    let startX = 0, startY = 0, origLeft = 0, origTop = 0;

    const onStart = (e) => {
        if (e.target.closest('button')) return;
        const p = e.touches ? e.touches[0] : e;
        const rect = widget.getBoundingClientRect();
        dragging = true;
        startX = p.clientX;
        startY = p.clientY;
        origLeft = rect.left;
        origTop = rect.top;
        widget.style.right = 'auto';
        widget.style.bottom = 'auto';
        widget.style.left = `${origLeft}px`;
        widget.style.top = `${origTop}px`;
    };

    const onMove = (e) => {
        if (!dragging) return;
        const p = e.touches ? e.touches[0] : e;
        const maxX = Math.max(8, window.innerWidth - widget.offsetWidth - 8);
        const maxY = Math.max(8, window.innerHeight - widget.offsetHeight - 8);
        const nextX = Math.min(maxX, Math.max(8, origLeft + (p.clientX - startX)));
        const nextY = Math.min(maxY, Math.max(8, origTop + (p.clientY - startY)));
        widget.style.left = `${nextX}px`;
        widget.style.top = `${nextY}px`;
    };

    const onEnd = () => { dragging = false; };

    bar.addEventListener('mousedown', onStart);
    bar.addEventListener('touchstart', onStart, { passive: true });
    window.addEventListener('mousemove', onMove);
    window.addEventListener('touchmove', onMove, { passive: true });
    window.addEventListener('mouseup', onEnd);
    window.addEventListener('touchend', onEnd);
}

async function renderForosView(categoria = 'Todo') {
    const container = document.getElementById('foros-container');
    container.innerHTML = '<div class="loading-foros">Cargando debate ciudadano...</div>';

    try {
        const res = await fetch(`/api/v1/foro?categoria=${encodeURIComponent(categoria)}`);
        const data = await res.json();
        
        if (!data || data.length === 0) {
            container.innerHTML = '<div class="empty-state"><i class="bx bx-message-rounded-x"></i><p>Aún no hay debate en esta categoría. ¡Sé el primero en comentar una noticia!</p></div>';
            return;
        }

        let html = '';
        data.forEach((item, index) => {
            const badgeClass = item.etiqueta_foro === 'Alerta de Seguridad' ? 'badge-seguridad' : 
                               (item.etiqueta_foro === 'Debate Público' ? 'badge-debate' : 'badge-ayuda');
            
            const lifePct = Math.round((item.promedio_valoracion / 5) * 100);
            const lifeColor = item.promedio_valoracion >= 4 ? '#22C55E' : (item.promedio_valoracion >= 3 ? '#FFCC00' : '#FF3B30');

            html += `
                <div class="foro-card" style="animation-delay: ${index * 0.1}s">
                    <div class="foro-header">
                        <span class="foro-badge ${badgeClass}">${item.etiqueta_foro}</span>
                        <div class="foro-life-bar">
                            <div class="foro-life-inner" style="width: ${lifePct}%; background: ${lifeColor};"></div>
                        </div>
                    </div>
                    
                    <div class="foro-main" onclick="window.open('${item.link}', '_blank')">
                        <div class="foro-main-text">
                            <h3 class="foro-title">${item.title}</h3>
                        </div>
                        <img src="${item.imageUrl}" class="foro-thumb" onerror="this.src='/img/placeholder-noticia.jpg'">
                    </div>

                    <div class="foro-comments-section">
                        ${item.comentarios_destacados.length > 0 ? item.comentarios_destacados.slice(0, 2).map(c => `
                            <div class="foro-comment-item">
                                <img src="${safeUrl(c.foto_perfil, '/favicon.png')}" alt="Avatar" class="foro-comment-avatar">
                                <div class="foro-comment-content">
                                    <p class="foro-comment-user">${escapeAttr(c.usuario_nombre || 'Ciudadano Anónimo')}</p>
                                    <p class="foro-comment-text">${escapeAttr(c.comentario)}</p>
                                </div>
                            </div>
                        `).join('') : '<p style="font-size:12px; color:#666; text-align:center; padding:10px;">¡Sé el primero en comentar!</p>'}
                    </div>

                    <div class="foro-quick-action">
                        <input type="text" id="q-input-${item.id}" class="foro-input" placeholder="Únete al debate...">
                        <button class="foro-btn-send" onclick="postQuickComment('${item.id}')">
                            <i class='bx bxs-send'></i>
                        </button>
                    </div>
                </div>
            `;
        });
        container.innerHTML = html;
    } catch (e) {
        container.innerHTML = '<div class="loading-foros">Error al cargar el foro. Reintenta.</div>';
    }
}

window.filtrarForo = function(categoria, el) {
    document.querySelectorAll('.chip-filter').forEach(c => c.classList.remove('active'));
    el.classList.add('active');
    renderForosView(categoria);
};

async function postQuickComment(noticiaId) {
    const input = document.getElementById(`q-input-${noticiaId}`);
    const text = input.value.trim();
    if (!text) return;

    try {
        const r = await fetch('/api/v1/comentar', {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({noticia_id: noticiaId, comentario: text})
        });
        
        if (r.ok) {
            input.value = '';
            // Recargamos solo la vista de foros para ver el nuevo comentario si es posible
            // Por simplicidad recargamos todo el feed del foro
            renderForosView(document.querySelector('.chip-filter.active').innerText.replace('🚨 ', '').replace('🗣️ ', '').replace('🤝 ', ''));
        } else {
            const data = await r.json();
            alert(data.error || 'Error al comentar');
        }
    } catch (e) {
        console.error('Error quick comment:', e);
    }
}
window.postQuickComment = postQuickComment;
window.renderForosView = renderForosView;

// --- LÓGICA DE MODO LECTURA IN-APP (v3.0) ---
window.openInAppBrowser = function(url) {
    if (!url) return;
    
    const modal = document.getElementById('iframe-modal');
    const readerContainer = document.getElementById('reader-container');
    const readerContent = document.getElementById('reader-content');
    const iframeWrapper = document.getElementById('iframe-wrapper');
    const externalLink = document.getElementById('reader-external-link');

    if (!modal || !readerContent) return;

    // Mostrar modal y estado de carga
    modal.style.display = 'flex'; // Forzamos visibilidad ante bloqueos de renderArticleDetail
    modal.classList.remove('hidden');
    document.body.style.overflow = 'hidden';
    readerContainer.style.display = 'block';
    iframeWrapper.style.display = 'none';
    readerContent.innerHTML = `
        <div style="text-align:center; padding:50px;">
            <i class='bx bx-loader-alt bx-spin' style="font-size:40px; color:var(--accent);"></i>
            <p style="margin-top:20px; color:var(--text-sec);">Optimizando lectura...</p>
        </div>
    `;

    // Consultar el modo lectura al servidor
    fetch(`/api/v1/reader?url=${encodeURIComponent(url)}`)
        .then(res => res.json())
        .then(data => {
            if (data.status === 'success') {
                readerContent.innerHTML = data.content;
                externalLink.href = url;
                console.log('✅ Modo lectura cargado con éxito');
            } else {
                throw new Error('No se pudo optimizar');
            }
        })
        .catch(err => {
            console.warn('⚠️ Falló modo lectura, redirigiendo a externo:', err);
            readerContent.innerHTML = `
                <div style="text-align:center; padding:50px;">
                    <i class='bx bx-link-external' style="font-size:40px; color:#666;"></i>
                    <p style="margin-top:20px; color:var(--text-sec);">Esta noticia no permite modo lectura directo.</p>
                    <button onclick="window.open('${url}', '_blank')" class="btn-primary" style="margin-top:20px; padding:12px 24px; border:none; border-radius:10px;">Abrir en pestaña nueva</button>
                </div>
            `;
        });
};

// Configurar cierre del visor
document.addEventListener('DOMContentLoaded', () => {
    document.getElementById('close-iframe-btn')?.addEventListener('click', () => {
        const modal = document.getElementById('iframe-modal');
        const iframe = document.getElementById('news-iframe');
        
        if (modal) {
            modal.classList.add('hidden');
            modal.style.display = 'none';
        }
        if (iframe) iframe.src = 'about:blank'; 
        document.body.style.overflow = '';
    });
});

// --- LÓGICA DE BÚSQUEDA GEO PREMIUM (v2.2) ---
async function triggerGeoSearch() {
    const overlay = document.getElementById('geo-search-overlay');
    const statusVal = document.getElementById('geo-status-val');
    const locVal = document.getElementById('geo-loc-val');
    const mainTitle = document.getElementById('geo-main-title');
    const mainDesc = document.getElementById('geo-main-desc');
    const errorActions = document.getElementById('geo-error-actions');
    const inputBusqueda = document.getElementById('input-busqueda');

    if (!overlay) return;

    // 1. Mostrar Overlay con escalado suave y ocultar barras UI
    overlay.classList.add('active');
    document.querySelectorAll('.top-bar, .bottom-nav').forEach(el => el.style.transform = 'translateY(100%)');
    if(document.querySelector('.top-bar')) document.querySelector('.top-bar').style.transform = 'translateY(-100%)';

    // Reiniciar interfaz
    statusVal.innerText = 'BUSCANDO SEÑAL...';
    locVal.innerText = 'DETECTANDO...';
    mainTitle.innerText = 'Buscando Noticias';
    mainDesc.innerText = 'Enlazando con el sistema de geovisión local.';
    errorActions.classList.add('hidden');

    const spawnParticle = () => {
        const p = document.createElement('div');
        p.className = 'geo-dot';
        p.style.left = Math.random() * 100 + '%';
        p.style.top = Math.random() * 100 + '%';
        const pc = document.getElementById('geo-particles');
        if(pc) pc.appendChild(p);
        setTimeout(() => p.remove(), 2000);
    };

    try {
        // 2. Obtener ubicación con Feedback visual
        statusVal.innerText = 'LOCALIZANDO GPS...';
        
        const position = await new Promise((resolve, reject) => {
            navigator.geolocation.getCurrentPosition(resolve, reject, { 
                enableHighAccuracy: true,
                timeout: 8000,
                maximumAge: 0
            });
        });

        const { latitude, longitude } = position.coords;
        locVal.innerText = `${latitude.toFixed(4)}, ${longitude.toFixed(4)}`;
        statusVal.innerText = 'SEÑAL BLOQUEADA';
        statusVal.classList.remove('pulse');

        // 3. Secuencia de Escaneo Cinematográfica
        mainTitle.innerText = 'Sincronizando Mapa';
        mainDesc.innerText = 'Identificando focos de interés en Tlaxcala.';
        
        for(let i=0; i<20; i++) {
            await new Promise(r => setTimeout(r, 120));
            spawnParticle();
            if(i === 7) mainDesc.innerText = 'Cruzando reportes de accidentes y política...';
            if(i === 14) mainDesc.innerText = 'Filtrando noticias de última hora...';
        }

        // 4. Búsqueda y Resultados
        const term = inputBusqueda ? inputBusqueda.value : '';
        const res = await fetch(`/api/v1/search?q=${encodeURIComponent(term)}&lat=${latitude}&lng=${longitude}`);
        const data = await res.json();

        mainTitle.innerText = '¡Mapa Actualizado!';
        mainDesc.innerText = `Se han detectado ${data.resultados.length} puntos de interés cercanos.`;
        
        await new Promise(r => setTimeout(r, 1500));
        
        renderSearchResults(data.resultados);
        closeGeoOverlay();

    } catch (error) {
        console.error('GeoSearch Error:', error);
        statusVal.innerText = 'ERROR DE VÍNCULO';
        mainTitle.innerText = 'No pudimos localizarte';
        mainDesc.innerText = 'La señal GPS es débil o no tenemos permisos. ¿Quieres buscar de todas formas?';
        errorActions.classList.remove('hidden');
    }
}

window.retryGeoSearch = () => {
    triggerGeoSearch();
};

// --- LOGICA DE MUNICIPIOS (SEO & NAVIGATION) ---
async function renderMunicipalities() {
    const container = document.getElementById('lista-municipios');
    if (!container) return;
    
    // Si ya hay contenido (más de lo que dice "Cargando"), no volver a cargar innecesariamente
    if (container.children.length > 1 && !container.querySelector('.loading-municipios')) return;

    try {
        console.log('🗺️ Cargando lista de municipios...');
        const res = await fetch('/api/v1/municipalities');
        const municipalities = await res.json();
        
        if (!municipalities || municipalities.length === 0) {
            container.innerHTML = '<p style="color:#666; padding:20px; text-align:center;">No hay municipios disponibles.</p>';
            return;
        }

        let html = '';
        municipalities.forEach(m => {
            const mSlug = slugifyMunicipio(m.name);
            html += `
                <a href="/municipio/${mSlug}" class="municipio-card" onclick="event.preventDefault(); navigateToMunicipio('${m.name.replace(/'/g, "\\'")}')">
                    <span class="municipio-name">${m.name}</span>
                    <span class="municipio-pop">${m.pop.toLocaleString()} Hab.</span>
                </a>
            `;
        });
        container.innerHTML = html;
        console.log('✅ Municipios renderizados:', municipalities.length);
    } catch (e) {
        console.error('❌ Error cargando municipios:', e);
        container.innerHTML = '<p style="color:#666; padding:20px; text-align:center;">Error al conectar con el servidor.</p>';
    }
}

function activateSearchView(activeCategorySlug = '') {
    ['feed-view', 'foros-view', 'profile-view', 'denuncias-view'].forEach(id => {
        document.getElementById(id)?.classList.add('hidden');
    });
    document.getElementById('search-view')?.classList.remove('hidden');
    ['nav-home', 'nav-foros', 'nav-profile', 'nav-denuncias'].forEach(id => {
        document.getElementById(id)?.classList.remove('active');
    });
    document.getElementById('nav-search')?.classList.add('active');
    if (activeCategorySlug) {
        document.querySelectorAll('.category-pill').forEach(pill => {
            const href = pill.getAttribute('href') || '';
            pill.classList.toggle('active', href.endsWith(`/categoria/${activeCategorySlug}`));
        });
    }
    window.scrollTo({ top: 0, behavior: 'instant' });
}

async function loadCategoria(slug) {
    const preloader = document.getElementById('preloader');
    if (preloader) preloader.classList.remove('preloader-hidden');
    try {
        const res = await fetch(`/api/v1/categoria/${encodeURIComponent(slug)}`);
        if (!res.ok) {
            window.location.href = '/';
            return;
        }
        const data = await res.json();
        activateSearchView(slug);
        renderCategoriaView(data.categoria, data.descripcion, data.articulos || []);
        if (preloader) preloader.classList.add('preloader-hidden');
    } catch (e) {
        console.error('Error cargando categoría:', e);
        if (preloader) preloader.classList.add('preloader-hidden');
    }
}

function renderCategoriaView(catName, catDesc, articles) {
    document.title = `Noticias de ${catName} en Tlaxcala | Intlax`;
    const container = document.getElementById('contenedor-resultados-busqueda');
    const municipiosSection = document.getElementById('municipios-section');
    if (municipiosSection) municipiosSection.classList.add('hidden');

    let html = `
        <div class="municipio-detail-header" style="padding: 20px; background: linear-gradient(to bottom, #151517, #0A0A0B); border-bottom: 1px solid #222; margin-bottom: 15px;">
            <h1 style="font-size: 24px; font-weight: 800; color: #fff; margin-bottom: 5px;">Noticias de ${escapeAttr(catName)}</h1>
            <p style="color: #8E8E93; font-size: 13px; margin: 0;">${escapeAttr(catDesc || 'Tlaxcala en tiempo real')}</p>
        </div>
    `;

    if (articles && articles.length > 0) {
        articles.forEach((noticia, index) => {
            const fechaRaw = noticia.date || noticia.fecha_publicacion;
            const fechaTxt = fechaRaw ? new Date(fechaRaw).toLocaleDateString('es-MX', { day: 'numeric', month: 'short', year: 'numeric' }) : '';
            const viewsNum = Number(noticia.views || noticia.vistas || 0);
            const viewsTxt = viewsNum >= 1000 ? `${(viewsNum / 1000).toFixed(1)}K` : `${viewsNum}`;
            html += `
                <a href="/noticias/${noticia.slug}" class="news-card-link" style="text-decoration:none; color:inherit;">
                    <article class="news-card" data-id="${noticia.id}" style="animation-delay: ${index * 0.05}s">
                        <img class="news-thumb" loading="lazy" decoding="async" src="${noticia.imageUrl}" alt="${escapeAttr(noticia.title || noticia.titulo || noticia.source)}" onerror="this.onerror=null; this.src='/img/placeholder-noticia.jpg';">
                        <div class="news-info">
                            <h3 class="news-title">${noticia.title || noticia.titulo || 'Sin título'}</h3>
                            <div class="news-bottom">
                                <div class="news-meta">
                                    <span style="color:var(--accent); font-weight:700;">${noticia.source || noticia.fuente || 'Intlax'}</span>
                                    ${fechaTxt ? `<span>• ${escapeAttr(fechaTxt)}</span>` : ''}
                                    <span>• ${viewsTxt} vistas</span>
                                </div>
                            </div>
                        </div>
                    </article>
                </a>
            `;
        });
    } else {
        html += `<div class="empty-state"><i class='bx bx-news'></i><p>No hay noticias recientes en esta categoría.</p></div>`;
    }
    if (container) container.innerHTML = html;
}

async function navigateToMunicipio(name) {
    const slug = slugifyMunicipio(name);
    window.history.pushState({}, '', `/municipio/${slug}`);
    trackSpaView(`/municipio/${slug}`, 'municipio', name);
    await loadMunicipio(name);
}

async function loadMunicipio(name) {
    const preloader = document.getElementById('preloader');
    if(preloader) preloader.classList.remove('preloader-hidden');

    try {
        const res = await fetch(`/api/v1/municipio/${encodeURIComponent(name)}`);
        const articles = await res.json();
        activateSearchView();
        renderMunicipioView(name, articles);
        
        if(preloader) preloader.classList.add('preloader-hidden');
    } catch (e) {
        console.error('Error cargando noticias de municipio:', e);
        if(preloader) preloader.classList.add('preloader-hidden');
    }
}

function renderMunicipioView(name, articles) {
    document.title = `Noticias de ${name} | Intlax`;
    const container = document.getElementById('contenedor-resultados-busqueda');
    const input = document.getElementById('input-busqueda');
    const municipiosSection = document.getElementById('municipios-section');
    
    if(input) input.value = name;
    if(municipiosSection) municipiosSection.classList.add('hidden');
    
    let html = `
        <div class="municipio-detail-header" style="padding: 20px; background: linear-gradient(to bottom, #151517, #0A0A0B); border-bottom: 1px solid #222; margin-bottom: 15px;">
            <h1 style="font-size: 24px; font-weight: 800; color: #fff; margin-bottom: 5px;">Noticias de ${name}</h1>
            <p style="color: var(--accent); font-size: 12px; font-weight: 700; text-transform: uppercase; letter-spacing: 1px;">Archivo Local • Tlaxcala</p>
        </div>
    `;
    
    if (articles && articles.length > 0) {
        articles.forEach((noticia, index) => {
            html += `
                <a href="/noticias/${noticia.slug}" class="news-card-link" style="text-decoration:none; color:inherit;">
                    <article class="news-card" data-id="${noticia.id}" style="animation-delay: ${index * 0.05}s">
                        <img class="news-thumb" loading="lazy" decoding="async" src="${noticia.imageUrl}" alt="${escapeAttr(noticia.title || noticia.titulo || noticia.source)}" onerror="this.onerror=null; this.src='/img/placeholder-noticia.jpg';">
                        <div class="news-info">
                            <h3 class="news-title">${noticia.title || noticia.titulo || 'Sin título'}</h3>
                            <div class="news-bottom">
                                <div class="news-meta">
                                     <span style="color:var(--accent); font-weight:700;">${noticia.source || noticia.fuente || 'Medio'}</span>
                                     <span>• ${((noticia.views || noticia.vistas || 0)/1000).toFixed(1)}K lecturas</span>
                                </div>
                            </div>
                        </div>
                    </article>
                </a>
            `;
        });
    } else {
        html += `
            <div class="empty-state">
                <i class='bx bx-news'></i>
                <p>No se encontraron noticias específicas para ${name}.</p>
            </div>
        `;
    }
    
    container.innerHTML = html;
}

window.navigateToMunicipio = navigateToMunicipio;
window.renderMunicipalities = renderMunicipalities;

window.closeGeoOverlay = () => {
    const overlay = document.getElementById('geo-search-overlay');
    if(!overlay) return;
    
    overlay.classList.remove('active');
    // Restaurar Barras UI
    document.querySelectorAll('.top-bar, .bottom-nav').forEach(el => el.style.transform = '');
};

function formatEditorialHtml(text) {
    const applyInline = (raw) => escapeAttr(raw).replace(/\*\*([^*]+)\*\*/g, '<strong style="color:#FFFFFF; font-weight:800;">$1</strong>');
    const blocks = String(text || '').split(/\n+/).map(p => p.trim()).filter(Boolean);
    let firstParagraphDone = false;
    return blocks.map(block => {
        const photoMatch = block.match(/^\[\[FOTO:([^|\]]+)(?:\|([^\]]*))?\]\]$/);
        if (photoMatch) {
            const url = photoMatch[1].trim();
            const caption = (photoMatch[2] || '').trim();
            if (!/^(\/|https?:\/\/)/i.test(url)) return '';
            return `<figure style="margin:24px 0; background:#111113; border:1px solid rgba(255,204,0,0.22); border-radius:14px; overflow:hidden;">
                <img src="${safeUrl(url)}" alt="${escapeAttr(caption || 'Imagen de la nota')}" loading="lazy" onclick="window.openImageLightbox(this.src, this.alt)" style="width:100%; height:auto; max-height:78vh; object-fit:contain; display:block; margin:0 auto; cursor:zoom-in; background:#111113;">
                ${caption ? `<figcaption style="padding:10px 14px; font-size:13px; line-height:1.45; color:#C7C7CC; border-top:1px solid #2C2C2E;">${escapeAttr(caption)}</figcaption>` : ''}
            </figure>`;
        }
        if (block.startsWith('## ')) {
            return `<h2 style="font-size:20px; font-weight:800; color:#FFFFFF; margin:28px 0 12px 0; padding:2px 0 2px 12px; border-left:4px solid #FFCC00; line-height:1.3;">${applyInline(block.slice(3).trim())}</h2>`;
        }
        if (block.startsWith('> ')) {
            return `<blockquote style="margin:24px 0; padding:18px 20px; background:linear-gradient(135deg, #242012 0%, #17171A 100%); border-left:4px solid #FFCC00; border-radius:0 14px 14px 0; color:#F5F5F7; font-size:18px; font-style:italic; line-height:1.6; font-weight:600;">${applyInline(block.slice(2).trim())}</blockquote>`;
        }
        if (!firstParagraphDone) {
            firstParagraphDone = true;
            return `<p style="margin:0 0 20px 0; padding-bottom:18px; border-bottom:1px solid #2C2C2E; font-size:18px; line-height:1.75; color:#F2F2F7;">${applyInline(block)}</p>`;
        }
        return `<p style="margin:0 0 18px 0; font-size:17px; line-height:1.8; color:#D1D1D6;">${applyInline(block)}</p>`;
    }).join('');
}

window.moveArticleCarousel = (dir) => {
    const track = document.getElementById('article-carousel-track');
    if (!track) return;
    const slides = track.querySelectorAll('figure');
    if (!slides.length) return;
    const step = slides[0].getBoundingClientRect().width + 14;
    track.scrollBy({ left: dir * step, behavior: 'smooth' });
};

window.goToArticleSlide = (idx) => {
    const track = document.getElementById('article-carousel-track');
    if (!track) return;
    const slide = track.querySelector(`figure[data-slide-idx="${idx}"]`);
    if (slide) slide.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
};

window.syncArticleCarouselCounter = () => {
    const track = document.getElementById('article-carousel-track');
    const counter = document.getElementById('carousel-counter');
    if (!track || !counter) return;
    const slides = Array.from(track.querySelectorAll('figure'));
    if (!slides.length) return;
    const center = track.scrollLeft + track.clientWidth / 2;
    let activeIdx = 0;
    let minDist = Infinity;
    slides.forEach((s, i) => {
        const sCenter = s.offsetLeft + s.offsetWidth / 2;
        const d = Math.abs(sCenter - center);
        if (d < minDist) { minDist = d; activeIdx = i; }
    });
    counter.textContent = `${activeIdx + 1} / ${slides.length}`;
    document.querySelectorAll('.carousel-dot').forEach((dot, i) => {
        dot.style.width = i === activeIdx ? '20px' : '8px';
        dot.style.background = i === activeIdx ? '#FFCC00' : '#48484A';
    });
};

// --- Visor Lightbox en la misma página (sin cambiar URL ni abrir otra pestaña) ---
let __lightboxItems = [];
let __lightboxIdx = 0;

function ensureLightboxElement() {
    let lb = document.getElementById('intlax-lightbox');
    if (!lb) {
        lb = document.createElement('div');
        lb.id = 'intlax-lightbox';
        lb.className = 'intlax-lightbox hidden';
        lb.setAttribute('role', 'dialog');
        lb.setAttribute('aria-modal', 'true');
        lb.innerHTML = `
            <button type="button" class="lightbox-close" aria-label="Cerrar visor" onclick="window.closeImageLightbox()">&times;</button>
            <button type="button" id="lightbox-prev" class="lightbox-nav lightbox-prev hidden" aria-label="Imagen anterior" onclick="event.stopPropagation(); window.stepImageLightbox(-1)"><i class='bx bx-chevron-left'></i></button>
            <button type="button" id="lightbox-next" class="lightbox-nav lightbox-next hidden" aria-label="Imagen siguiente" onclick="event.stopPropagation(); window.stepImageLightbox(1)"><i class='bx bx-chevron-right'></i></button>
            <figure class="lightbox-figure" onclick="event.stopPropagation()">
                <img id="lightbox-img" src="" alt="">
                <figcaption id="lightbox-caption" class="lightbox-caption hidden"></figcaption>
            </figure>
        `;
        lb.addEventListener('click', (e) => {
            if (e.target === lb) window.closeImageLightbox();
        });
        document.body.appendChild(lb);
    }
    return lb;
}

function renderLightboxItem() {
    const lb = ensureLightboxElement();
    const item = __lightboxItems[__lightboxIdx];
    if (!item) return;
    const img = document.getElementById('lightbox-img');
    const cap = document.getElementById('lightbox-caption');
    const prev = document.getElementById('lightbox-prev');
    const next = document.getElementById('lightbox-next');
    img.src = item.url;
    img.alt = item.caption || 'Imagen ampliada';
    if (item.caption) {
        cap.textContent = item.caption;
        cap.classList.remove('hidden');
    } else {
        cap.textContent = '';
        cap.classList.add('hidden');
    }
    const multi = __lightboxItems.length > 1;
    if (prev) prev.classList.toggle('hidden', !multi);
    if (next) next.classList.toggle('hidden', !multi);
    lb.classList.remove('hidden');
    document.body.style.overflow = 'hidden';
}

window.openImageLightbox = (url, caption = '') => {
    const gallery = Array.isArray(window.__currentArticleGallery) ? window.__currentArticleGallery : [];
    const matchIdx = gallery.findIndex(it => it && (it.url === url || (window.location.origin + it.url) === url));
    if (matchIdx >= 0) {
        __lightboxItems = gallery;
        __lightboxIdx = matchIdx;
    } else {
        __lightboxItems = [{ url, caption }];
        __lightboxIdx = 0;
    }
    renderLightboxItem();
};

window.openGalleryLightbox = (idx = 0) => {
    const gallery = Array.isArray(window.__currentArticleGallery) ? window.__currentArticleGallery : [];
    if (!gallery.length) return;
    __lightboxItems = gallery;
    __lightboxIdx = Math.max(0, Math.min(idx, gallery.length - 1));
    renderLightboxItem();
};

window.stepImageLightbox = (dir) => {
    if (__lightboxItems.length <= 1) return;
    __lightboxIdx = (__lightboxIdx + dir + __lightboxItems.length) % __lightboxItems.length;
    renderLightboxItem();
};

window.closeImageLightbox = () => {
    const lb = document.getElementById('intlax-lightbox');
    if (lb) lb.classList.add('hidden');
    document.body.style.overflow = '';
    document.body.style.overflowX = 'hidden';
};

document.addEventListener('keydown', (e) => {
    const lb = document.getElementById('intlax-lightbox');
    if (!lb || lb.classList.contains('hidden')) return;
    if (e.key === 'Escape') window.closeImageLightbox();
    if (e.key === 'ArrowLeft') window.stepImageLightbox(-1);
    if (e.key === 'ArrowRight') window.stepImageLightbox(1);
});

// --- Buzón de Denuncias Ciudadanas (100% Anónimo) + Foro Público ---
let publicDenunciasCache = [];
let publicDenunciasCategory = 'Todas';
let publicDenunciasShowAll = false;
const DENUNCIAS_PAGE_LIMIT = 5;

function getSupportedFolios() {
    try {
        return new Set(JSON.parse(localStorage.getItem('intlax_apoyos_denuncias') || '[]'));
    } catch {
        return new Set();
    }
}

function saveSupportedFolio(folio) {
    try {
        const set = getSupportedFolios();
        set.add(folio);
        localStorage.setItem('intlax_apoyos_denuncias', JSON.stringify(Array.from(set)));
    } catch {}
}

window.switchDenunciaTab = (tab) => {
    if (tab === 'publicas') {
        const foro = document.getElementById('den-foro-section');
        if (foro) foro.scrollIntoView({ behavior: 'smooth', block: 'start' });
        window.loadPublicDenuncias(publicDenunciasCategory);
        return;
    }
    document.querySelectorAll('.denuncia-tab').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.tab === tab);
    });
    ['enviar', 'seguir'].forEach(id => {
        const panel = document.getElementById(`denuncia-panel-${id}`);
        if (panel) panel.classList.toggle('hidden', id !== tab);
    });
};

window.submitDenunciaAnonima = async (e) => {
    e.preventDefault();
    const errBox = document.getElementById('den-form-error');
    const btn = document.getElementById('den-submit-btn');
    if (errBox) { errBox.classList.add('hidden'); errBox.textContent = ''; }

    const payload = {
        categoria: document.getElementById('den-categoria').value,
        municipio: document.getElementById('den-municipio').value,
        ubicacion: document.getElementById('den-ubicacion').value.trim(),
        descripcion: document.getElementById('den-descripcion').value.trim(),
        contacto_opcional: document.getElementById('den-contacto').value.trim(),
        website: document.getElementById('den-website').value
    };

    if (payload.descripcion.length < 20) {
        if (errBox) {
            errBox.textContent = 'Por favor describe los hechos con al menos 20 caracteres.';
            errBox.classList.remove('hidden');
        }
        return;
    }

    if (btn) { btn.disabled = true; btn.innerHTML = "<i class='bx bx-loader-alt bx-spin'></i> Enviando..."; }
    try {
        const res = await fetch('/api/v1/denuncias', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
        const data = await res.json();
        if (!res.ok) {
            if (errBox) {
                errBox.textContent = data.error || 'No se pudo enviar la denuncia.';
                errBox.classList.remove('hidden');
            }
            return;
        }
        document.getElementById('den-folio-code').textContent = data.folio;
        document.getElementById('denuncia-form').classList.add('hidden');
        document.getElementById('den-folio-result').classList.remove('hidden');
    } catch (err) {
        if (errBox) {
            errBox.textContent = 'Error de conexión. Intenta nuevamente.';
            errBox.classList.remove('hidden');
        }
    } finally {
        if (btn) { btn.disabled = false; btn.innerHTML = "<i class='bx bx-send'></i> Enviar denuncia anónima"; }
    }
};

window.copyDenunciaFolio = () => {
    const code = document.getElementById('den-folio-code')?.textContent || '';
    if (!code) return;
    navigator.clipboard?.writeText(code).then(() => alert(`Folio ${code} copiado.`));
};

window.resetDenunciaForm = () => {
    const form = document.getElementById('denuncia-form');
    if (form) { form.reset(); form.classList.remove('hidden'); }
    const count = document.getElementById('den-char-count');
    if (count) count.textContent = '0 / 2000';
    document.getElementById('den-folio-result')?.classList.add('hidden');
};

function renderDenunciaCard(d, showFolio = true, showApoyo = false) {
    const statusClass = `denuncia-status-${String(d.estado || 'Recibida').split(' ')[0]}`;
    const fechaTxt = d.fecha ? new Date(d.fecha).toLocaleDateString('es-MX', { year: 'numeric', month: 'short', day: 'numeric' }) : '';
    const supported = getSupportedFolios().has(d.folio);
    const apoyosCount = Number(d.apoyos || 0);
    return `
        <article class="denuncia-card">
            <div class="denuncia-card-top">
                <span class="denuncia-cat">${escapeAttr(d.categoria)} · ${escapeAttr(d.municipio)}</span>
                <span class="denuncia-status-badge ${statusClass}">${escapeAttr(d.estado || 'Recibida')}</span>
            </div>
            <div class="denuncia-card-meta">
                ${showFolio && d.folio ? `<strong>${escapeAttr(d.folio)}</strong> · ` : ''}
                ${d.ubicacion ? `${escapeAttr(d.ubicacion)} · ` : ''}
                ${escapeAttr(fechaTxt)}
            </div>
            <div class="denuncia-card-desc">${escapeAttr(d.descripcion)}</div>
            ${d.nota_admin ? `<div class="denuncia-admin-reply"><strong>Respuesta Redacción Intlax:</strong> ${escapeAttr(d.nota_admin)}</div>` : ''}
            ${showApoyo && d.folio ? `
                <div class="denuncia-card-footer">
                    <span style="font-size:11px; color:#8E8E93;">Reporte ciudadano verificado</span>
                    <button type="button" class="denuncia-apoyar-btn ${supported ? 'apoyada' : ''}" ${supported ? 'disabled' : ''} onclick="window.apoyarDenuncia('${escapeAttr(d.folio)}', this)">
                        <i class='bx ${supported ? 'bxs-like' : 'bx-like'}'></i>
                        <span>${supported ? 'Apoyada' : 'Apoyar'} (<span class="apoyo-count">${apoyosCount}</span>)</span>
                    </button>
                </div>
            ` : ''}
        </article>
    `;
}

window.apoyarDenuncia = async (folio, btn) => {
    if (!folio || !btn || btn.disabled) return;
    if (getSupportedFolios().has(folio)) return;
    btn.disabled = true;
    try {
        const res = await fetch(`/api/v1/denuncias/${encodeURIComponent(folio)}/apoyar`, { method: 'POST' });
        const data = await res.json();
        if (!res.ok) {
            btn.disabled = false;
            return;
        }
        saveSupportedFolio(folio);
        btn.classList.add('apoyada');
        const count = Number(data.apoyos || 0);
        btn.innerHTML = `<i class='bx bxs-like'></i><span>Apoyada (<span class="apoyo-count">${count}</span>)</span>`;
        const cached = publicDenunciasCache.find(item => item.folio === folio);
        if (cached) cached.apoyos = count;
    } catch {
        btn.disabled = false;
    }
};

function renderPublicDenunciasList() {
    const list = document.getElementById('den-publicas-list');
    const moreWrap = document.getElementById('den-publicas-more-wrap');
    const moreBtn = document.getElementById('den-publicas-more-btn');
    if (!list) return;

    if (!publicDenunciasCache.length) {
        list.innerHTML = `<p style="color:#8E8E93; text-align:center; padding:24px;">Aún no hay reportes publicados en esta categoría. ¡Puedes ser el primero en enviar una denuncia anónima!</p>`;
        if (moreWrap) moreWrap.classList.add('hidden');
        return;
    }

    const visible = publicDenunciasShowAll ? publicDenunciasCache : publicDenunciasCache.slice(0, DENUNCIAS_PAGE_LIMIT);
    list.innerHTML = visible.map(d => renderDenunciaCard(d, false, true)).join('');

    if (moreWrap && moreBtn) {
        if (publicDenunciasCache.length > DENUNCIAS_PAGE_LIMIT) {
            moreWrap.classList.remove('hidden');
            const remaining = publicDenunciasCache.length - DENUNCIAS_PAGE_LIMIT;
            moreBtn.textContent = publicDenunciasShowAll ? 'Ver menos reportes' : `Ver más reportes (${remaining} restantes)`;
        } else {
            moreWrap.classList.add('hidden');
        }
    }
}

window.toggleMorePublicDenuncias = () => {
    publicDenunciasShowAll = !publicDenunciasShowAll;
    renderPublicDenunciasList();
};

window.filterPublicDenuncias = (categoria, btn) => {
    publicDenunciasCategory = categoria || 'Todas';
    publicDenunciasShowAll = false;
    document.querySelectorAll('.denuncia-chip').forEach(c => c.classList.toggle('active', c === btn));
    window.loadPublicDenuncias(publicDenunciasCategory);
};

window.buscarDenunciaFolio = async (e) => {
    e.preventDefault();
    const folio = (document.getElementById('den-folio-input')?.value || '').trim().toUpperCase();
    const box = document.getElementById('den-track-result');
    if (!box) return;
    box.innerHTML = `<p style="color:#8E8E93; text-align:center; padding:14px;">Consultando folio...</p>`;
    try {
        const res = await fetch(`/api/v1/denuncias/folio/${encodeURIComponent(folio)}`);
        const data = await res.json();
        if (!res.ok) {
            box.innerHTML = `<div class="denuncia-error">${escapeAttr(data.error || 'No se encontró el folio.')}</div>`;
            return;
        }
        box.innerHTML = renderDenunciaCard(data.denuncia, true, false);
    } catch {
        box.innerHTML = `<div class="denuncia-error">Error de conexión al consultar el folio.</div>`;
    }
};

window.loadPublicDenuncias = async (categoria) => {
    const list = document.getElementById('den-publicas-list');
    if (!list) return;
    const cat = categoria !== undefined ? categoria : publicDenunciasCategory;
    list.innerHTML = `<p style="color:#8E8E93; text-align:center; padding:20px;">Cargando reportes...</p>`;
    try {
        const qs = cat && cat !== 'Todas' ? `?categoria=${encodeURIComponent(cat)}` : '';
        const res = await fetch(`/api/v1/denuncias/publicas${qs}`);
        const data = await res.json();
        publicDenunciasCache = data.denuncias || [];
        renderPublicDenunciasList();
    } catch {
        list.innerHTML = `<div class="denuncia-error">No se pudieron cargar las denuncias publicadas.</div>`;
    }
};

// --- Sistema de Notificaciones en Tiempo Real y Web Push (segundo plano) ---
let notifSwReg = null;
let notifLastItems = [];

function urlBase64ToUint8Array(base64String) {
    const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
    const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
    const rawData = window.atob(base64);
    const outputArray = new Uint8Array(rawData.length);
    for (let i = 0; i < rawData.length; ++i) outputArray[i] = rawData.charCodeAt(i);
    return outputArray;
}

function updateNotifBadge(items) {
    const badge = document.getElementById('notif-badge');
    if (!badge) return;
    const lastSeenMs = Number(localStorage.getItem('intlax_last_notif_seen') || 0);
    if (!lastSeenMs) {
        // Primera visita: no mostrar contador falso
        badge.classList.add('hidden');
        badge.textContent = '';
        return;
    }
    const unread = (items || []).filter(n => {
        const t = Date.parse(n.fecha || 0) || 0;
        return t > lastSeenMs;
    }).length;
    if (unread > 0) {
        badge.textContent = unread > 9 ? '9+' : String(unread);
        badge.classList.remove('hidden');
    } else {
        badge.classList.add('hidden');
        badge.textContent = '';
    }
}

async function refreshPushButtonState() {
    const btn = document.getElementById('notif-push-toggle-btn');
    const status = document.getElementById('notif-push-status');
    if (!btn || !status) return;

    const supported = ('serviceWorker' in navigator) && ('PushManager' in window) && ('Notification' in window);
    if (!supported) {
        btn.disabled = true;
        btn.innerHTML = "<i class='bx bx-bell-off'></i> No disponible en este navegador";
        status.textContent = 'En iPhone/iPad, agrega Intlax a tu pantalla de inicio (Compartir → Agregar a inicio) para activar alertas push.';
        return;
    }

    if (Notification.permission === 'denied') {
        btn.disabled = true;
        btn.classList.remove('active');
        btn.innerHTML = "<i class='bx bx-bell-off'></i> Notificaciones bloqueadas";
        status.textContent = 'Habilita el permiso de notificaciones en la configuración de tu navegador para activarlas.';
        return;
    }

    try {
        if (!notifSwReg) notifSwReg = await navigator.serviceWorker.register('/sw.js');
        const sub = await notifSwReg.pushManager.getSubscription();
        if (sub) {
            btn.disabled = false;
            btn.classList.add('active');
            btn.innerHTML = "<i class='bx bxs-bell-ring'></i> Alertas activadas (toca para desactivar)";
            status.textContent = 'Recibirás alertas de nuevas noticias incluso con el navegador cerrado.';
        } else {
            btn.disabled = false;
            btn.classList.remove('active');
            btn.innerHTML = "<i class='bx bx-bell-plus'></i> Activar notificaciones";
            status.textContent = 'Primero te pediremos permiso para enviarte alertas de última hora.';
        }
    } catch {
        status.textContent = 'Toca el botón para intentar activar las notificaciones.';
    }
}

window.loadRecentNotifications = async () => {
    const list = document.getElementById('notif-list');
    try {
        const res = await fetch('/api/v1/notificaciones/recientes');
        const data = await res.json();
        notifLastItems = data.notificaciones || [];
        updateNotifBadge(notifLastItems);
        if (!list) return;
        if (!notifLastItems.length) {
            list.innerHTML = '<p style="color:#8E8E93; font-size:13px; text-align:center; padding:18px;">No hay notificaciones recientes.</p>';
            return;
        }
        list.innerHTML = notifLastItems.map(n => {
            const fechaTxt = n.fecha ? new Date(n.fecha).toLocaleDateString('es-MX', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';
            return `
                <a class="notif-item" href="/noticias/${escapeAttr(n.slug)}" onclick="window.closeNotificationsPanel()">
                    <img src="${safeUrl(n.imageUrl, '/img/placeholder-noticia.jpg')}" alt="${escapeAttr(n.titulo)}" onerror="this.onerror=null;this.src='/img/placeholder-noticia.jpg';">
                    <div class="notif-item-body">
                        <div class="notif-item-cat">${escapeAttr(n.categoria_impacto || 'GENERAL')} · ${escapeAttr(n.municipio_tag || 'Tlaxcala')}</div>
                        <div class="notif-item-title">${escapeAttr(n.titulo)}</div>
                        <div class="notif-item-date">${escapeAttr(fechaTxt)}</div>
                    </div>
                </a>
            `;
        }).join('');
    } catch {
        if (list) list.innerHTML = '<p style="color:#fca5a5; font-size:13px; text-align:center; padding:18px;">No se pudieron cargar las notificaciones.</p>';
    }
};

window.toggleNotificationsPanel = async (e) => {
    if (e) e.stopPropagation();
    const panel = document.getElementById('intlax-notif-panel');
    const backdrop = document.getElementById('notif-backdrop');
    if (!panel || !backdrop) return;
    const isOpening = panel.classList.contains('hidden');
    if (!isOpening) {
        window.closeNotificationsPanel();
        return;
    }
    panel.classList.remove('hidden');
    backdrop.classList.remove('hidden');
    // Marcar como vistas y ocultar el contador
    localStorage.setItem('intlax_last_notif_seen', String(Date.now()));
    const badge = document.getElementById('notif-badge');
    if (badge) { badge.classList.add('hidden'); badge.textContent = ''; }
    await Promise.all([refreshPushButtonState(), window.loadRecentNotifications()]);
};

window.closeNotificationsPanel = () => {
    document.getElementById('intlax-notif-panel')?.classList.add('hidden');
    document.getElementById('notif-backdrop')?.classList.add('hidden');
};

window.togglePushSubscription = async () => {
    const btn = document.getElementById('notif-push-toggle-btn');
    const status = document.getElementById('notif-push-status');
    if (!btn || !status) return;
    btn.disabled = true;

    try {
        if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
            await refreshPushButtonState();
            return;
        }
        if (!notifSwReg) notifSwReg = await navigator.serviceWorker.register('/sw.js');
        const existingSub = await notifSwReg.pushManager.getSubscription();

        if (existingSub) {
            await fetch('/api/v1/push/unsubscribe', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ endpoint: existingSub.endpoint })
            }).catch(() => {});
            await existingSub.unsubscribe();
            await refreshPushButtonState();
            return;
        }

        const permission = await Notification.requestPermission();
        if (permission !== 'granted') {
            status.textContent = 'No diste permiso para notificaciones. Puedes activarlo después desde la configuración del navegador.';
            await refreshPushButtonState();
            return;
        }

        const keyRes = await fetch('/api/v1/push/public-key');
        const keyData = await keyRes.json();
        if (!keyData.enabled || !keyData.publicKey) {
            status.textContent = 'El servidor aún está iniciando el servicio de alertas. Intenta en unos minutos.';
            btn.disabled = false;
            return;
        }

        const sub = await notifSwReg.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: urlBase64ToUint8Array(keyData.publicKey)
        });

        const saveRes = await fetch('/api/v1/push/subscribe', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ subscription: sub.toJSON() })
        });
        if (!saveRes.ok) throw new Error('Error guardando suscripción');

        await refreshPushButtonState();
    } catch (err) {
        status.textContent = 'No se pudo activar las alertas en este momento.';
        btn.disabled = false;
    }
};

function initNotificationsSystem() {
    if ('serviceWorker' in navigator) {
        navigator.serviceWorker.register('/sw.js').then((reg) => {
            notifSwReg = reg;
        }).catch(() => {});
    }
    window.loadRecentNotifications();
}


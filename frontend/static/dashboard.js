        // ─── v1.9.12: sesión verificada (verificación en dos pasos) ──────────
        // Manejo central de las respuestas: si una petición vuelve con
        // 403 {"detail": "verificacion_requerida"}, la sesión del panel venció
        // o se cerró desde otro lado, y se vuelve a /dashboard, que pide el
        // código. Con la verificación apagada esa respuesta no existe: el
        // envoltorio solo mira los 403 y devuelve la respuesta intacta.
        (function () {
            const fetchOriginal = window.fetch.bind(window);
            let redirigiendo = false;
            window.fetch = async function (...args) {
                const resp = await fetchOriginal(...args);
                if (resp.status === 403 && !redirigiendo) {
                    try {
                        const datos = await resp.clone().json();
                        if (datos && datos.detail === 'verificacion_requerida') {
                            redirigiendo = true;
                            window.location.href = '/dashboard';
                        }
                    } catch (e) { /* no era JSON: un 403 cualquiera */ }
                }
                return resp;
            };
        })();

        // Al cortarse un stream (EventSource no informa el código HTTP) se
        // hace una consulta liviana para distinguir un corte de red de una
        // sesión vencida; si venció, el envoltorio de arriba redirige. Solo con
        // la verificación activa y como mucho cada 15 s.
        let _ultimoSondeoSesion = 0;
        function _sondearSesionTrasCorte() {
            if (document.body?.dataset?.dosPasos !== '1') return;
            const ahora = Date.now();
            if (ahora - _ultimoSondeoSesion < 15000) return;
            _ultimoSondeoSesion = ahora;
            fetch('/api/seguridad/sesion', { cache: 'no-store' }).catch(() => { /* sin red: el banner ya avisa */ });
        }

        function formatLatency(totalSeconds, decimals = 1) {
            if (totalSeconds === null || totalSeconds === undefined) return 'N/A';
            const val = parseFloat(totalSeconds);
            if (val < 60) return `${val.toFixed(decimals)}s`;
            const h = Math.floor(val / 3600);
            const m = Math.floor((val % 3600) / 60);
            const s = Math.round(val % 60);
            if (h > 0) return `${h}h ${m}m ${s}s`;
            return `${m}m ${s}s`;
        }

        const _metricState = {};
        const SPARK_HISTORY = {
            'spark-pending':  new Array(60).fill(0),
            'spark-sent':     new Array(60).fill(0),
            'spark-failed':   new Array(60).fill(0),
            'spark-retries':  new Array(60).fill(0),
            'spark-push':     new Array(60).fill(0),
        };

        function updateSparkline(sparkId, metricId) {
            const history = SPARK_HISTORY[sparkId];
            history.push(_metricState[metricId] || 0);
            history.shift();

            const svg = document.getElementById(sparkId);
            if (!svg) return;

            const max = Math.max(...history, 1);
            const W = 120, H = 28;
            const pts = history.map((v, i) => {
                const x = (i / (history.length - 1)) * W;
                const y = H - (v / max) * H;
                return `${x.toFixed(1)},${y.toFixed(1)}`;
            }).join(' ');

            let poly = svg.querySelector('polyline');
            if (!poly) {
                poly = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
                svg.appendChild(poly);
            }
            poly.setAttribute('points', pts);
        }

        const _providerEventCounts = {};

        // Caudal REAL, calculado por el servidor sobre la tabla completa.
        //
        // _providerEventCounts contaba eventos de la muestra de actividad
        // reciente, que está acotada a 200 filas. A 40 msg/s esas 200 filas se
        // consumen en 5 segundos, y la ventana de cálculo es de 60: la píldora
        // marcaba 200 ev/min mientras entraban ~2.400. No era un error de
        // aritmética, miraba una muestra truncada.
        //
        // El servidor ya publicaba este contador (dashboard.py:185-187) y el
        // Monitor Interno ya lo consumía; la píldora simplemente no lo miraba.
        // Clave: "proveedor_entorno". Ventana: 30 segundos.
        let _throughputServidor = {};

        const VENTANA_THROUGHPUT_SEG = 30;

        function _caudalPorMinuto(proveedor, entorno) {
            // El servidor cuenta sobre 30 s; la píldora muestra por minuto.
            if (entorno) {
                const n = _throughputServidor[`${proveedor}_${entorno}`.toLowerCase()];
                return n ? Math.round(n * (60 / VENTANA_THROUGHPUT_SEG)) : 0;
            }
            // Sin entorno: sumar todos los del proveedor.
            let total = 0;
            for (const [clave, n] of Object.entries(_throughputServidor)) {
                if (clave.toLowerCase().startsWith(`${proveedor.toLowerCase()}_`)) total += n;
            }
            return total ? Math.round(total * (60 / VENTANA_THROUGHPUT_SEG)) : 0;
        }
        const _seenEventIds = new Set();
        const SEEN_IDS_MAX = 2000;
        const RATE_WINDOW_MS = 60_000;

        function updateProviderBar(recentEvents) {
            const now = Date.now();
            recentEvents.forEach(ev => {
                const uniqueId = `${ev.provider}-${ev.env}-${ev.id}-${ev.time}`;
                if (!ev.id || _seenEventIds.has(uniqueId)) return;  // ya contado, ignorar

                // Silenciar eventos históricos que tienen más de 60 segundos
                if (ev.time) {
                    const eventTimestamp = new Date(ev.time.replace(' (UTC)', 'Z')).getTime();
                    if (!isNaN(eventTimestamp) && now - eventTimestamp > RATE_WINDOW_MS) return;
                }

                // Agregar al Set con límite de tamaño (evita memory leak en sesiones largas)
                _seenEventIds.add(uniqueId);
                if (_seenEventIds.size > SEEN_IDS_MAX) {
                    // Eliminar el primer elemento insertado (el más antiguo)
                    _seenEventIds.delete(_seenEventIds.values().next().value);
                }

                const key = ev.provider.toLowerCase();
                if (!_providerEventCounts[key]) _providerEventCounts[key] = [];
                _providerEventCounts[key].push(now);
            });

            Object.keys(_providerEventCounts).forEach(key => {
                _providerEventCounts[key] = _providerEventCounts[key]
                    .filter(t => now - t < RATE_WINDOW_MS);
            });

            const bar = document.getElementById('provider-status-bar');
            if (!bar) return;

            const failedProviders = new Set(
                recentEvents.filter(e => e.status === 'failed').map(e => e.provider.toLowerCase())
            );

            // Los chips de salud van PRIMERO y no dependen del throughput reciente.
            //
            // El contador _providerEventCounts solo suma eventos de los últimos 60s.
            // Una integración que reporta cada 30 minutos, o que está detenida por un
            // problema, tiene ese contador vacío — y es justamente cuando más importa
            // ver su estado. Antes el guard de "sin proveedores activos" cortaba la
            // función antes de llegar acá y la barra quedaba sin información.
            const chips = renderHealthChips(failedProviders);
            if (chips) { bar.innerHTML = chips; return; }

            // Fallback: pills clásicos por throughput, mientras no haya datos de salud
            const allProviders = Object.keys(_providerEventCounts);
            if (allProviders.length === 0) {
                bar.innerHTML = '<span style="color:var(--color-gray-label);font-size:0.78rem;">Sin proveedores activos</span>';
                return;
            }

            bar.innerHTML = allProviders.map(key => {
                const rate      = _caudalPorMinuto(key, null);
                const hasFailed = failedProviders.has(key);
                const isActive  = rate > 0;
                const cls       = hasFailed ? 'has-failed' : (isActive ? 'active' : 'inactive');
                const label     = isActive ? `${rate} ev/min` : 'inactivo';
                return `<div class="provider-pill ${cls}" title="${key.toUpperCase()} — ${label}">
                    <span class="pill-dot"></span>
                    ${key.toUpperCase()}
                    <span class="pill-rate">${label}</span>
                </div>`;
            }).join('');
        }

        // ── Salud de integraciones ───────────────────────────────────────────
        // Muestra el estado real de cada integracion (auth, diccionario, ultimo
        // fetch) al lado de los pills de throughput. Un diccionario vacio o una
        // autenticacion caida se ve al instante, sin abrir el Monitor Interno.
        let _providerHealth = [];

        function setProviderHealth(list) {
            _providerHealth = Array.isArray(list) ? list : [];
        }

        // v1.9.11 (6.1): LA forma de mostrar una fecha en el panel. Hora local
        // del navegador en 24 h, AAAA-MM-DD HH:MM:SS. Con algunos idiomas del
        // navegador (es-419) toLocaleString() da 12 h sin "a. m./p. m." y 19:31
        // se lee 07:31. Acepta un Date, segundos epoch o un texto ISO; vacío o
        // inválido → "—".
        function _fechaHora(valor) {
            if (valor === null || valor === undefined || valor === '') return '—';
            const d = valor instanceof Date ? valor : new Date(typeof valor === 'number' ? valor * 1000 : valor);
            if (isNaN(d.getTime())) return '—';
            const p = n => String(n).padStart(2, '0');
            return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
        }

        function _fmtAge(sec) {
            if (sec === null || sec === undefined) return 'nunca';
            if (sec < 60)    return `hace ${sec}s`;
            if (sec < 3600)  return `hace ${Math.floor(sec / 60)}m`;
            if (sec < 86400) return `hace ${Math.floor(sec / 3600)}h`;
            return `hace ${Math.floor(sec / 86400)}d`;
        }

        function renderHealthChips(failedProviders) {
            if (!_providerHealth.length) return '';

            return _providerHealth.map(h => {
                // Circulo vacio para 'idle': se distingue del lleno incluso
                // sin color, que es lo que ve alguien con daltonismo o en una
                // captura en blanco y negro.
                const icon = h.status === 'error' ? '\u26A0'
                           : h.status === 'warn'  ? '\u25D1'
                           : h.status === 'idle'  ? '\u25CB'
                           : '\u25CF';

                // Caudal real del servidor, por proveedor Y entorno.
                // Antes contaba una muestra de 200 filas y sumaba PROD con TEST.
                const rate = _caudalPorMinuto(h.provider, h.env);

                // Detalle completo en el tooltip
                const lines = [
                    `${h.provider.toUpperCase()} (${h.env.toUpperCase()}) - ${h.detail}`,
                    `Modo: ${(h.mode || 'n/d').toUpperCase()}`,
                ];
                if (h.dict_enabled) {
                    lines.push(`Diccionario: ${h.dict_count} IDs, sync ${_fmtAge(h.dict_age_sec)}`);
                    if (h.dict_error) lines.push(`  Error: ${h.dict_error}`);
                }
                if (h.auth_ok === false && h.auth_error) lines.push(`Auth: ${h.auth_error}`);
                if (h.mode === 'pull') lines.push(`Ultimo fetch OK: ${_fmtAge(h.fetch_age_sec)}`);
                if (h.fetch_error) lines.push(`  Error fetch: ${h.fetch_error}`);
                // v1.9.6: el webhook genérico informa cada petición aceptada.
                if (h.request_age_sec !== null && h.request_age_sec !== undefined) {
                    lines.push(`Ultima peticion aceptada: ${_fmtAge(h.request_age_sec)} (${h.peticiones || 0} desde el arranque)`);
                }

                // Resumen visible: si hay problema manda el detalle;
                // si esta sano, se muestra throughput y tamano del diccionario.
                let summary;
                if (h.status !== 'ok') {
                    summary = h.detail;
                } else {
                    const parts = [];
                    if (rate > 0) parts.push(`${rate} ev/min`);
                    if (h.dict_enabled && h.dict_count) parts.push(`${h.dict_count} IDs`);
                    // Sin eventos guardados pero con peticiones aceptadas (Tive
                    // descarta casi todo por diseño): hay tráfico, no silencio.
                    const conPeticiones = h.request_age_sec !== null && h.request_age_sec !== undefined;
                    summary = parts.length ? parts.join(' \u00B7 ')
                            : conPeticiones ? 'con trafico \u00B7 sin eventos para RC'
                            : 'sin trafico';
                }

                // Boton de resincronizacion: solo cuando hay algo que reintentar
                const showResync = h.status !== 'ok' && h.dict_enabled;
                const resyncBtn = showResync
                    ? `<button class="health-resync" onclick="forceResync('${h.provider}','${h.env}',event)"
                               title="Reintentar la sincronizacion del diccionario ahora">\u21BB</button>`
                    : '';

                return `<div class="health-chip ${h.status}" title="${lines.join('\n').replace(/"/g, '&quot;')}">
                    <span class="health-icon">${icon}</span>
                    <span class="health-name">${h.provider.toUpperCase()}</span>
                    <span class="health-env env-${h.env}">${h.env.toUpperCase()}</span>
                    <span class="health-detail">${summary}</span>
                    ${resyncBtn}
                </div>`;
            }).join('');
        }

        // Resincronizacion manual de una integracion. El feedback vive en el
        // propio boton para no depender de un sistema de notificaciones global.
        async function forceResync(provider, env, ev) {
            if (ev) ev.stopPropagation();
            const btn = ev ? ev.currentTarget : null;
            if (!btn) return;

            const original = btn.textContent;
            btn.disabled = true;
            btn.classList.add('spinning');

            const restore = (text, cls) => {
                btn.classList.remove('spinning');
                btn.textContent = text;
                if (cls) btn.classList.add(cls);
                setTimeout(() => {
                    btn.disabled = false;
                    btn.textContent = original;
                    btn.classList.remove('ok', 'fail');
                }, 2500);
            };

            try {
                const r = await fetch(`/api/integrations/${provider}/${env}/resync`, { method: 'POST' });
                if (r.ok) {
                    restore('\u2713', 'ok');
                } else {
                    const data = await r.json().catch(() => ({}));
                    console.warn('Resync rechazado:', data.detail || r.status);
                    restore('\u2717', 'fail');
                }
            } catch (e) {
                console.warn('Error de red en resync:', e);
                restore('\u2717', 'fail');
            }
        }

        function injectSkeletonRows(tbodyId, cols, rowCount = 5) {
            const tbody = document.getElementById(tbodyId);
            if (!tbody || tbody.children.length > 0) return;
            tbody.innerHTML = Array(rowCount).fill(null).map(() =>
                `<tr class="skeleton-row">${Array(cols).fill('<td>&nbsp;</td>').join('')}</tr>`
            ).join('');
        }

        let _reconnectTimer    = null;
        let _reconnectDelay    = 5;
        let _countdownInterval = null;

        function showDisconnectBanner(message = 'Conexión perdida con el servidor') {
            const banner = document.getElementById('disconnect-banner');
            const msg    = document.getElementById('disconnect-message');
            const cdEl   = document.getElementById('disconnect-countdown');
            if (!banner) return;
            msg.textContent    = message;
            banner.style.display = 'flex';

            let remaining = _reconnectDelay;
            clearInterval(_countdownInterval);
            cdEl.textContent = `— reintentando en ${remaining}s`;
            _countdownInterval = setInterval(() => {
                remaining--;
                cdEl.textContent = remaining > 0
                    ? `— reintentando en ${remaining}s` : '— conectando...';
                if (remaining <= 0) clearInterval(_countdownInterval);
            }, 1000);

            clearTimeout(_reconnectTimer);
            _reconnectTimer = setTimeout(manualReconnect, _reconnectDelay * 1000);
            _reconnectDelay = Math.min(_reconnectDelay * 2, 60);
        }

        function hideDisconnectBanner() {
            const banner = document.getElementById('disconnect-banner');
            if (banner) banner.style.display = 'none';
            clearTimeout(_reconnectTimer);
            clearInterval(_countdownInterval);
            _reconnectDelay = 5;
        }

        function manualReconnect() {
            clearTimeout(_reconnectTimer);
            clearInterval(_countdownInterval);
            if (window.evtSource) {
                window.evtSource.close();
            }
            
            const timestamp = Date.now();
            if (currentProviderFilter === 'all' && currentStatusFilter === 'all') {
                window.evtSource = new EventSource('/api/stats/stream?t=' + timestamp);
            } else {
                window.evtSource = new EventSource(`/api/stats/stream?provider=${currentProviderFilter}&status=${currentStatusFilter}&t=${timestamp}`);
            }

            window.evtSource.onmessage = e => renderStats(JSON.parse(e.data));
            window.evtSource.onerror = () => {
                document.getElementById('sync-status').textContent = 'Pérdida de Conexión';
                document.querySelector('.pulse').style.backgroundColor = '#EF4444';
                showDisconnectBanner('Conexión SSE interrumpida — reconectando...');
                _sondearSesionTrasCorte();
            };
        }

        let currentConfigs = [];
        
        // Variables globales para filtros
        let currentStatusFilter = 'all';
        let currentProviderFilter = 'all';
        let currentLatencyFilter = 'all';
        // Solo alarmas y alertas, sin reportes de posición. Se filtra en el
        // servidor: sin filtros la grilla trae los últimos 200 eventos, y entre
        // ellos puede no haber ninguna alarma.
        let currentSoloEventos = false;
        let _ultimaRecargaSoloEventos = 0;
        let allRecentEvents = [];
        let expandedRows = new Set();
        
        // Carga eventos filtrados desde el backend cuando hay filtros activos
        async function fetchFilteredEvents() {
            const hasFilter = currentStatusFilter !== 'all' || currentProviderFilter !== 'all' || currentSoloEventos;
            if (!hasFilter) {
                // Sin filtros: la grilla se alimenta del SSE normalmente
                renderRecentTable();
                return;
            }
            try {
                const params = new URLSearchParams();
                if (currentStatusFilter !== 'all') params.set('status', currentStatusFilter);
                if (currentProviderFilter !== 'all') params.set('provider', currentProviderFilter);
                if (currentSoloEventos) params.set('solo_eventos', 'true');
                const res = await fetch(`/api/stats?${params.toString()}`, { cache: 'no-store' });
                const data = await res.json();
                allRecentEvents = data.recent || [];
                renderRecentTable();
            } catch(e) {
                console.error('Error al cargar eventos filtrados:', e);
            }
        }

        function setFilterStatus(status) {
            currentStatusFilter = status;
            fetchFilteredEvents();
        }
        
        function setFilterProvider(provider) {
            currentProviderFilter = provider.toLowerCase();
            fetchFilteredEvents();
        }

        function setFilterSoloEventos(activo) {
            currentSoloEventos = !!activo;
            fetchFilteredEvents();
        }

        function setFilterLatency(latency) {
            currentLatencyFilter = latency;
            renderRecentTable();
        }
        
        function resetFilters() {
            currentStatusFilter = 'all';
            currentProviderFilter = 'all';
            currentLatencyFilter = 'all';
            currentSoloEventos = false;
            const soloEventos = document.getElementById('filter-solo-eventos');
            if (soloEventos) soloEventos.checked = false;
            const statusDropdown = document.getElementById('filter-status');
            if(statusDropdown) statusDropdown.value = 'all';
            document.getElementById('filter-provider').value = 'all';
            document.getElementById('filter-latency').value = 'all';
            renderRecentTable();
        }

        function downloadExcel() {
            let filtered = allRecentEvents;
            
            if (currentStatusFilter !== 'all') {
                filtered = filtered.filter(ev => ev.status === currentStatusFilter);
            }
            if (currentProviderFilter !== 'all') {
                filtered = filtered.filter(ev => ev.provider.toLowerCase() === currentProviderFilter);
            }
            if (currentSoloEventos) {
                filtered = filtered.filter(ev => ev.es_evento);
            }
            if (currentLatencyFilter !== 'all') {
                filtered = filtered.filter(ev => {
                    const lat = ev.rc_latency_sec !== null && ev.rc_latency_sec !== undefined ? ev.rc_latency_sec : ev.latency_sec;
                    if (lat === null || lat === undefined) return false;
                    if (currentLatencyFilter === 'low') return lat <= 2;
                    if (currentLatencyFilter === 'medium') return lat > 2 && lat <= 9;
                    if (currentLatencyFilter === 'high') return lat >= 10;
                    return true;
                });
            }
            
            if (filtered.length === 0) {
                alert("No hay datos en pantalla para exportar.");
                return;
            }
            
            const headers = [
                "Proveedor", "Entorno", "Activo / Patente", "Estado", "Última Actualización",
                "Fecha GPS", "Latencia Transmisión", "Coordenadas", "Dirección", "Altitud",
                "Velocidad", "Ignición", "Batería", "Temperatura", "Odómetro", "Código EV",
                "Job ID", "Recepcionado Assistcargo", "Enviado a RC", "Latencia Hub AC",
                "Recepcionado RC", "Latencia RC", "Respuesta RC (Error)"
            ];
            
            let csvRows = [];
            csvRows.push(headers.join(";"));
            
            filtered.forEach(ev => {
                let statusText = 'En Cola';
                if (ev.status === 'sent') statusText = 'Enviado';
                else if (ev.status === 'simulado') statusText = 'Simulado (no enviado a RC)';
                else if (ev.status === 'failed') statusText = 'Error';
                else if (ev.status === 'pending' && ev.retry_count > 0) statusText = `Reintento ${ev.retry_count}/4`;
                
                let transSec = ev.transmission_latency_sec;
                let displayTrans = 'N/A';
                if (transSec !== null && transSec !== undefined) {
                    displayTrans = formatLatency(transSec, 1);
                }
                
                let lat = ev.latency_sec;
                let displayHub = 'N/A';
                if (lat !== null && lat !== undefined) {
                    displayHub = formatLatency(lat, 2);
                }

                let rcLat = ev.rc_latency_sec;
                let displayRc = 'N/A';
                if (rcLat !== null && rcLat !== undefined) {
                    displayRc = `${rcLat.toFixed(3)}s`;
                }
                
                let timeSentText = ev.time_sent || 'N/A';
                let timeReceivedRcText = ev.time_received_rc || 'N/A';
                
                const row = [
                    ev.provider.toUpperCase(),
                    ev.env.toUpperCase(),
                    ev.chassis,
                    statusText.toUpperCase(),
                    ev.time || 'N/A',
                    ev.device_date || 'N/A',
                    displayTrans,
                    ev.coords || 'Sin GPS',
                    ev.course !== null ? ev.course + '°' : 'N/A',
                    ev.altitude !== null ? ev.altitude + 'm' : 'N/A',
                    ev.speed + ' km/h',
                    ev.ignition,
                    ev.battery !== null ? ev.battery + '%' : 'N/A',
                    ev.temperature !== null ? ev.temperature + '°' : 'N/A',
                    ev.odometer !== null ? ev.odometer : 'N/A',
                    ev.code || 'N/A',
                    ev.job_id || 'N/A',
                    ev.time_received || 'N/A',
                    timeSentText,
                    displayHub,
                    timeReceivedRcText,
                    displayRc,
                    ev.rc_response ? ev.rc_response.replace(/[\n\r;]/g, " ") : ""
                ];
                
                const sanitizedRow = row.map(val => {
                    let s = String(val);
                    if (s.includes(";") || s.includes('"') || s.includes("\n")) {
                        s = '"' + s.replace(/"/g, '""') + '"';
                    }
                    return s;
                });
                
                csvRows.push(sanitizedRow.join(";"));
            });
            
            const csvString = "\uFEFF" + csvRows.join("\n");
            const blob = new Blob([csvString], { type: "text/csv;charset=utf-8;" });
            
            const link = document.createElement("a");
            const url = URL.createObjectURL(blob);
            link.setAttribute("href", url);
            
            const cleanDate = new Date().toISOString().slice(0, 10);
            link.setAttribute("download", `reporte_actividad_comando_${cleanDate}.csv`);
            link.style.visibility = 'hidden';
            document.body.appendChild(link);
            link.click();
            document.body.removeChild(link);
        }


        // ─── Jerarquía visual de las cards ───────────────────────────────────
        // Las siete métricas tenían el mismo peso visual: "Fallidos: 0" resaltaba
        // igual que "Enviados: 25.277". El ojo tenía que leerlas todas para saber
        // si algo andaba mal.
        //
        // Criterio: una métrica de problema (fallidos, reintentos, cola) en cero
        // es una buena noticia y se atenúa; con valor se enciende. Las de volumen
        // (enviados) mantienen su peso normal siempre.
        function applyCardHierarchy(data) {
            const estado = {
                pending: data.pending || 0,
                sent:    data.sent    || 0,
                failed:  data.fallidos_ahora ?? data.failed ?? 0,
                retries: data.retries || 0,
            };

            document.querySelectorAll('.card[data-metric]').forEach(card => {
                const metrica = card.dataset.metric;
                const valor   = estado[metrica] ?? 0;

                card.classList.remove('card-idle', 'card-alert', 'card-warn');

                if (metrica === 'sent') return;   // el volumen no se atenúa

                if (valor === 0) {
                    card.classList.add('card-idle');
                } else if (metrica === 'failed') {
                    card.classList.add('card-alert');   // fallidos: siempre crítico
                } else {
                    card.classList.add('card-warn');    // cola o reintentos con carga
                }
            });
        }


        // Copia al portapapeles el listado de datos a solicitar al proveedor,
        // para pegarlo directamente en un mail sin reescribirlo cada vez.
        function copiarChecklistProveedor(ev) {
            const texto = document.getElementById('ob-checklist')?.textContent || '';
            const btn = ev ? ev.currentTarget : null;
            const original = btn ? btn.textContent : '';

            navigator.clipboard.writeText(texto).then(() => {
                if (btn) {
                    btn.textContent = 'Copiado';
                    btn.classList.add('ok');
                    setTimeout(() => { btn.textContent = original; btn.classList.remove('ok'); }, 2000);
                }
            }).catch(() => {
                if (btn) {
                    btn.textContent = 'Error';
                    setTimeout(() => { btn.textContent = original; }, 2000);
                }
            });
        }


        // Advertencia de modo simulado. Se mantiene visible mientras haya al menos
        // una integración con use_mock activo: en ese estado el dashboard muestra
        // "ENVIADO" para eventos que nunca salieron hacia Recurso Confiable.
        function updateMockBanner(mockProviders) {
            const banner = document.getElementById('mock-banner');
            if (!banner) return;

            const lista = Array.isArray(mockProviders) ? mockProviders : [];
            if (!lista.length) {
                banner.style.display = 'none';
                return;
            }

            const detalle = document.getElementById('mock-banner-detail');
            if (detalle) {
                detalle.textContent = lista.length === 1
                    ? `en ${lista[0].toUpperCase()}`
                    : `en ${lista.length} integraciones: ${lista.join(', ').toUpperCase()}`;
            }
            banner.style.display = 'flex';
        }


        // ─── Mantenimiento de bases de datos ─────────────────────────────────
        async function loadDbStats() {
            const tbody = document.getElementById('db-maint-body');
            if (!tbody) return;
            tbody.innerHTML = '<tr><td colspan="9" style="text-align:center;color:var(--color-gray-label);padding:1.5rem;">Cargando...</td></tr>';

            try {
                const res = await fetch('/api/maintenance/db-stats');
                const data = await res.json();

                const total = document.getElementById('db-total-size');
                if (total) total.textContent = `${data.total_mb} MB en total`;

                if (!data.databases || !data.databases.length) {
                    tbody.innerHTML = '<tr><td colspan="9" style="text-align:center;color:var(--color-gray-label);padding:1.5rem;">Sin bases de datos operativas.</td></tr>';
                    return;
                }

                tbody.innerHTML = data.databases.map(db => {
                    const b = db.by_status;
                    // El color acompaña el tamaño: a partir de 1 GB conviene mirarlo.
                    const cls = db.size_mb > 1024 ? 'size-alto'
                              : db.size_mb > 256  ? 'size-medio' : '';
                    // El boton se habilita si hay filas que borrar O si hay
                    // espacio que devolver al sistema. Antes solo miraba las
                    // filas, y una base de 406 MB con cero eventos quedaba en
                    // un callejon sin salida: nada que purgar, boton gris, y
                    // ninguna forma de recuperar el disco desde el panel.
                    const recuperable = db.reclaimable_mb || 0;
                    // Lo despachado que todavía no venció la retención. El
                    // operador puede querer liberarlo igual: es su decisión, y
                    // como se respalda antes de borrar no hay pérdida.
                    const despachados = (db.by_status?.sent || 0) + (db.by_status?.failed || 0);
                    const sinVencer = Math.max(0, despachados - db.purgeable);
                    const puedePurgar = db.purgeable > 0 || recuperable >= 1 || sinVencer > 0;
                    const soloCompactar = db.purgeable === 0 && sinVencer === 0 && recuperable >= 1;
                    return `<tr>
                        <td><strong>${db.provider.toUpperCase()}</strong>
                            <span class="env-tag env-${db.env}">${db.env.toUpperCase()}</span></td>
                        <td class="${cls}"><strong>${db.size_mb.toLocaleString()} MB</strong></td>
                        <td>${db.total_events.toLocaleString()}</td>
                        <td>${b.pending.toLocaleString()}</td>
                        <td>${b.processing.toLocaleString()}</td>
                        <td>${b.sent.toLocaleString()}</td>
                        <td class="${b.failed > 0 ? 'size-alto' : ''}">${b.failed.toLocaleString()}</td>
                        <td><strong>${db.purgeable.toLocaleString()}</strong>
                            ${sinVencer > 0 ? `<br><span style="font-size:0.7rem;color:var(--color-gray-label);">
                                + ${sinVencer.toLocaleString()} sin vencer</span>` : ''}
                            ${recuperable >= 1 ? `<br><span style="font-size:0.7rem;color:var(--color-gray-label);">
                                ${recuperable.toLocaleString()} MB recuperables</span>` : ''}</td>
                        <td>
                            <button class="btn-purge" ${puedePurgar ? '' : 'disabled'}
                                    onclick="purgeNow('${db.provider}','${db.env}',${db.purgeable},${recuperable},${sinVencer},event)"
                                    title="${soloCompactar
                                        ? 'No hay eventos para borrar, pero se puede devolver al sistema el espacio libre del archivo'
                                        : puedePurgar ? 'Respalda a JSONL y elimina los eventos ya despachados'
                                        : 'No hay nada para purgar ni espacio para recuperar'}">
                                ${soloCompactar ? 'Compactar' : 'Purgar'}
                            </button>
                        </td>
                    </tr>`;
                }).join('');
            } catch (e) {
                console.error('Error cargando estadisticas de BD', e);
                tbody.innerHTML = '<tr><td colspan="9" style="text-align:center;color:var(--color-red);padding:1.5rem;">Error al cargar las estadísticas.</td></tr>';
            }
        }

        async function purgeNow(provider, env, purgeable, recuperable, sinVencer, ev) {
            // Dos operaciones distintas con el mismo boton, asi que el aviso
            // tiene que decir cual de las dos va a pasar.
            let ignorarRetencion = false;
            let mensaje;

            if (purgeable > 0) {
                mensaje = `Purgar ${provider.toUpperCase()}/${env.toUpperCase()}\n\n` +
                    `Se respaldarán a JSONL y se eliminarán ${purgeable.toLocaleString()} ` +
                    `eventos ya despachados que superaron la retención.\n` +
                    `Los pendientes y los que están en proceso no se tocan.\n\n¿Continuar?`;
            } else if ((sinVencer || 0) > 0) {
                // Nada vencido, pero hay despachados recientes. Se ofrece igual:
                // es una decisión del operador y no implica pérdida, porque se
                // respalda antes de borrar y solo alcanza lo ya enviado.
                ignorarRetencion = true;
                mensaje = `Purgar AHORA ${provider.toUpperCase()}/${env.toUpperCase()}\n\n` +
                    `No hay eventos vencidos, pero hay ${sinVencer.toLocaleString()} ya ` +
                    `despachados que aún no cumplieron la retención.\n\n` +
                    `Se respaldan a JSONL y se eliminan igual. Los pendientes y los que ` +
                    `están en proceso no se tocan.\n\n¿Continuar?`;
            } else {
                mensaje = `Compactar ${provider.toUpperCase()}/${env.toUpperCase()}\n\n` +
                    `No hay eventos para borrar. Se devolverán al sistema unos ` +
                    `${(recuperable || 0).toLocaleString()} MB de espacio libre dentro del archivo.\n` +
                    `No se elimina ningún dato.\n\n¿Continuar?`;
            }
            const ok = confirm(mensaje);
            if (!ok) return;

            const btn = ev ? ev.currentTarget : null;
            const original = btn ? btn.textContent : '';
            if (btn) { btn.disabled = true; btn.textContent = 'Purgando...'; }

            try {
                const res = await fetch(
                    `/api/maintenance/purge/${provider}/${env}?ignorar_retencion=${ignorarRetencion}`,
                    { method: 'POST' });
                const data = await res.json().catch(() => ({}));
                if (res.ok) {
                    if (btn) btn.textContent = 'Listo';
                    // El VACUUM devuelve al sistema el espacio de las filas borradas:
                    // mostrar cuánto se recuperó hace visible el efecto real.
                    if (data.freed_mb > 0) {
                        alert(`Purga completada.\n\n` +
                              `Espacio liberado: ${data.freed_mb} MB\n` +
                              `${data.size_before_mb} MB  ->  ${data.size_after_mb} MB`);
                    }
                    setTimeout(loadDbStats, 800);
                } else {
                    alert('No se pudo purgar:\n\n' + (data.detail || `HTTP ${res.status}`));
                    if (btn) { btn.disabled = false; btn.textContent = original; }
                }
            } catch (e) {
                alert('Error de red durante la purga.');
                if (btn) { btn.disabled = false; btn.textContent = original; }
            }
        }


        // ─── Comportamiento ante fallas de RC ────────────────────────────────
        async function cargarComportamientoRC() {
            try {
                const res = await fetch('/api/config/rc-behavior');
                if (!res.ok) return;
                const d = await res.json();
                const asignar = (id, valor) => {
                    const el = document.getElementById(id);
                    if (el) el.value = valor;
                };
                asignar('rc_max_reintentos', d.rc_max_reintentos);
                asignar('rc_fallos_circuito', d.rc_fallos_circuito);
                asignar('rc_liberacion_tanda', d.rc_liberacion_tanda);
                asignar('rc_recuperacion_umbral_seg', d.rc_recuperacion_umbral_seg);
                asignar('retencion_horas_db', d.retencion_horas_db);
                const et = document.getElementById('donde-retencion');
                if (et) et.textContent = d.retencion_horas_db;
            } catch (e) {
                console.warn('No se pudo cargar el comportamiento ante fallas de RC:', e);
            }
        }

        async function guardarComportamientoRC() {
            const leer = (id) => parseInt(document.getElementById(id)?.value, 10);
            const payload = {
                rc_max_reintentos: leer('rc_max_reintentos'),
                rc_fallos_circuito: leer('rc_fallos_circuito'),
                rc_liberacion_tanda: leer('rc_liberacion_tanda'),
                rc_recuperacion_umbral_seg: leer('rc_recuperacion_umbral_seg'),
                retencion_horas_db: leer('retencion_horas_db'),
            };

            if (Object.values(payload).some(v => !Number.isFinite(v))) {
                alert('Todos los valores deben ser números.');
                return;
            }

            try {
                const res = await fetch('/api/config/rc-behavior', {
                    method: 'PUT',
                    headers: {'Content-Type': 'application/json'},
                    body: JSON.stringify(payload)
                });
                const d = await res.json().catch(() => ({}));
                if (res.ok) {
                    alert('Comportamiento actualizado.\n\nSe aplica de inmediato, sin reiniciar el servicio.');
                } else {
                    alert('No se pudo guardar:\n\n' + (d.detail || `HTTP ${res.status}`));
                    cargarComportamientoRC();   // volver a mostrar lo vigente
                }
            } catch (e) {
                alert('Error de red al guardar la configuración.');
                cargarComportamientoRC();
            }
        }


        // ─── Ver la clave guardada de un webhook ─────────────────────────────
        // Las claves se guardan cifradas y el panel solo mostraba puntos, así
        // que verificar una exigía probarla contra el endpoint.
        async function verApiKey(provider, env) {
            const clave = prompt(
                `Ver la API key de ${provider.toUpperCase()}/${env.toUpperCase()}\n\n` +
                `Ingresá la contraseña de administrador para confirmar:`
            );
            if (!clave) return;

            try {
                const res = await fetch('/api/config/reveal-key', {
                    method: 'POST',
                    headers: {'Content-Type': 'application/json'},
                    body: JSON.stringify({provider_name: provider, env: env, password: clave})
                });
                const d = await res.json().catch(() => ({}));

                if (!res.ok) {
                    alert('No se pudo mostrar la clave:\n\n' + (d.detail || `HTTP ${res.status}`));
                    return;
                }
                if (!d.configurada) {
                    alert(`${provider.toUpperCase()}/${env.toUpperCase()} no tiene API key cargada.`);
                    return;
                }

                prompt(
                    `API key de ${provider.toUpperCase()}/${env.toUpperCase()}\n` +
                    `Header: ${d.header}\n\n` +
                    `Copiala de acá (Ctrl+C):`,
                    d.api_key
                );
            } catch (e) {
                alert('Error de red al consultar la clave.');
            }
        }

        // ─── Renovar el token de un proveedor PULL ───────────────────────────
        async function renovarToken(provider, env) {
            const ok = confirm(
                `Renovar el token de ${provider.toUpperCase()}/${env.toUpperCase()}\n\n` +
                `Se descarta el token guardado y se pedirá uno nuevo en el próximo ciclo.\n` +
                `Útil si el proveedor lo invalidó por su lado.\n\n¿Continuar?`
            );
            if (!ok) return;

            try {
                const res = await fetch(`/api/config/refresh-token/${provider}/${env}`, {method: 'POST'});
                const d = await res.json().catch(() => ({}));
                alert(res.ok ? d.message : ('No se pudo renovar:\n\n' + (d.detail || `HTTP ${res.status}`)));
            } catch (e) {
                alert('Error de red al renovar el token.');
            }
        }

        // Vistas
        function switchView(view) {
            document.getElementById('view-dashboard').style.display = view === 'dashboard' ? 'flex' : 'none';
            document.getElementById('view-config').style.display = view === 'config' ? 'flex' : 'none';
            document.getElementById('view-simulator').style.display = view === 'simulator' ? 'flex' : 'none';
            document.getElementById('view-history').style.display = view === 'history' ? 'flex' : 'none';
            document.getElementById('view-db-viewer').style.display = view === 'db-viewer' ? 'flex' : 'none';
            document.getElementById('view-monitor').style.display = view === 'monitor' ? 'flex' : 'none';
            if(document.getElementById('view-diagnostico')) {
                document.getElementById('view-diagnostico').style.display = view === 'diagnostico' ? 'flex' : 'none';
            }
            if(document.getElementById('view-console')) {
                document.getElementById('view-console').style.display = view === 'console' ? 'flex' : 'none';
            }
            if(document.getElementById('view-descartes')) {
                document.getElementById('view-descartes').style.display = view === 'descartes' ? 'flex' : 'none';
            }
            if(document.getElementById('view-integrations')) {
                document.getElementById('view-integrations').style.display = view === 'integrations' ? 'flex' : 'none';
            }
            
            document.getElementById('tab-dashboard').classList.toggle('active-tab', view === 'dashboard');
            document.getElementById('tab-config').classList.toggle('active-tab', view === 'config');
            document.getElementById('tab-simulator').classList.toggle('active-tab', view === 'simulator');
            document.getElementById('tab-history').classList.toggle('active-tab', view === 'history');
            document.getElementById('tab-db-viewer').classList.toggle('active-tab', view === 'db-viewer');
            document.getElementById('tab-monitor').classList.toggle('active-tab', view === 'monitor');
            if(document.getElementById('tab-diagnostico')) {
                document.getElementById('tab-diagnostico').classList.toggle('active-tab', view === 'diagnostico');
            }
            if(document.getElementById('tab-console')) {
                document.getElementById('tab-console').classList.toggle('active-tab', view === 'console');
            }
            if(document.getElementById('tab-descartes')) {
                document.getElementById('tab-descartes').classList.toggle('active-tab', view === 'descartes');
            }
            if(document.getElementById('tab-integrations')) {
                document.getElementById('tab-integrations').classList.toggle('active-tab', view === 'integrations');
            }
            
            toggleMenu(); // Cierra el menú al elegir
 
            if(window.evtSource) { window.evtSource.close(); window.evtSource = null; }

            // El stream de logs solo vive mientras la consola está visible
            if (view !== 'console') stopConsole();
            
            if (view === 'config') {
                loadConfig();
                loadRetentionConfig();
                loadDbStats();
                cargarComportamientoRC();
                cargarOpcionesDeExportacion();
                cargarInventarioDeDatos();
                cargarPrecedencia();
                cargarRetencionDescartes();
                cargarSeguridad();
            } else if (view === 'descartes') {
                cargarSeccionDescartes();
            } else if (view === 'diagnostico') {
                cargarDiagnosticoLatencia();
                cargarRedSeguridad();
                cargarDescartes();
            } else if (view === 'simulator') {
                loadSimulator();
            } else if (view === 'history') {
                loadHistory();
            } else if (view === 'console') {
                startConsole();
            } else if (view === 'db-viewer') {
                loadDatabases();
            } else if (view === 'monitor') {
                loadMonitor();
                // Inicializar el buscador de vehículos con la fecha de hoy
                const dateInput = document.getElementById('veh-date-filter');
                if (dateInput && !dateInput.value) {
                    dateInput.value = new Date().toISOString().slice(0, 10);
                }
                initVehicleProviderDropdown();
                loadVehicles();
            } else if (view === 'integrations') {
                loadIntegrationStudio();
            } else {
                
                initSSE();
            }
        }

        // Monitor Interno
        async function loadMonitor() {
            try {
                const res = await fetch('/api/stats', { cache: 'no-store' });
                const data = await res.json();
                document.getElementById('monitor-stats').value = JSON.stringify(data, null, 2);
                
                // Renderizar Throughput
                const tpContainer = document.getElementById('monitor-throughput');
                if (data.throughput && Object.keys(data.throughput).length > 0) {
                    let tpHtml = '';
                    for (const [provider, count] of Object.entries(data.throughput)) {
                        let color = count > 0 ? 'var(--color-green-bright)' : 'var(--color-gray)';
                        let shadow = count > 0 ? `text-shadow: 0 0 15px ${color}80;` : '';
                        tpHtml += `
                            <div style="background: rgba(20, 23, 30, 0.5); padding: 1.2rem 1.5rem; border-radius: 12px; border: 1px solid rgba(255,255,255,0.03); border-left: 4px solid ${color}; display: flex; flex-direction: column; min-width: 180px; box-shadow: 0 4px 15px rgba(0,0,0,0.2);">
                                <span style="color: var(--color-gray); font-weight: 600; font-size: 0.8rem; letter-spacing: 1.5px; text-transform: uppercase;">${provider.replace('_', ' ')}</span>
                                <span style="color: ${color}; font-size: 2.5rem; font-weight: 700; margin: 10px 0; line-height: 1; ${shadow}">${count}</span>
                                <span style="color: #6B7280; font-size: 0.75rem; letter-spacing: 1px;">EVENTOS / 30S</span>
                            </div>
                        `;
                    }
                    tpContainer.innerHTML = tpHtml;
                } else {
                    tpContainer.innerHTML = '<span style="color: var(--color-gray); font-size: 0.85rem;">Sin actividad reciente.</span>';
                }
                
                // Fetch health
                const healthRes = await fetch('/health', { cache: 'no-store' });
                if (healthRes.ok) {
                    const healthData = await healthRes.json();
                    document.getElementById('monitor-health').value = JSON.stringify(healthData, null, 2);
                } else {
                    document.getElementById('monitor-health').value = "Error fetching /health: " + healthRes.status;
                }
            } catch (err) {
                console.error("Error cargando monitor interno:", err);
                document.getElementById('monitor-stats').value = "Network Error";
                document.getElementById('monitor-health').value = "Network Error";
            }
        }

        // --- Buscador de Vehículos Únicos ---
        let _vehDebounceTimer = null;
        let _lastVehicleData = {};

        function debounceVehicleSearch() {
            clearTimeout(_vehDebounceTimer);
            _vehDebounceTimer = setTimeout(loadVehicles, 500);
        }

        async function copyAllVisibleVehicles() {
            if (!_lastVehicleData || Object.keys(_lastVehicleData).length === 0) {
                alert("No hay vehículos para copiar.");
                return;
            }
            const dateVal = document.getElementById('veh-date-filter')?.value || new Date().toISOString().split('T')[0];
            let outputDict = { 
                fecha: dateVal, 
                proveedores: {} 
            };
            let totalCopied = 0;

            for (const [key, info] of Object.entries(_lastVehicleData)) {
                if (info.vehicles && info.vehicles.length > 0) {
                    const providerName = `${info.provider} ${info.env}`;
                    outputDict.proveedores[providerName] = info.vehicles;
                    totalCopied += info.vehicles.length;
                }
            }

            if (totalCopied === 0) {
                alert("No hay vehículos para copiar.");
                return;
            }
            try {
                await navigator.clipboard.writeText(JSON.stringify(outputDict, null, 2));
                alert(`Copiadas ${totalCopied} patentes al portapapeles en formato estructurado.`);
            } catch (err) {
                alert("Error al copiar al portapapeles.");
            }
        }

        async function downloadVehicleData(provider, env, chassis) {
            const dateVal = document.getElementById('veh-date-filter')?.value || '';
            try {
                const res = await fetch(`/api/vehicles/data?provider=${provider}&env=${env}&chassis=${encodeURIComponent(chassis)}&date=${dateVal}`, { cache: 'no-store' });
                const data = await res.json();
                const jsonStr = JSON.stringify(data, null, 2);
                
                // Copiar al portapapeles
                await navigator.clipboard.writeText(jsonStr);
                
                // Descargar archivo JSON
                const blob = new Blob([jsonStr], { type: 'application/json' });
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = `${chassis}_${provider}_${env}_${dateVal || 'hoy'}.json`;
                document.body.appendChild(a);
                a.click();
                document.body.removeChild(a);
                URL.revokeObjectURL(url);
                
                // Mostrar confirmación
                alert(`Datos de ${chassis} copiados y descargados.`);
            } catch (err) {
                alert(`Error obteniendo datos de ${chassis}: ` + err.message);
            }
        }

        async function loadVehicles() {
            const dateVal     = document.getElementById('veh-date-filter')?.value || '';
            const providerVal = document.getElementById('veh-provider-filter')?.value || '';
            const searchVal   = document.getElementById('veh-search-input')?.value?.trim() || '';
            const resultsEl   = document.getElementById('veh-results');
            if (!resultsEl) return;

            resultsEl.innerHTML = '<span style="color:var(--color-gray-label); font-size:0.83rem;">Consultando...</span>';

            const params = new URLSearchParams();
            if (dateVal)     params.set('date',     dateVal);
            if (providerVal) params.set('provider', providerVal);
            if (searchVal)   params.set('search',   searchVal);

            try {
                const res  = await fetch(`/api/vehicles/unique?${params.toString()}`, { cache: 'no-store' });
                const data = await res.json();
                _lastVehicleData = data;
                const entries = Object.entries(data);

                if (entries.length === 0) {
                    resultsEl.innerHTML = '<span style="color:var(--color-gray-label);font-size:0.83rem;">No hay proveedores configurados.</span>';
                    return;
                }

                // Total global entre todos los proveedores visibles
                const totalGlobal = entries.reduce((sum, [, v]) => sum + (v.total || 0), 0);
                let html = '';

                // Tarjeta resumen global (solo si hay más de un proveedor)
                if (entries.length > 1) {
                    html += `
                        <div style="background:rgba(124,58,237,0.12);border:1px solid rgba(124,58,237,0.3);border-radius:8px;padding:0.6rem 1rem;min-width:120px;display:flex;flex-direction:column;align-items:center;gap:2px;">
                            <span style="font-size:0.65rem;color:#c4b5fd;text-transform:uppercase;letter-spacing:0.07em;font-weight:600;">Total Global</span>
                            <span style="font-size:2rem;font-weight:800;color:#a78bfa;line-height:1.1;">${totalGlobal}</span>
                            <span style="font-size:0.65rem;color:var(--color-gray-label);">vehículos únicos</span>
                        </div>`;
                }

                // Tarjeta por proveedor (más compactas)
                for (const [key, info] of entries) {
                    const hasVehicles = info.total > 0;
                    const envColor    = info.env === 'PROD' ? '#10b981' : '#f59e0b';
                    const pillsHtml   = hasVehicles
                        ? info.vehicles.map(v => {
                            const esc = v.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&');
                            const highlighted = searchVal
                                ? v.replace(new RegExp(`(${esc})`, 'gi'), '<mark style="background:#7c3aed44;color:#c4b5fd;border-radius:3px;padding:0 2px;">$1</mark>')
                                : v;
                            return `<span onclick="downloadVehicleData('${info.provider.toLowerCase()}', '${info.env.toLowerCase()}', '${v}')" title="Clic para descargar JSON de ${v}" style="background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.1);border-radius:5px;padding:3px 8px;font-size:0.75rem;color:#e2e8f0;font-family:monospace;cursor:pointer;transition:background 0.2s;" onmouseover="this.style.background='rgba(124,58,237,0.3)'" onmouseout="this.style.background='rgba(255,255,255,0.06)'">${highlighted}</span>`;
                          }).join('')
                        : '<span style="color:var(--color-gray-label);font-size:0.75rem;font-style:italic;">Sin actividad en este período</span>';

                    html += `
                        <div style="flex:1;min-width:200px;background:rgba(15,17,21,0.6);border:1px solid rgba(255,255,255,0.06);border-radius:8px;padding:0.75rem 1rem;display:flex;flex-direction:column;gap:0.5rem;">
                            <div style="display:flex;align-items:center;gap:6px;">
                                <span style="font-weight:700;font-size:0.85rem;color:white;">${info.provider}</span>
                                <span style="background:${envColor}22;color:${envColor};border:1px solid ${envColor}55;border-radius:4px;padding:1px 6px;font-size:0.68rem;font-weight:700;">${info.env}</span>
                                <span style="margin-left:auto;font-size:1.4rem;font-weight:800;color:${hasVehicles ? '#a78bfa' : 'var(--color-gray)'};">${info.total}</span>
                                <span style="font-size:0.65rem;color:var(--color-gray-label);">veh.</span>
                            </div>
                            <div style="display:flex;gap:5px;flex-wrap:wrap;max-height:100px;overflow-y:auto;padding-right:4px;">
                                ${pillsHtml}
                            </div>
                            ${info.error ? `<span style="color:var(--color-red);font-size:0.7rem;">⚠ ${info.error}</span>` : ''}
                        </div>`;
                }

                resultsEl.innerHTML = html;
            } catch(e) {
                resultsEl.innerHTML = `<span style="color:var(--color-red);font-size:0.83rem;">Error al consultar: ${e.message}</span>`;
            }
        }

        // Poblamos el selector de proveedor del buscador al cargar la vista
        async function initVehicleProviderDropdown() {
            try {
                const res  = await fetch('/api/config/providers', { cache: 'no-store' });
                const list = await res.json();
                const sel  = document.getElementById('veh-provider-filter');
                if (!sel) return;
                const seen = new Set();
                list.forEach(p => {
                    const name = p.provider_name.toLowerCase();
                    if (!seen.has(name)) {
                        seen.add(name);
                        const opt = document.createElement('option');
                        opt.value     = name;
                        opt.innerText = name.toUpperCase();
                        sel.appendChild(opt);
                    }
                });
            } catch(_) {}
        }

        async function loadHistory() {
            try {
                const response = await fetch('/api/history', { cache: 'no-store' });
                const data = await response.json();
                const tbody = document.getElementById('history-table-body');
                tbody.innerHTML = '';
                
                if (data.length === 0) {
                    tbody.innerHTML = '<tr><td colspan="10" style="text-align:center; color: var(--color-gray)">No hay registros históricos consolidados aún.</td></tr>';
                    return;
                }
                
                data.forEach(row => {
                    const tr = document.createElement('tr');
                    const total = (row.sent_count || 0) + (row.failed_count || 0);
                    
                    let transText = 'N/A';
                    if (row.avg_transmission_latency_sec !== null && row.avg_transmission_latency_sec !== undefined) {
                        let t = row.avg_transmission_latency_sec;
                        transText = formatLatency(t, 1);
                    }
                    
                    let hubText = 'N/A';
                    if (row.avg_hub_latency_sec !== null && row.avg_hub_latency_sec !== undefined) {
                        let h = row.avg_hub_latency_sec;
                        hubText = formatLatency(h, 1);
                    }

                    let rcText = 'N/A';
                    if (row.avg_rc_latency_sec !== null && row.avg_rc_latency_sec !== undefined) {
                        let rc = row.avg_rc_latency_sec;
                        rcText = formatLatency(rc, 1);
                    }

                    tr.innerHTML = `
                        <td style="font-weight:bold; color:var(--color-white)">${row.date}</td>
                        <td style="font-weight:bold; color:var(--color-white)">${row.provider}</td>
                        <td><span class="badge ${row.env === 'PROD' ? 'sent' : 'pending'}">${row.env}</span></td>
                        <td style="color: var(--color-green-bright); font-weight: bold;">${row.sent_count}</td>
                        <td style="color: var(--color-red); font-weight: bold;">${row.failed_count}</td>
                        <td style="font-weight: bold; color: var(--color-white);">${total}</td>
                        <td style="color: var(--color-yellow); font-weight: bold;">${transText}</td>
                        <td style="color:#14b8a6; font-weight:bold;">${row.avg_push_latency_ms != null ? row.avg_push_latency_ms.toFixed(3) + 'ms' : 'N/A'}</td>
                        <td style="color: var(--color-green-bright); font-weight: bold;">${hubText}</td>
                        <td style="color: #3b82f6; font-weight: bold;">${rcText}</td>
                    `;
                    tbody.appendChild(tr);
                });
            } catch(e) {
                console.error("Error al cargar historial diario", e);
            }
        }

        // Dashboard Stats
        
        function initSSE() {
            if (!window.evtSource) {
                injectSkeletonRows('recent-table-body',  6, 6);
                injectSkeletonRows('history-table-body', 9, 4);
                window.evtSource = new EventSource('/api/stats/stream');
                window.evtSource.onmessage = e => renderStats(JSON.parse(e.data));
                window.evtSource.onerror = () => {
                    document.getElementById('sync-status').textContent = 'Pérdida de Conexión';
                    document.querySelector('.pulse').style.backgroundColor = '#EF4444';
                    showDisconnectBanner('Conexión SSE interrumpida — reconectando...');
                    _sondearSesionTrasCorte();
                };
            }
        }

        function renderStats(data) {
            try {
                console.log("RENDER STATS RECEIVED:", data);
                hideDisconnectBanner();
                // If filters are active, we must compute the local counts from data.recent 
                // OR we just use global counts. We will use global counts for simplicity 
                // or compute from data.recent if filtered.
                let filteredRecent = data.recent;
                if (currentProviderFilter !== 'all') {
                    filteredRecent = filteredRecent.filter(ev => ev.provider.toLowerCase() === currentProviderFilter);
                }
                if (currentStatusFilter !== 'all') {
                    filteredRecent = filteredRecent.filter(ev => ev.status === currentStatusFilter);
                }
                
                // Update top boxes. If filtered, we show the global anyway or we could compute it.
                // The current backend get_stats_data doesn't receive filters via SSE, so data is global.
                updateValue('val-pending', data.pending);
                updateValue('val-sent', data.sent);
                // v1.9.10: sin resolver ahora (baja al recuperarlos); debajo, hoy y recuperados.
                updateValue('val-failed', data.fallidos_ahora ?? data.failed);
                _detalleFallidos(data);
                updateValue('val-retries', data.retries);
                applyCardHierarchy(data);
                
                // Filtrar push stats por proveedor activo en el selector
                const currentFilter = document.getElementById('filter-provider')?.value || 'all';
                // B-17 (v1.9.9): con un filtro, la de esa integración; si todavía
                // no recibió nada, 0. Antes caía al total global.
                const pushData = (currentFilter && currentFilter !== 'all')
                    ? ((data.push_per_provider || {})[currentFilter.toLowerCase()] || { avg_ms: 0, compliance_pct: 100, count: 0 })
                    : (data.push_stats || {});

                updateValue('val-push-latency', ((pushData.avg_ms || 0) / 1000).toFixed(3) + 's');

                const sla = pushData.compliance_pct ?? 100;
                const slaEl = document.getElementById('push-sla-pct');
                if (slaEl) {
                    slaEl.textContent = sla.toFixed(1) + '%';
                    slaEl.style.color = sla >= 99 ? 'var(--color-green-bright)'
                                      : sla >= 95 ? 'var(--color-yellow)'
                                      : 'var(--color-red)';
                }
                const countEl = document.getElementById('push-count');
                if (countEl) countEl.textContent = (pushData.count || 0).toLocaleString();

                updateSparkline('spark-push', 'val-push-latency');
                updateValue('val-latency', (data.avg_latency_sec || 0).toFixed(3) + 's');
                updateValue('val-rc-latency', (data.avg_rc_latency_sec || 0).toFixed(3) + 's');

                updateSparkline('spark-pending',  'val-pending');
                updateSparkline('spark-sent',     'val-sent');
                updateSparkline('spark-failed',   'val-failed');
                updateSparkline('spark-retries',  'val-retries');

                // El SSE trae los últimos 200 de TODO el hub, sin filtrar. Con
                // cualquier filtro activo (proveedor, estado o "solo eventos")
                // no se pisa la lista: se pide al servidor la filtrada, sin
                // recargarla más de una vez cada 5 segundos. Antes solo "solo
                // eventos" lo hacía: con un filtro de proveedor, Tive
                // desaparecía de la grilla porque no entraba en esos 200 (v1.9.8).
                const hayFiltroDeServidor = currentStatusFilter !== 'all'
                    || currentProviderFilter !== 'all' || currentSoloEventos;
                if (hayFiltroDeServidor) {
                    if (Date.now() - _ultimaRecargaSoloEventos > 5000) {
                        _ultimaRecargaSoloEventos = Date.now();
                        fetchFilteredEvents();
                    }
                } else {
                    allRecentEvents = data.recent;
                }

                // La salud se actualiza temprano: si algo falla más abajo (por ejemplo
                // un elemento del DOM ausente), la barra igual queda al día.
                setProviderHealth(data.provider_health);
                // Caudal real del servidor, para las píldoras del encabezado.
                _throughputServidor = data.throughput || {};
                updateMockBanner(data.mock_providers);

                // Populate provider dropdown dynamically
                const dropdown = document.getElementById('filter-provider');
                const existingOptions = dropdown ? Array.from(dropdown.options).map(o => o.value) : [];
                const uniqueProviders = data.all_providers || [...new Set(data.recent.map(e => e.provider.toLowerCase()))];
                if (dropdown) uniqueProviders.forEach(p => {
                    const pLower = p.toLowerCase();
                    if (!existingOptions.includes(pLower)) {
                        const opt = document.createElement('option');
                        opt.value = pLower;
                        opt.innerText = pLower.toUpperCase();
                        opt.style.color = "black";
                        opt.style.background = "white";
                        dropdown.appendChild(opt);
                    }
                });

                renderRecentTable();
                updateProviderBar(data.recent || []);

                document.getElementById('sync-status').textContent = 'Conectado y Escuchando';
                document.querySelector('.pulse').style.backgroundColor = 'var(--color-green-bright)';

                // Estado del Circuit Breaker de RC
                const cbState = data.rc_circuit_state || 'CLOSED';
                const cbFailures = data.rc_failure_count || 0;
                const cbEl    = document.getElementById('rc-circuit-badge');
                const cbCont  = document.getElementById('rc-circuit-container');
                const cbPulse = document.getElementById('rc-circuit-pulse');
                const cbCuts  = document.getElementById('rc-circuit-microcuts');

                if (cbEl && cbCont) {
                    const labels = {
                        'CLOSED':    { text: 'RC Online',    color: 'var(--color-green-bright)', rgba: 'rgba(16, 185, 129,' },
                        'OPEN':      { text: 'RC Caído',     color: 'var(--color-red)',          rgba: 'rgba(239, 68, 68,' },
                        'HALF_OPEN': { text: 'RC Probando', color: 'var(--color-yellow)',       rgba: 'rgba(251, 191, 36,' },
                    };
                    const info = labels[cbState] || labels['CLOSED'];
                    cbEl.textContent   = info.text;
                    cbEl.style.color   = info.color;
                    cbCont.style.borderColor = info.rgba + ' 0.3)';
                    cbCont.style.background  = info.rgba + ' 0.1)';
                    cbCont.style.textShadow  = '0 0 10px ' + info.rgba + ' 0.5)';
                    
                    if (cbPulse) {
                        cbPulse.style.backgroundColor = info.color;
                    }
                    if (cbCuts) {
                        if (cbState === 'CLOSED' && cbFailures > 0) {
                            cbCuts.style.display = 'block';
                            cbCuts.textContent = `(Micro-cortes: ${cbFailures}/5)`;
                        } else if (cbState !== 'CLOSED') {
                            cbCuts.style.display = 'block';
                            cbCuts.textContent = `(Reconectando...)`;
                        } else {
                            cbCuts.style.display = 'none';
                        }
                    }
                }
            } catch (error) {
                console.error("Error procesando data SSE:", error);
                alert("JS Error en renderStats: " + error.message);
            }
        }


        function updateValue(elementId, newValue) {
            const el = document.getElementById(elementId);
            if (!el) return;

            const isNumeric = !isNaN(parseFloat(newValue)) && String(newValue).match(/^[\d.]+/);

            if (!isNumeric) {
                if (el.textContent !== String(newValue)) {
                    el.textContent = newValue;
                    el.classList.remove('value-update');
                    void el.offsetWidth;
                    el.classList.add('value-update');
                }
                return;
            }

            const targetNum = parseFloat(newValue);
            const suffix    = String(newValue).replace(/^[\d.]+/, '');
            const startNum  = _metricState[elementId] !== undefined
                              ? _metricState[elementId] : (parseFloat(el.textContent) || 0);
            _metricState[elementId] = targetNum;

            if (startNum === targetNum) {
                // Ensure the DOM actually shows the targetNum even if it didn't "change" according to state
                const isFloat = suffix !== '' || String(newValue).includes('.');
                const formatted = isFloat ? targetNum.toFixed(3) + suffix : Math.round(targetNum) + suffix;
                if (el.textContent !== formatted) {
                    el.textContent = formatted;
                }
                return;
            }

            const isFloat   = suffix !== '' || String(newValue).includes('.');
            const duration  = 400;
            const startTime = performance.now();

            function step(now) {
                const elapsed  = now - startTime;
                const progress = Math.min(elapsed / duration, 1);
                const eased    = 1 - (1 - progress) * (1 - progress);
                const current  = startNum + (targetNum - startNum) * eased;
                el.textContent = isFloat
                    ? current.toFixed(3) + suffix
                    : Math.round(current) + suffix;
                if (progress < 1) requestAnimationFrame(step);
            }

            requestAnimationFrame(step);
        }

        function renderRecentTable() {
            const tbody = document.getElementById('recent-table-body');
            tbody.innerHTML = '';
            _botonReintentoFallidos();
            
            let filtered = allRecentEvents;
            
            if (currentStatusFilter !== 'all') {
                filtered = filtered.filter(ev => ev.status === currentStatusFilter);
            }
            if (currentProviderFilter !== 'all') {
                filtered = filtered.filter(ev => ev.provider.toLowerCase() === currentProviderFilter);
            }
            if (currentSoloEventos) {
                filtered = filtered.filter(ev => ev.es_evento);
            }
            if (currentLatencyFilter !== 'all') {
                filtered = filtered.filter(ev => {
                    const lat = ev.rc_latency_sec !== null && ev.rc_latency_sec !== undefined ? ev.rc_latency_sec : ev.latency_sec;
                    if (lat === null || lat === undefined) return false;
                    if (currentLatencyFilter === 'low') return lat <= 2;
                    if (currentLatencyFilter === 'medium') return lat > 2 && lat <= 9;
                    if (currentLatencyFilter === 'high') return lat >= 10;
                    return true;
                });
            }
            
            let labelText = "";
            if (currentStatusFilter !== 'all' || currentProviderFilter !== 'all' || currentLatencyFilter !== 'all' || currentSoloEventos) {
                let filters = [];
                if (currentSoloEventos) filters.push('SOLO EVENTOS');
                if (currentStatusFilter !== 'all') filters.push(currentStatusFilter.toUpperCase());
                if (currentProviderFilter !== 'all') filters.push(currentProviderFilter.toUpperCase());
                if (currentLatencyFilter !== 'all') filters.push(`LATENCIA: ${currentLatencyFilter.toUpperCase()}`);
                labelText = `(Filtrado: ${filters.join(' | ')})`;
            }
            document.getElementById('current-filter-label').innerText = labelText;

            if (filtered.length === 0) {
                tbody.innerHTML = '<tr><td colspan="5" style="text-align:center; color: var(--color-gray)">No hay eventos con estos filtros.</td></tr>';
                // La carga terminó y no hay nada que mostrar. Antes se salía
                // sin tocar el contador, y quedaba en "Cargando..." para
                // siempre: parecía que el panel seguía esperando datos.
                const countEl = document.getElementById('event-count');
                if (countEl) countEl.textContent = '0 eventos';
                return;
            }

            filtered.forEach((ev, i) => {
                const tr = document.createElement('tr');
                
                const isRetrying = ev.status === 'pending' && ev.retry_count > 0;
                if (ev.status === 'failed')       tr.classList.add('row-failed');
                else if (isRetrying)              tr.classList.add('row-retrying');
                else if (ev.status === 'pending') tr.classList.add('row-pending');
                else if (ev.status === 'sent')    tr.classList.add('row-sent');
                else if (ev.status === 'simulado') tr.classList.add('row-simulado');
                
                let statusClass = 'pending';
                let statusText = 'En Cola';
                let badgeStyle = '';
                if (ev.status === 'sent') { statusClass = 'sent'; statusText = 'Enviado'; }
                // v1.9.7: modo simulado, no hubo llamada a RC.
                else if (ev.status === 'simulado') { statusClass = 'simulado'; statusText = 'Simulado (no enviado a RC)'; }
                else if (ev.status === 'failed') { statusClass = 'failed'; statusText = 'Error'; }
                else if (ev.status === 'pending' && ev.retry_count && ev.retry_count > 0) {
                    statusClass = 'pending';
                    statusText = `Reintento ${ev.retry_count}/4`;
                    badgeStyle = 'background: rgba(251, 191, 36, 0.15); color: var(--color-yellow); border: 1px solid rgba(251, 191, 36, 0.4); padding: 0.15rem 0.6rem; font-size: 0.75rem;';
                }

                let badgeClass = 'pending';
                if (ev.env.toLowerCase() === 'prod') badgeClass = 'sent';
                if (ev.env.toLowerCase() === 'test') badgeClass = 'pending';

                let rawHtml = `<pre style="font-size:0.7rem; background:rgba(0,0,0,0.5); padding:10px; border-radius:4px; max-height:150px; overflow-y:auto; color:var(--color-green-bright); margin-top:5px; white-space:pre-wrap;">${JSON.stringify(ev.rc_format, null, 2)}</pre>`;

                let transmissionHtml = '';
                if (ev.transmission_latency_sec !== null && ev.transmission_latency_sec !== undefined) {
                    let transSec = ev.transmission_latency_sec;
                    let displayTime = formatLatency(transSec, 1);
                    transmissionHtml = `<span style="background:rgba(251,191,36,0.1); color:var(--color-yellow); border:1px solid rgba(251,191,36,0.3); padding:2px 5px; border-radius:4px; font-size:0.7rem; margin-left:5px;" title="Tiempo de viaje desde el dispositivo hasta el Hub">📡 ${displayTime}</span>`;
                }

                let locHtml = `<div style="font-size:0.8rem; color:var(--color-gray); line-height: 1.4;">`;
                locHtml += `<div>Fecha GPS: <span style="color:var(--color-white); font-weight:bold;">${ev.device_date}</span></div>`;
                locHtml += `<div>Coords: <span style="color:var(--color-white)">${ev.coords}</span></div>`;
                // v1.9.13: de dónde salió la posición, o que salió sin posición.
                locHtml += _marcasDePosicion(ev);
                locHtml += `<div>Dir: <span style="color:var(--color-white)">${ev.course !== null ? ev.course + '°' : 'N/A'}</span> | Alt: <span style="color:var(--color-white)">${ev.altitude !== null ? ev.altitude + 'm' : 'N/A'}</span></div>`;
                locHtml += `</div>`;

                let sensorHtml = `<div style="font-size:0.8rem; color:var(--color-gray); line-height: 1.4;">`;
                // N/A cuando el proveedor no mide velocidad (Tive). A RC le llega
                // "0", que es lo que pide el contrato; acá no se inventa el dato.
                // v1.9.10: Tive con velocidad estimada lleva el motivo y el método
                // de ubicación de las dos lecturas (qué tan fiable es el valor).
                const velocidad = ev.velocidad_detalle
                    ? `<span class="velocidad-estimada" style="color:var(--color-white)" title="${_escAttr(_tituloVelocidadEstimada(ev.velocidad_detalle))}">${_escapeHtml(_textoVelocidadEstimada(ev.velocidad_detalle))}</span>`
                    : (ev.speed === null || ev.speed === undefined)
                    ? '<span style="color:var(--color-gray-label)" title="El proveedor no informa velocidad">N/A</span>'
                    : `<span style="color:var(--color-white)">${ev.speed} km/h</span>`;
                sensorHtml += `<div>Velocidad: ${velocidad}</div>`;
                // Tres estados. N/A en gris: el proveedor no mide ignición, y
                // mostrarlo en rojo como "apagado" sería afirmar algo que nadie midió.
                const estiloIgn = ev.ignition === 'ON' ? 'color:var(--color-green-bright); font-weight:bold;'
                                : ev.ignition === 'OFF' ? 'color:var(--color-red)'
                                : 'color:var(--color-gray-label)';
                sensorHtml += `<div>Ignición: <span style="${estiloIgn}" ${ev.ignition === 'N/A' ? 'title="El proveedor no informa ignición"' : ''}>${ev.ignition}</span></div>`;
                // Temperatura con 2 decimales en pantalla; el valor completo
                // queda en el título y es el que se envía a RC.
                const tieneTemp = ev.temperature !== null && ev.temperature !== undefined;
                const temperatura = tieneTemp ? Number(ev.temperature).toFixed(2) + '°' : 'N/A';
                const humedad = (ev.humidity !== null && ev.humidity !== undefined) ? ev.humidity + '%' : 'N/A';
                sensorHtml += `<div>Batería: <span style="color:var(--color-white)">${ev.battery !== null ? ev.battery + '%' : 'N/A'}</span> | Temp: <span style="color:var(--color-white)" title="${tieneTemp ? ev.temperature : ''}">${temperatura}</span></div>`;
                sensorHtml += `<div>Humedad: <span style="color:var(--color-white)">${humedad}</span></div>`;
                sensorHtml += `<div>Odom: <span style="color:var(--color-white)">${ev.odometer !== null ? ev.odometer : 'N/A'}</span> | Código EV: <span style="color:var(--color-yellow)">${ev.code}</span></div>`;
                sensorHtml += `</div>`;

                const fallbackTime = ev.time_received || ev.device_date || "time";
                let rcHtml = `<div style="font-size:0.8rem; color:var(--color-gray); line-height: 1.4;">`;
                
                // Status Inlined
                let statusHtml = `<span class="badge ${statusClass}" style="${badgeStyle}">${statusText.toUpperCase()}</span>`;
                if (ev.status === 'pending' && ev.retry_count && ev.retry_count > 0 && ev.next_retry_in_sec !== undefined) {
                    statusHtml += `<br><span style="font-size:0.7rem; color:var(--color-yellow); display:inline-block; margin-top:2px;">⏳ Retrying in ${ev.next_retry_in_sec}s</span>`;
                }


                let jobStyle = 'color:var(--color-white)';
                if (ev.status === 'sent') {
                    jobStyle = 'color:var(--color-green-bright); font-weight:bold;';
                } else if (ev.status === 'failed') {
                    jobStyle = 'color:var(--color-red); font-weight:bold;';
                }
                rcHtml += `<div>Job ID: <span style="${jobStyle}">${ev.job_id || 'N/A'}</span></div>`;
                rcHtml += `<div>Recibido AC: <span style="color:var(--color-white)">${ev.time_received || 'N/A'}</span>${transmissionHtml}</div>`;
                
                let internalLatencyHtml = '';
                let displayLat = '';
                if (ev.status === 'sent' && ev.latency_sec !== null && ev.latency_sec !== undefined) {
                    let lat = ev.latency_sec;
                    displayLat = formatLatency(lat, 3);
                    internalLatencyHtml = ` <span style="color:var(--color-green-bright); font-size:0.75rem; font-weight:bold;">(Hub: ${displayLat})</span>`;
                }
                rcHtml += `<div>Enviado RC: <span style="color:var(--color-white)">${ev.time_sent || 'N/A'}</span>${internalLatencyHtml}</div>`;
                
                let latencyBadge = '';
                if (ev.rc_latency_sec !== null && ev.rc_latency_sec !== undefined) {
                    let rcLat = ev.rc_latency_sec;
                    let c = rcLat <= 2 ? 'var(--color-green-bright)' : (rcLat <= 9 ? 'var(--color-orange)' : 'var(--color-red)');
                    latencyBadge = `<span style="font-size: 0.7rem; background: ${c}; color: var(--color-black); font-weight: bold; padding: 2px 4px; border-radius: 4px; margin-left: 5px;" title="Tiempo de respuesta (latencia de red SOAP) de Recurso Confiable">${rcLat.toFixed(3)}s</span>`;
                }
                
                let rcStatusHtml = '';
                if (ev.status === 'sent') {
                    rcStatusHtml = `<span style="color:var(--color-white)">${ev.time_received_rc}</span>`;
                } else if (ev.status === 'failed') {
                    rcStatusHtml = `<span class="badge failed" style="${badgeStyle}">Error</span>` + (ev.time_received_rc !== 'Fallido' ? ` <span style="color:var(--color-white)">${ev.time_received_rc}</span>` : '');
                } else {
                    rcStatusHtml = `<span class="badge ${statusClass}" style="${badgeStyle}">${statusText}</span>`;
                }
                rcHtml += `<div>RC Confirma: ${rcStatusHtml}${latencyBadge}</div>`;
                
                // v1.9.11: lo enviado a RC (rc_payload, guardado al enviar), el
                // cálculo de la velocidad y la trazabilidad, cada uno en su botón:
                // antes el "JSON RC" mezclaba campos internos con lo enviado.
                const safeTime = fallbackTime.replace(/[: ()]/g, '');

                // Texto plano para copiar
                const plainTransmission = transmissionHtml ? `(Demora Transmisión: ${ev.transmission_latency_sec.toFixed(1)}s)` : '';
                const plainText = `Job ID: ${ev.job_id || 'N/A'}
Recibido AC: ${ev.time_received || 'N/A'} ${plainTransmission}
Enviado RC: ${ev.time_sent || 'N/A'} (Hub: ${displayLat || '0.000s'})
RC Confirma: ${ev.time_received_rc || 'N/A'} ${ev.rc_latency_sec ? ev.rc_latency_sec.toFixed(3) + 's' : '0.000s'}`;
                const plainTextEncoded = encodeURIComponent(plainText);
                const enviado = _contenidoEnviadoRC(ev);

                rcHtml += `<div style="margin-top: 8px; display: flex; gap: 5px; flex-wrap: wrap; align-items: center;">`;
                rcHtml += `${statusHtml}`;
                // Un simulado no dice "Enviado" en ningún lado (garantía de v1.9.7).
                rcHtml += `<button class="btn-enviado-rc" onclick="verEnviadoRC(${Number(ev.id)})" title="${_escAttr(enviado.titulo)}" style="background: #047857; color: white; border: none; padding: 2px 6px; border-radius: 4px; font-size: 0.7em; cursor: pointer;">
                                🚀 ${ev.status === 'simulado' ? 'Se habría enviado a RC' : 'Enviado a RC'}
                            </button>`;
                if (enviado.payload) {
                    const jsonPayload = encodeURIComponent(JSON.stringify(enviado.payload, null, 2));
                    rcHtml += `<a href="data:text/json;charset=utf-8,${jsonPayload}" download="evento_RC_${_escAttr(ev.chassis)}_${safeTime}.json" style="color: var(--color-green-bright); text-decoration: none; font-size: 0.7rem; border: 1px solid var(--color-green-bright); padding: 2px 6px; border-radius: 4px; display: inline-block;" title="Descargar lo enviado a RC">📥 Bajar</a>`;
                }
                if (ev.velocidad_detalle) {
                    rcHtml += `<button class="btn-calculo-velocidad" onclick="verCalculoVelocidad(${Number(ev.id)})" style="background: #4B5563; color: white; border: none; padding: 2px 6px; border-radius: 4px; font-size: 0.7em; cursor: pointer;" title="Cómo se estimó la velocidad (no viaja a RC)">🧮 Cálculo de velocidad</button>`;
                }
                rcHtml += `<button class="btn-trazabilidad" onclick="verTrazabilidad(${Number(ev.id)})" style="background: #374151; color: white; border: none; padding: 2px 6px; border-radius: 4px; font-size: 0.7em; cursor: pointer;" title="Job ID, respuesta de RC y latencias (no viaja a RC)">🔎 Trazabilidad</button>`;
                rcHtml += `<button onclick="navigator.clipboard.writeText(decodeURIComponent('${plainTextEncoded}')); this.innerText='✅ Copiado!'; setTimeout(()=>this.innerText='📋 Copiar Info', 2000)" style="background: #2563EB; color: white; border: none; padding: 2px 6px; border-radius: 4px; font-size: 0.7em; cursor: pointer;" title="Copiar bloque de Trazabilidad">📋 Copiar Info</button>`;
                
                if (ev.status === 'failed' && ev.rc_response) {
                    let errStr = String(ev.rc_response).replace(/'/g, "\\'").replace(/"/g, '&quot;').replace(/\n/g, ' ');
                    rcHtml += `<button style="background-color: rgba(239, 68, 68, 0.2); border: 1px solid #EF4444; padding: 2px 5px; color: #EF4444; font-size: 0.7rem; border-radius:4px; cursor:pointer;" onclick="alert('Error RC:\\n${errStr}')">⚠️ Error</button>`;
                }
                // v1.9.9 (3.8): reintento manual, con el filtro "Fallidos".
                if (ev.status === 'failed' && currentStatusFilter === 'failed') {
                    rcHtml += `<button class="btn-reintentar-fila" onclick="abrirReintentoFila(${Number(ev.id)})" style="background:#B45309; color:white; border:none; padding:2px 6px; border-radius:4px; font-size:0.7em; cursor:pointer;" title="Volver a enviar este evento a RC">↻ Reintentar</button>`;
                }
                rcHtml += `</div>`;
                rcHtml += `</div>`;
                
                let chassisHtml = `
                    <div style="display: flex; flex-direction: column; align-items: flex-start;">
                        <span style="color:var(--color-yellow); font-weight:bold;">${ev.chassis || 'N/A'}</span>
                        ${ev.es_evento ? `<span class="etiqueta-evento" title="Alarma o alerta: el código no es el de reporte de posición">⚡ ${_escapeHtml(String(ev.code))}</span>` : ''}
                        ${ev.alerta_sin_posicion ? '<span class="etiqueta-alerta-sin-posicion" title="Alerta que salió sin posición: RC la acepta y la descarta, no llega a SIMON">⚠ alerta sin posición</span>' : ''}
                        ${ev.serial && ev.serial !== ev.chassis ? `<span style="color:var(--color-gray); font-size: 0.8rem;">IMEI: ${ev.serial}</span>` : ''}
                        ${ev.shipment ? `<span style="color:var(--color-gray); font-size: 0.8rem;" title="Envío">Envío: ${_escapeHtml(String(ev.shipment))}</span>` : ''}
                        <div style="margin-top: 4px; display: flex; gap: 5px;">
                            <button onclick='viewRawJson(${JSON.stringify(ev.raw_data || "{}").replace(/'/g, "&#39;")}, "Payload Original (Crudo del Proveedor)")' style="background: #374151; color: white; border: none; padding: 2px 6px; border-radius: 4px; font-size: 0.7em; cursor: pointer;" title="Ver payload JSON original sin procesar">
                                📄 JSON Origen
                            </button>
                            <a href="data:text/json;charset=utf-8,${encodeURIComponent(JSON.stringify(ev.raw_data || {}))}" download="origen_${ev.provider}_${safeTime}.json" style="color: var(--color-gray-label); text-decoration: none; font-size: 0.7rem; border: 1px solid var(--color-gray-label); padding: 2px 6px; border-radius: 4px; display: inline-block;" title="Descargar JSON Original">📥 Bajar</a>
                        </div>
                    </div>
                `;

                tr.innerHTML = `
                    <td>
                        <span style="font-weight:bold; color:var(--color-white)">${ev.provider.toUpperCase()}</span><br>
                        <span class="badge ${badgeClass}" style="margin-top:5px">${ev.env.toUpperCase()}</span>
                    </td>
                    <td>
                        ${chassisHtml}
                    </td>
                    <td>${locHtml}</td>
                    <td>${sensorHtml}</td>
                    <td>${rcHtml}</td>
                `;
                tbody.appendChild(tr);
            });
            
            applyChassisSearch(); // Apply search if input exists
        }
        
        function applyChassisSearch() {
            const input = document.getElementById('search-chassis');
            if (!input) return;
            const searchTerm = input.value.toLowerCase().trim();
            const tbody = document.getElementById('recent-table-body');
            if (!tbody) return;
            
            const rows = tbody.querySelectorAll('tr');
            let visibleCount = 0;
            
            rows.forEach(row => {
                // Ignore empty state rows
                if (row.cells.length === 1) return;
                
                // Index 1 is "Activo / Patente". Incluye el envío: buscar por
                // número de viaje encuentra sus eventos.
                const chassisCell = row.cells[1];
                if (!chassisCell) return;
                
                const chassisText = chassisCell.textContent.toLowerCase();
                if (searchTerm === '' || chassisText.includes(searchTerm)) {
                    row.style.display = '';
                    visibleCount++;
                } else {
                    row.style.display = 'none';
                }
            });
            
            const countEl = document.getElementById('event-count');
            if (countEl) {
                const total = rows.length > 0 && rows[0].cells.length > 1 ? rows.length : 0;
                countEl.textContent = searchTerm === '' 
                    ? `${total} eventos` 
                    : `${visibleCount} de ${total} eventos`;
            }
        }

        document.getElementById('search-chassis')?.addEventListener('input', applyChassisSearch);

        
        // UI Helpers
        // Configuración
        // Un proveedor PULL no recibe peticiones entrantes: es el Hub quien sale
        // a consultarlo. Se determina por su tipo declarado, no por su nombre:
        // antes estaba hardcodeado a 'protrack' y cualquier PULL nuevo se
        // habría mostrado como si aceptara webhooks.
        function esPull(c) {
            return (c.provider_type || 'pull').toLowerCase() === 'pull';
        }

        // Celda "PUSH API Key". Con clave guardada muestra sus dos primeros
        // caracteres ("d0•••• cargada"): antes solo había un placeholder en un
        // campo angosto y parecía vacía. El servidor manda únicamente esos dos
        // caracteres (webhook_auth_hint); la clave completa solo se ve con el
        // botón de revelar, que pide contraseña.
        function _celdaClaveWebhook(c) {
            if (esPull(c)) {
                return '<input class="form-control" type="text" disabled value="--- N/A (Es PULL) ---" style="color: var(--color-gray); background: var(--level-1); font-style: italic; border: 1px dashed var(--card-border);" title="No aplica para proveedores PULL">';
            }
            let estado = '<span class="clave-estado sin-clave" title="Sin clave: el webhook rechaza todo hasta que se cargue">sin clave</span>';
            if (c.has_webhook_auth) {
                const inicio = c.webhook_auth_hint ? _escapeHtml(c.webhook_auth_hint) : '';
                estado = `<span class="clave-estado cargada" title="Clave guardada y cifrada. Para verla completa, usar el ojo.">${inicio}•••• cargada</span>`;
            }
            return `<div class="clave-webhook">
                        <div style="display:flex; gap:4px; align-items:center;">
                            <input class="form-control" type="password" id="webhook_auth_${c._originalIdx}" placeholder="${c.has_webhook_auth ? 'Cambiar clave…' : 'Cargar clave'}" title="Dejar vacío para mantener el actual">
                            ${c.has_webhook_auth ? `<button class="btn-ver-clave" title="Ver la clave guardada (pide contraseña)" onclick="verApiKey('${c.provider_name}','${c.env}')">👁</button>` : ''}
                        </div>
                        ${estado}
                    </div>`;
        }

        async function loadConfig() {
            try {
                const res = await fetch('/api/config');
                currentConfigs = await res.json();
                const tbody = document.getElementById('config-table-body');
                tbody.innerHTML = '';

                // Agrupar por proveedor
                const grouped = {};
                currentConfigs.forEach((c, idx) => {
                    c._originalIdx = idx; // Guardar id original para guardar datos después
                    if(!grouped[c.provider_name]) grouped[c.provider_name] = [];
                    grouped[c.provider_name].push(c);
                });

                Object.keys(grouped).forEach(provider => {
                    const envs = grouped[provider];
                    envs.forEach((c, i) => {
                        const tr = document.createElement('tr');
                        
                        let providerCell = '';
                        if (i === 0) {
                            providerCell = `<td rowspan="${envs.length}" style="font-weight:bold; color:var(--color-text); vertical-align: middle;">${c.provider_name}</td>`;
                        }

                        tr.innerHTML = `
                            ${providerCell}
                            <td><span class="badge ${c.env === 'PROD' ? 'sent' : 'pending'}">${c.env}</span></td>
                            <td>
                                <label class="switch">
                                    <input type="checkbox" id="active_${c._originalIdx}" ${c.is_active ? 'checked' : ''}>
                                    <span class="slider"></span>
                                </label>
                            </td>
                            <td>
                                <div style="display: flex; align-items: center;">
                                    <label class="switch" title="Si está activo, los eventos se envían a RC pero de forma simulada. Útil para pruebas.">
                                        <input type="checkbox" id="mock_${c._originalIdx}" ${c.use_mock ? 'checked' : ''} onchange="
                                            const lbl = document.getElementById('mock_lbl_${c._originalIdx}');
                                            if (this.checked) {
                                                lbl.innerText = 'SIMULANDO';
                                                lbl.style.color = 'var(--color-green-vibrant)';
                                            } else {
                                                lbl.innerText = 'REAL';
                                                lbl.style.color = '#EF4444';
                                            }
                                        ">
                                        <span class="slider"></span>
                                    </label>
                                    <span id="mock_lbl_${c._originalIdx}" style="font-size: 0.75rem; font-weight: 700; margin-left: 8px; display: inline-block; width: 80px; color: ${c.use_mock ? 'var(--color-green-vibrant)' : '#EF4444'};">
                                        ${c.use_mock ? 'SIMULANDO' : 'REAL'}
                                    </span>
                                </div>
                            </td>
                            <td class="center-switch">
                                <label class="switch" title="Control maestro: activa/desactiva la deduplicación para este proveedor. Si está OFF, pasan TODOS los eventos. Si está ON, aplica las reglas de Tipo y Dedup Key configuradas en 'Reglas de Disparo'." style="display: inline-block; margin: 0 auto;">
                                    <input type="checkbox" id="dedup_${c._originalIdx}" ${c.enable_state_dedup !== false ? 'checked' : ''}>
                                    <span class="slider"></span>
                                </label>
                            </td>
                            <td>${esPull(c) ? '<input class="form-control" type="text" disabled value="--- N/A ---" style="width: 100px; color: var(--color-gray); background: var(--level-1); text-align: center; border: 1px dashed var(--card-border);" title="No aplica para proveedores PULL">' : `<input class="form-control" type="text" id="webhook_header_${c._originalIdx}" value="${c.webhook_auth_header || 'x-api-key'}" style="width: 150px;">${_selectorAuthWebhook(c)}`}</td>
                            <td class="celda-clave-webhook">${_celdaClaveWebhook(c)}</td>
                            <td>
                                ${esPull(c) ? `<button class="btn-renovar-token" title="Descartar el token guardado del proveedor y pedir uno nuevo en el próximo ciclo" onclick="renovarToken('${c.provider_name}','${c.env}')">↻ token</button>` : ''}
                                <input class="form-control input-rc-usuario" type="text" id="user_${c._originalIdx}" value="${_escAttr(c.rc_user || '')}"
                                       title="${_escAttr(c.rc_user || '')}" style="width: ${_anchoUsuarioRc(c.rc_user)}ch;"
                                       oninput="this.style.width = _anchoUsuarioRc(this.value) + 'ch'; this.title = this.value;">
                            </td>
                            <td><input class="form-control" type="password" id="pass_${c._originalIdx}" placeholder="${c.has_rc_password ? '•••••••• (Cifrado)' : ''}" title="Dejar vacío para mantener el actual"></td>
                            <td><input class="form-control" type="number" id="purge_${c._originalIdx}" value="${c.purge_interval_min}" style="width: 80px;"></td>
                            <td><input class="form-control" type="number" id="run_int_${c._originalIdx}" value="${c.run_interval_sec}" style="width: 80px;"></td>
                            <td>${esPull(c)
                                ? '<input class="form-control" type="text" disabled value="--- N/A (Es PULL) ---" style="width:110px; color: var(--color-gray); background: var(--level-1); font-style: italic; border: 1px dashed var(--card-border);" title="Los proveedores PULL no reciben peticiones: es el Hub quien los consulta">'
                                : `<input class="form-control" type="number" id="ratelimit_${c._originalIdx}" min="0" step="100"
                                          value="${c.rate_limit_per_min || ''}" placeholder="Global"
                                          style="width:110px;"
                                          title="Peticiones por minuto que acepta este webhook. Vacío o 0 = usar el límite global del sistema.">`}
                            </td>
                            <td>${_selectorMotorCola(c)}</td>
                            <td>${_selectorCeros(c)}</td>
                            <td>${_botonOpcionesDeModulo(c)}</td>

                        `;
                        tbody.appendChild(tr);
                    });
                    // v1.9.11: debajo de las filas del proveedor, el panel
                    // desplegable "Opciones de <proveedor>" de cada entorno
                    // con módulo dedicado. La fila queda como las demás.
                    envs.filter(c => c.modulo_dedicado).forEach(c => {
                        const fila = document.createElement('tr');
                        fila.id = `fila_modopts_${c._originalIdx}`;
                        fila.className = 'fila-opciones-modulo';
                        fila.style.display = _opcionesModuloAbiertas.has(c.id) ? '' : 'none';
                        fila.innerHTML = `<td colspan="${_COLUMNAS_CONFIG}">
                            <div class="panel-opciones-modulo">
                                <div class="titulo-panel-opciones">Opciones de ${_escapeHtml(c.provider_name)} · ${_escapeHtml(c.env)}</div>
                                ${_opcionesDeModulo(c)}
                            </div></td>`;
                        tbody.appendChild(fila);
                    });
                });
            } catch(e) {
                console.error("Error al cargar config", e);
            }
        }

        // v1.9.11: columnas de la tabla de Configuración (el panel de opciones
        // del módulo ocupa el ancho entero) y paneles abiertos, que siguen
        // abiertos al recargar después de guardar.
        const _COLUMNAS_CONFIG = 15;
        let _opcionesModuloAbiertas = new Set();

        function _botonOpcionesDeModulo(c) {
            if (!c.modulo_dedicado) {
                return '<span style="color: var(--color-gray); font-size: 0.75rem;" title="Las integraciones del Integration Studio no tienen interruptores">—</span>';
            }
            const abierto = _opcionesModuloAbiertas.has(c.id);
            return `<button type="button" class="btn-opciones-modulo" id="btn_modopts_${c._originalIdx}"
                        aria-expanded="${abierto}" onclick="alternarOpcionesDeModulo(${c._originalIdx}, ${Number(c.id)})">
                        ⚙ Opciones de ${_escapeHtml(c.provider_name)} ${abierto ? '▴' : '▾'}</button>`;
        }

        function alternarOpcionesDeModulo(idx, id) {
            const fila = document.getElementById(`fila_modopts_${idx}`);
            if (!fila) return;
            const abrir = fila.style.display === 'none';
            fila.style.display = abrir ? '' : 'none';
            if (abrir) _opcionesModuloAbiertas.add(id); else _opcionesModuloAbiertas.delete(id);
            const boton = document.getElementById(`btn_modopts_${idx}`);
            if (boton) {
                boton.setAttribute('aria-expanded', String(abrir));
                boton.textContent = boton.textContent.replace(/[▾▴]\s*$/, abrir ? '▴' : '▾');
            }
        }

        // v1.9.11 (2b): coordenadas 0,0 informadas por el proveedor, por
        // integración. Enviar = como siempre (con aviso en consola).
        function _selectorCeros(c) {
            const actual = c.coordenadas_cero === 'filtrar' ? 'filtrar' : 'enviar';
            return `<select id="ceros_${c._originalIdx}" class="form-control selector-ceros"
                        style="width: 110px; background-color: var(--level-0); color: var(--color-text); cursor: pointer;"
                        title="Latitud Y longitud exactamente 0 informadas por el proveedor. Enviar: salen a RC como hasta ahora, con aviso en consola. Filtrar: no salen y quedan en Descartes (coordenadas 0,0 filtradas). Una sola coordenada en 0 siempre sale. No alcanza a los eventos sin posición de Tive.">
                        <option value="enviar" ${actual === 'enviar' ? 'selected' : ''}>Enviar</option>
                        <option value="filtrar" ${actual === 'filtrar' ? 'selected' : ''}>Filtrar</option>
                    </select>`;
        }

        // Motor de cola (v1.9.9, B-18): solo SQLite, que es el único
        // implementado. Redis y PostgreSQL se ofrecían y elegirlos dejaba a la
        // integración sin cola. Una configuración que ya tenga otro valor se
        // muestra tal cual, con aviso, y guardar no lo cambia sin querer.
        function _selectorMotorCola(c) {
            const actual = String(c.queue_backend || 'sqlite').toLowerCase();
            const otro = actual !== 'sqlite'
                ? `<option value="${_escAttr(actual)}" selected>⚠ ${_escapeHtml(actual)} (no implementado)</option>` : '';
            const aviso = actual !== 'sqlite'
                ? `<div class="aviso-motor-cola" style="color:var(--color-yellow);font-size:0.72rem;margin-top:0.2rem;">
                     ⚠ "${_escapeHtml(actual)}" no está implementado: esta integración no tiene cola. Elegí SQLite y guardá.</div>` : '';
            return `<select id="queue_${c._originalIdx}" class="form-control" style="width: 100px; background-color: var(--level-0); color: var(--color-text); cursor: pointer;"
                        title="${actual !== 'sqlite' ? _escAttr('Motor no implementado: ' + actual) : 'SQLite'}">
                        <option value="sqlite" ${actual === 'sqlite' ? 'selected' : ''}>SQLite</option>${otro}
                    </select>${aviso}`;
        }

        // Ancho del campo "RC Usuario" (v1.9.8): el usuario entero a la vista
        // (ej. AC_avl_SchmitzCargoBull). Con width:100% la celda lo achicaba y
        // se leían pocas letras. Margen de 3ch para el relleno del campo.
        function _anchoUsuarioRc(usuario) {
            return Math.min(Math.max(String(usuario || '').length + 3, 22), 48);
        }

        // Interruptores de una integración con módulo dedicado (Tive): qué se
        // envía a RC y qué no. Se guardan en la configuración de la
        // integración, sin tocar código.
        // v1.9.11: genérico. Grilla por sección con título, ayuda y ⚠ en los
        // que duplican lo que RC ya recibe, todo según lo que declara el
        // módulo (app/providers/registry.py). Sin detalle declarado, el
        // interruptor va a "Opciones" con su descripción corta.
        function _opcionesDeModulo(c) {
            if (!c.modulo_dedicado) {
                return '<span style="color: var(--color-gray); font-size: 0.75rem;" title="Las integraciones del Integration Studio no tienen interruptores">—</span>';
            }
            const etiquetas = c.module_options_labels || {};
            const opciones = c.module_options || {};
            const declarados = (c.module_options_detalle || []).filter(d => d.clave in opciones);
            const claves = declarados.map(d => d.clave).concat(Object.keys(opciones).filter(k => !declarados.some(d => d.clave === k)));
            const detalle = clave => declarados.find(d => d.clave === clave)
                || { clave, grupo: 'Opciones', titulo: etiquetas[clave] || clave, ayuda: '', duplica_rc: false };
            const grupos = (c.module_options_grupos || []).slice();
            claves.forEach(k => { if (!grupos.includes(detalle(k).grupo)) grupos.push(detalle(k).grupo); });
            // v1.9.13: el texto de la marca ⚠ lo declara el módulo.
            const avisoDuplica = c.module_options_aviso_duplica || 'Duplica lo que RC ya recibe por otro camino';
            const secciones = grupos.map(grupo => {
                const items = claves.filter(k => detalle(k).grupo === grupo).map(clave => {
                    const d = detalle(clave);
                    if (_esParametroNumerico(c, clave)) {
                        // v1.9.13: parámetro numérico (por ejemplo, la ventana en minutos).
                        const minimo = Number(d.minimo), maximo = Number(d.maximo);
                        return `<label class="opcion-modulo opcion-numero" title="${_escAttr(d.ayuda || d.titulo)}">
                    <input type="number" class="form-control" id="modopt_${c._originalIdx}_${clave}" data-clave="${clave}"
                           ${Number.isFinite(minimo) ? `min="${minimo}"` : ''} ${Number.isFinite(maximo) ? `max="${maximo}"` : ''} step="1"
                           value="${Number(opciones[clave])}">
                    <span class="opcion-texto">
                        <span class="opcion-titulo">${_escapeHtml(d.titulo)}</span>
                        ${d.ayuda ? `<span class="opcion-ayuda">${_escapeHtml(d.ayuda)}</span>` : ''}
                    </span>
                </label>`;
                    }
                    return `<label class="opcion-modulo${d.duplica_rc ? ' duplica-rc' : ''}" title="${_escAttr(d.ayuda || d.titulo)}">
                    <input type="checkbox" id="modopt_${c._originalIdx}_${clave}" data-clave="${clave}" ${opciones[clave] ? 'checked' : ''}>
                    <span class="opcion-texto">
                        <span class="opcion-titulo">${d.duplica_rc ? `<span class="marca-duplica-rc" title="${_escAttr(avisoDuplica)}">⚠</span> ` : ''}${_escapeHtml(d.titulo)}</span>
                        ${d.ayuda ? `<span class="opcion-ayuda">${_escapeHtml(d.ayuda)}</span>` : ''}
                    </span>
                </label>`;
                }).join('');
                return items ? `<section class="grupo-opciones-modulo"><h4>${_escapeHtml(grupo)}</h4>
                    <div class="grilla-opciones-modulo">${items}</div></section>` : '';
            }).join('');
            const credenciales = _credencialesDeModulo(c);
            return '<div class="opciones-modulo">' + secciones
                + (credenciales ? `<section class="grupo-opciones-modulo">${credenciales}</section>` : '') + '</div>';
        }

        // Credenciales de la API del proveedor (Tive, v1.9.4). El client_id es
        // texto libre con espacios ("Envios Assistcargo"): no se valida como
        // código. El secreto nunca vuelve del servidor: solo se informa si está
        // cargado, y dejarlo vacío conserva el guardado.
        function _credencialesDeModulo(c) {
            const cred = c.module_credentials;
            if (!cred) return '';
            const idx = c._originalIdx;
            const estado = cred.secreto_cargado && cred.client_id
                ? '<span class="clave-estado cargada">credenciales cargadas</span>'
                : '<span class="clave-estado sin-clave">sin credenciales: el resolutor no consulta</span>';
            // v1.9.11: el título de la sección lo declara el módulo.
            const titulo = c.module_credentials_grupo || 'API del proveedor';
            return `<div class="credenciales-modulo">
                <h4>${_escapeHtml(titulo)}</h4>
                <input class="form-control" type="text" id="modcred_${idx}_client_id"
                       value="${cred.client_id ? _escAttr(cred.client_id) : ''}"
                       placeholder="Client ID (ej: Envios Assistcargo)" autocomplete="off"
                       title="${_escAttr('Client ID de la ' + titulo + '. Texto libre: puede tener espacios.')}">
                <input class="form-control" type="password" id="modcred_${idx}_client_secret"
                       placeholder="${cred.secreto_cargado ? 'Secreto cargado (vacío = mantener)' : 'Client secret'}"
                       autocomplete="new-password" title="Dejar vacío para mantener el guardado">
                ${estado}
            </div>`;
        }

        function _leerCredencialesDeModulo(c, idx) {
            if (!c.module_credentials) return null;
            const id = document.getElementById(`modcred_${idx}_client_id`);
            const secreto = document.getElementById(`modcred_${idx}_client_secret`);
            const clientId = id ? id.value : '';
            const clientSecret = secreto ? secreto.value : '';
            // Nada que cambiar: no se manda, así no se pisa lo guardado.
            if (clientId === (c.module_credentials.client_id || '') && !clientSecret) return null;
            return { client_id: clientId, client_secret: clientSecret || null };
        }

        // v1.9.13: un parámetro numérico del módulo (no un interruptor).
        function _esParametroNumerico(c, clave) {
            const d = (c.module_options_detalle || []).find(x => x.clave === clave);
            if (d && d.tipo) return d.tipo === 'numero';
            return typeof (c.module_options || {})[clave] === 'number';
        }

        function _leerOpcionesDeModulo(c, idx) {
            if (!c.modulo_dedicado) return null;
            const opciones = {};
            Object.keys(c.module_options || {}).forEach(clave => {
                const el = document.getElementById(`modopt_${idx}_${clave}`);
                if (_esParametroNumerico(c, clave)) {
                    // Entero tal cual: fuera de rango, el servidor lo rechaza con motivo.
                    const n = el ? Number(el.value) : NaN;
                    opciones[clave] = Number.isInteger(n) ? n : c.module_options[clave];
                } else {
                    opciones[clave] = el ? el.checked : !!c.module_options[clave];
                }
            });
            return opciones;
        }

        async function saveConfig() {
            const updates = currentConfigs.map((c, idx) => ({
                id: c.id,
                is_active: document.getElementById(`active_${idx}`).checked,
                use_mock: document.getElementById(`mock_${idx}`).checked,
                rc_user: document.getElementById(`user_${idx}`).value,
                rc_password: document.getElementById(`pass_${idx}`).value,
                webhook_auth_secret: document.getElementById(`webhook_auth_${idx}`) ? document.getElementById(`webhook_auth_${idx}`).value : null,
                webhook_auth_header: document.getElementById(`webhook_header_${idx}`) ? document.getElementById(`webhook_header_${idx}`).value : null,
                purge_interval_min: parseInt(document.getElementById(`purge_${idx}`).value) || 15,
                run_interval_sec: parseInt(document.getElementById(`run_int_${idx}`).value) || 5,
                rate_limit_per_min: document.getElementById(`ratelimit_${idx}`)
                    ? (parseInt(document.getElementById(`ratelimit_${idx}`).value) || null)
                    : null,
                queue_backend: document.getElementById(`queue_${idx}`).value,
                enable_state_dedup: document.getElementById(`dedup_${idx}`) ? document.getElementById(`dedup_${idx}`).checked : c.enable_state_dedup,
                webhook_auth_config: _leerAuthWebhook(c, idx),
                module_options: _leerOpcionesDeModulo(c, idx),
                module_credentials: _leerCredencialesDeModulo(c, idx),
                // v1.9.11: coordenadas 0,0 por integración.
                coordenadas_cero: document.getElementById(`ceros_${idx}`) ? document.getElementById(`ceros_${idx}`).value : null
            }));

            // Activar el modo simulado exige revalidar la contraseña de administrador:
            // en ese modo los eventos se marcan como enviados sin llegar a Recurso
            // Confiable. Solo se pide cuando alguna integración pasa de real a simulado.
            const activandoMock = currentConfigs
                .filter((c, idx) => updates[idx].use_mock && !c.use_mock)
                .map(c => `${c.provider_name.toUpperCase()}/${c.env.toUpperCase()}`);

            if (activandoMock.length) {
                const pass = prompt(
                    `Vas a activar el MODO SIMULADO en:\n\n  ${activandoMock.join('\n  ')}\n\n` +
                    `En este modo los eventos se marcan como enviados pero NO llegan a ` +
                    `Recurso Confiable.\n\nIngresá la contraseña de administrador para confirmar:`
                );
                if (pass === null) return;   // cancelado por el usuario
                updates.forEach(u => { u.admin_password = pass; });
            }

            try {
                const res = await fetch('/api/config', {
                    method: 'POST',
                    headers: {'Content-Type': 'application/json'},
                    body: JSON.stringify(updates)
                });
                if(res.ok) {
                    alert('¡Configuración guardada exitosamente!');
                    loadConfig(); // reload
                } else {
                    // Mostrar el motivo real del backend en lugar de un error genérico
                    let motivo = `HTTP ${res.status}`;
                    try {
                        const data = await res.json();
                        if (data.detail) motivo = data.detail;
                    } catch (e) { /* respuesta sin JSON */ }
                    alert('No se pudo guardar la configuración:\n\n' + motivo);
                    loadConfig();   // recargar para reflejar el estado real
                }
            } catch(e) {
                console.error("Error guardando config", e);
                alert('Error de red al guardar la configuración.');
            }
        }

        // Auditoría
        async function loadLogs() {
            try {
                const res = await fetch('/api/logs');
                const logs = await res.json();
                const tbody = document.getElementById('logs-table-body');
                tbody.innerHTML = '';

                if (logs.length === 0) {
                    tbody.innerHTML = '<tr><td colspan="3" style="text-align:center; color: var(--color-gray)">No hay logs de auditoría disponibles aún.</td></tr>';
                    return;
                }

                logs.forEach((log, idx) => {
                    const tr = document.createElement('tr');
                    const payloadStr = JSON.stringify(log.payload, null, 2);
                    // Botón de descarga Base64/URI
                    const encodedPayload = encodeURIComponent(payloadStr);
                    const cleanDate = log.timestamp.replace(/[:.T-]/g, '');
                    
                    tr.innerHTML = `
                        <td style="white-space: nowrap; font-size: 0.85rem">${log.timestamp.replace('T', ' ')} (UTC)</td>
                        <td><span class="badge pending">${log.provider.toUpperCase()}</span></td>
                        <td>
                            <div style="display:flex; justify-content:space-between; margin-bottom: 5px;">
                                <span style="color:var(--color-gray); font-size:0.8rem;">JSON Raw Data</span>
                                <a href="data:text/json;charset=utf-8,${encodedPayload}" download="payload_${log.provider}_${cleanDate}.json" style="color: var(--color-green-bright); text-decoration: none; font-size: 0.8rem; border: 1px solid var(--color-green-bright); padding: 2px 8px; border-radius: 4px; transition: all 0.2s;">📥 Descargar JSON</a>
                            </div>
                            <pre style="background: rgba(0,0,0,0.5); padding: 15px; border-radius: 6px; font-size: 0.8rem; color: var(--color-green-bright); max-height: 400px; overflow-y: auto; margin:0; white-space: pre-wrap; word-wrap: break-word; width: 100%;">${payloadStr}</pre>
                        </td>
                    `;
                    tbody.appendChild(tr);
                });
            } catch(e) {
                console.error("Error cargando logs", e);
            }
        }

        // Simulador
        async function loadSimulator() {
            try {
                // Traer proveedores unicos
                const res = await fetch('/api/config');
                const configs = await res.json();
                const providerSelect = document.getElementById('sim-provider');
                providerSelect.innerHTML = '';
                
                const uniqueProviders = [...new Set(configs.map(c => c.provider_name.toLowerCase()))];
                
                if (uniqueProviders.length === 0) {
                    providerSelect.innerHTML = '<option value="">(No hay proveedores configurados)</option>';
                } else {
                    uniqueProviders.forEach(p => {
                        const opt = document.createElement('option');
                        opt.value = p;
                        opt.textContent = p.toUpperCase();
                        providerSelect.appendChild(opt);
                    });
                }
                
                document.getElementById('sim-result').textContent = '';
            } catch(e) {
                console.error("Error cargando opciones del simulador", e);
            }
        }

        async function sendSimulation() {
            const provider = document.getElementById('sim-provider').value;
            const payloadStr = document.getElementById('sim-payload').value;
            const resultDiv = document.getElementById('sim-result');
            
            if (!provider) {
                alert("Debes seleccionar un proveedor.");
                return;
            }
            if (!payloadStr.trim()) {
                alert("Debes pegar un JSON válido en la caja.");
                return;
            }

            // Validar que sea JSON valido
            let jsonPayload;
            try {
                jsonPayload = JSON.parse(payloadStr);
            } catch (e) {
                alert("El texto ingresado NO es un JSON válido. Revisa los corchetes y comillas.");
                return;
            }

            resultDiv.style.color = "var(--color-gray)";
            resultDiv.textContent = "Disparando...";

            try {
                // Pegar directo al webhook con env=test
                const res = await fetch(`/${provider}/webhook?env=test`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(jsonPayload)
                });
                
                if (res.ok) {
                    resultDiv.style.color = "var(--color-green-bright)";
                    resultDiv.textContent = "¡Éxito! El webhook devolvió estado " + res.status + ". Ve al Dashboard Principal o a Logs para verificar.";
                } else {
                    resultDiv.style.color = "#EF4444";
                    resultDiv.textContent = "Error: El webhook devolvió estado " + res.status;
                }
            } catch (error) {
                resultDiv.style.color = "#EF4444";
                resultDiv.textContent = "Fallo de conexión al enviar el simulacro.";
                console.error(error);
            }
        }

        function toggleMenu() {
            const sidebar = document.getElementById('sidebar');
            const overlay = document.getElementById('overlay');
            sidebar.classList.toggle('active');
            
            if (sidebar.classList.contains('active')) {
                overlay.style.display = 'block';
                setTimeout(() => overlay.classList.add('active'), 10);
            } else {
                overlay.classList.remove('active');
                setTimeout(() => overlay.style.display = 'none', 300);
            }
        }

        // Lógica de Visor de BD y Settings
        // Estado de paginación del visor de BD. Antes el frontend pedía siempre
        // limit=50&offset=0, así que solo se veían las primeras 50 filas de
        // cualquier tabla sin manera de avanzar.
        const _dbPage = { size: 50, offset: 0, total: 0 };

        function _renderPagination() {
            const cont = document.getElementById('db-pagination');
            if (!cont) return;

            if (!_dbPage.total || _dbPage.total <= _dbPage.size) {
                cont.style.display = _dbPage.total ? 'flex' : 'none';
            } else {
                cont.style.display = 'flex';
            }

            const paginaActual = Math.floor(_dbPage.offset / _dbPage.size) + 1;
            const totalPaginas = Math.max(Math.ceil(_dbPage.total / _dbPage.size), 1);

            const label = document.getElementById('db-page-label');
            if (label) label.textContent = `Página ${paginaActual} de ${totalPaginas}`;

            const enPrimera = _dbPage.offset <= 0;
            const enUltima  = _dbPage.offset + _dbPage.size >= _dbPage.total;
            ['db-page-first', 'db-page-prev'].forEach(id => {
                const b = document.getElementById(id); if (b) b.disabled = enPrimera;
            });
            ['db-page-next', 'db-page-last'].forEach(id => {
                const b = document.getElementById(id); if (b) b.disabled = enUltima;
            });
        }

        function goToPage(accion) {
            const totalPaginas = Math.max(Math.ceil(_dbPage.total / _dbPage.size), 1);
            if (accion === 'first') _dbPage.offset = 0;
            if (accion === 'prev')  _dbPage.offset = Math.max(_dbPage.offset - _dbPage.size, 0);
            if (accion === 'next')  _dbPage.offset = _dbPage.offset + _dbPage.size;
            if (accion === 'last')  _dbPage.offset = (totalPaginas - 1) * _dbPage.size;
            loadQueryData();
        }

        function changePageSize() {
            const sel = document.getElementById('db-page-size');
            _dbPage.size = parseInt(sel.value, 10) || 50;
            _dbPage.offset = 0;   // volver al inicio al cambiar el tamaño
            loadQueryData();
        }


        // ─── Consola de logs en vivo ─────────────────────────────────────────
        // Evita entrar por SSH al servidor para diagnosticar. Los secretos ya
        // vienen enmascarados desde el backend (app/core/log_stream.py).
        const CONSOLE_MAX_LINES = 1000;
        let _consoleLines = [];
        let _consoleSource = null;

        const _LEVEL_RANK = { DEBUG: 0, INFO: 1, WARNING: 2, ERROR: 3, CRITICAL: 4 };

        function _consoleStatus(estado) {
            const el = document.getElementById('console-status');
            if (!el) return;
            const mapa = {
                connected:    ['conectado', 'connected'],
                connecting:   ['conectando...', 'connecting'],
                disconnected: ['desconectado', 'disconnected'],
            };
            const [texto, cls] = mapa[estado] || mapa.disconnected;
            el.textContent = texto;
            el.className = 'console-badge ' + cls;
        }

        function _pushConsoleLine(registro) {
            _consoleLines.push(registro);
            if (_consoleLines.length > CONSOLE_MAX_LINES) {
                _consoleLines = _consoleLines.slice(-CONSOLE_MAX_LINES);
            }
        }

        // Las líneas que la consola está mostrando ahora mismo, con los filtros
        // de nivel y texto ya aplicados. La comparten renderConsole() y la
        // descarga CSV: si el CSV recalculara el filtro por su cuenta, bajarías
        // algo distinto de lo que estás viendo en pantalla.
        function _lineasVisiblesConsola() {
            const filtro = (document.getElementById('console-filter')?.value || '').toLowerCase();
            const nivel  = document.getElementById('console-level')?.value || 'ALL';
            const minimo = nivel === 'ALL' ? -1 : (_LEVEL_RANK[nivel] ?? -1);

            return _consoleLines.filter(l => {
                if (minimo >= 0 && (_LEVEL_RANK[l.level] ?? 1) < minimo) return false;
                if (filtro && !(`${l.message} ${l.logger}`.toLowerCase().includes(filtro))) return false;
                return true;
            });
        }

        function renderConsole() {
            const cont = document.getElementById('console-output');
            if (!cont) return;

            // El historial ya viene filtrado por nivel desde el servidor; este
            // filtro cubre las líneas nuevas que llegan por el stream en vivo.
            const visibles = _lineasVisiblesConsola();

            cont.innerHTML = visibles.map(l => {
                const hora = (l.time || '').split('T')[1]?.split(/[-+]/)[0] || l.time || '';
                return `<div class="console-line lvl-${(l.level || 'INFO').toLowerCase()}">
                    <span class="c-time">${hora}</span>
                    <span class="c-level">${l.level || 'INFO'}</span>
                    <span class="c-logger">${(l.logger || '').split('.').pop()}</span>
                    <span class="c-msg">${_escapeHtml(l.message || '')}</span>
                </div>`;
            }).join('');

            const contador = document.getElementById('console-count');
            if (contador) {
                contador.textContent = visibles.length === _consoleLines.length
                    ? `${visibles.length} líneas`
                    : `${visibles.length} de ${_consoleLines.length} líneas (filtrado)`;
            }

            if (document.getElementById('console-autoscroll')?.checked) {
                cont.scrollTop = cont.scrollHeight;
            }
        }

        // ─── Sección Descartes (v1.9.10) ──────────────────────────────────────
        // Por defecto: últimas 24 h, solo "a revisar". Todo dato que viene de la
        // base se escapa. Las fechas viajan en ISO con zona; se muestran en la
        // hora local del navegador.
        let _desc = { catalogo: null, categorias: [], pagina: 0, porPagina: 50, pestana: 'lista' };

        function _fechaLocalInput(fecha) {
            const p = n => String(n).padStart(2, '0');
            return `${fecha.getFullYear()}-${p(fecha.getMonth() + 1)}-${p(fecha.getDate())}T${p(fecha.getHours())}:${p(fecha.getMinutes())}`;
        }

        function _textoFechaDescarte(ts) {
            // v1.9.11: el formato compartido del panel (_fechaHora).
            return ts ? _fechaHora(ts) : '—';
        }

        function _categoriaDescarte(codigo) {
            return ((_desc.catalogo || {}).categorias || []).find(c => c.codigo === codigo)
                || { codigo, nombre: codigo || 'Otro', descripcion: '', tipo: 'a_revisar' };
        }

        function _paramsDescartes(extra) {
            const params = new URLSearchParams();
            const desde = document.getElementById('desc-desde').value;
            const hasta = document.getElementById('desc-hasta').value;
            if (desde) params.set('desde', new Date(desde).toISOString());
            if (hasta) params.set('hasta', new Date(hasta).toISOString());
            const integracion = document.getElementById('desc-integracion').value;
            if (integracion) {
                const [prov, ent] = integracion.split('/');
                params.set('provider', prov);
                if (ent) params.set('env', ent);
            }
            params.set('tipo', document.getElementById('desc-tipo').value || 'todos');
            if (_desc.categorias.length) params.set('categorias', _desc.categorias.join(','));
            const texto = document.getElementById('desc-texto').value.trim();
            if (texto) params.set('texto', texto);
            for (const [k, v] of Object.entries(extra || {})) params.set(k, v);
            return params;
        }

        async function cargarSeccionDescartes() {
            if (!_desc.catalogo) {
                const r = await fetch('/api/descartes/catalogo', { cache: 'no-store' });
                _desc.catalogo = await r.json();
                try {
                    const configs = await (await fetch('/api/config', { cache: 'no-store' })).json();
                    const sel = document.getElementById('desc-integracion');
                    const vistos = new Set();
                    for (const c of configs || []) {
                        const v = `${String(c.provider_name).toLowerCase()}/${String(c.env).toLowerCase()}`;
                        if (vistos.has(v)) continue;
                        vistos.add(v);
                        const o = document.createElement('option');
                        o.value = v;
                        o.textContent = v;
                        sel.appendChild(o);
                    }
                } catch (e) { console.warn('No se pudieron listar las integraciones', e); }
            }
            const desde = document.getElementById('desc-desde');
            if (!desde.value) {
                desde.value = _fechaLocalInput(new Date(Date.now() - 24 * 3600 * 1000));
                document.getElementById('desc-tipo').value = 'a_revisar';
            }
            await buscarDescartes(0);
        }

        function limpiarFiltrosDescartes() {
            _desc.categorias = [];
            document.getElementById('desc-desde').value = _fechaLocalInput(new Date(Date.now() - 24 * 3600 * 1000));
            document.getElementById('desc-hasta').value = '';
            document.getElementById('desc-integracion').value = '';
            document.getElementById('desc-tipo').value = 'a_revisar';
            document.getElementById('desc-texto').value = '';
            buscarDescartes(0);
        }

        function filtrarCategoriaDescartes(codigo) {
            // Clic en una tarjeta: solo esa categoría (otro clic la quita).
            _desc.categorias = (_desc.categorias.length === 1 && _desc.categorias[0] === codigo) ? [] : [codigo];
            if (_desc.categorias.length) document.getElementById('desc-tipo').value = 'todos';
            buscarDescartes(0);
        }

        function pestanaDescartes(pestana) {
            _desc.pestana = pestana;
            document.getElementById('desc-pestana-lista').style.opacity = pestana === 'lista' ? '1' : '0.6';
            document.getElementById('desc-pestana-equipos').style.opacity = pestana === 'equipos' ? '1' : '0.6';
            buscarDescartes(_desc.pagina);
        }

        async function buscarDescartes(pagina) {
            _desc.pagina = pagina || 0;
            const params = _paramsDescartes({ limit: _desc.porPagina, offset: _desc.pagina * _desc.porPagina });
            const tabla = document.getElementById('desc-tabla');
            const res = await fetch(`/api/descartes?${params.toString()}`, { cache: 'no-store' });
            const data = await res.json();
            if (!res.ok) {
                tabla.innerHTML = `<div style="color:#f87171;">${_escapeHtml(String(data.detail || res.status))}</div>`;
                return;
            }
            document.getElementById('desc-mas-viejo').textContent = data.mas_viejo
                ? `Descarte más viejo disponible: ${_textoFechaDescarte(data.mas_viejo)}.` : 'Todavía no hay descartes guardados.';
            document.getElementById('desc-tarjetas').innerHTML = _renderTarjetasDescartes(data.por_categoria || {});
            if (_desc.pestana === 'equipos') {
                const p = _paramsDescartes({ limit: 500 });
                const r = await fetch(`/api/descartes/por-equipo?${p.toString()}`, { cache: 'no-store' });
                const grupos = await r.json();
                document.getElementById('desc-total').textContent = `${grupos.total} grupo(s)`;
                tabla.innerHTML = _renderPorEquipoDescartes(grupos.grupos || []);
                document.getElementById('desc-paginacion').innerHTML = '';
                return;
            }
            document.getElementById('desc-total').textContent = `${data.total} descarte(s)`;
            tabla.innerHTML = _renderTablaDescartes(data.filas || []);
            document.getElementById('desc-paginacion').innerHTML = _renderPaginacionDescartes(data.total);
        }

        function _renderTarjetasDescartes(porCategoria) {
            const codigos = Object.keys(porCategoria).sort((a, b) => porCategoria[b] - porCategoria[a]);
            if (!codigos.length) return '<div style="color:var(--color-gray); font-size:0.85rem;">Sin descartes en el rango.</div>';
            return codigos.map(codigo => {
                const c = _categoriaDescarte(codigo);
                const elegida = _desc.categorias.includes(codigo);
                const color = c.tipo === 'esperado' ? 'var(--color-gray)' : 'var(--color-yellow)';
                return `<div class="desc-tarjeta" data-categoria="${_escAttr(codigo)}" onclick="filtrarCategoriaDescartes('${_escAttr(codigo)}')"
                        title="${_escAttr(c.descripcion)}"
                        style="cursor:pointer; padding:0.5rem 0.8rem; border-radius:8px; border:1px solid ${elegida ? 'var(--color-green-vibrant)' : 'var(--card-border)'}; background:var(--level-1); min-width:150px;">
                    <div style="font-size:0.72rem; color:${color};">${c.tipo === 'esperado' ? 'Esperado' : 'A revisar'}</div>
                    <div style="font-size:0.85rem;">${_escapeHtml(c.nombre)}</div>
                    <div style="font-size:1.3rem; font-weight:700;">${Number(porCategoria[codigo]).toLocaleString()}</div>
                </div>`;
            }).join('');
        }

        function _enlaceMapa(lat, lon) {
            if (lat === null || lat === undefined || lon === null || lon === undefined) return '—';
            const la = Number(lat), lo = Number(lon);
            if (!isFinite(la) || !isFinite(lo)) return '—';
            return `<a href="https://www.google.com/maps?q=${la},${lo}" target="_blank" rel="noopener">${la}, ${lo}</a>`;
        }

        function _renderTablaDescartes(filas) {
            if (!filas.length) return '<div style="color:var(--color-gray); font-size:0.85rem;">No hay descartes con estos filtros.</div>';
            const cuerpo = filas.map(f => {
                const c = _categoriaDescarte(f.categoria);
                const crudo = f.ingest_id
                    ? `<button class="desc-ver-crudo" onclick="verCrudoDescarte(${Number(f.id)})" style="font-size:0.72rem;">Ver crudo</button>`
                    : '<span style="color:var(--color-gray); font-size:0.72rem;" title="Sin vínculo con el crudo">—</span>';
                return `<tr>
                    <td>${_escapeHtml(_textoFechaDescarte(f.ts))}</td>
                    <td>${_escapeHtml(`${f.proveedor}/${f.env}`)}</td>
                    <td title="${_escAttr(c.descripcion)}">${_escapeHtml(c.nombre)}</td>
                    <td>${_escapeHtml(f.motivo || '')}${f.detalle ? `<div style="font-size:0.72rem; color:var(--color-gray);">${_escapeHtml(f.detalle)}</div>` : ''}</td>
                    <td>${_escapeHtml(f.equipo || '—')}</td>
                    <td>${_escapeHtml(f.envio || '—')}</td>
                    <td>${_escapeHtml(f.alert_id || '—')}</td>
                    <td>${_enlaceMapa(f.latitud, f.longitud)}</td>
                    <td>${crudo}</td>
                </tr>`;
            }).join('');
            return `<table class="inventario-tabla"><thead><tr><th>Fecha (local)</th><th>Integración</th><th>Categoría</th>
                <th>Motivo</th><th>Equipo</th><th>Envío</th><th>AlertId</th><th>Coordenadas</th><th>Crudo</th></tr></thead>
                <tbody>${cuerpo}</tbody></table>`;
        }

        function _renderPorEquipoDescartes(grupos) {
            if (!grupos.length) return '<div style="color:var(--color-gray); font-size:0.85rem;">No hay descartes con estos filtros.</div>';
            const cuerpo = grupos.map(g => `<tr>
                    <td>${_escapeHtml(g.equipo || '—')}</td>
                    <td>${_escapeHtml(`${g.proveedor}/${g.env}`)}</td>
                    <td>${_escapeHtml(_categoriaDescarte(g.categoria).nombre)}</td>
                    <td class="num">${Number(g.cantidad).toLocaleString()}</td>
                    <td>${_escapeHtml(_textoFechaDescarte(g.primero))}</td>
                    <td>${_escapeHtml(_textoFechaDescarte(g.ultimo))}</td>
                    <td>${_escapeHtml(g.ultimo_envio || '—')}</td>
                </tr>`).join('');
            return `<table class="inventario-tabla"><thead><tr><th>Equipo</th><th>Integración</th><th>Categoría</th>
                <th class="num">Cantidad</th><th>Primero</th><th>Último</th><th>Último envío</th></tr></thead>
                <tbody>${cuerpo}</tbody></table>`;
        }

        function _renderPaginacionDescartes(total) {
            const paginas = Math.max(1, Math.ceil(total / _desc.porPagina));
            const actual = _desc.pagina;
            return `<button ${actual <= 0 ? 'disabled' : ''} onclick="buscarDescartes(${actual - 1})">← Anterior</button>
                <span style="font-size:0.85rem;">Página ${actual + 1} de ${paginas}</span>
                <button ${actual + 1 >= paginas ? 'disabled' : ''} onclick="buscarDescartes(${actual + 1})">Siguiente →</button>`;
        }

        async function verCrudoDescarte(id) {
            const modal = document.getElementById('desc-crudo-modal');
            const info = document.getElementById('desc-crudo-info');
            const contenido = document.getElementById('desc-crudo-contenido');
            const res = await fetch(`/api/descartes/${Number(id)}/crudo`, { cache: 'no-store' });
            const data = await res.json();
            if (!res.ok) {
                info.textContent = '';
                contenido.textContent = data.detail || `No disponible (${res.status}).`;
            } else {
                info.textContent = `${data.archivo} · recibido ${data.timestamp || '—'} · ingest_id ${data.ingest_id}`;
                contenido.textContent = JSON.stringify(data.payload, null, 2);
            }
            modal.style.display = 'flex';
        }

        function exportarDescartes(formato) {
            const params = _paramsDescartes({ formato });
            window.location.href = `/api/descartes/exportar?${params.toString()}`;
        }

        async function cargarRetencionDescartes() {
            const res = await fetch('/api/descartes/retencion', { cache: 'no-store' });
            if (!res.ok) return;
            const d = await res.json();
            document.getElementById('desc-ret-dias').value = d.dias;
            document.getElementById('desc-ret-filas').value = d.max_filas;
            document.getElementById('desc-ret-info').textContent = d.mas_viejo
                ? `Descarte más viejo disponible: ${_textoFechaDescarte(d.mas_viejo)}.` : 'Todavía no hay descartes guardados.';
        }

        async function guardarRetencionDescartes() {
            const cuerpo = { dias: parseInt(document.getElementById('desc-ret-dias').value, 10),
                             max_filas: parseInt(document.getElementById('desc-ret-filas').value, 10) };
            const res = await fetch('/api/descartes/retencion', {
                method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(cuerpo) });
            const d = await res.json().catch(() => ({}));
            const info = document.getElementById('desc-ret-info');
            if (!res.ok) {
                info.textContent = `No se guardó: ${typeof d.detail === 'string' ? d.detail : res.status}`;
                info.style.color = '#f87171';
                return;
            }
            info.style.color = 'var(--color-gray)';
            info.textContent = `Guardado: ${d.dias} días, ${Number(d.max_filas).toLocaleString()} filas. `
                + (d.mas_viejo ? `Descarte más viejo disponible: ${_textoFechaDescarte(d.mas_viejo)}.` : '');
        }

        // ─── Velocidad estimada de Tive (v1.9.10) ────────────────────────────
        // 0 = detenido, 1 = no calculada (marcador), >= 2 = km/h estimados.
        // Junto al valor, el método de ubicación de las dos lecturas usadas.
        function _textoVelocidadEstimada(d) {
            const metodo = l => (l && l.metodo) || '?';
            const metodos = `${metodo(d.anterior)}→${metodo(d.actual)}`;
            switch (d.motivo) {
                case 'estimada': return `${d.valor} km/h (estimada · ${metodos})`;
                case 'detenido_umbral': return `0 (detenido · ${metodos})`;
                case 'detenido_informado': return '0 (detenido · ShipmentStopped)';
                case 'maritimo': return '0 (marítimo · container)';
                case 'sin_posicion_previa': return '1 (no calculada: sin posición previa)';
                case 'misma_hora_coordenadas_distintas': return '1 (no calculada: misma hora con coordenadas distintas)';
                case 'medida': return `${d.valor} km/h (medida)`;
                default: return `${d.valor} (${d.texto || d.motivo})`;
            }
        }

        function _tituloVelocidadEstimada(d) {
            const lectura = (nombre, l) => l
                ? `${nombre}: ${l.metodo || '?'}, precisión ${l.precision_m !== null && l.precision_m !== undefined ? l.precision_m + ' m' : '?'}, ${l.momento}`
                : `${nombre}: —`;
            const tramo = d.distancia_m !== null && d.distancia_m !== undefined
                ? `${d.distancia_m} m en ${d.segundos} s (umbral ${d.umbral_m} m)` : '';
            return [`Velocidad ${d.texto || d.motivo}${d.lectura_repetida ? ' (lectura repetida)' : ''}`,
                    lectura('anterior', d.anterior), lectura('actual', d.actual), tramo].filter(Boolean).join(' · ');
        }

        // ─── Lo enviado a RC, cálculo de velocidad y trazabilidad (v1.9.11) ──
        // "Enviado a RC" muestra rc_payload TAL CUAL se le entregó a zeep (solo
        // campos del contrato, con su formato: "speed": "44.0"). Nada interno.
        function _contenidoEnviadoRC(ev) {
            const nota = ev.sin_posicion
                ? `${ev.coords}: latitud y longitud van en "0" porque el contrato exige el campo.`
                : ev.posicion_origen
                    ? `Latitud y longitud: ${_textoPosicionOrigen(ev.posicion_origen, true)}.`
                    : '';
            if (!ev.rc_payload) {
                const titulo = (ev.status === 'pending' || ev.status === 'processing')
                    ? 'Todavía no se envió a RC'
                    : 'No disponible (evento anterior a v1.9.11)';
                return { titulo, payload: null, nota };
            }
            const titulos = {
                sent: 'Enviado a RC',
                simulado: 'Simulado: esto se habría enviado',
                failed: 'Intento de envío a RC que falló (motivo en Trazabilidad)',
                pending: 'Último intento enviado a RC (se va a reintentar)',
                processing: 'Último intento enviado a RC (enviándose de nuevo)',
            };
            return { titulo: titulos[ev.status] || 'Enviado a RC', payload: ev.rc_payload, nota };
        }

        // Lo interno del despacho: nunca mezclado con lo enviado.
        function _contenidoTrazabilidad(ev) {
            return {
                estado: ev.status,
                job_id: ev.job_id || null,
                respuesta_rc: ev.rc_response || null,
                recibido_ac: ev.time_received || null,
                enviado_rc: ev.time_sent || null,
                rc_confirma: ev.time_received_rc || null,
                latencia_hub_seg: ev.latency_sec ?? null,
                latencia_rc_seg: ev.rc_latency_sec ?? null,
                demora_transmision_seg: ev.transmission_latency_sec ?? null,
                reintentos: ev.retry_count || 0,
                // v1.9.13: solo si la posición es la de otro equipo.
                ...(ev.posicion_origen ? { posicion_origen: ev.posicion_origen } : {}),
            };
        }

        // ─── Posición de un equipo vinculado y alertas sin posición (v1.9.13) ─
        // "posición del tracker T0000001 · 20 min antes"; completo, con la hora
        // de la lectura, el método y las coordenadas.
        function _textoPosicionOrigen(o, completo) {
            if (!o) return '';
            const equipo = o.patente || o.equipo_id || '?';
            const dif = Math.round(Number(o.diferencia_min) || 0);
            const cuando = o.sentido === 'misma hora' ? 'misma hora' : `${dif} min ${o.sentido || ''}`.trim();
            const base = `posición del ${o.etiqueta || 'equipo vinculado'} ${equipo} · ${cuando}`;
            if (!completo) return base;
            const hora = String(o.momento_lectura || '').replace('T', ' ').replace(/(\.\d+)?\+00:00$/, ' UTC');
            return `${base} (leída ${hora}, ${o.metodo || 'método desconocido'}, ${o.lat}, ${o.lon}; ventana ±${o.ventana_min} min)`;
        }

        function _marcasDePosicion(ev) {
            if (ev.posicion_origen) {
                return `<div><span class="etiqueta-posicion-vinculada" title="${_escAttr(_textoPosicionOrigen(ev.posicion_origen, true))}">📍 ${_escapeHtml(_textoPosicionOrigen(ev.posicion_origen))}</span></div>`;
            }
            if (ev.sin_posicion) {
                return '<div><span class="etiqueta-sin-posicion" title="Salió a RC con latitud y longitud 0: RC la acepta y la descarta">sin posición</span></div>';
            }
            return '';
        }

        let _alertasSinPosicion = null;

        async function cargarAlertasSinPosicion() {
            try {
                const res = await fetch('/api/alertas-sin-posicion?horas=24', { cache: 'no-store' });
                if (!res.ok) return;
                _alertasSinPosicion = await res.json();
                renderAlertasSinPosicion();
            } catch (e) {
                console.warn('No se pudieron leer las alertas sin posición', e);
            }
        }

        function _filasAlertasSinPosicion(alertas) {
            if (!alertas.length) {
                return '<tr><td colspan="6" style="color: var(--color-gray);">Ninguna en las últimas 24 h.</td></tr>';
            }
            return alertas.map(a => `<tr>
                <td>${_escapeHtml(String(a.integracion || '').toUpperCase())}</td>
                <td style="color:var(--color-yellow); font-weight:bold;">${_escapeHtml(a.patente || 'sin patente')}</td>
                <td><span class="etiqueta-alerta-sin-posicion">⚠ ${_escapeHtml(String(a.codigo))}</span></td>
                <td>${_escapeHtml(String(a.fecha_lectura || '').replace('T', ' ').replace(/(\.\d+)?\+00:00$/, ''))}</td>
                <td>${_escapeHtml(a.estado || '')}</td>
                <td>${_escapeHtml(a.job_id || '—')}</td>
            </tr>`).join('');
        }

        function renderAlertasSinPosicion() {
            const datos = _alertasSinPosicion;
            if (!datos) return;
            const total = Number(datos.total) || 0;
            const valor = document.getElementById('val-alertas-sin-posicion');
            if (valor) valor.textContent = String(total);
            const tarjeta = document.getElementById('card-alertas-sin-posicion');
            if (tarjeta) tarjeta.classList.toggle('con-alertas', total > 0);
            const filtro = document.getElementById('filtro-alertas-sin-posicion');
            let elegido = 'all';
            if (filtro) {
                elegido = filtro.value || 'all';
                const opciones = ['all'].concat(datos.integraciones || []);
                if (!opciones.includes(elegido)) elegido = 'all';
                filtro.innerHTML = opciones.map(o => `<option value="${_escAttr(o)}" style="color: black; background: white;"${o === elegido ? ' selected' : ''}>${o === 'all' ? 'Todas las integraciones' : _escapeHtml(o.toUpperCase())}</option>`).join('');
                filtro.value = elegido;
            }
            const alertas = (datos.alertas || []).filter(a => elegido === 'all' || a.integracion === elegido);
            const cuerpo = document.getElementById('tabla-alertas-sin-posicion');
            if (cuerpo) cuerpo.innerHTML = _filasAlertasSinPosicion(alertas);
        }

        function exportarAlertasSinPosicion() {
            const filtro = document.getElementById('filtro-alertas-sin-posicion');
            const params = new URLSearchParams({ formato: 'csv', horas: '24' });
            const elegido = filtro ? filtro.value : 'all';
            if (elegido && elegido !== 'all') {
                const [proveedor, entorno] = elegido.split('/');
                params.set('provider', proveedor);
                params.set('env', entorno);
            }
            window.location.href = `/api/alertas-sin-posicion/exportar?${params.toString()}`;
        }

        function irAAlertasSinPosicion() {
            const seccion = document.getElementById('seccion-alertas-sin-posicion');
            if (seccion) seccion.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }

        document.addEventListener('DOMContentLoaded', () => {
            if (!document.getElementById('seccion-alertas-sin-posicion')) return;
            cargarAlertasSinPosicion();
            setInterval(cargarAlertasSinPosicion, 60000);
        });

        function _eventoReciente(id) {
            return (allRecentEvents || []).find(e => Number(e.id) === Number(id));
        }

        function verEnviadoRC(id) {
            const ev = _eventoReciente(id);
            if (!ev) return;
            const c = _contenidoEnviadoRC(ev);
            viewRawJson(c.payload, c.titulo, c.payload ? c.nota : [c.titulo + '.', c.nota].filter(Boolean).join(' '));
        }

        function verCalculoVelocidad(id) {
            const ev = _eventoReciente(id);
            if (!ev || !ev.velocidad_detalle) return;
            viewRawJson(ev.velocidad_detalle, `Cálculo de velocidad: ${_textoVelocidadEstimada(ev.velocidad_detalle)}`,
                        'No viaja a RC: a RC va solo "speed".');
        }

        function verTrazabilidad(id) {
            const ev = _eventoReciente(id);
            if (!ev) return;
            viewRawJson(_contenidoTrazabilidad(ev), 'Trazabilidad (no viaja a RC)');
        }

        // ─── Reintento manual de fallidos (v1.9.9, 3.8) ──────────────────────
        // Solo con el filtro "Fallidos". El servidor vuelve a validar todo: toca
        // únicamente eventos en 'failed' y exige la cantidad que se confirmó acá.
        let _reintento = null;

        // v1.9.10: fallidos sin resolver ahora, del último refresco del tablero.
        let _fallidosAhora = 0;

        function _detalleFallidos(data) {
            _fallidosAhora = Number(data.fallidos_ahora ?? data.failed ?? 0);
            const el = document.getElementById('val-failed-detalle');
            if (el) el.textContent = `hoy: ${Number(data.fallidos_hoy ?? data.failed ?? 0).toLocaleString()} · recuperados: ${Number(data.recuperados_hoy ?? 0).toLocaleString()}`;
            _botonReintentoFallidos();
        }

        function _botonReintentoFallidos() {
            // Con el filtro "Fallidos" y solo si hay algo sin resolver.
            const b = document.getElementById('btn-reintentar-fallidos');
            if (b) b.style.display = currentStatusFilter === 'failed' && _fallidosAhora > 0 ? '' : 'none';
        }

        function _mostrarModalReintento() {
            document.getElementById('reintento-resumen').style.display = 'none';
            document.getElementById('reintento-mensaje').style.display = 'none';
            const boton = document.getElementById('reintento-confirmar');
            boton.textContent = 'Revisar';
            boton.disabled = false;
            document.getElementById('reintento-modal').style.display = 'flex';
        }

        function cerrarReintento() {
            _reintento = null;
            document.getElementById('reintento-modal').style.display = 'none';
        }

        function _mensajeReintento(texto, esError) {
            const p = document.getElementById('reintento-mensaje');
            p.textContent = texto;
            p.style.color = esError ? '#f87171' : 'var(--color-green-bright)';
            p.style.display = 'block';
        }

        function abrirReintentoFila(id) {
            const ev = allRecentEvents.find(e => e.id === id);
            if (!ev) return;
            _reintento = { modo: 'fila', ev, confirmando: null };
            document.getElementById('reintento-contenido').innerHTML = `
                <table class="inventario-tabla"><tbody>
                    <tr><th>Evento</th><td>id ${Number(ev.id)} · ${_escapeHtml(String(ev.provider))}/${_escapeHtml(String(ev.env))} · ${_escapeHtml(String(ev.chassis || 'N/A'))} · código ${_escapeHtml(String(ev.code))}</td></tr>
                    <tr><th>Job ID</th><td>${_escapeHtml(String(ev.job_id || 'N/A'))}</td></tr>
                    <tr><th>Respuesta de RC</th><td style="white-space:pre-wrap; word-break:break-word;">${_escapeHtml(String(ev.rc_response || '').slice(0, 400))}</td></tr>
                </tbody></table>`;
            _mostrarModalReintento();
        }

        async function abrirReintentoFallidos() {
            _reintento = { modo: 'grupos', grupos: [], confirmando: null };
            document.getElementById('reintento-contenido').innerHTML = '<p style="color:var(--color-gray)">Cargando…</p>';
            _mostrarModalReintento();
            const params = new URLSearchParams();
            if (currentProviderFilter !== 'all') params.set('provider', currentProviderFilter);
            try {
                const res = await fetch(`/api/reintentos/fallidos?${params.toString()}`, { cache: 'no-store' });
                const data = await res.json();
                if (!res.ok) throw new Error(data.detail || res.status);
                _reintento.grupos = data.grupos || [];
                document.getElementById('reintento-contenido').innerHTML = _renderGruposReintento(_reintento.grupos);
                _cambioEnReintento();
            } catch (e) {
                document.getElementById('reintento-contenido').innerHTML = '';
                _mensajeReintento(`No se pudo armar el resumen: ${e.message || e}`, true);
            }
        }

        function _renderGruposReintento(grupos) {
            if (!grupos.length) return '<p style="color:var(--color-gray)">No hay eventos fallidos para reintentar.</p>';
            // Los permanentes arrancan sin marcar: reintentarlos sin corregir
            // el dato da el mismo rechazo.
            const filas = grupos.map((g, i) => `<tr>
                    <td><input type="checkbox" class="reintento-grupo" data-i="${i}" ${g.permanente ? '' : 'checked'} onchange="_cambioEnReintento()"></td>
                    <td>${_escapeHtml(g.integracion)}</td>
                    <td title="${_escAttr(g.ejemplo)}">${_escapeHtml(g.motivo)}</td>
                    <td>${_escapeHtml(g.categoria)}${g.permanente ? `<div class="reintento-aviso" style="color:var(--color-yellow); font-size:0.78rem;">⚠ ${_escapeHtml(g.aviso)}</div>` : ''}</td>
                    <td class="num">${Number(g.cantidad)}</td>
                </tr>`).join('');
            return `<table class="inventario-tabla">
                    <thead><tr><th></th><th>Integración</th><th>Motivo de RC</th><th>Categoría</th><th class="num">Cantidad</th></tr></thead>
                    <tbody>${filas}</tbody></table>
                <div id="reintento-total" style="font-size:0.85rem; margin-top:0.6rem; color:var(--color-text);"></div>`;
        }

        function _gruposElegidosReintento() {
            return Array.from(document.querySelectorAll('.reintento-grupo'))
                .filter(c => c.checked)
                .map(c => _reintento.grupos[Number(c.dataset.i)]);
        }

        function _cambioEnReintento() {
            // Cambiar la selección invalida la revisión anterior.
            if (!_reintento) return;
            _reintento.confirmando = null;
            document.getElementById('reintento-resumen').style.display = 'none';
            document.getElementById('reintento-confirmar').textContent = 'Revisar';
            if (_reintento.modo === 'grupos') {
                const elegidos = _gruposElegidosReintento();
                const total = elegidos.reduce((s, g) => s + g.cantidad, 0);
                const el = document.getElementById('reintento-total');
                if (el) el.textContent = `Elegidos: ${total} evento(s) en ${elegidos.length} grupo(s).`;
            }
        }

        async function confirmarReintento() {
            if (!_reintento) return;
            let pedido, cantidad, detalle;
            if (_reintento.modo === 'fila') {
                const ev = _reintento.ev;
                cantidad = 1;
                pedido = { provider: String(ev.provider).toLowerCase(), env: String(ev.env).toLowerCase(),
                           ids: [ev.id], cantidad_confirmada: 1 };
                detalle = `id ${Number(ev.id)} de ${_escapeHtml(String(ev.provider))}/${_escapeHtml(String(ev.env))}`;
            } else {
                const elegidos = _gruposElegidosReintento();
                if (!elegidos.length) { _mensajeReintento('Elegí al menos un grupo.', true); return; }
                cantidad = elegidos.reduce((s, g) => s + g.cantidad, 0);
                pedido = { grupos: elegidos.map(g => g.id), cantidad_confirmada: cantidad };
                const permanentes = elegidos.filter(g => g.permanente).reduce((s, g) => s + g.cantidad, 0);
                detalle = elegidos.map(g => `${_escapeHtml(g.integracion)} · ${_escapeHtml(g.motivo)}: ${Number(g.cantidad)}`).join('<br>')
                    + (permanentes ? `<br>⚠ ${permanentes} son rechazos permanentes: van a volver a fallar salvo que se corrija el dato.` : '');
            }
            const boton = document.getElementById('reintento-confirmar');
            const resumen = document.getElementById('reintento-resumen');
            if (!_reintento.confirmando) {
                // Primer clic: la cantidad exacta a la vista, sin ejecutar nada.
                _reintento.confirmando = pedido;
                resumen.innerHTML = `Se van a reintentar <strong>${cantidad}</strong> evento(s):<br>${detalle}`;
                resumen.style.display = 'block';
                boton.textContent = `Confirmar y reintentar ${cantidad}`;
                return;
            }
            boton.disabled = true;
            try {
                const res = await fetch('/api/reintentos/reintentar', {
                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(_reintento.confirmando),
                });
                const data = await res.json().catch(() => ({}));
                if (!res.ok) {
                    _reintento.confirmando = null;
                    boton.textContent = 'Revisar';
                    _mensajeReintento(`No se reintentó: ${data.detail || res.status}`, true);
                    return;
                }
                resumen.style.display = 'none';
                boton.textContent = 'Revisar';
                _reintento.confirmando = null;
                _mensajeReintento(`Listo: ${data.reintentados} evento(s) volvieron a la cola.`, false);
                fetchFilteredEvents();
            } finally {
                boton.disabled = false;
            }
        }

        function _escapeHtml(txt) {
            const d = document.createElement('div');
            d.textContent = txt;
            return d.innerHTML;
        }

        // Para valores dentro de un atributo (v1.9.8). _escapeHtml usa el DOM,
        // que no escapa comillas: un " cortaría el atributo. v1.9.9 (3.6): es
        // el escape de TODO atributo del panel; _escapeHtml queda para texto.
        function _escAttr(v) {
            return String(v === null || v === undefined ? '' : v)
                .replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
                .replace(/</g, '&lt;').replace(/>/g, '&gt;');
        }

        function clearConsole() {
            _consoleLines = [];
            renderConsole();
        }

        // CSV de lo que la consola está mostrando. Se arma en el navegador —a
        // diferencia de las descargas de crudos y enviados, que van a disco—
        // porque las líneas ya están todas acá y el tope es de 1000.
        function descargarConsolaCSV() {
            const visibles = _lineasVisiblesConsola();
            if (!visibles.length) {
                alert('No hay líneas para descargar con los filtros actuales.');
                return;
            }

            // Excel interpreta como fórmula cualquier celda que arranque con
            // = + - @, y un log puede contener cualquier cosa. Se prefija un
            // apóstrofo para neutralizarlo sin alterar el texto legible.
            const escapar = (valor) => {
                let txt = String(valor ?? '');
                if (/^[=+\-@]/.test(txt)) txt = "'" + txt;
                return '"' + txt.replace(/"/g, '""') + '"';
            };

            const filas = [['fecha_hora', 'nivel', 'origen', 'mensaje'].join(';')];
            for (const l of visibles) {
                filas.push([l.time, l.level || 'INFO', l.logger || '', l.message || '']
                    .map(escapar).join(';'));
            }

            const marca = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
            const blob = new Blob(['\uFEFF' + filas.join('\n')], { type: 'text/csv;charset=utf-8;' });
            const link = document.createElement('a');
            link.href = URL.createObjectURL(blob);
            link.download = `consola_logs_${marca}.csv`;
            document.body.appendChild(link);
            link.click();
            document.body.removeChild(link);
            URL.revokeObjectURL(link.href);
        }

        // Al cambiar el nivel se recarga desde el servidor: el filtro del lado del
        // cliente solo veía las líneas ya cargadas, así que buscar errores de hace
        // unos minutos devolvía una consola vacía aunque existieran en el archivo.
        async function recargarConsolaPorNivel() {
            const nivel = document.getElementById('console-level')?.value || 'ALL';
            const cont = document.getElementById('console-output');
            if (cont) cont.innerHTML = '<div class="console-line"><span class="c-msg">Buscando en el historial...</span></div>';

            try {
                const url = nivel === 'ALL'
                    ? '/api/logs/recent?n=300'
                    : `/api/logs/recent?n=300&level=${encodeURIComponent(nivel)}`;
                const res = await fetch(url);
                const data = await res.json();
                _consoleLines = data.logs || [];
            } catch (e) {
                console.warn('No se pudo recargar el historial de logs:', e);
            }
            renderConsole();
        }


        // Nivel de detalle que el SERVIDOR escribe al log. Distinto del selector
        // de arriba, que filtra lo que ya está escrito: esto cambia qué se
        // registra de ahora en adelante, sin reiniciar el contenedor ni tocar
        // el .env del servidor.
        async function cargarNivelServidor() {
            try {
                const res = await fetch('/api/logs/level');
                const data = await res.json();
                const sel = document.getElementById('server-log-level');
                if (sel && data.app) sel.value = data.app;
            } catch (e) {
                console.warn('No se pudo leer el nivel de log del servidor:', e);
            }
        }

        async function cambiarNivelServidor() {
            const sel = document.getElementById('server-log-level');
            if (!sel) return;
            const nivel = sel.value;

            if (nivel === 'DEBUG') {
                const ok = confirm(
                    'Modo detallado\n\n' +
                    'El servidor registrará el detalle interno del procesamiento. ' +
                    'Genera mucho más volumen de log.\n\n' +
                    'No persiste: al reiniciar vuelve al nivel configurado.\n\n¿Continuar?'
                );
                if (!ok) { cargarNivelServidor(); return; }
            }

            sel.disabled = true;
            try {
                const res = await fetch(`/api/logs/level?level=${encodeURIComponent(nivel)}`, { method: 'POST' });
                if (!res.ok) {
                    const d = await res.json().catch(() => ({}));
                    alert('No se pudo cambiar el nivel:\n\n' + (d.detail || `HTTP ${res.status}`));
                    cargarNivelServidor();
                }
            } catch (e) {
                alert('Error de red al cambiar el nivel de log.');
                cargarNivelServidor();
            } finally {
                sel.disabled = false;
            }
        }

        async function startConsole() {
            if (_consoleSource) return;   // ya está conectada
            _consoleStatus('connecting');
            cargarNivelServidor();

            // Carga inicial: últimas líneas para no arrancar en blanco
            try {
                const res = await fetch('/api/logs/recent?n=300');
                const data = await res.json();
                _consoleLines = data.logs || [];
                renderConsole();
            } catch (e) {
                console.warn('No se pudieron cargar los logs recientes:', e);
            }

            // Stream de líneas nuevas
            _consoleSource = new EventSource('/api/logs/stream');
            _consoleSource.onopen = () => _consoleStatus('connected');
            _consoleSource.onmessage = (ev) => {
                try {
                    _pushConsoleLine(JSON.parse(ev.data));
                    renderConsole();
                } catch (e) { /* línea malformada, se ignora */ }
            };
            _consoleSource.onerror = () => {
                _consoleStatus('disconnected');
                _sondearSesionTrasCorte();
                // EventSource reintenta solo; no se cierra manualmente
            };
        }

        function stopConsole() {
            // Se cierra al salir de la pestaña para no mantener una conexión
            // abierta ni acumular líneas mientras no se está mirando.
            if (_consoleSource) {
                _consoleSource.close();
                _consoleSource = null;
            }
            _consoleStatus('disconnected');
        }

        async function loadDatabases() {
            const select = document.getElementById('db-select');
            select.innerHTML = '<option value="">Cargando...</option>';
            try {
                const res = await fetch('/api/db-viewer/databases');
                const dbs = await res.json();
                select.innerHTML = '<option value="">-- Seleccione BD --</option>';

                // Agrupar por proveedor y separar las residuales: aparecían
                // mezcladas con las reales y no había forma de distinguirlas.
                const activas   = dbs.filter(d => !d.orphan && !d.estado);
                const deEstado  = dbs.filter(d => !d.orphan && d.estado);
                const residuales = dbs.filter(d => d.orphan);

                const etiqueta = (db) => {
                    const peso = db.size_mb != null ? ` — ${db.size_mb} MB` : '';
                    return `${db.name}${peso}`;
                };

                if (activas.length) {
                    const g = document.createElement('optgroup');
                    g.label = 'Bases activas';
                    activas.forEach(db => {
                        const o = document.createElement('option');
                        o.value = db.name;
                        o.textContent = etiqueta(db);
                        g.appendChild(o);
                    });
                    select.appendChild(g);
                }

                // Bases de estado de Tive (v1.9.8): la memoria del módulo, en solo lectura.
                if (deEstado.length) {
                    const g = document.createElement('optgroup');
                    g.label = 'Estado de Tive (solo lectura)';
                    deEstado.forEach(db => {
                        const o = document.createElement('option');
                        o.value = db.name;
                        o.textContent = etiqueta(db);
                        g.appendChild(o);
                    });
                    select.appendChild(g);
                }

                if (residuales.length) {
                    const g = document.createElement('optgroup');
                    g.label = 'Residuales (no las genera el esquema actual)';
                    residuales.forEach(db => {
                        const o = document.createElement('option');
                        o.value = db.name;
                        o.textContent = `⚠ ${etiqueta(db)}`;
                        g.appendChild(o);
                    });
                    select.appendChild(g);
                }
            } catch(e) {
                select.innerHTML = '<option value="">Error cargando BDs</option>';
            }
        }

        async function loadTables() {
            const dbName = document.getElementById('db-select').value;
            const tableSelect = document.getElementById('table-select');
            if(!dbName) {
                tableSelect.innerHTML = '<option value="">Seleccione una base de datos primero...</option>';
                return;
            }
            tableSelect.innerHTML = '<option value="">Cargando tablas...</option>';
            try {
                const res = await fetch(`/api/db-viewer/tables?db_name=${encodeURIComponent(dbName)}`);
                const data = await res.json();
                if(data.error) throw new Error(data.error);
                tableSelect.innerHTML = '<option value="">-- Seleccione Tabla --</option>';
                // El backend ahora devuelve objetos {name, rows}: mostrar el
                // conteo evita tener que consultar tabla por tabla para saber
                // cuáles tienen datos.
                // Separar las tablas que no corresponden a este tipo de base:
                // quedaron de una versión que creaba todos los modelos en todos
                // los engines. Están vacías y solo generan confusión.
                const propias   = data.tables.filter(t => !t.orphan);
                const residuales = data.tables.filter(t => t.orphan);

                const etiquetaTabla = (t) => {
                    const nombre = typeof t === 'string' ? t : t.name;
                    const filas  = (typeof t === 'object' && t.rows != null)
                        ? ` (${t.rows.toLocaleString()} filas)` : '';
                    return { nombre, texto: `${nombre}${filas}` };
                };

                const agregarGrupo = (items, label, prefijo = '') => {
                    if (!items.length) return;
                    const g = document.createElement('optgroup');
                    g.label = label;
                    items.forEach(t => {
                        const { nombre, texto } = etiquetaTabla(t);
                        const o = document.createElement('option');
                        o.value = nombre;
                        o.textContent = prefijo + texto;
                        g.appendChild(o);
                    });
                    tableSelect.appendChild(g);
                };

                agregarGrupo(propias, 'Tablas de esta base');
                agregarGrupo(residuales, 'Residuales (no corresponden a esta base)', '⚠ ');
            } catch(e) {
                tableSelect.innerHTML = '<option value="">Error cargando tablas</option>';
            }
        }

        // Estado global del editor de BD
        let _dbEditorState = { db: null, table: null, editable: false, pendingEdit: null };

        // ── Visor de BD (v1.9.8) ────────────────────────────────────────────
        // Dos orígenes: la base (tránsito) y el respaldo de procesados (JSONL).
        // Lo más reciente primero, filtros, celda completa con Copiar, fila
        // completa y descarga CSV de la vista. Las columnas *_enc llegan del
        // servidor como "(cifrado)": el contenido nunca sale de ahí.
        let _dbVista = null;              // { columns, rows, rowids, editable, cifradas }
        let _dbSeleccion = null;          // { fila, col }
        let _dbUltimaConsulta = null;     // parámetros de lo que se está viendo
        let _dbRespaldosCargados = false;
        // v1.9.11 (Bloque 5): orden en el servidor, columnas elegidas (se
        // recuerdan en este navegador), resumen de las celdas JSON y conteo.
        let _dbOrden = null;              // { vista, columna, sentido }
        let _dbUltimaRespuesta = null;    // { data, etiqueta }: para redibujar sin volver a pedir
        const _dbOcultas = {};            // vista → Set de columnas ocultas

        function _origenBd() {
            const sel = document.getElementById('db-origen');
            return sel && sel.value === 'respaldo' ? 'respaldo' : 'base';
        }

        async function cambiarOrigenBd() {
            const respaldo = _origenBd() === 'respaldo';
            document.getElementById('db-origen-base').style.display = respaldo ? 'none' : 'flex';
            document.getElementById('db-origen-respaldo').style.display = respaldo ? 'flex' : 'none';
            const busqueda = document.getElementById('db-search-container');
            if (busqueda) busqueda.style.display = respaldo ? 'none' : '';
            _dbPage.offset = 0;
            if (respaldo && !_dbRespaldosCargados) await cargarRespaldosBd();
        }

        async function cargarRespaldosBd() {
            const sel = document.getElementById('db-respaldo-integracion');
            const nota = document.getElementById('db-respaldo-nota');
            sel.innerHTML = '<option value="">Cargando...</option>';
            try {
                const res = await fetch('/api/db-viewer/respaldos');
                const data = await res.json();
                if (!res.ok) throw new Error(data.detail || 'Error');
                sel.innerHTML = data.integraciones.length
                    ? data.integraciones.map(i => `<option value="${_escAttr(i.integracion)}" data-ultimo="${_escAttr(i.ultimo_dia || '')}">${_escapeHtml(i.integracion)}${i.ultimo_dia ? ` — hasta ${_escapeHtml(i.ultimo_dia)}` : ' — sin archivos'}</option>`).join('')
                    : '<option value="">No hay respaldos de procesados</option>';
                if (nota) nota.textContent = `Rango obligatorio, de hasta ${data.max_dias} días (el tope de las descargas).`;
                _dbRespaldosCargados = true;
                _fechasPorDefectoRespaldoBd();
            } catch (e) {
                sel.innerHTML = '<option value="">Error cargando respaldos</option>';
            }
        }

        // Sin fechas elegidas, el último día con respaldo de esa integración.
        function _fechasPorDefectoRespaldoBd() {
            const sel = document.getElementById('db-respaldo-integracion');
            const opcion = sel && sel.options ? sel.options[sel.selectedIndex] : null;
            const ultimo = opcion && opcion.dataset ? opcion.dataset.ultimo : '';
            const desde = document.getElementById('db-f-desde');
            const hasta = document.getElementById('db-f-hasta');
            if (ultimo && !desde.value && !hasta.value) { desde.value = ultimo; hasta.value = ultimo; }
        }

        // Los parámetros de la consulta, según el origen y los filtros.
        function _parametrosVisorBd() {
            const p = new URLSearchParams();
            const origen = _origenBd();
            if (origen === 'respaldo') {
                p.set('integracion', document.getElementById('db-respaldo-integracion').value);
            } else {
                p.set('db_name', document.getElementById('db-select').value);
                p.set('table', document.getElementById('table-select').value);
                const busqueda = document.getElementById('db-search-input');
                if (busqueda && busqueda.value.trim()) p.set('search', busqueda.value.trim());
            }
            const filtros = { estado: 'db-f-estado', patente: 'db-f-patente', envio: 'db-f-envio',
                              desde: 'db-f-desde', hasta: 'db-f-hasta' };
            for (const [clave, id] of Object.entries(filtros)) {
                const el = document.getElementById(id);
                const valor = el && el.value ? String(el.value).trim() : '';
                if (valor) p.set(clave, valor);
            }
            // El orden elegido vale solo para la vista donde se eligió.
            if (_dbOrden && _dbOrden.vista === _claveVistaBd()) {
                p.set('orden', _dbOrden.columna);
                p.set('sentido', _dbOrden.sentido);
            }
            return { origen, params: p };
        }

        // Qué se está mirando: origen y base/tabla o integración.
        function _claveVistaBd() {
            if (_origenBd() === 'respaldo') return 'respaldo|' + document.getElementById('db-respaldo-integracion').value;
            return 'base|' + document.getElementById('db-select').value + '|' + document.getElementById('table-select').value;
        }

        // Columnas ocultas de una vista. Se recuerdan en este navegador; sin
        // almacenamiento (ventana privada) duran hasta recargar la página.
        function _columnasOcultasBd(vista) {
            if (!_dbOcultas[vista]) {
                let lista = [];
                try { lista = JSON.parse(localStorage.getItem('visorBd.ocultas.' + vista) || '[]'); } catch (_) { lista = []; }
                _dbOcultas[vista] = new Set(Array.isArray(lista) ? lista : []);
            }
            return _dbOcultas[vista];
        }

        function _guardarOcultasBd(vista) {
            try { localStorage.setItem('visorBd.ocultas.' + vista, JSON.stringify([..._columnasOcultasBd(vista)])); }
            catch (_) { /* sin almacenamiento: queda en memoria */ }
        }

        function alternarColumnaBd(c) {
            if (!_dbVista || !_dbUltimaRespuesta) return;
            const col = _dbVista.columns[c];
            const ocultas = _columnasOcultasBd(_dbVista.vista);
            if (ocultas.has(col)) ocultas.delete(col);
            else if (_dbVista.columns.filter(x => !ocultas.has(x)).length > 1) ocultas.add(col);   // al menos una visible
            _guardarOcultasBd(_dbVista.vista);
            renderVisorBd(_dbUltimaRespuesta.data, _dbUltimaRespuesta.etiqueta);
        }

        function mostrarTodasColumnasBd() {
            if (!_dbVista || !_dbUltimaRespuesta) return;
            _columnasOcultasBd(_dbVista.vista).clear();
            _guardarOcultasBd(_dbVista.vista);
            renderVisorBd(_dbUltimaRespuesta.data, _dbUltimaRespuesta.etiqueta);
        }

        function alternarSelectorColumnasBd() {
            const panel = document.getElementById('db-columnas-panel');
            panel.style.display = panel.style.display === 'flex' ? 'none' : 'flex';
        }

        function _selectorColumnasBd(columnas, ocultas) {
            return columnas.map((col, c) => `<label class="db-columna-opcion"><input type="checkbox" ${ocultas.has(col) ? '' : 'checked'} onchange="alternarColumnaBd(${c})"> ${_escapeHtml(col)}</label>`).join('')
                + '<button class="db-page-btn" onclick="mostrarTodasColumnasBd()">Mostrar todas</button>';
        }

        // Clic en un encabezado: ascendente → descendente → sin orden (lo más
        // reciente primero). Ordena el servidor, sobre todas las páginas.
        function ordenarBd(c) {
            if (!_dbVista) return;
            const columna = _dbVista.columns[c];
            if (_dbVista.cifradas.has(columna)) return;
            const vista = _claveVistaBd();
            const actual = _dbOrden && _dbOrden.vista === vista && _dbOrden.columna === columna ? _dbOrden.sentido : null;
            _dbOrden = actual === null ? { vista, columna, sentido: 'asc' }
                     : actual === 'asc' ? { vista, columna, sentido: 'desc' } : null;
            _dbPage.offset = 0;
            return loadQueryData();
        }

        // Resumen de una celda JSON en la grilla; null si no es JSON.
        function _resumenJsonBd(valor) {
            let objeto = valor;
            if (typeof valor === 'string') {
                // Solo se llama para columnas JSON: un texto que no parsea, o que
                // es un número o un booleano, se muestra tal cual.
                try { objeto = JSON.parse(valor); } catch (_) { return null; }
            }
            if (objeto === null || typeof objeto !== 'object') return null;
            const cuantos = Array.isArray(objeto) ? `[${objeto.length}]` : `{${Object.keys(objeto).length}}`;
            const compacto = JSON.stringify(objeto);
            return `${cuantos} ${compacto.length > 60 ? compacto.slice(0, 60) + '…' : compacto}`;
        }

        // Encima de la grilla: total de la consulta y, en las colas, por estado.
        function _resumenConsultaBd(data) {
            const n = v => Number(v || 0).toLocaleString('es');
            let texto = `Total de la consulta: ${n(data.total)}`;
            const conteo = data.conteo_por_estado;
            if (conteo) {
                const orden = ['pending', 'processing', 'sent', 'failed', 'simulado'];
                const claves = [...orden.filter(e => e in conteo), ...Object.keys(conteo).filter(e => !orden.includes(e)).sort()];
                if (claves.length) texto += ' · ' + claves.map(e => `${e}: ${n(conteo[e])}`).join(' · ');
            }
            if (data.orden) texto += ` · Orden: ${data.orden.columna} ${data.orden.sentido === 'asc' ? 'ascendente' : 'descendente'}`;
            return texto;
        }

        async function loadQueryData() {
            const { origen, params } = _parametrosVisorBd();
            if (origen === 'base' && (!params.get('db_name') || !params.get('table'))) {
                alert("Debe seleccionar una base de datos y una tabla.");
                return;
            }
            if (origen === 'respaldo' && (!params.get('integracion') || !params.get('desde') || !params.get('hasta'))) {
                alert("Elegí la integración y el rango de fechas (desde y hasta) del respaldo.");
                return;
            }

            const thead = document.getElementById('db-viewer-thead');
            const tbody = document.getElementById('db-viewer-tbody');
            const info = document.getElementById('db-viewer-info');
            const badge = document.getElementById('db-edit-badge');

            thead.innerHTML = '<tr><th>Cargando datos...</th></tr>';
            tbody.innerHTML = '';
            info.textContent = 'Mostrando 0 registros.';
            badge.style.display = 'none';
            cerrarDetalleBd();

            if (origen === 'base') _asegurarBuscadorBd();

            // Vista distinta (otra tabla, otro respaldo u otros filtros): volver al inicio.
            const clave = origen + '|' + params.toString();
            if (!_dbUltimaConsulta || _dbUltimaConsulta.clave !== clave) _dbPage.offset = 0;

            try {
                params.set('limit', _dbPage.size);
                params.set('offset', _dbPage.offset);
                const ruta = origen === 'respaldo' ? '/api/db-viewer/respaldo' : '/api/db-viewer/query';
                const res = await fetch(`${ruta}?${params.toString()}`);
                const data = await res.json();
                if (!res.ok || data.error) throw new Error(data.detail || data.error || `HTTP ${res.status}`);

                params.delete('limit');
                params.delete('offset');
                _dbUltimaConsulta = { clave, origen, params: params.toString() };
                _dbEditorState.db = params.get('db_name');
                _dbEditorState.table = params.get('table');
                _dbEditorState.editable = !!data.editable;

                const etiqueta = origen === 'respaldo'
                    ? `respaldo ${params.get('integracion')} (${params.get('desde')} a ${params.get('hasta')})`
                    : `"${params.get('table')}"`;
                renderVisorBd(data, etiqueta);
            } catch(e) {
                _dbVista = null;
                thead.innerHTML = '<tr><th>Error</th></tr>';
                tbody.innerHTML = `<tr><td style="color:var(--color-red)">${_escapeHtml(e.message)}</td></tr>`;
            }
        }

        function _asegurarBuscadorBd() {
            if (document.getElementById('db-search-input')) return;
            const searchContainer = document.getElementById('db-search-container');
            searchContainer.innerHTML = `<input type="text" id="db-search-input" placeholder="🔍 Buscar en cualquier columna..."
               style="background: #1e293b; border: 1px solid #334155; color: #e2e8f0;
                      padding: 6px 12px; border-radius: 6px; margin-bottom: 10px; width: 300px;">`;
            document.getElementById('db-search-input').addEventListener('input', function() {
                clearTimeout(window.searchDbTimeout);
                window.searchDbTimeout = setTimeout(() => {
                    _dbPage.offset = 0;   // nueva búsqueda: volver al inicio
                    loadQueryData();
                }, 500);
            });
        }

        // Texto de una celda en la grilla (una línea; la celda completa se ve con clic).
        function _textoCeldaBd(valor) {
            if (valor === null || valor === undefined) return null;
            return typeof valor === 'object' ? JSON.stringify(valor) : String(valor);
        }

        // Valor completo de una celda: un JSON se muestra con formato.
        function _textoCompletoBd(valor) {
            if (valor === null || valor === undefined) return '';
            if (typeof valor === 'object') return JSON.stringify(valor, null, 2);
            const texto = String(valor);
            const t = texto.trim();
            if ((t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']'))) {
                try { return JSON.stringify(JSON.parse(t), null, 2); } catch (_) { /* no es JSON */ }
            }
            return texto;
        }

        function renderVisorBd(data, etiqueta) {
            const thead = document.getElementById('db-viewer-thead');
            const tbody = document.getElementById('db-viewer-tbody');
            const info = document.getElementById('db-viewer-info');
            const badge = document.getElementById('db-edit-badge');

            const conRowid = data.columns[0] === '__rowid__';
            const columnas = conRowid ? data.columns.slice(1) : data.columns.slice();
            const cifradas = new Set(data.cifradas || []);
            _dbUltimaRespuesta = { data, etiqueta };
            _dbVista = {
                columns: columnas,
                rows: data.rows.map(r => conRowid ? r.slice(1) : r),
                rowids: data.rows.map(r => conRowid ? r[0] : null),
                editable: !!data.editable,
                cifradas,
                tipos: data.tipos || {},
                vista: _claveVistaBd(),
            };
            const ocultas = _columnasOcultasBd(_dbVista.vista);
            let visibles = columnas.map((_, c) => c).filter(c => !ocultas.has(columnas[c]));
            if (!visibles.length) visibles = columnas.map((_, c) => c);
            const jsonCols = new Set(data.columnas_json || []);
            const sinPosicion = data.sin_posicion && data.sin_posicion.filas ? new Set(data.sin_posicion.filas) : new Set();

            if (data.editable) {
                badge.textContent = '✏️ Edición habilitada — doble clic en celda para editar';
                badge.style.cssText = 'display:inline-block; font-size:0.78rem; padding:0.3rem 0.8rem; border-radius:20px; font-weight:700; background:rgba(16,185,129,0.15); color:#10B981; border:1px solid rgba(16,185,129,0.3);';
            } else {
                badge.textContent = data.origen === 'respaldo'
                    ? '🔒 Solo lectura — respaldo de procesados'
                    : (data.cola ? '🔒 Solo lectura — cola: editarla a mano puede mandar a RC algo que nadie midió'
                                 : '🔒 Solo lectura — tabla operativa protegida');
                badge.style.cssText = 'display:inline-block; font-size:0.78rem; padding:0.3rem 0.8rem; border-radius:20px; font-weight:700; background:rgba(248,113,113,0.1); color:#f87171; border:1px solid rgba(248,113,113,0.25);';
            }

            // Encabezados: clic ordena en el servidor (las cifradas no se ordenan).
            const orden = data.orden || null;
            const flecha = col => orden && orden.columna === col ? (orden.sentido === 'asc' ? ' ▲' : ' ▼') : '';
            thead.innerHTML = '<tr>' + visibles.map(c => {
                const col = columnas[c];
                if (cifradas.has(col)) return `<th title="Cifrada: no se muestra ni se ordena">${_escapeHtml(col)}</th>`;
                return `<th class="db-th-orden" onclick="ordenarBd(${c})" title="Ordenar por ${_escAttr(col)}">${_escapeHtml(col)}${flecha(col)}</th>`;
            }).join('') + '</tr>';

            if (_dbVista.rows.length === 0) {
                tbody.innerHTML = `<tr><td colspan="${Math.max(visibles.length, 1)}" style="text-align:center;">No hay datos con estos filtros.</td></tr>`;
            } else {
                tbody.innerHTML = _dbVista.rows.map((fila, f) => '<tr>' + visibles.map(c => {
                    const valor = fila[c];
                    const col = columnas[c];
                    const texto = _textoCeldaBd(valor);
                    const editar = _dbVista.editable && !cifradas.has(col)
                        ? ` ondblclick="openEditModal(${Number(_dbVista.rowids[f])}, '${_escAttr(col)}', this, ${f}, ${c})"` : '';
                    const resumen = jsonCols.has(col) && texto !== null ? _resumenJsonBd(valor) : null;
                    let contenido;
                    let clase = 'db-celda';
                    if (texto === null) {
                        // Fila de cola sin posición: el mismo texto que el panel, no NULL.
                        contenido = sinPosicion.has(f) && (col === 'latitude' || col === 'longitude')
                            ? `<em class="db-sin-posicion">${_escapeHtml(data.sin_posicion.texto)}</em>` : '<em>NULL</em>';
                    } else if (cifradas.has(col)) {
                        contenido = `<em>${_escapeHtml(texto)}</em>`;
                    } else if (resumen !== null) {
                        contenido = `<span class="db-json-resumen">${_escapeHtml(resumen)}</span>`;
                        clase += ' db-celda-json';
                    } else {
                        contenido = _escapeHtml(texto);
                    }
                    const ayuda = resumen !== null ? ' title="Clic: el JSON completo, con formato"' : '';
                    return `<td class="${clase}" data-f="${f}" data-c="${c}" onclick="verCeldaBd(${f}, ${c})"${editar}${ayuda}>${contenido}</td>`;
                }).join('') + '</tr>').join('');
            }

            document.getElementById('db-resumen').textContent = _resumenConsultaBd(data);
            document.getElementById('db-columnas-panel').innerHTML = _selectorColumnasBd(columnas, ocultas);
            document.getElementById('db-export-aviso').textContent = '';

            _dbPage.total = data.total || 0;
            const desde = _dbVista.rows.length ? _dbPage.offset + 1 : 0;
            const hasta = _dbPage.offset + _dbVista.rows.length;
            const noAplican = (data.filtros_no_aplicados || []).length
                ? ` Filtros que esta tabla no tiene: ${data.filtros_no_aplicados.join(', ')}.` : '';
            const como = orden ? `ordenado por ${orden.columna} (${orden.sentido === 'asc' ? 'ascendente' : 'descendente'})`
                               : 'lo más reciente primero';
            const sinVer = columnas.length - visibles.length;
            const ocultasTexto = sinVer ? ` ${sinVer} columna${sinVer === 1 ? '' : 's'} oculta${sinVer === 1 ? '' : 's'}.` : '';
            info.textContent = `Mostrando ${desde}-${hasta} de ${data.total} registros en ${etiqueta}, ${como}. Clic en una celda para verla completa.${ocultasTexto}${noAplican}`;
            _renderPagination();
        }

        function verCeldaBd(f, c) {
            if (!_dbVista || !_dbVista.rows[f]) return;
            _dbSeleccion = { fila: f, col: c };
            const col = _dbVista.columns[c];
            const valor = _dbVista.rows[f][c];
            document.getElementById('db-detalle-titulo').textContent =
                `${col} — fila ${_dbPage.offset + f + 1}${_dbVista.rowids[f] !== null ? ` (rowid ${_dbVista.rowids[f]})` : ''}`;
            document.getElementById('db-detalle-valor').textContent =
                valor === null || valor === undefined ? 'NULL' : _textoCompletoBd(valor);
            document.getElementById('db-detalle-aviso').textContent = '';
            document.getElementById('db-detalle').style.display = 'block';
        }

        function cerrarDetalleBd() {
            const panel = document.getElementById('db-detalle');
            if (panel) panel.style.display = 'none';
            _dbSeleccion = null;
        }

        // Copiar al portapapeles. navigator.clipboard exige un contexto seguro
        // (https o localhost): el hub en la red local va por http, así que hay
        // un camino alternativo con un textarea temporal.
        async function _copiarTexto(texto) {
            try {
                if (navigator.clipboard && window.isSecureContext) {
                    await navigator.clipboard.writeText(texto);
                    return true;
                }
            } catch (_) { /* se prueba el camino alternativo */ }
            const area = document.createElement('textarea');
            area.value = texto;
            area.setAttribute('readonly', '');
            area.style.position = 'fixed';
            area.style.opacity = '0';
            document.body.appendChild(area);
            area.select();
            let ok = false;
            try { ok = document.execCommand('copy'); } catch (_) { ok = false; }
            document.body.removeChild(area);
            return ok;
        }

        async function copiarCeldaBd() {
            if (!_dbVista || !_dbSeleccion) return;
            const valor = _dbVista.rows[_dbSeleccion.fila][_dbSeleccion.col];
            const ok = await _copiarTexto(_textoCompletoBd(valor));
            document.getElementById('db-detalle-aviso').textContent = ok ? 'Valor copiado.' : 'No se pudo copiar: seleccioná el texto y copialo a mano.';
        }

        // La fila entera como JSON {columna: valor}, con los valores tal cual.
        function _filaComoJsonBd(f) {
            const objeto = {};
            _dbVista.columns.forEach((col, c) => { objeto[col] = _dbVista.rows[f][c]; });
            return JSON.stringify(objeto, null, 2);
        }

        async function copiarFilaBd() {
            if (!_dbVista || !_dbSeleccion) return;
            const ok = await _copiarTexto(_filaComoJsonBd(_dbSeleccion.fila));
            document.getElementById('db-detalle-aviso').textContent = ok ? 'Fila completa copiada (JSON).' : 'No se pudo copiar.';
        }

        // CSV o Excel de la vista actual: la última consulta mostrada, con sus
        // filtros, su orden y las columnas visibles, todas las páginas hasta el
        // tope del servidor (si recorta, se avisa acá y en el archivo).
        function descargarVistaBd(formato) {
            if (!_dbUltimaConsulta) {
                alert('Consultá primero: la descarga es de lo que se está viendo.');
                return;
            }
            const params = new URLSearchParams(_dbUltimaConsulta.params);
            params.set('origen', _dbUltimaConsulta.origen);
            if (formato === 'xlsx') params.set('formato', 'xlsx');
            if (_dbVista) {
                const ocultas = _columnasOcultasBd(_dbVista.vista);
                const visibles = _dbVista.columns.filter(c => !ocultas.has(c));
                if (visibles.length && visibles.length < _dbVista.columns.length) params.set('columnas', visibles.join(','));
            }
            const tope = _dbUltimaRespuesta && _dbUltimaRespuesta.data.tope_exportacion;
            const aviso = document.getElementById('db-export-aviso');
            aviso.textContent = tope && _dbPage.total > tope
                ? `La vista tiene ${Number(_dbPage.total).toLocaleString('es')} filas: se exportan las primeras ${Number(tope).toLocaleString('es')} en el orden elegido (la primera línea del archivo lo avisa).`
                : '';
            window.location.href = `/api/db-viewer/descargar?${params.toString()}`;
        }

        // Valor de una celda como texto editable (NULL = null).
        function _textoEditable(valor) {
            if (valor === null || valor === undefined) return null;
            return typeof valor === 'object' ? JSON.stringify(valor) : String(valor);
        }

        // v1.9.9 (3.1): antes el modal mandaba el valor ORIGINAL de la celda y
        // no cambiaba nada. Ahora el valor nuevo se escribe en el modal y, antes
        // de guardar, se muestra el anterior y el nuevo para confirmar.
        function openEditModal(rowid, colName, tdEl, fila, col) {
            if (!_dbEditorState.editable) return;
            const valor = (_dbVista && fila !== undefined && _dbVista.rows[fila]) ? _dbVista.rows[fila][col]
                                                                                : tdEl.innerText.trim();
            const anterior = _textoEditable(valor);
            _dbEditorState.pendingEdit = { rowid, colName, tdEl, anterior, revisado: false };
            document.getElementById('db-edit-modal-target').textContent = `${_dbEditorState.table} (fila ${rowid})`;
            document.getElementById('db-edit-modal-col').textContent = colName;
            const tipo = _dbVista && _dbVista.tipos ? (_dbVista.tipos[colName] || '') : '';
            document.getElementById('db-edit-modal-tipo').textContent = tipo ? `(${tipo})` : '';
            document.getElementById('db-edit-modal-anterior').textContent = anterior === null ? 'NULL' : anterior;
            document.getElementById('db-edit-nuevo').value = anterior === null ? '' : anterior;
            document.getElementById('db-edit-nulo').checked = anterior === null;
            document.getElementById('db-edit-password').value = '';
            document.getElementById('db-edit-error').style.display = 'none';
            _cambioEnEdicion();
            const modal = document.getElementById('db-edit-modal');
            modal.style.display = 'flex';
            setTimeout(() => document.getElementById('db-edit-nuevo').focus(), 100);
        }

        function _valorNuevoEnEdicion() {
            return document.getElementById('db-edit-nulo').checked ? null : document.getElementById('db-edit-nuevo').value;
        }

        // Cualquier cambio en el valor vuelve a pedir la revisión.
        function _cambioEnEdicion() {
            if (!_dbEditorState.pendingEdit) return;
            _dbEditorState.pendingEdit.revisado = false;
            document.getElementById('db-edit-resumen').style.display = 'none';
            document.getElementById('db-edit-confirmar').textContent = 'Revisar cambio';
        }

        function closeEditModal() {
            document.getElementById('db-edit-modal').style.display = 'none';
            _dbEditorState.pendingEdit = null;
        }

        async function confirmCellEdit() {
            const pass = document.getElementById('db-edit-password').value;
            const errEl = document.getElementById('db-edit-error');
            const pendiente = _dbEditorState.pendingEdit;
            if (!pendiente) return;
            const { rowid, colName, tdEl, anterior } = pendiente;
            const newValue = _valorNuevoEnEdicion();
            errEl.style.display = 'none';

            if (newValue === anterior) {
                errEl.textContent = 'El valor nuevo es igual al anterior: no hay nada que guardar.';
                errEl.style.display = 'block';
                return;
            }
            // Paso 1: mostrar el anterior y el nuevo, y pedir la confirmación.
            if (!pendiente.revisado) {
                const mostrar = v => v === null ? 'NULL' : (v === '' ? '(vacío)' : v);
                const resumen = document.getElementById('db-edit-resumen');
                resumen.innerHTML = `<div><strong>${_escapeHtml(colName)}</strong> pasa de</div>
                    <div style="font-family:monospace;color:#f87171;word-break:break-all;">${_escapeHtml(mostrar(anterior))}</div>
                    <div>a</div>
                    <div style="font-family:monospace;color:var(--color-green-vibrant);word-break:break-all;">${_escapeHtml(mostrar(newValue))}</div>`;
                resumen.style.display = 'block';
                pendiente.revisado = true;
                document.getElementById('db-edit-confirmar').textContent = 'Confirmar y guardar';
                document.getElementById('db-edit-password').focus();
                return;
            }

            if (!pass) { errEl.textContent = 'Debes ingresar la contraseña.'; errEl.style.display='block'; return; }

            try {
                const res = await fetch('/api/db-viewer/update_cell', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        db_name: _dbEditorState.db,
                        table: _dbEditorState.table,
                        rowid: rowid,
                        column_name: colName,
                        new_value: newValue,
                        password: pass
                    })
                });
                const result = await res.json();
                if (!res.ok) {
                    errEl.textContent = result.detail || 'Error desconocido';
                    errEl.style.display = 'block';
                    return;
                }
                // Éxito: cerrar modal y recargar tabla
                closeEditModal();
                tdEl.style.transition = 'background 0.4s';
                tdEl.style.background = 'rgba(16,185,129,0.25)';
                setTimeout(() => { tdEl.style.background = ''; loadQueryData(); }, 800);
            } catch(e) {
                errEl.textContent = 'Error de conexión: ' + e.message;
                errEl.style.display = 'block';
            }
        }

        // Cerrar modal al presionar Escape
        document.addEventListener('keydown', e => {
            if (e.key === 'Escape') closeEditModal();
            // Enter confirma solo desde la contraseña: en el valor nuevo es un salto de línea.
            if (e.key === 'Enter' && document.getElementById('db-edit-modal').style.display === 'flex'
                && document.activeElement && document.activeElement.id === 'db-edit-password') confirmCellEdit();
        });

        // Inicio
        
        initSSE();


        const API_BASE = "/api/config";
        let ipaasProviders = [];
        let currentIpaasProvider = null;
        let sessionUuid = crypto.randomUUID();
        let pollingInterval = null;

        function loadIntegrationStudio() {
            const inspectorUrl = window.location.origin + "/inspector/catch/" + sessionUuid;
            
            const inspectorEl = document.getElementById('inspectorWebhookUrl');
            if (inspectorEl) inspectorEl.innerText = inspectorUrl;
            
            const mappingInspectorEl = document.getElementById('webhookUrlInspector');
            if (mappingInspectorEl) mappingInspectorEl.innerText = inspectorUrl;
            
            loadProviders();
        }

        async function loadProviders() {
            try {
                const res = await fetch(API_BASE + '/providers');
                // Las integraciones con módulo dedicado (Tive) no se configuran
                // acá: su lógica vive en app/providers/<proveedor>/ y sus
                // opciones están en la tabla de configuración.
                ipaasProviders = (await res.json()).filter(p => !p.modulo_dedicado);
                const select = document.getElementById('providerSelect');
                select.innerHTML = '<option value="">-- Selecciona un Proveedor --</option>';
                ipaasProviders.forEach(p => {
                    select.innerHTML += `<option value="${p.provider_name}|${p.env}">${p.provider_name.toUpperCase()} (${p.env})</option>`;
                });
                select.onchange = function() {
                    const val = this.value;
                    if(val) {
                        const [name, env] = val.split('|');
                        currentIpaasProvider = {name, env};
                        
                        // Actualizar URL de Producción
                        const prodUrl = window.location.origin + `/webhook/dynamic/${name}?env=${env}`;
                        const prodEl = document.getElementById('prodWebhookUrl');
                        if (prodEl) prodEl.innerText = prodUrl;

                        loadMapping(name, env);
                        if(typeof loadEnrichment === 'function') loadEnrichment(name, env);
                    } else {
                        currentIpaasProvider = null;
                    }
                };
            } catch (e) {
                console.error("Error loading providers", e);
            }
        }

        async function loadMapping(name, env) {
            // Se limpia ANTES de pedir el nuevo: si la carga falla, guardar no
            // puede arrastrar el filtro de admisión de la integración anterior.
            _esquemaCargado = {};
            try {
                const res = await fetch(`${API_BASE}/${name}/${env}/mapping`);
                const data = await res.json();
                document.querySelectorAll('#view-integrations .mapping-row input').forEach(inp => inp.value = '');
                
                const rawMapping = data.mapping || data;
                let baseMapping = rawMapping;
                
                if (rawMapping.base_mapping) {
                    baseMapping = rawMapping.base_mapping;
                    _esquemaCargado = rawMapping;
                    _currentRules = rawMapping.trigger_rules || [];
                    const defaultRule = rawMapping.default_rule || {};
                    const defRc = document.getElementById('default_rc_code');
                    const defLab = document.getElementById('default_rc_label');
                    if(defRc) defRc.value = defaultRule.rc_code || '1';
                    if(defLab) defLab.value = defaultRule.label || 'Reporte GPS';
                    const defFw = document.getElementById('default_fire_when');
                    if(defFw) defFw.value = defaultRule.fire_when === 'no_rule_matched' ? 'no_rule_matched' : 'always';
                } else {
                    _currentRules = [];
                }
                renderTriggerRules(_currentRules);
                
                for(const key in baseMapping) {
                    const inp = document.getElementById('map_' + key);
                    if(inp) inp.value = baseMapping[key];
                }
                
                // Actualizar estilo visual del map_code si hay reglas
                updateMapCodeVisual();
                
                if (data.fetch && Object.keys(data.fetch).length > 0) {
                    const f = data.fetch;
                    if(f.url) document.getElementById('pullUrl').value = f.url;
                    if(f.method) document.getElementById('pullMethod').value = f.method;
                    if(f.auth_type) {
                        document.getElementById('authType').value = f.auth_type;
                        _mostrarCamposAuth('pull', f.auth_type);
                    }
                    if(f.token_url) document.getElementById('pullTokenUrl').value = f.token_url;
                    if(f.token_body_format) document.getElementById('pullTokenFormat').value = f.token_body_format;
                    if(f.headers) document.getElementById('pullHeaders').value = f.headers;
                    if(f.auth_user) document.getElementById('pullAuthUser').value = f.auth_user;
                    if(f.auth_pass) document.getElementById('pullAuthPass').value = f.auth_pass;
                    if(f.bearer_token) {
                        const bt = document.getElementById('bearerTokenValue');
                        if(bt) bt.value = f.bearer_token;
                    }
                } else {
                    document.getElementById('pullUrl').value = '';
                    document.getElementById('pullMethod').value = 'GET';
                    document.getElementById('authType').value = 'none';
                    document.getElementById('pullAuthFields').style.display = 'none';
                    document.getElementById('pullAuthUser').value = '';
                    document.getElementById('pullAuthPass').value = '';
                    const bt = document.getElementById('bearerTokenValue');
                    if(bt) bt.value = '';
                }
            } catch (e) {
                console.error("Error loading mapping", e);
            }
        }

        function _buildFullPayload() {
            const defaultRcCode  = document.getElementById('default_rc_code')?.value  || '1';
            const defaultRcLabel = document.getElementById('default_rc_label')?.value || 'Reporte GPS';
            const baseMapping = getCurrentBaseMapping();

            const defaultFireWhen = document.getElementById('default_fire_when')?.value || 'always';

            // Lo que el editor no maneja se conserva tal cual vino.
            const { base_mapping: _b, trigger_rules: _t, default_rule: reglaBasePrevia = {}, ...otrasClaves } = _esquemaCargado || {};

            const fullSchema = {
                ...otrasClaves,
                base_mapping:  baseMapping,
                trigger_rules: _currentRules,
                default_rule: {
                    ...reglaBasePrevia,
                    enabled:   reglaBasePrevia.enabled ?? true,
                    rc_code:   defaultRcCode,
                    label:     defaultRcLabel,
                    fire_when: defaultFireWhen
                }
            };
            
            const elUrl = document.getElementById('pullUrl');
            const elMethod = document.getElementById('pullMethod');
            const elAuthType = document.getElementById('authType');
            const elUser = document.getElementById('pullAuthUser');
            const elPass = document.getElementById('pullAuthPass');
            const elBearer = document.getElementById('bearerTokenValue');
            const elHeaders = document.getElementById('pullHeaders');
            const elBody = document.getElementById('pullBody');

            const fetchData = {
                url: elUrl ? elUrl.value.trim() : "",
                method: elMethod ? elMethod.value : "GET",
                auth_type: elAuthType ? elAuthType.value : "none",
                auth_user: elUser ? elUser.value.trim() : "",
                auth_pass: elPass ? elPass.value.trim() : "",
                bearer_token: elBearer ? elBearer.value.trim() : "",
                headers: elHeaders ? (elHeaders.value.trim() || "{}") : "{}",
                body: elBody ? elBody.value.trim() : "",
                token_url: (document.getElementById('pullTokenUrl') || {}).value?.trim() || "",
                token_body_format: (document.getElementById('pullTokenFormat') || {}).value || "form"
            };
            
            return {
                mapping: fullSchema,
                fetch: fetchData
            };
        }

        async function saveMapping(event) {
            await _saveConfigUnified(event, "💾 Guardar Mapeo", "saveToast");
        }
        
        async function saveTriggerRules(event) {
            await _saveConfigUnified(event, "💾 Guardar Reglas", "rulesSaveToast");
        }
        
        async function savePullConfig(event) {
            await _saveConfigUnified(event, "💾 Guardar Configuración PULL", null);
        }

        async function _saveConfigUnified(event, originalText, toastId) {
            if(!currentIpaasProvider) {
                alert("Selecciona un proveedor primero.");
                return;
            }

            let btn = null;
            if (event && event.target) {
                btn = event.target;
                originalText = btn.innerText;
                btn.innerText = "⏳ Guardando...";
                btn.style.opacity = "0.7";
            }

            const payload = _buildFullPayload();
            
            try {
                const res = await fetch(`${API_BASE}/${currentIpaasProvider.name}/${currentIpaasProvider.env}/mapping`, {
                    method: 'POST',
                    headers: {'Content-Type': 'application/json'},
                    body: JSON.stringify(payload)
                });
                const data = await res.json();
                if(data.status === 'success') {
                    if (btn) {
                        btn.innerText = "✅ Guardado!";
                        btn.style.opacity = "1";
                        btn.style.background = "#10B981";
                        
                        if (toastId) {
                            const toast = document.getElementById(toastId);
                            if (toast) {
                                toast.style.display = 'block';
                                setTimeout(() => toast.style.display = 'none', 3000);
                            }
                        }
                        
                        setTimeout(() => {
                            btn.innerText = originalText;
                            btn.style.background = "var(--color-green-vibrant)";
                        }, 2500);
                    }
                } else {
                    if(btn) { btn.innerText = originalText; btn.style.opacity = "1"; }
                    alert("Error al guardar: " + data.message);
                }
            } catch(e) {
                if(btn) { btn.innerText = originalText; btn.style.opacity = "1"; }
                alert("Error de red al guardar.");
            }
        }
        
        // ============================================================
        // INTEGRATION STUDIO — Sistema de Tabs y Motor de Reglas
        // ============================================================

        function switchStudioTab(tabName) {
            document.querySelectorAll('.studio-tab').forEach(t => t.classList.remove('active'));
            document.querySelectorAll('.studio-panel').forEach(p => p.classList.remove('active'));
            document.getElementById(`stab-${tabName}`).classList.add('active');
            document.getElementById(`spanel-${tabName}`).classList.add('active');
        }

        function setIntakeMode(mode) {
            const isPull = (mode === 'pull');
            document.getElementById('mode-push-btn').classList.toggle('active', !isPull);
            document.getElementById('mode-pull-btn').classList.toggle('active',  isPull);
            document.getElementById('intake-push-section').style.display = isPull ? 'none'  : 'block';
            document.getElementById('intake-pull-section').style.display = isPull ? 'block' : 'none';
        }

        function _ruleId() {
            return 'rule_' + Date.now().toString(36);
        }

        function updateMapCodeVisual() {
            const mapCodeInp = document.getElementById('map_code');
            if(!mapCodeInp) return;
            if(_currentRules.length > 0) {
                mapCodeInp.value = "⚡ " + _currentRules.length + " Regla(s) Controlando";
                mapCodeInp.disabled = true;
                mapCodeInp.style.background = "rgba(16,185,129,0.05)";
                mapCodeInp.style.color = "var(--color-green-vibrant)";
                mapCodeInp.style.border = "1px solid rgba(16,185,129,0.3)";
                mapCodeInp.title = "Las reglas de disparo dinámicas están activas y sobrescribirán este código.";
            } else {
                if (mapCodeInp.value.startsWith("⚡")) mapCodeInp.value = "";
                mapCodeInp.disabled = false;
                mapCodeInp.style.background = "";
                mapCodeInp.style.color = "";
                mapCodeInp.style.border = "";
                mapCodeInp.title = "";
            }
        }

        function renderTriggerRules(rules) {
            const container = document.getElementById('trigger-rules-list');
            if (!rules || rules.length === 0) {
                container.innerHTML = '<p style="color:var(--color-gray-label);font-size:0.82rem;text-align:center;padding:1rem;">Sin reglas configuradas. Agregá una con el botón de abajo.</p>';
                updateMapCodeVisual();
                return;
            }

            const OPERATORS = [
                { value: 'eq',         label: '== igual a' },
                { value: 'neq',        label: '≠ distinto' },
                { value: 'gt',         label: '> mayor que' },
                { value: 'lt',         label: '< menor que' },
                { value: 'gte',        label: '>= mayor/igual' },
                { value: 'lte',        label: '<= menor/igual' },
                { value: 'exists',     label: '✓ existe' },
                { value: 'not_exists', label: '✗ no existe' },
            ];

            container.innerHTML = rules.map((r, i) => {
                const opOptions = OPERATORS.map(o =>
                    `<option value="${o.value}" ${r.operator === o.value ? 'selected' : ''}>${o.label}</option>`
                ).join('');

                // event_type: 'state' (default) | 'momentary'
                const evTypeOptions = [
                    { value: 'state',     label: 'Estado' },
                    { value: 'momentary', label: 'Momentáneo' },
                ].map(o =>
                    `<option value="${o.value}" ${(r.event_type || 'state') === o.value ? 'selected' : ''}>${o.label}</option>`
                ).join('');

                return `
                <div class="rule-row ${r.enabled ? '' : 'disabled'}" id="rulerow-${r.id}">
                    <input type="text"  class="form-control" style="font-size:0.8rem;" value="${_escAttr(r.field || '')}" placeholder="campo del payload"  onchange="updateRule('${r.id}','field',   this.value)">
                    <select             class="form-control" style="font-size:0.8rem;"                                                              onchange="updateRule('${r.id}','operator',this.value)">${opOptions}</select>
                    ${_inputValorRegla(r)}
                    <input type="text"  class="form-control" style="font-size:0.8rem;" value="${_escAttr(r.label || '')}" placeholder="descripción"        onchange="updateRule('${r.id}','label',   this.value)">
                    <input type="text"  class="form-control" style="font-size:0.8rem;" value="${_escAttr(r.rc_code || '')}" placeholder="código RC o =campo" title="Un código fijo (ej: 10), o =campo para mandar el valor de ese campo tal cual (ej: =AlertType manda TemperatureMax). Acepta rutas y alternativas: =AlertType || Alert.AlertType" onchange="updateRule('${r.id}','rc_code', this.value)">
                    <select title="Estado: filtra repeticiones del mismo código (motor apagado, puerta abierta). Detecta transiciones si usás Dedup Key. Momentáneo: siempre emite (SOS, crash, geofence)." class="form-control" style="font-size:0.8rem;" onchange="updateRule('${r.id}','event_type',this.value)">${evTypeOptions}</select>
                    <input type="text"  class="form-control" style="font-size:0.8rem;" value="${_escAttr(r.dedup_key || '')}" placeholder="ej: doorstatus" title="Clave de agrupación para estados mutuamente excluyentes del mismo sensor. Ej: doorstatus=1 (code 10) y doorstatus=0 (code 34) deben compartir key 'doorstatus' para que el sistema detecte transiciones (abrir→cerrar→abrir). Si lo dejás vacío, cada código se trata independientemente." onchange="updateRule('${r.id}','dedup_key',this.value)">
                    <div style="display:flex;gap:4px;align-items:center;">
                        <input type="checkbox" ${r.enabled ? 'checked' : ''} title="Activar/desactivar" style="width:16px;height:16px;accent-color:var(--color-green-vibrant);cursor:pointer;" onchange="updateRule('${r.id}','enabled',this.checked)">
                        <button class="btn-delete-rule" onclick="deleteRule('${r.id}')">✕</button>
                    </div>
                </div>`;
            }).join('');
            updateMapCodeVisual();
        }

        let _currentRules = [];

        // El esquema tal como vino del servidor. El editor solo maneja el
        // mapeo base, las reglas y la regla base; todo lo demás —el filtro de
        // admisión, por ejemplo— se conserva al guardar.
        //
        // Antes, guardar armaba el esquema con esas tres claves y nada más: una
        // configuración importada por YAML con filtro de admisión quedaba sin
        // filtro la primera vez que alguien tocaba el Integration Studio, sin
        // ningún aviso.
        let _esquemaCargado = {};

        function addTriggerRule() {
            _currentRules.push({
                id:         _ruleId(),
                field:      '',
                operator:   'eq',
                value:      '1',
                rc_code:    '',
                label:      '',
                enabled:    true,
                event_type: 'state',   // 'state' | 'momentary'
                dedup_key:  ''         // vacío = usar rc_code como key
            });
            renderTriggerRules(_currentRules);
        }

        function deleteRule(ruleId) {
            _currentRules = _currentRules.filter(r => r.id !== ruleId);
            renderTriggerRules(_currentRules);
        }

        // Con "existe" y "no existe" el valor no se usa: se muestra vacío y
        // deshabilitado. Antes mostraba "1", y parecía que la regla comparaba
        // contra 1.
        const _OPERADORES_SIN_VALOR = ['exists', 'not_exists'];

        function _inputValorRegla(r) {
            if (_OPERADORES_SIN_VALOR.includes(r.operator)) {
                return `<input type="text" class="form-control" style="font-size:0.8rem; opacity:0.5;" value="" placeholder="no aplica" disabled title="Con este operador solo importa si el campo existe: no se compara contra ningún valor">`;
            }
            return `<input type="text"  class="form-control" style="font-size:0.8rem;" value="${_escAttr(r.value ?? '1')}" placeholder="valor (ej: 1)"    onchange="updateRule('${r.id}','value',   this.value)">`;
        }

        function updateRule(ruleId, key, value) {
            const rule = _currentRules.find(r => r.id === ruleId);
            if (!rule) return;
            rule[key] = value;
            if (key === 'operator') {
                // "existe"/"no existe" no comparan contra nada: el valor se
                // vacía. Volver a un operador de comparación lo deja vacío
                // para que se complete a conciencia.
                rule.value = '';
                renderTriggerRules(_currentRules);
                return;
            }
            const row = document.getElementById(`rulerow-${ruleId}`);
            if (row) row.classList.toggle('disabled', !rule.enabled);
        }

        function getCurrentBaseMapping() {
            const fields = ['chassis_number','latitude','longitude','speed','date','code',
                            'ignition','temperature','odometer','battery','altitude','course',
                            'humidity','serial_number','shipment','vehicle_type','vehicle_brand','vehicle_model'];
            const mapping = {};
            fields.forEach(f => {
                const el = document.getElementById(`map_${f}`);
                if (!el) return;
                const val = el.value?.trim();
                // Bloqueo de seguridad: Evitar guardar el string visual "⚡ X Reglas"
                if (f === 'code' && val && val.startsWith('⚡')) return;
                if (val) mapping[f] = val;
            });
            return mapping;
        }

        // --- Logica de Diccionarios (Enriquecimiento) ---
        function toggleEnrichment() {
            const isEnabled = document.getElementById('enableEnrichment').checked;
            document.getElementById('enrichmentPanel').style.display = isEnabled ? 'block' : 'none';
        }
        
        async function loadEnrichment(name, env) {
            try {
                const res = await fetch(`${API_BASE}/${name}/${env}/enrichment`);
                const data = await res.json();
                
                if (data && (data.url || data.timezone_offset !== undefined)) {
                    document.getElementById('enableEnrichment').checked = data.enabled || false;
                    toggleEnrichment();
                    document.getElementById('timezoneOffset').value = data.timezone_offset !== undefined ? data.timezone_offset : 0;
                    document.getElementById('dictUrl').value = data.url || "";
                    document.getElementById('dictMethod').value = data.method || "GET";
                    document.getElementById('dictFrequency').value = data.frequency || 24;
                    document.getElementById('dictKeyPath').value = data.key_path || "";
                    document.getElementById('dictValuePath').value = data.value_path || "";
                    document.getElementById('dictAuthType').value = data.auth_type || "none";
                    document.getElementById('dictAuthUser').value = data.auth_user || "";
                    // 2.4 (v1.9.9): la contraseña guardada no viaja al panel (está
                    // cifrada). Vacío al guardar = se conserva la que hay.
                    document.getElementById('dictAuthPass').value = "";
                    document.getElementById('dictAuthPass').placeholder = data.tiene_auth_pass
                        ? '•••••••• (cifrada) — dejar vacío para mantenerla' : '';
                    _mostrarCamposAuth('dict', data.auth_type || 'none');
                    document.getElementById('dictTokenUrl').value = data.token_url || "";
                    document.getElementById('dictTokenFormat').value = data.token_body_format || "form";
                    document.getElementById('dictHeaders').value = data.headers || "";
                } else {
                    document.getElementById('enableEnrichment').checked = false;
                    toggleEnrichment();
                    document.getElementById('timezoneOffset').value = 0;
                    document.getElementById('dictUrl').value = "";
                    document.getElementById('dictKeyPath').value = "";
                    document.getElementById('dictValuePath').value = "";
                    document.getElementById('dictAuthType').value = "none";
                    document.getElementById('dictAuthUser').value = "";
                    document.getElementById('dictAuthPass').value = "";
                    document.getElementById('dictAuthFields').style.display = 'none';
                }
            } catch (e) {
                console.error("Error loading enrichment", e);
            }
        }
        
        async function saveEnrichment(event) {
            if(!currentIpaasProvider) {
                alert("Selecciona un proveedor primero.");
                return;
            }
            
            let btn = null;
            let originalText = "💾 Guardar Diccionario";
            if (event && event.target) {
                btn = event.target;
                originalText = btn.innerText;
                btn.innerText = "⏳ Guardando...";
                btn.style.opacity = "0.7";
            }
            
            const payload = {
                enabled: document.getElementById('enableEnrichment').checked,
                timezone_offset: parseInt(document.getElementById('timezoneOffset').value) || 0,
                url: document.getElementById('dictUrl').value.trim(),
                method: document.getElementById('dictMethod').value,
                frequency: parseInt(document.getElementById('dictFrequency').value) || 24,
                key_path: document.getElementById('dictKeyPath').value.trim(),
                value_path: document.getElementById('dictValuePath').value.trim(),
                auth_type: document.getElementById('dictAuthType').value,
                auth_user: document.getElementById('dictAuthUser').value.trim(),
                auth_pass: document.getElementById('dictAuthPass').value.trim(),
                token_url: document.getElementById('dictTokenUrl').value.trim(),
                token_body_format: document.getElementById('dictTokenFormat').value,
                headers: document.getElementById('dictHeaders').value.trim()
            };
            
            try {
                const res = await fetch(`${API_BASE}/${currentIpaasProvider.name}/${currentIpaasProvider.env}/enrichment`, {
                    method: 'POST',
                    headers: {'Content-Type': 'application/json'},
                    body: JSON.stringify(payload)
                });
                const data = await res.json();
                if(data.status === 'success') {
                    if (btn) {
                        btn.innerText = "✅ Guardado!";
                        btn.style.opacity = "1";
                        btn.style.background = "#10B981";
                        setTimeout(() => {
                            btn.innerText = originalText;
                            btn.style.background = "var(--color-green-vibrant)";
                        }, 2500);
                    }
                } else {
                    if(btn) { btn.innerText = originalText; btn.style.opacity = "1"; }
                    alert("Error al guardar: " + data.message);
                }
            } catch(e) {
                if(btn) { btn.innerText = originalText; btn.style.opacity = "1"; }
                alert("Error de red.");
            }
        }

        function switchInspectorTab(tabId) {
            document.getElementById('inspector-tab-push').style.display = tabId === 'push' ? 'block' : 'none';
            document.getElementById('inspector-tab-manual').style.display = tabId === 'manual' ? 'block' : 'none';
            document.getElementById('itab-push').style.background = tabId === 'push' ? 'var(--color-green-vibrant)' : 'transparent';
            document.getElementById('itab-push').style.color = tabId === 'push' ? 'white' : 'var(--color-gray)';
            document.getElementById('itab-push').style.border = tabId === 'push' ? 'none' : '1px solid var(--card-border)';
            document.getElementById('itab-manual').style.background = tabId === 'manual' ? 'var(--color-green-vibrant)' : 'transparent';
            document.getElementById('itab-manual').style.color = tabId === 'manual' ? 'white' : 'var(--color-gray)';
            document.getElementById('itab-manual').style.border = tabId === 'manual' ? 'none' : '1px solid var(--card-border)';
        }

        function startListening() {
            const btn = document.getElementById('btnListen');
            const status = document.getElementById('listenStatus');
            if(pollingInterval) {
                clearInterval(pollingInterval);
                pollingInterval = null;
                btn.innerText = "Comenzar a Escuchar (Polling)";
                status.innerText = "";
                return;
            }
            btn.innerText = "⏹ Detener Escucha";
            status.innerText = "Esperando petición POST en la URL temporal...";
            pollingInterval = setInterval(async () => {
                try {
                    const res = await fetch(`/inspector/catch/${sessionUuid}/latest`);
                    const data = await res.json();
                    if(data.has_data) {
                        showPayload(data.data.payload);
                        clearInterval(pollingInterval);
                        pollingInterval = null;
                        btn.innerText = "Comenzar a Escuchar (Polling)";
                        status.innerText = "¡Payload Recibido Exitosamente!";
                        status.style.color = "var(--color-green-vibrant)";
                    }
                } catch(e) {}
            }, 2000);
        }

        // --- Variables de Estado para el Click-to-Map ---
        let activeMappingInput = null;

        document.addEventListener('DOMContentLoaded', () => {
            // Inicializar listeners en los inputs del motor de mapeo
            const mapInputs = document.querySelectorAll('.mapping-row input.form-control');
            mapInputs.forEach(input => {
                input.addEventListener('focus', function() {
                    // Quitar la clase a todos
                    mapInputs.forEach(i => i.classList.remove('mapper-input-active'));
                    // Asignarla al seleccionado
                    this.classList.add('mapper-input-active');
                    activeMappingInput = this;
                });
            });
            
            // Si el usuario hace clic fuera de todo, podríamos quitar la clase, pero es mejor
            // dejarlo seleccionado para que sea mas comodo.
        });

        // --- Modo Manual (Pegar JSON) ---
        function loadManualJson() {
            const rawJson = document.getElementById('manualJsonInput').value.trim();
            if (!rawJson) {
                alert("Por favor, pega un JSON primero.");
                return;
            }
            try {
                const parsed = JSON.parse(rawJson);
                showPayload(parsed);
                // Vaciar la caja después de cargar por limpieza
                document.getElementById('manualJsonInput').value = '';
            } catch (e) {
                alert("Error: El texto ingresado no es un formato JSON válido.");
            }
        }

        function showPayload(data) {
            document.getElementById('payloadResult').style.display = 'block';
            const container = document.getElementById('jsonTreeContainer');
            container.innerHTML = ''; // Limpiar anterior
            
            const ul = document.createElement('ul');
            ul.className = 'json-tree';
            buildTree(data, '', ul);
            container.appendChild(ul);
        }

        function buildTree(obj, currentPath, parentElement) {
            if (typeof obj !== 'object' || obj === null) return;

            const keys = Object.keys(obj);
            keys.forEach(key => {
                const val = obj[key];
                const newPath = currentPath ? `${currentPath}.${key}` : key;
                
                const li = document.createElement('li');
                li.className = 'json-node';

                const keySpan = document.createElement('span');
                keySpan.className = 'json-key';
                keySpan.textContent = `"${key}": `;
                li.appendChild(keySpan);

                if (typeof val === 'object' && val !== null) {
                    const typeSpan = document.createElement('span');
                    typeSpan.style.color = 'var(--color-gray)';
                    typeSpan.textContent = Array.isArray(val) ? '[ ... ]' : '{ ... }';
                    li.appendChild(typeSpan);
                    
                    const subUl = document.createElement('ul');
                    subUl.className = 'json-tree';
                    buildTree(val, newPath, subUl);
                    li.appendChild(subUl);
                } else {
                    const valSpan = document.createElement('span');
                    valSpan.className = 'json-value';
                    valSpan.textContent = typeof val === 'string' ? `"${val}"` : String(val);
                    
                    const clickableWrapper = document.createElement('span');
                    clickableWrapper.className = 'json-clickable';
                    clickableWrapper.appendChild(valSpan);
                    clickableWrapper.title = `Clic para mapear: ${newPath}`;
                    clickableWrapper.onclick = (e) => {
                        e.stopPropagation();
                        injectMapping(newPath);
                    };
                    
                    li.appendChild(clickableWrapper);
                }
                parentElement.appendChild(li);
            });
        }

        function injectMapping(path) {
            if (!activeMappingInput) {
                alert("💡 Primero haz clic en una de las cajas de la derecha (Ej. Latitud) para decirme dónde rellenar este dato.");
                return;
            }
            activeMappingInput.value = path;
            
            // Animación de flash (Trigger reflow para reiniciar animacion)
            activeMappingInput.classList.remove('mapper-flash');
            void activeMappingInput.offsetWidth; 
            activeMappingInput.classList.add('mapper-flash');
        }

        async function createNewProvider() {
            const name = prompt("Ingrese el nombre del nuevo proveedor (Ej. geotab, samsara):");
            if(!name) return;
            
            try {
                const res = await fetch('/api/config/providers', {
                    method: 'POST',
                    headers: {'Content-Type': 'application/json'},
                    body: JSON.stringify({provider_name: name})
                });
                const data = await res.json();
                if(data.status === 'success') {
                    alert("Proveedor creado exitosamente.");
                    await loadProviders();
                    if (document.getElementById('view-config').style.display === 'flex') {
                        loadConfig();
                    } else {
                        switchView('integrations');
                    }
                } else {
                    alert("Error: " + data.message);
                }
            } catch(e) {
                alert("Error de red");
            }
        }

        function viewRawJson(rawJsonStr, title = "Payload Original", nota = '') {
            try {
                // El raw_data llega como string desde la DB (sqlite lo guarda como text)
                // v1.9.11: null = no hay JSON que mostrar; se muestra solo la nota.
                const parsed = typeof rawJsonStr === 'string' ? JSON.parse(rawJsonStr) : rawJsonStr;
                const sinJson = parsed === null || parsed === undefined;
                const pretty = sinJson ? nota : JSON.stringify(parsed, null, 4);
                if (sinJson) nota = '';
                
                // Crear modal on the fly
                const overlay = document.createElement('div');
                overlay.style.position = 'fixed';
                overlay.style.top = '0'; overlay.style.left = '0'; overlay.style.width = '100vw'; overlay.style.height = '100vh';
                overlay.style.backgroundColor = 'rgba(0,0,0,0.8)';
                overlay.style.zIndex = '9999';
                overlay.style.display = 'flex';
                overlay.style.alignItems = 'center';
                overlay.style.justifyContent = 'center';
                
                const modal = document.createElement('div');
                modal.style.backgroundColor = 'var(--color-black)';
                modal.style.padding = '20px';
                modal.style.borderRadius = '8px';
                modal.style.border = '1px solid var(--color-gray-dark)';
                modal.style.width = '600px';
                modal.style.maxWidth = '90vw';
                
                modal.innerHTML = `
                    <h3 style="margin-top:0; color: white;">${_escapeHtml(title)}</h3>
                    ${nota ? `<p class="json-nota" style="color: var(--color-yellow); font-size: 0.85rem; margin: 0 0 8px;">${_escapeHtml(nota)}</p>` : ''}
                    <textarea id="json-copy-area" readonly style="width: 100%; height: 300px; background: #111; color: #0f0; font-family: monospace; border: none; padding: 10px; margin-bottom: 10px;">${_escapeHtml(pretty)}</textarea>
                    <div style="display: flex; justify-content: flex-end; gap: 10px;">
                        <button id="btn-copy-json" style="background: var(--color-green-bright); color: black; border: none; padding: 8px 16px; border-radius: 4px; cursor: pointer; font-weight: bold;">Copiar</button>
                        <button id="btn-close-json" style="background: #ef4444; color: white; border: none; padding: 8px 16px; border-radius: 4px; cursor: pointer; font-weight: bold;">Cerrar</button>
                    </div>
                `;
                
                overlay.appendChild(modal);
                document.body.appendChild(overlay);
                
                document.getElementById('btn-close-json').onclick = () => overlay.remove();
                document.getElementById('btn-copy-json').onclick = () => {
                    const txt = document.getElementById('json-copy-area');
                    txt.select();
                    document.execCommand('copy');
                    alert('¡Copiado al portapapeles!');
                };
            } catch (e) {
                alert("Error parseando JSON: " + e.message);
            }
        }
        function toggleCompactMode(enabled) {
            if (enabled) {
                document.body.classList.add('compact-mode');
                localStorage.setItem('compactMode', 'true');
            } else {
                document.body.classList.remove('compact-mode');
                localStorage.setItem('compactMode', 'false');
            }
        }

        document.addEventListener('DOMContentLoaded', () => {
            const isCompact = localStorage.getItem('compactMode') === 'true';
            const toggleEl = document.getElementById('compact-mode-toggle');
            if (toggleEl) toggleEl.checked = isCompact;
            if (isCompact) document.body.classList.add('compact-mode');
        });

        async function loadRetentionConfig() {
            try {
                const res = await fetch('/api/config/retention');
                if(res.ok) {
                    const data = await res.json();
                    document.getElementById('audit-retention-select').value = data.audit_retention_days || 30;
                    document.getElementById('processed-retention-select').value = data.processed_retention_days || 30;
                    document.getElementById('processed-logs-toggle').checked = data.processed_logs_enabled;
                    const tope = document.getElementById('export-max-days-select');
                    if (tope) tope.value = data.export_max_days || 7;
                }
            } catch(e) { console.error("Error loading retention config", e); }
        }

        async function saveRetentionConfig() {
            const audit_days = parseInt(document.getElementById('audit-retention-select').value);
            const processed_days = parseInt(document.getElementById('processed-retention-select').value);
            const export_days = parseInt(document.getElementById('export-max-days-select')?.value || '7');
            try {
                const res = await fetch('/api/config/retention', {
                    method: 'PUT',
                    headers: {'Content-Type': 'application/json'},
                    body: JSON.stringify({
                        audit_retention_days: audit_days,
                        processed_retention_days: processed_days,
                        export_max_days: export_days
                    })
                });
                if(res.ok) {
                    alert('Retención actualizada correctamente');
                    cargarOpcionesDeExportacion();
                    cargarInventarioDeDatos();
                } else {
                    const err = await res.json();
                    alert('Error: ' + err.detail);
                }
            } catch(e) {
                alert('Error de conexión al guardar retención');
            }
        }

        // ─── Descargas masivas (crudos y enviado a RC) ───────────────────────
        // Van por endpoint, no por el DOM: los datos viven en archivos de disco
        // y en la base, y un solo día puede pesar varios GB.



        // ─── Campos de autenticación de PULL y diccionario ──────────────────
        // `pref` es "pull" o "dict". Los campos de OAuth2 solo se muestran
        // cuando corresponden, para no confundir con campos que no aplican.
        function _mostrarCamposAuth(pref, tipo) {
            const contenedor = document.getElementById(pref === 'pull' ? 'pullAuthFields' : 'dictAuthFields');
            if (contenedor) contenedor.style.display = (tipo === 'none') ? 'none' : 'block';
            const oauth = document.getElementById(`${pref}OAuthFields`);
            if (oauth) oauth.style.display = (tipo === 'oauth2_client_credentials') ? 'block' : 'none';
        }

        // ─── Autenticación del webhook entrante (PUSH) ─────────────────────
        //
        // Dos formas de autenticar a un proveedor que nos empuja datos:
        //   · Clave fija: el proveedor manda el mismo secreto en un header.
        //     Es lo histórico y lo que usan las integraciones existentes.
        //   · Firma HMAC: el proveedor firma CADA petición con una clave
        //     compartida. El secreto nunca viaja. Es el caso de Tive.
        // La clave secreta va en el mismo campo de API key en los dos casos.

        function _modoAuthWebhook(c) {
            const cfg = c.webhook_auth_config || {};
            if ((cfg.modo || 'header') !== 'hmac') return 'header';
            return cfg.preset ? `hmac:${cfg.preset}` : 'hmac:personalizado';
        }

        function _selectorAuthWebhook(c) {
            const modo = _modoAuthWebhook(c);
            const idx = c._originalIdx;
            // Un esquema HMAC armado a mano no se puede editar desde acá, pero
            // tampoco se puede perder: se ofrece conservarlo tal cual.
            const personalizado = modo === 'hmac:personalizado'
                ? '<option value="hmac:personalizado" selected>Firma HMAC (personalizada)</option>' : '';
            return `<select class="form-control" id="webhook_mode_${idx}"
                        style="width:150px;margin-top:0.35rem;font-size:0.7rem;padding:0.25rem;"
                        title="Cómo se autentica el proveedor. 'Clave fija': manda siempre el mismo secreto. 'Firma Tive': firma cada petición con HMAC y el secreto nunca viaja."
                        onchange="_alCambiarAuthWebhook(${idx}, this.value)">
                      <option value="header" ${modo === 'header' ? 'selected' : ''}>Clave fija</option>
                      <option value="hmac:tive" ${modo === 'hmac:tive' ? 'selected' : ''}>Firma Tive (HMAC)</option>
                      ${personalizado}
                    </select>`;
        }

        function _alCambiarAuthWebhook(idx, modo) {
            // El header de la firma de Tive es fijo: se completa solo para que
            // no quede apuntando a x-api-key por descuido.
            const header = document.getElementById(`webhook_header_${idx}`);
            if (!header) return;
            if (modo === 'hmac:tive') header.value = 'x-tive-signature';
            else if (modo === 'header' && header.value === 'x-tive-signature') header.value = 'x-api-key';
        }

        function _leerAuthWebhook(c, idx) {
            const sel = document.getElementById(`webhook_mode_${idx}`);
            // PULL no tiene selector: null = no tocar lo guardado.
            if (!sel) return null;
            // Selector sin tocar: tampoco se manda. Rearmarlo desde el selector
            // escribía {modo: header} donde no había nada y perdía los ajustes
            // propios de un preset (v1.9.5, guardado idempotente).
            if (sel.value === _modoAuthWebhook(c)) return null;
            if (sel.value === 'header') return { modo: 'header' };
            if (sel.value === 'hmac:personalizado') return c.webhook_auth_config;
            return { modo: 'hmac', preset: sel.value.split(':')[1] };
        }

        // ─── Diagnóstico de latencia ────────────────────────────────────────

        async function cargarDiagnosticoLatencia() {
            const cont = document.getElementById('latencia-contenedor');
            const info = document.getElementById('latencia-muestras');
            if (!cont) return;
            const filtro = (document.getElementById('latencia-filtro') || {}).value || '';
            const [fp, fe] = filtro ? filtro.split(':') : ['', ''];
            const qs = fp ? `?provider=${encodeURIComponent(fp)}&env=${encodeURIComponent(fe)}` : '';
            try {
                const res = await fetch('/api/diagnostico/latencia' + qs);
                if (!res.ok) throw new Error('respuesta ' + res.status);
                const d = await res.json();

                // Poblar el selector con las integraciones que efectivamente
                // tienen mediciones, conservando lo elegido.
                const sel = document.getElementById('latencia-filtro');
                if (sel && d.integraciones) {
                    const actual = sel.value;
                    sel.innerHTML = '<option value="">Todas</option>' +
                        d.integraciones.map(k => {
                            const [pr, en] = k.split(':');
                            return `<option value="${k}">${pr.toUpperCase()} / ${en.toUpperCase()}</option>`;
                        }).join('');
                    sel.value = actual;
                }

                if (!d.muestras) {
                    cont.innerHTML = '<div style="color:#a1a1aa;font-size:0.85rem;">' +
                        'Todavía no entró tráfico PUSH desde que arrancó el hub.</div>';
                    info.textContent = '';
                    return;
                }
                // El promedio cubre TODA la corrida; mediana y p95 salen de la
                // ventana reciente. Decirlo evita leer mal la tabla.
                info.textContent = `${d.muestras.toLocaleString()} peticiones medidas` +
                    (d.muestras_percentiles && d.muestras_percentiles < d.muestras
                        ? ` · percentiles sobre las últimas ${d.muestras_percentiles.toLocaleString()}`
                        : '');

                // El total va al final y se destaca: es el número comparable
                // contra lo que reporta el proveedor.
                const filas = d.tramos.map(t => {
                    const esTotal = t.tramo === 'total_handler';
                    const estilo = esTotal
                        ? 'font-weight:700;border-top:1px solid var(--color-gray);'
                        : '';
                    // La explicación va en el título: quien mira la tabla tiene
                    // que entender qué mide cada fila sin abrir el código.
                    const ayuda = (t.explicacion || '').replace(/"/g, '&quot;');
                    return `<tr style="${estilo}">
                        <td title="${ayuda}" style="cursor:help;">${t.etiqueta}
                            <span style="color:#6b7280;font-size:0.7rem;">&#9432;</span></td>
                        <td class="num">${t.promedio_ms.toFixed(2)} ms</td>
                        <td class="num">${t.mediana_ms.toFixed(2)} ms</td>
                        <td class="num">${t.p95_ms.toFixed(2)} ms</td>
                        <td class="num" style="color:${t.peor_ms > 100 ? 'var(--color-yellow)' : 'inherit'};">
                            ${t.peor_ms.toFixed(2)} ms</td>
                        <td class="num">${(t.mejor_ms ?? 0).toFixed(2)} ms</td>
                    </tr>`;
                }).join('');

                const total = d.tramos.find(t => t.tramo === 'total_handler');
                const estimacion = total ? `
                    <div style="margin-top:0.75rem;font-size:0.8rem;color:#a1a1aa;line-height:1.7;">
                      Trabajo del proceso: <strong>${total.promedio_ms.toFixed(2)} ms</strong> de
                      promedio. Lo que el proveedor reporte por encima de ese valor corresponde a
                      red, TLS y proxy.<br>
                      Umbral configurado: ${d.sla_ms} ms.
                    </div>` : '';

                // Distribución como barras: el porcentaje que cumple el umbral
                // dice más que el promedio, y la forma muestra si los picos son
                // raros o sistemáticos.
                const maxPct = Math.max(...(d.distribucion || []).map(b => b.porcentaje), 1);
                const barras = (d.distribucion || []).map(b => {
                    const limite = b.tramo.startsWith('>') ? Infinity
                                 : parseFloat(b.tramo.split('-')[1]);
                    const cumple = limite <= d.sla_ms;
                    return `<div style="display:flex;align-items:center;gap:0.5rem;margin-bottom:0.25rem;">
                        <span style="width:90px;font-size:0.72rem;color:#a1a1aa;text-align:right;">${b.tramo}</span>
                        <div style="flex:1;background:rgba(255,255,255,0.04);border-radius:3px;height:18px;position:relative;">
                          <div style="width:${(b.porcentaje / maxPct * 100).toFixed(1)}%;height:100%;
                               background:${cumple ? '#10B981' : 'var(--color-yellow)'};
                               border-radius:3px;opacity:0.8;"></div>
                        </div>
                        <span style="width:110px;font-size:0.72rem;">
                          ${b.porcentaje.toFixed(1)}% · ${b.peticiones.toLocaleString()}</span>
                    </div>`;
                }).join('');

                const colorSla = d.bajo_sla_pct >= 95 ? '#10B981'
                               : d.bajo_sla_pct >= 80 ? 'var(--color-yellow)' : '#EF4444';

                // Aviso arriba de todo, donde no se pueda pasar por alto.
                const avisoSla = d.alerta_sla ? `
                    <div style="border-left:3px solid #EF4444;padding:0.75rem 1rem;
                         background:rgba(239,68,68,0.06);border-radius:4px;
                         font-size:0.85rem;margin-bottom:1rem;">
                      <strong>El cumplimiento cayó por debajo del ${d.umbral_alerta_pct}%.</strong><br>
                      Solo el ${d.bajo_sla_pct.toFixed(2)}% de las peticiones está bajo los
                      ${d.sla_ms} ms. Revisar antes de que lo reporte el proveedor.
                    </div>` : '';

                cont.innerHTML = avisoSla + `
                    <div style="overflow-x:auto;">
                    <table class="inventario-tabla">
                      <thead><tr>
                        <th>Tramo</th><th class="num">Promedio</th><th class="num">Mediana</th>
                        <th class="num">p95</th><th class="num">Peor</th><th class="num">Mejor</th>
                      </tr></thead>
                      <tbody>${filas}</tbody>
                    </table></div>

                    ${_bloqueRetrasoBucle(d.retraso_bucle)}

                    <h3 style="margin:1.25rem 0 0.5rem 0;font-size:0.95rem;">
                      Distribución del total dentro del hub</h3>
                    <div style="font-size:0.8rem;margin-bottom:0.6rem;">
                      Bajo el umbral de ${d.sla_ms} ms:
                      <strong style="color:${colorSla};">${d.bajo_sla_pct.toFixed(2)}%</strong>
                      de ${d.muestras.toLocaleString()} peticiones
                    </div>
                    ${barras}
                    ${_tablaPorHora(d)}
                    ${estimacion}
                    <div style="font-size:0.72rem;color:#6b7280;margin-top:0.5rem;">
                      Promedio, peor y mejor cubren toda la corrida. Mediana y p95 salen de la
                      ventana reciente, porque los percentiles necesitan las muestras guardadas.
                      Un promedio bajo con p95 alto es un problema distinto de una lentitud pareja.
                    </div>`;
            } catch (e) {
                cont.innerHTML = '<div style="color:#a1a1aa;font-size:0.85rem;">No se pudo consultar el diagnóstico.</div>';
                console.warn('Diagnóstico de latencia:', e);
            }
        }

        function descargarLatenciaCSV() {
            const filtro = (document.getElementById('latencia-filtro') || {}).value || '';
            const [fp, fe] = filtro ? filtro.split(':') : ['', ''];
            const qs = fp ? `?provider=${encodeURIComponent(fp)}&env=${encodeURIComponent(fe)}` : '';
            window.location.href = '/api/diagnostico/latencia/csv' + qs;
        }

        // Sentido del orden de la tabla por hora. Arranca en descendente: lo
        // más reciente primero, que es lo que uno quiere ver al abrir el panel.
        let _ordenHoraDesc = true;

        function ordenarPorHora() {
            _ordenHoraDesc = !_ordenHoraDesc;
            cargarDiagnosticoLatencia();
        }

        function _tablaPorHora(d) {
            // El acumulado desde el arranque es un número plano. La evolución
            // muestra si el problema apareció a media corrida o si empeora con
            // el tiempo, que es lo que un promedio esconde.
            if (!d.por_hora || !d.por_hora.length) return '';
            // El backend devuelve ascendente; se ordena acá para no pedir de
            // nuevo al servidor por un cambio de vista.
            const horas = [...d.por_hora].sort((a, b) =>
                _ordenHoraDesc ? b.hora.localeCompare(a.hora) : a.hora.localeCompare(b.hora));

            const filas = horas.map(h => {
                const color = h.bajo_sla_pct >= 95 ? '#10B981'
                            : h.bajo_sla_pct >= 80 ? 'var(--color-yellow)' : '#EF4444';
                return `<tr>
                    <td>${h.hora} UTC</td>
                    <td class="num">${h.peticiones.toLocaleString()}</td>
                    <td class="num">${h.promedio_ms.toFixed(2)} ms</td>
                    <td class="num">${h.peor_ms.toFixed(2)} ms</td>
                    <td class="num" style="color:${color};">${h.bajo_sla_pct.toFixed(1)}%</td>
                </tr>`;
            }).join('');
            return `
                <h3 style="margin:1.25rem 0 0.5rem 0;font-size:0.95rem;">Evolución por hora</h3>
                <div style="overflow-x:auto;">
                <table class="inventario-tabla">
                  <thead><tr>
                    <th onclick="ordenarPorHora()" style="cursor:pointer;user-select:none;"
                        title="Clic para invertir el orden">
                      Hora ${_ordenHoraDesc ? '&#9660;' : '&#9650;'}</th>
                    <th class="num">Peticiones</th><th class="num">Promedio</th>
                    <th class="num">Peor</th><th class="num">Bajo ${d.sla_ms} ms</th>
                  </tr></thead>
                  <tbody>${filas}</tbody>
                </table></div>`;
        }

        function _edad(seg) {
            if (seg < 60) return `${seg}s`;
            if (seg < 3600) return `${Math.floor(seg / 60)} min`;
            if (seg < 86400) return `${Math.floor(seg / 3600)} h`;
            return `${Math.floor(seg / 86400)} d`;
        }

        function _bloqueRetrasoBucle(rb) {
            // El tramo que el cronómetro no puede medir: si el bucle de eventos
            // está trabado, la petición espera ANTES de llegar al handler.
            // Es lo que separa "la latencia es de la red" de "es nuestra".
            if (!rb || !rb.sondeos) return '';
            // Si el pico ya no está vigente, se muestra en gris: es historia,
            // no una alarma. Un número acumulado sin contexto temporal deja de
            // informar y empieza a hacer ruido.
            const color = !rb.pico_vigente ? '#6b7280'
                        : rb.peor_ms < 25 ? '#10B981'
                        : rb.peor_ms < 100 ? 'var(--color-yellow)' : '#EF4444';
            return `
                <h3 style="margin:1.25rem 0 0.5rem 0;font-size:0.95rem;">
                  Retraso del bucle de eventos</h3>
                <div style="font-size:0.8rem;color:#a1a1aa;margin-bottom:0.6rem;line-height:1.6;">
                  Cuánto tarda el proceso en volver a atender. Se mide pidiendo dormir un
                  tiempo fijo y comparando con lo que durmió de verdad. No lo cubre el
                  desglose de arriba, porque ocurre <em>antes</em> de que la petición llegue
                  al handler.
                </div>
                <div style="display:flex;gap:1.5rem;flex-wrap:wrap;font-size:0.85rem;">
                  <div>Promedio <strong>${rb.promedio_ms.toFixed(2)} ms</strong></div>
                  <div>Mediana <strong>${rb.mediana_ms.toFixed(2)} ms</strong></div>
                  <div>p95 <strong>${rb.p95_ms.toFixed(2)} ms</strong></div>
                  <div title="El mayor atraso registrado desde que arrancó la medición.">
                    Peor <strong style="color:${color};">${rb.peor_ms.toFixed(2)} ms</strong>
                    ${rb.peor_hace_seg !== null && rb.peor_hace_seg !== undefined
                        ? `<span style="color:#6b7280;font-size:0.75rem;"> · hace ${_edad(rb.peor_hace_seg)}</span>`
                        : ''}</div>
                  <div style="color:#6b7280;">${rb.sondeos.toLocaleString()} sondeos</div>
                </div>
                <div style="border-left:3px solid ${color};padding:0.6rem 0.9rem;margin-top:0.6rem;
                     background:rgba(255,255,255,0.03);border-radius:4px;font-size:0.82rem;">
                  ${rb.veredicto}
                </div>`;
        }

        async function reiniciarDiagnosticoLatencia() {
            if (!confirm('Descartar las muestras acumuladas y empezar a medir de cero?')) return;
            try {
                await fetch('/api/diagnostico/latencia/reiniciar', { method: 'POST' });
                cargarDiagnosticoLatencia();
            } catch (e) {
                console.warn('No se pudo reiniciar:', e);
            }
        }

        // ─── Red de seguridad de ingesta ────────────────────────────────────

        // ─── Descartes ──────────────────────────────────────────────────────
        // Lo que no se envió a RC y por qué. El render está separado de la
        // carga para poder ejecutarlo tal cual en los tests.
        function _horaDescarte(ts) {
            // v1.9.11: antes DD/MM HH:MM:SS; ahora el formato compartido del panel.
            return ts ? _fechaHora(ts) : '—';
        }

        // Coordenadas del descarte (v1.9.8): "lat, lon" o "—" si no vinieron.
        function _coordDescarte(lat, lon) {
            const ok = v => v !== null && v !== undefined && v !== '' && !isNaN(Number(v));
            if (!ok(lat) && !ok(lon)) return '—';
            const f = v => ok(v) ? Number(v).toFixed(5) : '—';
            return `${f(lat)}, ${f(lon)}`;
        }

        function _renderDescartes(d) {
            const esc = v => (v === null || v === undefined || v === '') ? '—' : _escapeHtml(String(v));
            if (!d || !d.resumen || !d.resumen.length) {
                return `<div style="border-left:3px solid #10B981;padding:0.75rem 1rem;
                    background:rgba(255,255,255,0.03);border-radius:4px;font-size:0.82rem;">
                    Sin descartes en los últimos ${d && d.retencion_dias ? d.retencion_dias : 7} días.</div>`;
            }
            const resumen = d.resumen.map(r => `<tr>
                    <td><strong>${esc(String(r.proveedor).toUpperCase())}</strong>
                        <span class="env-badge">${esc(String(r.env).toUpperCase())}</span></td>
                    <td>${esc(r.origen)}</td>
                    <td>${esc(r.motivo)}</td>
                    <td class="num">${Number(r.total).toLocaleString()}</td>
                    <td class="num">${_horaDescarte(r.ultimo)}</td>
                </tr>`).join('');
            const ultimos = (d.ultimos || []).map(u => `<tr>
                    <td class="num">${_horaDescarte(u.ts)}</td>
                    <td>${esc(String(u.proveedor).toUpperCase())}</td>
                    <td><strong>${esc(u.equipo)}</strong></td>
                    <td>${esc(u.envio)}</td>
                    <td title="${u.detalle ? _escAttr(String(u.detalle)) : ''}">${esc(u.motivo)}</td>
                    <td style="font-family:monospace;font-size:0.72rem;">${esc(u.alert_id)}</td>
                    <td class="num" style="font-family:monospace;font-size:0.72rem;">${_coordDescarte(u.latitud, u.longitud)}</td>
                </tr>`).join('');
            // B-8 (v1.9.9): integraciones del Studio sin patente real, por equipo.
            const sinPatente = (d.por_equipo || []).length ? `
                <h3 style="font-size:0.9rem;margin:1rem 0 0.5rem;">Sin patente real, por equipo (avisar al prestador)</h3>
                <div style="overflow-x:auto;max-height:300px;overflow-y:auto;">
                <table class="inventario-tabla">
                  <thead><tr><th>Integración</th><th>Equipo (identificador recibido)</th><th>Campo faltante</th>
                    <th class="num">Descartados</th><th class="num">Último</th><th class="num">Última posición</th></tr></thead>
                  <tbody>${d.por_equipo.map(e => `<tr>
                    <td><strong>${esc(String(e.proveedor).toUpperCase())}</strong>
                        <span class="env-badge">${esc(String(e.env).toUpperCase())}</span></td>
                    <td><strong>${esc(e.equipo)}</strong></td>
                    <td>${esc(e.detalle)}</td>
                    <td class="num">${Number(e.total).toLocaleString()}</td>
                    <td class="num">${_horaDescarte(e.ultimo)}</td>
                    <td class="num" style="font-family:monospace;font-size:0.72rem;">${_coordDescarte(e.latitud, e.longitud)}</td>
                  </tr>`).join('')}</tbody>
                </table></div>` : '';
            const perdidos = d.perdidos ? `<div style="color:var(--color-yellow);font-size:0.78rem;margin-top:0.5rem;">
                    ${Number(d.perdidos).toLocaleString()} descarte(s) no se pudieron guardar (sí quedaron en consola).</div>` : '';
            return `
                <div style="overflow-x:auto;">
                <table class="inventario-tabla">
                  <thead><tr><th>Integración</th><th>Origen</th><th>Motivo</th>
                    <th class="num">Cantidad</th><th class="num">Último</th></tr></thead>
                  <tbody>${resumen}</tbody>
                </table></div>${sinPatente}
                <h3 style="font-size:0.9rem;margin:1rem 0 0.5rem;">Últimos descartes</h3>
                <div style="overflow-x:auto;max-height:420px;overflow-y:auto;">
                <table class="inventario-tabla">
                  <thead><tr><th class="num">Hora</th><th>Integración</th><th>Equipo</th>
                    <th>Envío</th><th>Motivo</th><th>AlertId</th><th class="num">Lat, Lon</th></tr></thead>
                  <tbody>${ultimos}</tbody>
                </table></div>${perdidos}
                <div style="font-size:0.72rem;color:#6b7280;margin-top:0.5rem;">
                  Se guardan ${d.retencion_dias} días, hasta ${Number(d.max_filas).toLocaleString()} filas.
                  Pasá el mouse sobre el motivo para ver el detalle.
                </div>`;
        }

        async function cargarDescartes() {
            const cont = document.getElementById('descartes-contenedor');
            if (!cont) return;
            try {
                const res = await fetch('/api/diagnostico/descartes?limite=100');
                if (!res.ok) throw new Error('respuesta ' + res.status);
                cont.innerHTML = _renderDescartes(await res.json());
            } catch (e) {
                cont.innerHTML = '<div style="color:#a1a1aa;font-size:0.85rem;">No se pudo consultar los descartes.</div>';
                console.warn('Descartes:', e);
            }
        }

        async function cargarRedSeguridad() {
            const cont = document.getElementById('red-seguridad-contenedor');
            if (!cont) return;
            try {
                const res = await fetch('/api/diagnostico/red-seguridad');
                if (!res.ok) throw new Error('respuesta ' + res.status);
                const d = await res.json();

                if (!d.integraciones.length) {
                    cont.innerHTML = `<div style="border-left:3px solid #10B981;padding:0.75rem 1rem;
                        background:rgba(255,255,255,0.03);border-radius:4px;font-size:0.82rem;">
                        Nada pendiente. Todos los eventos aceptados están en la base.</div>`;
                    return;
                }

                const filas = d.integraciones.map(i => {
                    const edad = i.antiguedad_mas_viejo_seg;
                    const edadTxt = edad === null || edad === undefined ? '—'
                                  : edad < 60 ? `${edad}s`
                                  : edad < 3600 ? `${Math.floor(edad / 60)}m`
                                  : `${Math.floor(edad / 3600)}h`;
                    return `<tr>
                        <td><strong>${i.provider.toUpperCase()}</strong>
                            <span class="env-badge">${i.env.toUpperCase()}</span></td>
                        <td class="num" style="color:${i.pendientes ? 'var(--color-yellow)' : 'inherit'};">
                            ${i.pendientes.toLocaleString()}</td>
                        <td class="num">${edadTxt}</td>
                        <td class="num">${i.recuperados.toLocaleString()}</td>
                        <td class="num" style="color:${i.en_cuarentena ? '#EF4444' : 'inherit'};">
                            ${i.en_cuarentena.toLocaleString()}</td>
                    </tr>`;
                }).join('');

                // Pendientes que no bajan es el problema silencioso que esta
                // red viene a eliminar: se avisa fuerte.
                const alerta = d.alerta ? `<div style="border-left:3px solid #EF4444;
                    padding:0.75rem 1rem;background:rgba(239,68,68,0.06);border-radius:4px;
                    font-size:0.82rem;margin-top:0.75rem;">
                    <strong>El reintento no está progresando.</strong> Hay eventos esperando
                    hace más de 5 minutos. Revisar si la base está bloqueada o el disco lleno.
                    </div>` : '';

                cont.innerHTML = `
                    <div style="overflow-x:auto;">
                    <table class="inventario-tabla">
                      <thead><tr>
                        <th>Integración</th><th class="num">Esperando</th>
                        <th class="num">El más viejo</th><th class="num">Recuperados</th>
                        <th class="num">En cuarentena</th>
                      </tr></thead>
                      <tbody>${filas}</tbody>
                    </table></div>${alerta}
                    <div style="font-size:0.72rem;color:#6b7280;margin-top:0.5rem;">
                      "Esperando" son eventos con respuesta aceptada que todavía no entraron a la
                      base; se reintentan solos. "En cuarentena" son los que no van a entrar nunca:
                      quedan guardados con su motivo, no se borran.
                    </div>`;
            } catch (e) {
                cont.innerHTML = '<div style="color:#a1a1aa;font-size:0.85rem;">No se pudo consultar la red de seguridad.</div>';
                console.warn('Red de seguridad:', e);
            }
        }

        // ─── Respaldo de configuración ──────────────────────────────────────
        // El import es el endpoint que escribe: nunca se llama directo. Primero
        // se simula, se muestra qué haría, y recién ahí aparece el botón de
        // aplicar con su confirmación escrita.

        let _yamlDeImport = null;

        function descargarConfiguracion() {
            // Navegación directa: el navegador ya manda las credenciales y el
            // endpoint responde con Content-Disposition attachment.
            window.location.href = '/api/config/export';
        }

        function archivoDeImportElegido() {
            const input = document.getElementById('import-archivo');
            const boton = document.getElementById('btn-simular-import');
            const salida = document.getElementById('import-resultado');
            salida.innerHTML = '';
            _yamlDeImport = null;

            const archivo = input.files && input.files[0];
            if (!archivo) { boton.disabled = true; return; }

            const lector = new FileReader();
            lector.onload = (e) => {
                _yamlDeImport = e.target.result;
                boton.disabled = false;
            };
            lector.onerror = () => {
                salida.innerHTML = _cajaImport('error', 'No se pudo leer el archivo.');
                boton.disabled = true;
            };
            lector.readAsText(archivo, 'utf-8');
        }

        function _cajaImport(tipo, html) {
            const colores = { error: '#EF4444', aviso: 'var(--color-yellow)', ok: '#10B981' };
            return `<div style="border-left:3px solid ${colores[tipo]}; padding:0.75rem 1rem;
                        background:rgba(255,255,255,0.03); border-radius:4px; font-size:0.82rem;
                        line-height:1.6;">${html}</div>`;
        }

        function _listaCambios(cambios) {
            return cambios.map(c =>
                `<li><strong>${c.campo}</strong>: <span style="color:#a1a1aa">${c.actual}</span>
                 → <span style="color:var(--color-yellow)">${c.nuevo}</span></li>`).join('');
        }

        async function simularImportConfiguracion() {
            if (!_yamlDeImport) return;
            const salida = document.getElementById('import-resultado');
            const sobrescribir = document.getElementById('import-sobrescribir').checked;
            salida.innerHTML = '<div style="color:#a1a1aa;font-size:0.85rem;">Analizando…</div>';

            try {
                const res = await fetch('/api/config/import/simular', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ contenido: _yamlDeImport, sobrescribir })
                });
                const data = await res.json();
                if (!res.ok) {
                    salida.innerHTML = _cajaImport('error',
                        `<strong>El archivo no se puede usar.</strong><br>${data.detail}`);
                    return;
                }
                salida.innerHTML = _renderSimulacion(data, sobrescribir);
            } catch (e) {
                salida.innerHTML = _cajaImport('error', 'Error de conexión al simular el import.');
                console.error(e);
            }
        }

        function _renderSimulacion(d, sobrescribir) {
            let html = `<h3 style="margin:0 0 0.5rem 0;font-size:1rem;">Qué haría este respaldo</h3>
                <p style="font-size:0.8rem;color:#a1a1aa;margin:0 0 1rem 0;">
                  Generado por el hub ${d.hub_version_origen || '?'} el ${d.exportado || '?'}.
                  <strong>Todavía no se aplicó nada.</strong></p>`;

            if (d.nuevos.length) {
                html += `<div style="margin-bottom:1rem;"><strong style="color:#10B981;">
                    Se crearían ${d.nuevos.length}:</strong><ul style="font-size:0.82rem;margin:0.4rem 0 0 1.2rem;">`;
                for (const n of d.nuevos) {
                    html += `<li><strong>${n.proveedor}</strong> (${n.tipo}, ${n.reglas_de_disparo} regla(s))`;
                    if (n.credenciales_a_cargar && n.credenciales_a_cargar.length) {
                        html += `<br><span style="color:var(--color-yellow);font-size:0.76rem;">
                                 Habrá que cargar a mano: ${n.credenciales_a_cargar.join(' · ')}</span>`;
                    }
                    html += '</li>';
                }
                html += '</ul></div>';
            }

            if (d.actualizados.length) {
                html += `<div style="margin-bottom:1rem;"><strong style="color:var(--color-yellow);">
                    Se pisarían ${d.actualizados.length}:</strong>`;
                for (const a of d.actualizados) {
                    html += `<div style="margin-top:0.4rem;font-size:0.82rem;">${a.proveedor}
                             <ul style="margin:0.2rem 0 0 1.2rem;">${_listaCambios(a.cambios)}</ul></div>`;
                }
                html += '</div>';
            }

            if (d.omitidos.length) {
                html += `<div style="margin-bottom:1rem;font-size:0.82rem;">
                    <strong>Se saltearían ${d.omitidos.length}</strong> porque ya existen:
                    ${d.omitidos.map(o => o.proveedor).join(' · ')}.
                    <br><span style="color:#a1a1aa;">Marcá "Sobrescribir" si querés pisarlos.</span></div>`;
            }

            if (d.sin_cambios.length) {
                html += `<div style="margin-bottom:1rem;font-size:0.82rem;color:#a1a1aa;">
                    Sin cambios: ${d.sin_cambios.join(' · ')}</div>`;
            }

            if (d.configuracion_general && d.configuracion_general.length) {
                html += `<div style="margin-bottom:1rem;font-size:0.82rem;">
                    <strong>Configuración general:</strong>
                    <ul style="margin:0.2rem 0 0 1.2rem;">${_listaCambios(d.configuracion_general)}</ul></div>`;
            }

            const env = d.entorno_a_revisar || {};
            const hayEnv = (env.faltantes || []).length || (env.distintas || []).length
                        || (env.secretas_faltantes || []).length;
            if (hayEnv) {
                // El import no puede escribir el .env: solo avisa. Un servidor con
                // la misma configuración en base y distinto entorno se comporta
                // distinto, y eso ya pasó con WEBHOOK_RATE_LIMIT_PER_MIN.
                let e = '<strong>Revisar el .env de este servidor.</strong> Estas variables no se '
                      + 'importan, hay que ajustarlas a mano:<ul style="margin:0.4rem 0 0 1.2rem;">';
                for (const f of env.faltantes || [])
                    e += `<li><strong>${f.variable}</strong> no está definida acá (en el respaldo valía ${f.valor_en_el_respaldo})</li>`;
                for (const f of env.distintas || [])
                    e += `<li><strong>${f.variable}</strong>: acá vale ${f.valor_en_este_servidor}, en el respaldo ${f.valor_en_el_respaldo}</li>`;
                for (const s of env.secretas_faltantes || [])
                    e += `<li><strong>${s}</strong> no está definida acá</li>`;
                html += _cajaImport('aviso', e + '</ul>');
            }

            const nadaQueHacer = !d.nuevos.length && !d.actualizados.length
                              && !(d.configuracion_general || []).length;
            if (nadaQueHacer) {
                html += _cajaImport('ok', 'No hay nada para aplicar: la configuración ya coincide con el respaldo.');
            } else {
                html += `<div style="margin-top:1rem;padding-top:1rem;border-top:1px solid var(--color-gray);">
                    <p style="font-size:0.82rem;margin:0 0 0.6rem 0;">
                      Para aplicarlo, escribí <strong>IMPORTAR</strong>. Las contraseñas ya cargadas
                      no se tocan. Si algo falla, se deshace todo.</p>
                    <div style="display:flex;gap:0.6rem;align-items:center;flex-wrap:wrap;">
                      <input type="text" id="import-confirmacion" placeholder="IMPORTAR"
                             style="padding:0.5rem;border-radius:4px;background:var(--color-gray);
                                    color:white;border:none;width:160px;">
                      <button class="btn-save" onclick="aplicarImportConfiguracion(${sobrescribir})"
                              style="background:#EF4444;color:white;">Aplicar respaldo</button>
                    </div></div>`;
            }
            return html;
        }

        async function aplicarImportConfiguracion(sobrescribir) {
            const confirmacion = (document.getElementById('import-confirmacion') || {}).value || '';
            const salida = document.getElementById('import-resultado');

            try {
                const res = await fetch('/api/config/import', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ contenido: _yamlDeImport, sobrescribir, confirmacion })
                });
                const data = await res.json();
                if (!res.ok) {
                    salida.innerHTML += _cajaImport('error', data.detail);
                    return;
                }

                let html = `<h3 style="margin:0 0 0.5rem 0;font-size:1rem;color:#10B981;">
                    Respaldo aplicado</h3><p style="font-size:0.85rem;">${data.resumen}</p>`;
                if (data.creados.length)
                    html += `<p style="font-size:0.82rem;">Creados: ${data.creados.join(' · ')}</p>`;
                if (data.actualizados.length)
                    html += `<p style="font-size:0.82rem;">Actualizados: ${data.actualizados.join(' · ')}</p>`;
                if (data.credenciales_a_cargar && data.credenciales_a_cargar.length) {
                    let c = '<strong>Falta cargar las contraseñas.</strong> Estas integraciones no van '
                          + 'a autenticar hasta que las cargues en Configuración de Proveedores:'
                          + '<ul style="margin:0.4rem 0 0 1.2rem;">';
                    for (const x of data.credenciales_a_cargar)
                        c += `<li><strong>${x.proveedor}</strong>: ${x.faltan.join(' · ')}</li>`;
                    html += _cajaImport('aviso', c + '</ul>');
                }
                salida.innerHTML = html;

                loadConfig();
                cargarPrecedencia();
            } catch (e) {
                salida.innerHTML += _cajaImport('error', 'Error de conexión al aplicar el respaldo.');
                console.error(e);
            }
        }

        // ─── Qué valor manda: panel o .env ──────────────────────────────────

        function _filaPrecedencia(nombre, vigente, origen, enPanel, enEntorno) {
            const color = origen === 'panel' ? '#10B981'
                        : origen.startsWith('entorno') ? 'var(--color-yellow)' : '#a1a1aa';
            const fmt = (v) => (v === null || v === undefined || v === '') ? '—' : v;
            return `<tr>
                <td>${nombre}</td>
                <td class="num" style="font-weight:600;">${fmt(vigente)}</td>
                <td style="color:${color};">${origen}</td>
                <td class="num">${fmt(enPanel)}</td>
                <td class="num">${fmt(enEntorno)}</td></tr>`;
        }

        async function cargarPrecedencia() {
            const cont = document.getElementById('precedencia-contenedor');
            if (!cont) return;
            try {
                const res = await fetch('/api/config/precedencia');
                if (!res.ok) throw new Error('respuesta ' + res.status);
                const d = await res.json();

                let filas = '';
                // Solo proveedores PUSH: el backend ya filtra los PULL, que no
                // tienen webhook donde aplicar este límite.
                for (const p of d.limite_push.por_proveedor)
                    filas += _filaPrecedencia(`Límite de recepción — ${p.proveedor}`,
                                              p.vigente + ' req/min',
                                              p.origen, p.en_panel, p.en_entorno);
                if (!d.limite_push.por_proveedor.length)
                    filas += `<tr><td colspan="5" style="color:#6b7280;">
                        Ningún proveedor PUSH configurado: el límite de recepción no aplica.</td></tr>`;
                const t = d.liberacion_tanda;
                filas += _filaPrecedencia('Liberación por tanda', t.vigente + ' eventos',
                                          t.origen, t.en_panel, t.en_entorno);
                filas += _filaPrecedencia('Modo de ejecución', d.app_env.vigente,
                                          d.app_env.origen, null, d.app_env.vigente);

                let aviso = '';
                if (d.modo_simulado.fuerza_simulado_global) {
                    aviso = _cajaImport('aviso',
                        '<strong>RC_USE_MOCK=True en el .env.</strong> Ningún proveedor está '
                      + 'despachando a Recurso Confiable, sin importar lo que diga el panel. '
                      + 'Es el único caso donde el entorno pisa la configuración por proveedor.');
                }

                cont.innerHTML = `
                    <div style="overflow-x:auto;">
                    <table class="inventario-tabla">
                      <thead><tr>
                        <th>Parámetro</th><th class="num">Vigente</th><th>De dónde sale</th>
                        <th class="num">En el panel</th><th class="num">En el .env</th>
                      </tr></thead>
                      <tbody>${filas}</tbody>
                    </table></div>
                    <div style="font-size:0.72rem;color:#6b7280;margin-top:0.5rem;">
                      Precedencia: ${d.limite_push.precedencia}. Lo definido para un proveedor
                      pisa a lo general, por eso el panel gana sobre el .env en estos parámetros.
                    </div>${aviso}`;
            } catch (e) {
                cont.innerHTML = '<div style="color:#a1a1aa;font-size:0.85rem;">No se pudo consultar la precedencia.</div>';
                console.warn('Precedencia:', e);
            }
        }

        // ─── Inventario de datos en disco ───────────────────────────────────
        // Se muestra arriba de los controles de descarga: la pregunta útil es
        // "¿qué tengo y desde cuándo?", no "¿qué está por vencer?". Lo segundo
        // depende de mirar el panel en el momento justo; esto se contesta
        // siempre. El backend cachea 60 s, así que pedirlo al abrir la vista
        // no cuesta un recorrido de disco cada vez.

        function _formatearBytes(bytes) {
            if (!bytes) return '0 B';
            const unidades = ['B', 'KB', 'MB', 'GB', 'TB'];
            const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), unidades.length - 1);
            const valor = bytes / Math.pow(1024, i);
            return `${valor.toFixed(valor >= 100 || i === 0 ? 0 : 1)} ${unidades[i]}`;
        }

        function _celdaInventario(parte, primeraDelGrupo) {
            const sep = primeraDelGrupo ? ' sep' : '';
            if (!parte) {
                return `<td class="vacio${sep}">sin datos</td>
                        <td class="num">—</td>
                        <td class="num">—</td>`;
            }
            // Días con datos vs rango calendario. Cuando no coinciden hay
            // faltantes en el medio: un corte de ingesta, un proveedor que dejó
            // de mandar. Verlo acá evita pedir un rango y creer que salió vacío
            // por un error de la descarga.
            const huecos = parte.dias_rango > parte.dias_con_datos;
            const dias = huecos
                ? `<span style="color: var(--color-yellow);" title="Faltan ${parte.dias_rango - parte.dias_con_datos} día(s) sin datos dentro del rango">${parte.dias_con_datos} de ${parte.dias_rango}</span>`
                : `${parte.dias_con_datos}`;
            return `<td class="rango${sep}">${parte.desde} → ${parte.hasta}</td>
                    <td class="num">${dias}</td>
                    <td class="num">${_formatearBytes(parte.bytes)}</td>`;
        }

        async function cargarInventarioDeDatos() {
            const cont = document.getElementById('inventario-contenedor');
            if (!cont) return;
            try {
                const res = await fetch('/api/export/inventario');
                if (!res.ok) throw new Error('respuesta ' + res.status);
                const data = await res.json();

                if (!data.filas.length) {
                    cont.innerHTML = '<div style="color:#a1a1aa; font-size:0.85rem;">Todavía no hay archivos guardados en disco.</div>';
                    return;
                }

                const filas = data.filas.map(f => `
                    <tr>
                        <td style="font-weight:600; white-space:nowrap;">${f.provider.toUpperCase()} / ${f.env.toUpperCase()}</td>
                        ${_celdaInventario(f.crudos, true)}
                        ${_celdaInventario(f.enviados, true)}
                    </tr>`).join('');

                cont.innerHTML = `
                    <table class="inventario-tabla">
                        <thead>
                            <tr>
                                <th rowspan="2">Proveedor / Entorno</th>
                                <th colspan="3" class="grupo-crudos sep">Crudos del AVL</th>
                                <th colspan="3" class="grupo-enviados sep">Enviado a RC</th>
                            </tr>
                            <tr>
                                <th class="rango sep">Rango</th><th class="num">Días</th><th class="num">Tamaño</th>
                                <th class="rango sep">Rango</th><th class="num">Días</th><th class="num">Tamaño</th>
                            </tr>
                        </thead>
                        <tbody>${filas}</tbody>
                    </table>
                    <div style="font-size:0.72rem; color:#6b7280; margin-top:0.5rem;">
                        Retención vigente: crudos ${data.audit_retention_days} días ·
                        enviado a RC ${data.processed_retention_days} días.
                        Calculado ${data.calculado.replace('T', ' ')} (se actualiza cada 60 s).
                    </div>`;
            } catch (e) {
                cont.innerHTML = '<div style="color:#a1a1aa; font-size:0.85rem;">No se pudo calcular el inventario.</div>';
                console.warn('Inventario de datos:', e);
            }
        }

        // Refleja bajo cada botón exactamente qué se va a bajar. Los controles
        // están arriba y separados de las dos tarjetas, así que no era evidente
        // que aplicaran a ambas: había que apretar y abrir el archivo para
        // saberlo. Esto lo dice antes.
        function actualizarResumenDescarga() {
            const etiqueta = (sel) => {
                const el = document.getElementById(sel);
                if (!el) return '—';
                return el.options[el.selectedIndex]?.text || el.value;
            };
            const desde = document.getElementById('export-desde')?.value;
            const hasta = document.getElementById('export-hasta')?.value;

            let texto;
            if (!desde || !hasta) {
                texto = 'Elegí un rango de fechas arriba.';
            } else {
                const fechas = desde === hasta
                    ? desde
                    : `${desde} → ${hasta}`;
                texto = `Se descargará: ${etiqueta('export-provider')} · ${etiqueta('export-env')} · ${fechas}`;
            }
            for (const id of ['resumen-crudos', 'resumen-enviados']) {
                const el = document.getElementById(id);
                if (el) el.textContent = texto;
            }
        }

        async function cargarOpcionesDeExportacion() {
            try {
                const res = await fetch('/api/export/opciones');
                if (!res.ok) return;
                const data = await res.json();

                const selProv = document.getElementById('export-provider');
                const selEnv  = document.getElementById('export-env');
                if (!selProv || !selEnv) return;

                const proveedores = [...new Set(data.combinaciones.map(c => c.provider))].sort();
                const entornos    = [...new Set(data.combinaciones.map(c => c.env))].sort();

                const repoblar = (sel, valores) => {
                    const previo = sel.value;
                    sel.innerHTML = '<option value="todos">Todos</option>' +
                        valores.map(v => `<option value="${v}">${v.toUpperCase()}</option>`).join('');
                    if ([...sel.options].some(o => o.value === previo)) sel.value = previo;
                };
                repoblar(selProv, proveedores);
                repoblar(selEnv, entornos);

                const tope = document.getElementById('export-max-dias');
                if (tope) tope.textContent = data.max_dias;

                // Por defecto, el día de hoy: es el rango más chico posible y el
                // que más se pide. Ampliarlo es un clic; achicar una descarga de
                // 20 GB que ya arrancó, no.
                const hoy = new Date().toISOString().slice(0, 10);
                for (const id of ['export-desde', 'export-hasta']) {
                    const el = document.getElementById(id);
                    if (el && !el.value) el.value = hoy;
                }

                actualizarResumenDescarga();
            } catch (e) {
                console.warn('No se pudieron cargar las opciones de exportación:', e);
            }
        }

        async function _lanzarDescarga(ruta) {
            const provider = document.getElementById('export-provider')?.value || 'todos';
            const env      = document.getElementById('export-env')?.value || 'todos';
            const desde    = document.getElementById('export-desde')?.value;
            const hasta    = document.getElementById('export-hasta')?.value;

            if (!desde || !hasta) {
                alert('Elegí un rango de fechas: son obligatorias.');
                return;
            }

            const params = new URLSearchParams({ provider, env, desde, hasta });
            const qs = params.toString();

            // Se valida primero con un endpoint barato, para poder mostrar el
            // motivo del rechazo. Navegar directo abriría una pestaña con un
            // JSON críptico en vez de decir qué pasó.
            try {
                const chequeo = await fetch(`/api/export/validar?${qs}`);
                if (!chequeo.ok) {
                    const detalle = await chequeo.json().catch(() => null);
                    alert(detalle?.detail || 'El rango pedido no es válido.');
                    return;
                }
            } catch (e) {
                console.warn('No se pudo validar el rango antes de descargar:', e);
            }

            window.location.href = `${ruta}?${qs}`;
        }

        function descargarCrudos()   { _lanzarDescarga('/api/export/crudos'); }
        function descargarEnviados() { _lanzarDescarga('/api/export/enviados'); }

        async function toggleProcessedLogs(enabled) {
            try {
                const res = await fetch('/api/config/processed-logs-toggle', {
                    method: 'PUT',
                    headers: {'Content-Type': 'application/json'},
                    body: JSON.stringify({ enabled: enabled })
                });
                if(res.ok) {
                    const data = await res.json();
                    alert(data.message);
                } else {
                    const err = await res.json();
                    alert('Error: ' + err.detail);
                    // Revert toggle
                    document.getElementById('processed-logs-toggle').checked = !enabled;
                }
            } catch(e) {
                alert('Error de conexión al cambiar el switch');
                document.getElementById('processed-logs-toggle').checked = !enabled;
            }
        }

        function validatePurgeForm() {
            const confirmText = document.getElementById('purge-confirm-text').value;
            const password = document.getElementById('purge-password').value;
            const btn = document.getElementById('btn-purge-now');
            
            if(confirmText === 'PURGAR' && password.trim() !== '') {
                btn.disabled = false;
                btn.style.opacity = '1';
                btn.style.cursor = 'pointer';
            } else {
                btn.disabled = true;
                btn.style.opacity = '0.5';
                btn.style.cursor = 'not-allowed';
            }
        }

        async function executePurge() {
            const category = document.querySelector('input[name="purge-category"]:checked').value;
            const days = parseInt(document.getElementById('purge-days').value);
            const confirmText = document.getElementById('purge-confirm-text').value;
            const password = document.getElementById('purge-password').value;
            
            if(days < 7) {
                alert('El mínimo de días es 7');
                return;
            }
            
            if(!window.confirm(`⚠️ Esto borrará permanentemente los logs anteriores a ${days} días.\n\n¿Continuar?`)) {
                return;
            }
            
            try {
                const res = await fetch('/api/config/purge-logs', {
                    method: 'POST',
                    headers: {'Content-Type': 'application/json'},
                    body: JSON.stringify({
                        category: category,
                        days: days,
                        confirm_text: confirmText,
                        admin_password: password
                    })
                });
                
                if(res.ok) {
                    const data = await res.json();
                    const mbytes = (data.freed_bytes / (1024*1024)).toFixed(2);
                    alert(`Purgados ${data.deleted_files} archivos, ${mbytes} MB liberados`);
                    
                    const auditLog = document.getElementById('purge-audit-log');
                    const now = _fechaHora(new Date());
                    auditLog.innerHTML = `Última purga: ${now} | Categoría: ${category} | Archivos: ${data.deleted_files} | Liberado: ${mbytes} MB`;
                    auditLog.style.display = 'block';
                    
                    document.getElementById('purge-confirm-text').value = '';
                    document.getElementById('purge-password').value = '';
                    validatePurgeForm();
                } else {
                    const err = await res.json();
                    alert('Error: ' + err.detail);
                }
            } catch(e) {
                alert('Error de conexión en purga');
            }
        }

        // ─── Seguridad del panel: verificación en dos pasos (v1.9.12) ──────

        const _SEG_INPUT = 'padding:0.5rem; border-radius:4px; background:var(--color-gray); color:white; border:none;';

        async function _segPedir(url, metodo, cuerpo) {
            const opciones = { method: metodo, headers: { 'Content-Type': 'application/json' }, cache: 'no-store' };
            if (cuerpo !== undefined) opciones.body = JSON.stringify(cuerpo);
            const res = await fetch(url, opciones);
            let datos = {};
            try { datos = await res.json(); } catch (e) { /* sin cuerpo */ }
            if (!res.ok) {
                const detalle = typeof datos.detail === 'string' ? datos.detail : `Error ${res.status}`;
                throw new Error(detalle);
            }
            return datos;
        }

        function _segMensaje(id, tipo, texto) {
            const el = document.getElementById(id);
            if (el) el.innerHTML = texto ? _cajaImport(tipo, _escapeHtml(texto)) : '';
        }

        async function cargarSeguridad() {
            const cont = document.getElementById('seguridad-contenedor');
            if (!cont) return;
            try {
                const d = await _segPedir('/api/seguridad/dos-pasos/estado', 'GET');
                cont.innerHTML = d.activo ? _segHtmlActiva(d) : _segHtmlInactiva(d);
            } catch (e) {
                cont.innerHTML = _cajaImport('error', 'No se pudo consultar el estado: ' + _escapeHtml(e.message));
            }
        }

        function _segHtmlInactiva(d) {
            let html = `<div style="font-size:0.9rem; margin-bottom:0.75rem;">Estado:
                <strong style="color:#a1a1aa;">desactivada</strong> — el panel pide solo la contraseña.</div>`;
            if (!d.puede_activar) {
                return html + _cajaImport('aviso', _escapeHtml(d.motivo_no_puede || 'No se puede activar.'));
            }
            return html + `
                <div style="display:flex; flex-wrap:wrap; gap:0.75rem; align-items:flex-end;">
                    <label style="font-size:0.8rem;">Tu contraseña del panel<br>
                        <input type="password" id="seg-pass-alta" autocomplete="current-password" style="${_SEG_INPUT} width:220px;"></label>
                    <button class="btn-save" onclick="seguridadIniciar()" style="background:#10B981; color:white;">
                        Activar verificación en dos pasos</button>
                </div>
                <div id="seg-msg" style="margin-top:0.75rem;"></div>`;
        }

        function _segHtmlActiva(d) {
            const pocos = d.codigos_restantes <= 3;
            const bloqueo = d.bloqueado_seg
                ? `<br><span style="color:#EF4444;">Verificación bloqueada por códigos incorrectos (faltan ${Math.ceil(d.bloqueado_seg / 60)} min).</span>`
                : '';
            return `
                <div style="font-size:0.9rem; line-height:1.7;">
                    Estado: <strong style="color:#10B981;">activa</strong> desde ${_escapeHtml(_fechaHora(d.activado_en))}<br>
                    Códigos de recuperación sin usar:
                    <strong style="color:${pocos ? 'var(--color-yellow)' : 'inherit'};">${d.codigos_restantes} de 10</strong>
                    ${pocos ? ' — generá códigos nuevos antes de quedarte sin ninguno.' : ''}
                    ${bloqueo}
                </div>

                <div style="display:flex; flex-wrap:wrap; gap:0.75rem; align-items:flex-end; margin-top:1rem;">
                    <label style="font-size:0.8rem;">Duración de la sesión (horas, ${d.duracion_min} a ${d.duracion_max})<br>
                        <input type="number" id="seg-duracion" min="${d.duracion_min}" max="${d.duracion_max}" value="${d.duracion_horas}" style="${_SEG_INPUT} width:100px;"></label>
                    <button class="btn-save" onclick="seguridadGuardarDuracion()">Guardar duración</button>
                    <span style="font-size:0.75rem; color:#a1a1aa;">Vale para las sesiones que se abran desde ahora.</span>
                </div>

                <div style="display:flex; flex-wrap:wrap; gap:0.75rem; margin-top:1rem;">
                    <button class="btn-save" onclick="seguridadCerrarEsta()">Cerrar esta sesión</button>
                    <button class="btn-save" onclick="seguridadCerrarTodas()" style="background:var(--color-yellow); color:#111;">
                        Cerrar todas las sesiones</button>
                </div>

                <div style="display:flex; flex-wrap:wrap; gap:0.75rem; align-items:flex-end; margin-top:1.25rem;">
                    <label style="font-size:0.8rem;">Código actual de la aplicación<br>
                        <input type="text" id="seg-codigo-recuperacion" inputmode="numeric" autocomplete="one-time-code" maxlength="6" style="${_SEG_INPUT} width:120px;"></label>
                    <button class="btn-save" onclick="seguridadNuevosCodigos()" style="background:#6366F1; color:white;">
                        Generar nuevos códigos de recuperación</button>
                </div>

                <div style="border:1px solid var(--color-red); border-radius:8px; padding:1rem; margin-top:1.25rem;">
                    <div style="font-weight:600; margin-bottom:0.5rem;">Desactivar la verificación en dos pasos</div>
                    <div style="display:flex; flex-wrap:wrap; gap:0.75rem; align-items:flex-end;">
                        <label style="font-size:0.8rem;">Contraseña del panel<br>
                            <input type="password" id="seg-pass-baja" autocomplete="current-password" style="${_SEG_INPUT} width:200px;"></label>
                        <label style="font-size:0.8rem;">Código actual o de recuperación<br>
                            <input type="text" id="seg-codigo-baja" autocomplete="one-time-code" maxlength="12" style="${_SEG_INPUT} width:160px;"></label>
                        <button class="btn-save" onclick="seguridadDesactivar()" style="background:var(--color-red); color:white;">Desactivar</button>
                    </div>
                </div>
                <div id="seg-msg" style="margin-top:0.75rem;"></div>`;
        }

        async function seguridadIniciar() {
            const alta = document.getElementById('seguridad-alta');
            const pass = document.getElementById('seg-pass-alta');
            try {
                const d = await _segPedir('/api/seguridad/dos-pasos/iniciar', 'POST', { password: pass ? pass.value : '' });
                if (pass) pass.value = '';
                _segMensaje('seg-msg', '', '');
                const secretoLegible = d.secreto.replace(/(.{4})/g, '$1 ').trim();
                alta.innerHTML = `
                    <div class="donde-card" style="max-width:640px;">
                        <h3 style="margin-top:0;">1. Escaneá el código con la aplicación</h3>
                        <div style="display:flex; flex-wrap:wrap; gap:1.25rem; align-items:flex-start;">
                            <div style="background:#fff; padding:6px; border-radius:6px; line-height:0;">${d.qr_svg}</div>
                            <div style="font-size:0.82rem; line-height:1.6; flex:1; min-width:220px;">
                                ¿No podés escanear? Cargalo a mano en la aplicación:<br>
                                <code id="seg-secreto" style="font-size:0.9rem; word-break:break-all;">${_escapeHtml(secretoLegible)}</code><br>
                                Tipo: basado en tiempo · 6 dígitos · 30 segundos.<br>
                                <span style="color:#a1a1aa;">Este alta vence en ${Math.round(d.vence_en_seg / 60)} minutos.</span>
                            </div>
                        </div>
                        <h3>2. Escribí el código que muestra la aplicación</h3>
                        <div style="display:flex; gap:0.75rem; align-items:center; flex-wrap:wrap;">
                            <input type="text" id="seg-codigo-alta" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="123456" style="${_SEG_INPUT} width:140px; font-size:1.1rem; letter-spacing:0.2em;">
                            <button class="btn-save" onclick="seguridadConfirmar()" style="background:#10B981; color:white;">Confirmar y activar</button>
                        </div>
                        <div id="seg-msg-alta" style="margin-top:0.75rem;"></div>
                        <div style="font-size:0.75rem; color:#a1a1aa; margin-top:0.75rem;">
                            Hasta que confirmes, la verificación sigue apagada: no cambia nada.</div>
                    </div>`;
                document.getElementById('seg-codigo-alta').focus();
            } catch (e) {
                _segMensaje('seg-msg', 'error', e.message);
            }
        }

        async function seguridadConfirmar() {
            const campo = document.getElementById('seg-codigo-alta');
            try {
                const d = await _segPedir('/api/seguridad/dos-pasos/confirmar', 'POST', { codigo: campo.value });
                document.getElementById('seguridad-alta').innerHTML = '';
                document.body.dataset.dosPasos = '1';
                _segMostrarCodigos(d.codigos_recuperacion,
                    'Verificación en dos pasos ACTIVADA. Guardá estos códigos de recuperación');
                cargarSeguridad();
            } catch (e) {
                _segMensaje('seg-msg-alta', 'error', e.message);
            }
        }

        let _segUltimosCodigos = [];

        function _segMostrarCodigos(codigos, titulo) {
            _segUltimosCodigos = codigos.slice();
            const lista = codigos.map(c => `<code style="font-size:1rem; padding:0.2rem 0.4rem;">${_escapeHtml(c)}</code>`).join('');
            document.getElementById('seguridad-codigos').innerHTML = `
                <div class="donde-aviso">
                    <strong>${_escapeHtml(titulo)}.</strong><br>
                    Se muestran <em>una sola vez</em>. Cada uno sirve para entrar una vez sin el teléfono
                    (por ejemplo, si lo perdés o lo cambiás). Guardalos fuera de esta computadora.
                    <div style="display:grid; grid-template-columns:repeat(auto-fill, minmax(120px, 1fr)); gap:0.5rem; margin:0.9rem 0;">${lista}</div>
                    <div style="display:flex; gap:0.75rem; flex-wrap:wrap;">
                        <button class="btn-save" onclick="seguridadDescargarCodigos()">Descargar como .txt</button>
                        <button class="btn-save" onclick="seguridadOcultarCodigos()" style="background:#374151; color:white;">Ya los guardé</button>
                    </div>
                </div>`;
        }

        function seguridadDescargarCodigos() {
            if (!_segUltimosCodigos.length) return;
            const texto = 'Códigos de recuperación — Hub Assistcargo\r\n'
                + 'Generados: ' + _fechaHora(new Date()) + '\r\n'
                + 'Cada código sirve UNA sola vez. Los anteriores ya no valen.\r\n\r\n'
                + _segUltimosCodigos.join('\r\n') + '\r\n';
            const url = URL.createObjectURL(new Blob([texto], { type: 'text/plain;charset=utf-8' }));
            const a = document.createElement('a');
            a.href = url;
            a.download = 'codigos-recuperacion-hub.txt';
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
        }

        function seguridadOcultarCodigos() {
            _segUltimosCodigos = [];
            document.getElementById('seguridad-codigos').innerHTML = '';
        }

        async function seguridadGuardarDuracion() {
            const horas = parseInt(document.getElementById('seg-duracion').value, 10);
            try {
                const d = await _segPedir('/api/seguridad/dos-pasos/duracion', 'PUT', { horas });
                _segMensaje('seg-msg', 'ok', `Listo: las sesiones nuevas duran ${d.duracion_horas} h.`);
            } catch (e) {
                _segMensaje('seg-msg', 'error', e.message);
            }
        }

        async function seguridadCerrarEsta() {
            try {
                await _segPedir('/auth/salir', 'POST');
                window.location.href = '/dashboard';
            } catch (e) {
                _segMensaje('seg-msg', 'error', e.message);
            }
        }

        async function seguridadCerrarTodas() {
            if (!confirm('Se cierran TODAS las sesiones del panel, también esta. Cada navegador va a tener '
                       + 'que escribir un código de nuevo. ¿Seguir?')) return;
            try {
                await _segPedir('/api/seguridad/dos-pasos/cerrar-todas', 'POST');
                window.location.href = '/dashboard';
            } catch (e) {
                _segMensaje('seg-msg', 'error', e.message);
            }
        }

        async function seguridadNuevosCodigos() {
            const campo = document.getElementById('seg-codigo-recuperacion');
            if (!confirm('Los códigos de recuperación actuales dejan de valer. ¿Generar nuevos?')) return;
            try {
                const d = await _segPedir('/api/seguridad/dos-pasos/recuperacion', 'POST', { codigo: campo.value });
                campo.value = '';
                _segMostrarCodigos(d.codigos_recuperacion, 'Códigos de recuperación NUEVOS (los anteriores ya no valen)');
                cargarSeguridad();
            } catch (e) {
                _segMensaje('seg-msg', 'error', e.message);
            }
        }

        async function seguridadDesactivar() {
            const pass = document.getElementById('seg-pass-baja');
            const codigo = document.getElementById('seg-codigo-baja');
            if (!confirm('El panel vuelve a pedir solo la contraseña. ¿Desactivar la verificación en dos pasos?')) return;
            try {
                await _segPedir('/api/seguridad/dos-pasos/desactivar', 'POST', { password: pass.value, codigo: codigo.value });
                document.body.dataset.dosPasos = '0';
                seguridadOcultarCodigos();
                cargarSeguridad();
            } catch (e) {
                if (pass) pass.value = '';
                _segMensaje('seg-msg', 'error', e.message);
            }
        }

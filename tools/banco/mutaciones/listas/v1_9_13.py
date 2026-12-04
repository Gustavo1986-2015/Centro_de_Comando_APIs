"""
Mutaciones de v1.9.13: cada regla nueva (B, C, D, E), rota a propósito, tiene
que hacer fallar los tests que la cubren (-k sobre tests/).

Uso: python tools/banco/mutaciones/mutaciones.py <worktree> tools/banco/mutaciones/listas/v1_9_13.py
"""
PV = "app/core/posicion_vinculada.py"
AS = "app/core/alertas_sin_posicion.py"
API = "app/api/routers/alertas_sin_posicion_api.py"
MO = "app/providers/tive/modulo.py"
ES = "app/providers/tive/estado.py"
DW = "app/api/routers/dynamic_webhook.py"
SQ = "app/core/sqlite_queue.py"
DB = "app/api/routers/dashboard.py"
JS = "frontend/static/dashboard.js"
DP = "app/tools/desactivar_dos_pasos.py"

T_D = "test_posicion_tracker_v1913"
T_B = "test_alertas_sin_posicion_v1913"

MUTACIONES = [
    # ── D. Mecanismo genérico ───────────────────────────────────────────
    ("D: ventana exclusiva en el borde", PV,
     "    if distancia <= ventana_min * 60:\n",
     "    if distancia < ventana_min * 60:\n",
     "test_ventana_de_30_minutos"),
    ("D: sin ventana (cualquier lectura sirve)", PV,
     "    if distancia <= ventana_min * 60:\n",
     "    if True:\n",
     "test_ventana_de_30_minutos or sin_lectura_en_la_ventana"),
    ("D: en el empate gana la posterior", PV,
     "                                            l.momento > momento))\n",
     "                                            l.momento < momento))\n",
     "test_empate_gana_la_anterior"),
    ("D: gana la primera, no la más cercana", PV,
     "    mas_cercana = min(reales, key=lambda l: (abs((l.momento - momento).total_seconds()),\n"
     "                                            l.momento > momento))\n",
     "    mas_cercana = reales[0]\n",
     "test_gana_la_mas_cercana"),
    ("D: el 0,0 cuenta como lectura", PV,
     "if l.lat is not None and l.lon is not None and not (l.lat == 0 and l.lon == 0)]\n",
     "if l.lat is not None and l.lon is not None]\n",
     "test_una_lectura_en_cero_cero_no_cuenta or test_resolver_ignora_lecturas"),
    ("D: velocidad calculada en vez de 1", PV,
     "    evento.speed = float(VELOCIDAD_NO_CALCULADA)\n",
     "    evento.speed = 0.0\n",
     "test_con_la_velocidad_encendida or test_cableado_hasta_el_sobre_soap"),
    ("D: no deja registro de dónde salió", PV,
     "    evento.posicion_origen = origen\n",
     "    evento.posicion_origen = None\n",
     f"{T_D} and (fixture_real or cableado)"),
    ("D: aplica una resolución no usada", PV,
     "    if not resolucion.usada:\n        raise ValueError",
     "    if False:\n        raise ValueError",
     "test_resolver_sin_vinculado_y_aplicar_solo_si_se_uso"),

    # ── D. Tive: memoria, padre y cableado ──────────────────────────────
    ("D: un tramo de contenedor cuenta como lectura", MO,
     "    if metodo and metodo.lower() == METODO_MARITIMO:\n        return\n    lat = _numero(",
     "    lat = _numero(",
     "test_una_lectura_de_contenedor_no_cuenta"),
    ("D: la memoria solo con los interruptores encendidos", MO,
     "    _memorizar_posicion_tracker(env, payload, ingest_id)\n\n    opciones = opciones_efectivas(module_options)\n",
     "    opciones = opciones_efectivas(module_options)\n    if opciones['posiciones_equipos']:\n"
     "        _memorizar_posicion_tracker(env, payload, ingest_id)\n",
     "test_la_memoria_se_llena_con_los_interruptores_apagados"),
    ("D: ignora ParentDeviceId", MO,
     "    if padre:\n        return vinculado(padre, \"ParentDeviceId\")\n",
     "",
     "test_padre_desde_parent_device_id"),
    ("D: Shipment.DeviceId sin validar IMEI", MO,
     "    principal = _imei(envio.get(\"DeviceId\"))\n",
     "    principal = envio.get(\"DeviceId\")\n",
     "test_padre or test_varios_trackers or test_un_shipment_device_id"),
    ("D: con varios trackers toma el primero", MO,
     "    if len(imeis) == 1:\n",
     "    if len(imeis) >= 1:\n",
     "test_varios_trackers_sin_padre_declarado_no_hay_posicion"),
    ("D: el tracker sin posición también toma una", MO,
     "    return bool(device_id) and not device_id.isdigit() and _sin_posicion(payload)\n",
     "    return bool(device_id) and _sin_posicion(payload)\n",
     "test_el_tracker_sin_posicion_nunca_toma_la_de_nadie"),
    ("D: el interruptor no se respeta", MO,
     "    if opciones[\"posicion_padre_sellos\"] and _califica_posicion_del_tracker(payload):\n",
     "    if _califica_posicion_del_tracker(payload):\n",
     "test_apagado_es_v1912"),
    ("D: apagado por defecto", MO,
     "    \"posicion_padre_sellos\": True,\n}\n",
     "    \"posicion_padre_sellos\": False,\n}\n",
     "test_por_defecto_encendido or fixture_real"),
    ("D: la ventana configurada no se usa", MO,
     "lecturas, opciones[\"ventana_posicion_padre_min\"])\n",
     "lecturas, 30)\n",
     "test_se_respeta_la_ventana_configurada or test_ventana_ancha_configurada"),
    ("D: el sello entra al historial de velocidad", MO,
     "        if resolucion is not None and resolucion.usada:\n"
     "            # Velocidad 1 con su detalle, ya puestos: la posición es de otro\n"
     "            # equipo y no entra a ningún historial.\n"
     "            pass\n"
     "        elif resultado_velocidad is not None:\n",
     "        if resultado_velocidad is not None:\n",
     "test_con_la_velocidad_encendida_va_1_y_no_entra_al_historial"),
    ("D: un duplicado repite la línea", MO,
     "        if estado.registrar_o_duplicado(env, claves, ingest_id):\n"
     "            _descartar(env, motivo_dup[0], motivo_dup[1], payload)\n"
     "            continue\n",
     "        if estado.registrar_o_duplicado(env, claves, ingest_id):\n"
     "            _descartar(env, motivo_dup[0], motivo_dup[1], payload)\n"
     "            if resolucion is not None:\n"
     "                _linea_posicion_del_tracker(env, resolucion, evento)\n"
     "            continue\n",
     "test_un_duplicado_no_repite_la_linea"),
    ("D: sin tope de 20 lecturas por tracker", ES,
     "        con.execute(\n"
     "            \"DELETE FROM posiciones_trackers WHERE imei = ? AND momento NOT IN (\"\n",
     "        False and con.execute(\n"
     "            \"DELETE FROM posiciones_trackers WHERE imei = ? AND momento NOT IN (\"\n",
     "test_la_memoria_guarda_las_20_mas_recientes_por_tracker"),
    ("D: posicion_origen no se guarda en la cola", DW,
     "                posicion_origen=_posicion_origen(canonical_event),\n",
     "                posicion_origen=None,\n",
     "test_cableado_hasta_el_sobre_soap_rc_payload_y_posicion_origen"),
    ("D: la red de seguridad no guarda posicion_origen", DW,
     "                \"posicion_origen\": _posicion_origen(ev),\n",
     "                \"posicion_origen\": None,\n",
     "test_cableado_la_red_de_seguridad_tambien_guarda_posicion_origen"),
    ("D: el panel no marca la posición del tracker", JS,
     "            if (ev.posicion_origen) {\n                return `<div><span class=\"etiqueta-posicion-vinculada\"",
     "            if (false) {\n                return `<div><span class=\"etiqueta-posicion-vinculada\"",
     "test_cableado_el_panel_muestra_la_posicion_del_tracker_js_real"),

    # ── B. Alertas sin posición ─────────────────────────────────────────
    ("B: sin código no cuenta como '1'", AS,
     "    return str(getattr(fila, \"code\", None) or CODIGO_SIN_DECLARAR)\n",
     "    return str(getattr(fila, \"code\", None))\n",
     "test_clasificacion_modulo_dedicado or test_clasificacion_schmitz"),
    ("B: el Studio no usa su código base", AS,
     "    esquema = mapping_schema if isinstance(mapping_schema, dict) else {}\n    return {get_base_code(esquema)}\n",
     "    return {CODIGO_SIN_DECLARAR}\n",
     "test_codigos_de_posicion_por_camino or test_clasificacion_integracion_del_studio"),
    ("B: el módulo dedicado no usa el suyo", AS,
     "        return {str(getattr(modulo, \"CODIGO_POSICION\", CODIGO_SIN_DECLARAR))}\n",
     "        return {\"Standard\"}\n",
     "test_codigos_de_posicion_por_camino or test_clasificacion_modulo_dedicado"),
    ("B: una posición sin coordenadas cuenta como alerta", AS,
     "    return sin_coordenadas(fila) and codigo_enviado(fila) not in codigos_posicion\n",
     "    return sin_coordenadas(fila)\n",
     f"{T_B} and (clasificacion or posicion_sin_coordenadas or test_api_lista)"),
    ("B: no avisa al encolar", AS,
     "                logger.warning(f\"{_prefijo(provider, env)} Alerta SIN POSICIÓN: {texto_evento(ev)} — \"\n",
     "                logger.debug(f\"{_prefijo(provider, env)} Alerta SIN POSICIÓN: {texto_evento(ev)} — \"\n",
     "test_consola_warning_al_encolar"),
    ("B: el aviso de encolado no se llama", DW,
     "    alertas_sin_posicion.avisar_encoladas(provider_name, env, canonical_events)\n",
     "",
     "test_consola_warning_al_encolar"),
    ("B: la red de seguridad no avisa", DW,
     "        alertas_sin_posicion.avisar_encoladas(provider, env, eventos_lote)\n",
     "        pass\n",
     "test_consola_tambien_desde_la_red_de_seguridad"),
    ("B: no informa el idJob al confirmarse", SQ,
     "        if updates:\n            self._avisar_alertas_sin_posicion(provider, env, updates)\n",
     "",
     "test_consola_warning_al_encolar_y_linea_con_el_idjob or test_consola_en_modo_simulado"),
    ("B: el simulado se informa como enviado", AS,
     "            if estado == \"simulado\":\n",
     "            if False:\n",
     "test_consola_en_modo_simulado_lo_dice"),
    ("B: la API mira más de 24 h", AS,
     "    corte = datetime.now(timezone.utc).replace(tzinfo=None) - timedelta(hours=horas)\n",
     "    corte = datetime.now(timezone.utc).replace(tzinfo=None) - timedelta(hours=horas * 2)\n",
     "test_api_lista_las_de_24_h"),
    ("B: la API no filtra por integración", AS,
     "        if provider and (nombre or \"\").lower() != provider.lower():\n            continue\n",
     "",
     "test_api_filtro_y_horas or test_exportar_csv"),
    ("B: la API sin autenticación", API,
     "                    env: str | None = None, _: HTTPBasicCredentials = Depends(verify_dashboard_auth)):\n",
     "                    env: str | None = None):\n",
     "test_api_pide_autenticacion or test_api_con_dos_pasos"),
    ("B: horas sin límite", API,
     "    if not 1 <= horas <= HORAS_MAXIMO:\n",
     "    if False:\n",
     "test_api_filtro_y_horas"),
    ("B: la exportación no queda en auditoría", API,
     "    log_admin_action(\"export_alertas_sin_posicion\",",
     "    (lambda *a, **k: None)(\"export_alertas_sin_posicion\",",
     "test_exportar_xlsx_y_queda_en_auditoria"),
    ("B: /api/stats no marca la alerta", DB,
     "            \"alerta_sin_posicion\": bool(getattr(ev, 'es_evento', False)) and contrato.es_sin_posicion(ev),\n",
     "            \"alerta_sin_posicion\": False,\n",
     "test_cableado_ultima_actividad_marca_la_alerta_sin_posicion"),
    ("B: la tarjeta no se resalta", JS,
     "            if (tarjeta) tarjeta.classList.toggle('con-alertas', total > 0);\n",
     "",
     "test_cableado_tarjeta_seccion_filtro_y_csv_js_real"),
    ("B: el filtro del panel no filtra", JS,
     "            const alertas = (datos.alertas || []).filter(a => elegido === 'all' || a.integracion === elegido);\n",
     "            const alertas = datos.alertas || [];\n",
     "test_cableado_tarjeta_seccion_filtro_y_csv_js_real"),
    ("B: el CSV no lleva el filtro", JS,
     "            if (elegido && elegido !== 'all') {\n                const [proveedor, entorno] = elegido.split('/');\n",
     "            if (false) {\n                const [proveedor, entorno] = elegido.split('/');\n",
     "test_cableado_tarjeta_seccion_filtro_y_csv_js_real"),
    ("B: la tabla no escapa la patente", JS,
     "                <td style=\"color:var(--color-yellow); font-weight:bold;\">${_escapeHtml(a.patente || 'sin patente')}</td>\n",
     "                <td style=\"color:var(--color-yellow); font-weight:bold;\">${a.patente || 'sin patente'}</td>\n",
     "test_panel_escapa_lo_que_viene_del_proveedor_js_real"),

    # ── C. .env del comando de emergencia ───────────────────────────────
    ("C: pisa lo ya definido", DP,
     "    load_dotenv(ruta, override=False)\n",
     "    load_dotenv(ruta, override=True)\n",
     "test_carga_el_env_sin_pisar_lo_ya_definido or test_las_credenciales_del_entorno_no_se_pisan"),
    ("C: no carga el .env", DP,
     "    hay_env = cargar_env()\n",
     "    hay_env = False\n",
     "test_main_carga_el_env_antes_de_todo"),
]

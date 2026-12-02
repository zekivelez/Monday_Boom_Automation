// api/index.js
// Router principal para la raíz del proyecto en Vercel
import webhookComprasHandler from './webhook.js';
import generarBomHandler from './generar-bom.js';
import ordenCompraHandler from './orden-compra.js';
import listaAlmacenHandler from './lista-almacen.js';
import enviarListaSalidaHandler from './enviar-lista-salida.js';
import { normalizeStr } from '../services/mondayClient.js';
import { BOARD_ORDENES_DE_COMPRA, COLUMN_STATUS_OC } from '../services/ordenCompraService.js';
import { COLUMN_STATUS_ALMACEN } from '../services/listaAlmacenService.js';
import { COLUMN_STATUS_ENVIAR_SALIDA } from '../services/enviarSalidaService.js';

export default async function handler(req, res) {
    // 1. Handshake de Monday (Challenge)
    if (req.body?.challenge) return res.status(200).json({ challenge: req.body.challenge });
    if (req.query?.challenge) return res.status(200).json({ challenge: req.query.challenge });

    const { event } = req.body || {};
    if (event?.isRetry === true && !req.query?.force) {
        console.warn(`[Router]: Ignorando reintento automático de Monday (isRetry: true) para pulseId=${event?.pulseId}.`);
        return res.status(200).json({ message: "Ignorado: reintento automático de Monday (isRetry=true)" });
    }
    const colId = event?.columnId || "";
    const colTitle = normalizeStr(event?.columnTitle || "");
    const boardId = String(event?.boardId || req.body?.boardId || req.query?.boardId || "");

    // Parsear event.value de forma segura (Monday suele enviarlo como string JSON)
    let valObj = event?.value;
    if (typeof valObj === 'string') {
        try { valObj = JSON.parse(valObj); } catch {}
    }
    const statusText = normalizeStr(
        valObj?.label?.text || 
        valObj?.label?.name || 
        event?.label?.text || 
        (typeof event?.value === 'string' && !event?.value.startsWith('{') ? event.value : "")
    );

    console.log(`[Router]: ${req.method} recibido boardId="${boardId}", colId="${colId}", colTitle="${colTitle}", statusText="${statusText}"`);

    // Si es una visita por navegador (GET sin parámetros de evento ni pulseId), responder estado OK
    if (req.method === 'GET' && !event && !req.query?.pulseId && !req.query?.tipo) {
        return res.status(200).json({
            status: 'ok',
            service: 'Transtools Monday Automation Router',
            endpoints: ['/api/orden-compra', '/api/webhook', '/api/generar-bom', '/api/lista-almacen']
        });
    }

    // Si el evento es un cambio de columna de archivo (ej. borraron o subieron un PDF), ignorar de inmediato
    if (colId.startsWith("file_") || event?.columnType === "file") {
        console.log(`[Router]: Cambio en columna de archivo "${colId}", ignorado.`);
        return res.status(200).json({ message: "Ignorado: evento de columna de archivo" });
    }

    // 2. Si el evento corresponde a "ORDEN DE COMPRA" (Tablero 18435123821 o columna color_mm7xx0e8)
    if (
        boardId === BOARD_ORDENES_DE_COMPRA ||
        colId === COLUMN_STATUS_OC ||
        colTitle.includes("estatus de la oc") ||
        (statusText.includes("generad") && !statusText.includes("generar of") && !statusText.includes("generar lista") && !statusText.includes("genarar lista")) ||
        req.query?.tipo === 'oc' ||
        req.query?.tipo === 'orden_compra'
    ) {
        console.log("[Router]: Petición detectada para ORDEN DE COMPRA (GENERADA).");
        return await ordenCompraHandler(req, res);
    }

    // 3. Si el evento corresponde a "ENVIAR LISTAS SALIDAS" (Columna color_mm9nr705 -> poblar tablero 18441666349)
    if (
        colId === COLUMN_STATUS_ENVIAR_SALIDA ||
        colTitle.includes("enviar listas salidas") ||
        statusText === "enviar lista" ||
        req.query?.tipo === 'salida'
    ) {
        console.log("[Router]: Petición detectada para ENVIAR LISTA A GESTIÓN DE SALIDA (18441666349).");
        return await enviarListaSalidaHandler(req, res);
    }

    // 4. Si el evento corresponde a "GENERAR LISTA ALMACEN" (Columna color_mm8zwkgh -> PDF por Submódulo)
    if (
        colId === COLUMN_STATUS_ALMACEN ||
        colTitle.includes("almacen") ||
        statusText.includes("almacen") ||
        statusText.includes("genarar lista") ||
        req.query?.tipo === 'almacen'
    ) {
        console.log("[Router]: Petición detectada para LISTA DE ALMACÉN POR SUBMÓDULO.");
        return await listaAlmacenHandler(req, res);
    }

    // 5. Si el evento corresponde a "GENERAR LISTA" (Lista de Compras)
    if (
        colId === 'color_mm8bdx4x' || 
        (colTitle.includes("lista") && !colTitle.includes("almacen") && !colTitle.includes("salida")) || 
        (statusText.includes("generar lista") && !statusText.includes("almacen")) || 
        req.query?.tipo === 'compras'
    ) {
        console.log("[Router]: Petición detectada para LISTA DE COMPRAS (GENERAR LISTA).");
        return await webhookComprasHandler(req, res);
    }

    // 6. Si el evento corresponde a "GENERAR OF" (BOM de Fabricación para taller)
    if (
        colTitle.includes("of") || 
        colTitle.includes("fabricacion") || 
        statusText.includes("of") || 
        statusText.includes("generar of") || 
        req.query?.tipo === 'bom' ||
        (event?.pulseId && colId && colId !== 'color_mm8bdx4x' && colId !== COLUMN_STATUS_OC && colId !== COLUMN_STATUS_ALMACEN && colId !== COLUMN_STATUS_ENVIAR_SALIDA)
    ) {
        console.log("[Router]: Petición detectada para BOM DE FABRICACIÓN (GENERAR OF).");
        return await generarBomHandler(req, res);
    }

    // 6. Si no coincide con ninguno, responder OK sin ejecutar nada
    console.log(`[Router]: Evento ignorado (no coincide con GENERAR OF, GENERAR LISTA ni GENERAR LISTA ALMACEN).`);
    return res.status(200).json({
        message: "Ignorado: no coincide con eventos configurados",
        service: "Transtools Monday Automation"
    });
}

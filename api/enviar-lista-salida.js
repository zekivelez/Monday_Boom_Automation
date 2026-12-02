// api/enviar-lista-salida.js
// Controlador en Monday_Boom_Automation para poblar GESTION DE SALIDA (18441666349)
// cuando Marco cambia la columna ENVIAR LISTAS SALIDAS (color_mm9nr705) a "ENVIAR LISTA"

import { createMondayClient, normalizeStr } from '../services/mondayClient.js';
import {
    explodeOrdenParaGestionSalida,
    syncPartidasEnTableroSalida,
    BOARD_ORDENES_FABRICACION,
    COLUMN_STATUS_ENVIAR_SALIDA
} from '../services/enviarSalidaService.js';

export default async function handler(req, res) {
    console.log("--> [WEBHOOK ENVIAR LISTA SALIDA]:", req.method, JSON.stringify({ body: req.body, query: req.query }));

    // 1. Handshake Challenge de Monday
    if (req.body?.challenge) return res.status(200).json({ challenge: req.body.challenge });
    if (req.query?.challenge) return res.status(200).json({ challenge: req.query.challenge });

    const { event } = req.body || {};
    const pulseId = event?.pulseId || event?.itemId || req.query?.pulseId || req.body?.pulseId;

    if (req.method === 'GET' && !pulseId) {
        return res.status(200).json({
            status: 'ok',
            service: 'Enviar Lista a Gestión de Salida (18441666349)',
            columnId: COLUMN_STATUS_ENVIAR_SALIDA
        });
    }

    if (event?.isRetry === true && !req.query?.force) {
        console.warn(`[Enviar Lista Salida]: Ignorando reintento automático de Monday (isRetry=true) para pulseId=${pulseId}`);
        return res.status(200).json({ message: "Ignorado: reintento automático de Monday (isRetry=true)" });
    }

    if (!pulseId) {
        return res.status(200).json({ message: 'Ignorado: sin pulseId' });
    }

    let valObj = event?.value;
    if (typeof valObj === 'string') {
        try { valObj = JSON.parse(valObj); } catch {}
    }
    const statusLabel = valObj?.label?.text || valObj?.label?.name || event?.label?.text || "";
    const normStatus = normalizeStr(statusLabel);
    const colId = event?.columnId || "";
    const colTitle = normalizeStr(event?.columnTitle || "");

    console.log(`[Enviar Lista Salida]: pulseId=${pulseId}, colId="${colId}", colTitle="${colTitle}", status="${statusLabel}"`);

    if (event && !req.query?.force) {
        const isTargetCol = colId === COLUMN_STATUS_ENVIAR_SALIDA || colTitle.includes("enviar listas salidas");
        const isEnviarLista = normStatus === "enviar lista" || normStatus.includes("enviar lista");

        if (colId && !isTargetCol) {
            return res.status(200).json({ message: `Ignorado: columna ${colId} no corresponde a Enviar Listas Salidas` });
        }
        if (statusLabel && !isEnviarLista) {
            return res.status(200).json({ message: `Ignorado: estado "${statusLabel}" no es ENVIAR LISTA` });
        }
    }

    const token = process.env.MONDAY_API_KEY;
    if (!token) {
        return res.status(500).json({ error: "Falta MONDAY_API_KEY en variables de entorno" });
    }

    const fetchMonday = createMondayClient(token);

    try {
        console.log(`[Enviar Lista Salida]: Explosionando BOM de 4 niveles para OF ${pulseId}...`);
        const { orden, partidas } = await explodeOrdenParaGestionSalida({ fetchMonday, pulseId });

        console.log(`[Enviar Lista Salida]: Sincronizando ${partidas.length} filas [Módulo + SKU] en tablero 18441666349...`);
        const syncResult = await syncPartidasEnTableroSalida({ fetchMonday, orden, partidas });

        console.log(`[Enviar Lista Salida]: Completado -> Grupo "${syncResult.groupTitle}" (${syncResult.totalInsertadas} insertadas).`);

        return res.status(200).json({
            success: true,
            orden,
            syncResult
        });
    } catch (error) {
        console.error("---> [Error Crítico Enviar Lista Salida]:", error);
        try {
            const mut = `mutation ($boardId: ID!, $itemId: ID!, $columnId: String!, $value: JSON!) {
                change_column_value(board_id: $boardId, item_id: $itemId, column_id: $columnId, value: $value) { id }
            }`;
            await fetchMonday(mut, {
                boardId: String(event?.boardId || BOARD_ORDENES_FABRICACION),
                itemId: String(pulseId),
                columnId: COLUMN_STATUS_ENVIAR_SALIDA,
                value: JSON.stringify({ label: "DETENIDO" })
            });
        } catch {}

        return res.status(500).json({
            success: false,
            error: error.message
        });
    }
}

// services/enviarSalidaService.js
// Proceso independiente en Monday_Boom_Automation para explosionar el BOM de la OF (18434500734)
// y poblar automáticamente el tablero GESTION DE SALIDA (18441666349) cuando Marco selecciona "ENVIAR LISTA" (color_mm9nr705)

import {
    normalizeStr,
    parseSecuenciaRank,
    extractColText,
    extractColNumber,
    getLinkedIds
} from './mondayClient.js';

export const BOARD_ORDENES_FABRICACION = "18434500734";
export const BOARD_MODULOS = "18432845727";
export const BOARD_SUBMODULOS = "18432844380";
export const BOARD_ARTICULOS = "18432236328";
export const BOARD_GESTION_SALIDA = "18441666349";

export const COLUMN_STATUS_ENVIAR_SALIDA = "color_mm9nr705";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const COLS_FRAGMENT = `column_values {
    id
    text
    value
    type
    ... on MirrorValue { display_value }
    ... on BoardRelationValue { display_value linked_item_ids linked_items { id name } }
}`;

/**
 * Envuelve fetchMonday con reintento automático si Monday devuelve COMPLEXITY_BUDGET_EXHAUSTED o Rate Limit
 */
const safeMondayCall = async (fetchMonday, query, variables = {}, maxRetries = 4) => {
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        const result = await fetchMonday(query, variables);
        if (result?.errors?.length) {
            const errStr = JSON.stringify(result.errors);
            const isComplexity =
                errStr.includes("COMPLEXITY_BUDGET_EXHAUSTED") ||
                errStr.includes("ComplexityException") ||
                errStr.includes("RateLimit") ||
                errStr.includes("TooManyRequests");

            if (isComplexity && attempt < maxRetries) {
                const resetMatch = errStr.match(/reset in (\d+) seconds/i);
                const waitSec = resetMatch ? Math.min(Number(resetMatch[1]) + 1, 25) : attempt * 4;
                console.warn(`[Enviar Salida]: COMPLEXITY_BUDGET alcanzado. Pausando ${waitSec}s (intento ${attempt}/${maxRetries})...`);
                await sleep(waitSec * 1000);
                continue;
            }
        }
        return result;
    }
};

const inferirFamilia = (sku, nombre) => {
    const s = String(sku || "").toUpperCase().trim();
    if (s.startsWith("AC") || s.startsWith("PTR") || s.startsWith("VIG") || s.startsWith("SOL") || s.startsWith("LAM") || s.startsWith("CAN")) return "ACEROS Y PERFILES";
    if (s.startsWith("TORN") || s.startsWith("TUER") || s.startsWith("ROND") || s.startsWith("PIJA")) return "TORNILLERIA Y FIJACION";
    if (s.startsWith("SNEU") || s.startsWith("VALV") || s.startsWith("MANG") || s.startsWith("CODO") || s.startsWith("NIPL")) return "NEUMATICA Y FRENOS";
    if (s.startsWith("SELE") || s.startsWith("CAB") || s.startsWith("PLAF")) return "ELECTRICO";
    if (s.startsWith("SUSP") || s.startsWith("EJE")) return "SUSPENSION Y EJES";
    if (s.startsWith("LYR") || s.startsWith("LLA") || s.startsWith("RIN")) return "LLANTAS Y RINES";
    if (s.startsWith("ACOP") || s.startsWith("QUIN") || s.startsWith("ARGO")) return "QUINTA RUEDA Y ACOPLE";
    if (s.startsWith("PUBL") || s.startsWith("CALC") || s.startsWith("ROT")) return "PUBLICIDAD Y ROTULOS";
    if (s.startsWith("CONS") || s.startsWith("SOLD") || s.startsWith("DISC")) return "CONSUMIBLES Y TALLER";
    if (s.startsWith("PINT")) return "PINTURA Y RECUBRIMIENTOS";

    const n = normalizeStr(nombre || "");
    if (n.includes("placa") || n.includes("solera") || n.includes("viga") || n.includes("canal") || n.includes("ptr") || n.includes("lamina") || n.includes("angulo") || n.includes("redondo") || n.includes("acero")) return "ACEROS Y PERFILES";
    if (n.includes("tornillo") || n.includes("tuerca") || n.includes("rondana") || n.includes("pija") || n.includes("remache") || n.includes("birlo")) return "TORNILLERIA Y FIJACION";
    if (n.includes("valvula") || n.includes("manguera") || n.includes("freno") || n.includes("bushing") || n.includes("codo") || n.includes("conector") || n.includes("niple") || n.includes("tanque de aire")) return "NEUMATICA Y FRENOS";
    if (n.includes("cable") || n.includes("plafon") || n.includes("electrico") || n.includes("luces") || n.includes("foco") || n.includes("calavera") || n.includes("poliflex")) return "ELECTRICO";
    if (n.includes("eje") || n.includes("suspension") || n.includes("muelle") || n.includes("balero") || n.includes("matraca")) return "SUSPENSION Y EJES";
    if (n.includes("llanta") || n.includes("rin")) return "LLANTAS Y RINES";
    if (n.includes("quinta") || n.includes("argolla") || n.includes("perno rey")) return "QUINTA RUEDA Y ACOPLE";
    if (n.includes("calcomania") || n.includes("cinta reflejante") || n.includes("logo") || n.includes("rotulo") || n.includes("publicidad")) return "PUBLICIDAD Y ROTULOS";
    if (n.includes("disco") || n.includes("electrodo") || n.includes("argon") || n.includes("alambre") || n.includes("teflon") || n.includes("cincho")) return "CONSUMIBLES Y TALLER";
    if (n.includes("pintura") || n.includes("thinner") || n.includes("primer") || n.includes("esmalte")) return "PINTURA Y RECUBRIMIENTOS";

    return "GENERAL / VARIOS";
};

/**
 * Explosiona en memoria los 4 niveles del BOM:
 * OF (18434500734) -> Módulos (18432845727) -> Submódulos (18432844380) -> Artículos (18432236328)
 * Consolida 1 fila plana por [Módulo / Paquete + SKU]
 */
export async function explodeOrdenParaGestionSalida({ fetchMonday, pulseId }) {
    const fetchItemsByIds = async (ids, includeSubitems = true) => {
        const unique = [...new Set(ids.filter(Boolean).map(String))];
        const out = [];
        const chunkSize = includeSubitems ? 60 : 100;

        for (let i = 0; i < unique.length; i += chunkSize) {
            const chunk = unique.slice(i, i + chunkSize);
            const q = `query ($ids: [ID!]) {
                items(ids: $ids, limit: 100) {
                    id
                    name
                    board { id }
                    group { id title }
                    ${COLS_FRAGMENT}
                    ${includeSubitems ? `subitems { id name ${COLS_FRAGMENT} }` : ""}
                }
            }`;
            const r = await safeMondayCall(fetchMonday, q, { ids: chunk });
            out.push(...(r?.data?.items || []));
        }
        return out;
    };

    // 1. Consultar Orden de Fabricación y sus subítems (paquetes)
    const queryOF = `query ($itemId: [ID!]) {
        items(ids: $itemId) {
            id
            name
            board {
                id
                name
                columns { id title type }
            }
            ${COLS_FRAGMENT}
            subitems {
                id
                name
                ${COLS_FRAGMENT}
            }
        }
    }`;

    const resOF = await safeMondayCall(fetchMonday, queryOF, { itemId: [String(pulseId)] });
    const ofItem = resOF?.data?.items?.[0];
    if (!ofItem) {
        throw new Error(`No se encontró la Orden de Fabricación con ID ${pulseId}`);
    }

    const boardCols = ofItem.board?.columns || [];
    const ofCols = ofItem.column_values || [];

    const findCol = (idExact, titleKeyword) => {
        let c = ofCols.find((col) => col.id === idExact);
        if (c) return c;
        if (titleKeyword) {
            const kw = normalizeStr(titleKeyword);
            const bCol = boardCols.find((b) => normalizeStr(b.title || "").includes(kw));
            if (bCol) return ofCols.find((col) => col.id === bCol.id);
        }
        return null;
    };

    const folio =
        extractColText(findCol("text_mm86c6s1", "id orden")) ||
        ofItem.name.match(/OF[0-9A-Za-z_-]+/i)?.[0] ||
        `OF-${ofItem.id}`;

    const nombreOrden = ofItem.name || folio;
    const colUnidades =
        findCol("numeric_mm7yb4e", "cantidad de unidades") ||
        findCol("numeric_mm86z5h6", "cantidad") ||
        findCol("numeric_mm7m4t8r", "cantidad");

    let cantidadUnidades = extractColNumber(colUnidades, 1);
    if (cantidadUnidades <= 0) cantidadUnidades = 1;

    const udsLabel = cantidadUnidades === 1 ? "1 UD" : `${cantidadUnidades} UDS`;
    const groupTitle = `${folio} | ${nombreOrden} (${udsLabel})`;

    // 2. Filtrar paquetes válidos (ignorar subítems donde MODULOS / LINK esté vacío)
    const paquetesValidos = [];
    for (let idx = 0; idx < (ofItem.subitems || []).length; idx++) {
        const sub = ofItem.subitems[idx];
        const sCols = sub.column_values || [];

        const colRel = sCols.find((c) => c.id === "board_relation_mm86h25y" || c.type === "board_relation");
        let moduloId = getLinkedIds(colRel)[0] || null;

        if (!moduloId) {
            const colLink = sCols.find((c) => c.id === "link_mm89bws8" || c.type === "link");
            const urlText = colLink?.text || colLink?.value || "";
            const m = urlText.match(/(?:pulses|items)\/(\d+)/);
            if (m) moduloId = m[1];
        }

        if (!moduloId) continue;

        const colCant =
            sCols.find((c) => c.id === "numeric_mm8d34jm") ||
            sCols.find((c) => c.id?.toLowerCase().includes("mm8d34jm")) ||
            sCols.find((c) => c.type === "numbers" || c.type === "numeric");

        let cantModulo = extractColNumber(colCant, 1);
        if (cantModulo <= 0) cantModulo = 1;

        paquetesValidos.push({
            ordenPaquete: idx + 1,
            paqueteCategoria: String(sub.name || `PAQUETE ${idx + 1}`).trim(),
            moduloId: String(moduloId),
            moduloNombreRef: extractColText(colRel) || "",
            cantModulo
        });
    }

    if (paquetesValidos.length === 0) {
        throw new Error(`La Orden de Fabricación ${folio} no tiene módulos asignados en sus subítems.`);
    }

    // 3. Consultar Módulos (18432845727) -> enlaces a Submódulos
    const modulosItems = await fetchItemsByIds(paquetesValidos.map((p) => p.moduloId), true);
    const modulosMap = new Map(modulosItems.map((m) => [String(m.id), m]));

    const refsSubmodulos = [];
    for (const paq of paquetesValidos) {
        const mod = modulosMap.get(paq.moduloId);
        if (!mod) continue;

        const moduloTitulo = mod.name || paq.moduloNombreRef || paq.paqueteCategoria;

        for (const subModRow of mod.subitems || []) {
            const sc = subModRow.column_values || [];
            const cantCol =
                sc.find((c) => c.id === "numeric_mm8d34jm") ||
                sc.find((c) => c.id === "numeric_mm7j6c8r") ||
                sc.find((c) => c.type === "numbers" || c.type === "numeric");

            let cantSub = extractColNumber(cantCol, 1);
            if (cantSub <= 0) cantSub = 1;

            const linkedIds = [];
            sc.filter((c) => c.type === "board_relation").forEach((c) => {
                getLinkedIds(c).forEach((id) => linkedIds.push(id));
            });

            for (const targetId of linkedIds) {
                refsSubmodulos.push({
                    targetId: String(targetId),
                    ordenPaquete: paq.ordenPaquete,
                    paqueteCategoria: paq.paqueteCategoria,
                    moduloNombre: moduloTitulo,
                    cantAcumuladaSub: paq.cantModulo * cantSub,
                    subitemFallbackName: subModRow.name
                });
            }
        }
    }

    // 4. Consultar Submódulos (18432844380) y extraer sus Materiales
    const linkedTargets = await fetchItemsByIds(refsSubmodulos.map((r) => r.targetId), true);
    const targetsMap = new Map(linkedTargets.map((t) => [String(t.id), t]));

    const lineasCrudas = [];
    const articuloIdsSet = new Set();

    for (const ref of refsSubmodulos) {
        const targetItem = targetsMap.get(ref.targetId);
        if (!targetItem) continue;

        const targetBoardId = String(targetItem.board?.id || "");

        if (targetBoardId === BOARD_SUBMODULOS) {
            const submoduloNombre = targetItem.name || ref.subitemFallbackName || "SUBENSAMBLE";
            for (const mat of targetItem.subitems || []) {
                const mCols = mat.column_values || [];
                const numCol =
                    mCols.find((c) => c.id === "numeric_mm8d34jm") ||
                    mCols.find((c) => c.id === "numeric_mm7jbpty") ||
                    mCols.find((c) => c.type === "numbers" || c.type === "numeric");

                let cantArticulo = extractColNumber(numCol, 1);
                if (cantArticulo <= 0) cantArticulo = 1;

                const umCol = mCols.find((c) => {
                    if (c.type === "numbers" || c.type === "numeric") return false;
                    const idNorm = normalizeStr(c.id || "");
                    return idNorm.includes("unidad") || idNorm.includes("medida");
                });

                const relArtCol = mCols.find((c) => c.id === "board_relation_mm7jcgm0") || mCols.find((c) => c.type === "board_relation");
                const artId = relArtCol ? getLinkedIds(relArtCol)[0] : null;
                if (artId) articuloIdsSet.add(String(artId));

                let nombreMat = "";
                if (relArtCol?.linked_items?.length) {
                    nombreMat = relArtCol.linked_items.map((li) => li.name).filter(Boolean).join(", ");
                }
                if (!nombreMat) nombreMat = extractColText(relArtCol);
                if (!nombreMat) {
                    const mirrorCol = mCols.find((c) => c.type === "mirror" || c.id?.includes("lookup"));
                    if (mirrorCol) nombreMat = extractColText(mirrorCol);
                }
                if (!nombreMat) nombreMat = mat.name;

                let unidad = extractColText(umCol);
                if (!unidad || !isNaN(Number(unidad.trim().replace(",", ".")))) {
                    unidad = "PZA";
                }

                const secuencia = extractColText(mCols.find((c) => c.id === "text_mm7snaqa")) || "";
                const cantidadRequerida = Number((cantidadUnidades * ref.cantAcumuladaSub * cantArticulo).toFixed(4));

                lineasCrudas.push({
                    ordenPaquete: ref.ordenPaquete,
                    paqueteCategoria: ref.paqueteCategoria,
                    moduloNombre: ref.moduloNombre,
                    submoduloNombre,
                    articuloId: artId ? String(artId) : null,
                    nombreMaterial: nombreMat,
                    unidad,
                    cantidadRequerida,
                    secuencia
                });
            }
        } else if (targetBoardId === BOARD_ARTICULOS) {
            articuloIdsSet.add(String(targetItem.id));
            const cantidadRequerida = Number((cantidadUnidades * ref.cantAcumuladaSub).toFixed(4));
            lineasCrudas.push({
                ordenPaquete: ref.ordenPaquete,
                paqueteCategoria: ref.paqueteCategoria,
                moduloNombre: ref.moduloNombre,
                submoduloNombre: "DIRECTO EN MODULO",
                articuloId: String(targetItem.id),
                nombreMaterial: targetItem.name,
                unidad: "PZA",
                cantidadRequerida,
                secuencia: ""
            });
        }
    }

    // 5. Consultar SKUs y Familias en Catálogo de Artículos (18432236328)
    const catalogoItems = await fetchItemsByIds([...articuloIdsSet], false);
    const articulosMap = new Map();

    for (const art of catalogoItems) {
        const aCols = art.column_values || [];
        const sku = extractColText(aCols.find((c) => c.id === "text_mm7ebpck")) || "";
        const famCol = aCols.find((c) => {
            const idNorm = normalizeStr(c.id || "");
            return idNorm.includes("familia") || idNorm.includes("categoria") || idNorm.includes("tipo");
        });
        const famGroup =
            art.group?.title &&
            !normalizeStr(art.group.title).includes("grupo") &&
            !normalizeStr(art.group.title).includes("articulos")
                ? art.group.title
                : "";
        const familia = extractColText(famCol) || famGroup || inferirFamilia(sku, art.name);

        const umArtCol = aCols.find((c) => {
            const idNorm = normalizeStr(c.id || "");
            return idNorm.includes("unidad") || idNorm.includes("medida");
        });
        const unidadCatalogo = extractColText(umArtCol);

        articulosMap.set(String(art.id), {
            id: String(art.id),
            name: art.name,
            sku,
            familia,
            unidadCatalogo
        });
    }

    // 6. Consolidar en memoria: 1 fila plana por [Módulo / Paquete + SKU]
    const consolidadoPorModuloMap = new Map();

    for (const linea of lineasCrudas) {
        const artInfo = linea.articuloId ? articulosMap.get(linea.articuloId) : null;
        const sku = (artInfo?.sku || "").trim() || "S/SKU";
        const nombreArticulo = (artInfo?.name || linea.nombreMaterial || "ARTICULO SIN NOMBRE").trim();
        const familia = artInfo?.familia || inferirFamilia(sku, nombreArticulo);

        let unidadFinal = linea.unidad;
        if ((!unidadFinal || unidadFinal === "PZA") && artInfo?.unidadCatalogo && isNaN(Number(artInfo.unidadCatalogo))) {
            unidadFinal = artInfo.unidadCatalogo.trim().toUpperCase();
        }
        if (!unidadFinal) unidadFinal = "PZA";

        const skuKey = sku !== "S/SKU" ? sku : normalizeStr(nombreArticulo);
        const mapKey = `${normalizeStr(linea.paqueteCategoria)}__${skuKey}`;

        if (consolidadoPorModuloMap.has(mapKey)) {
            const existente = consolidadoPorModuloMap.get(mapKey);
            existente.cantidadRequerida = Number((existente.cantidadRequerida + linea.cantidadRequerida).toFixed(4));
            if (linea.submoduloNombre && !existente.submodulosSet.has(linea.submoduloNombre)) {
                existente.submodulosSet.add(linea.submoduloNombre);
            }
        } else {
            consolidadoPorModuloMap.set(mapKey, {
                ordenPaquete: linea.ordenPaquete,
                moduloPaquete: linea.paqueteCategoria,
                submodulosSet: new Set(linea.submoduloNombre ? [linea.submoduloNombre] : []),
                articuloId: linea.articuloId ? String(linea.articuloId) : null,
                sku,
                nombre: nombreArticulo,
                familia,
                unidad: unidadFinal,
                cantidadRequerida: linea.cantidadRequerida,
                secuencia: linea.secuencia
            });
        }
    }

    const partidas = Array.from(consolidadoPorModuloMap.values())
        .map((item) => ({
            ordenPaquete: item.ordenPaquete,
            moduloPaquete: item.moduloPaquete,
            submodulo: Array.from(item.submodulosSet).join(" | "),
            articuloId: item.articuloId,
            sku: item.sku,
            nombre: item.nombre,
            familia: item.familia,
            unidad: item.unidad,
            cantidadRequerida: item.cantidadRequerida,
            secuencia: item.secuencia
        }))
        .sort((a, b) => {
            if (a.ordenPaquete !== b.ordenPaquete) return a.ordenPaquete - b.ordenPaquete;
            const rankA = parseSecuenciaRank(a.secuencia, 9999);
            const rankB = parseSecuenciaRank(b.secuencia, 9999);
            if (rankA !== rankB) return rankA - rankB;
            return a.nombre.localeCompare(b.nombre, "es");
        });

    return {
        orden: {
            id: String(ofItem.id),
            folio,
            nombre: nombreOrden,
            cantidadUnidades,
            groupTitle,
            totalPaquetes: paquetesValidos.length
        },
        partidas
    };
}

/**
 * Crea el grupo de la OF en GESTION DE SALIDA (18441666349) e inserta las partidas en lotes seguros
 */
export async function syncPartidasEnTableroSalida({ fetchMonday, orden, partidas }) {
    const schemaQuery = `query {
        boards(ids: [${BOARD_GESTION_SALIDA}]) {
            id
            name
            columns { id title type settings_str }
            groups { id title }
        }
    }`;
    const schemaRes = await safeMondayCall(fetchMonday, schemaQuery);
    const board = schemaRes?.data?.boards?.[0];
    if (!board) {
        throw new Error(`No se encontró el tablero GESTION DE SALIDA (${BOARD_GESTION_SALIDA})`);
    }

    const columns = board.columns || [];
    const writableTypes = new Set(["text", "long_text", "numbers", "numeric", "status", "color", "date", "dropdown"]);
    const findCol = (matcherFn) =>
        columns.find((col) => {
            if (col.id === "name" || col.type === "name" || col.type === "subtasks" || !writableTypes.has(col.type)) return false;
            return matcherFn(normalizeStr(col.title || ""), col);
        }) || null;

    // Detectar columnas Conectar Tableros (board_relation) hacia ARTICULOS (18432236328) y ORDENES DE FABRICACION (18434500734)
    const relCols = columns.filter((col) => col.type === "board_relation" || col.type === "board-relation");
    const relArticulosCol =
        relCols.find((c) => String(c.settings_str || "").includes(BOARD_ARTICULOS)) ||
        relCols.find((c) => normalizeStr(c.title || "").includes("articulo")) ||
        null;

    const relOrdenesCol =
        relCols.find((c) => String(c.settings_str || "").includes(BOARD_ORDENES_FABRICACION)) ||
        relCols.find((c) => {
            const t = normalizeStr(c.title || "");
            return t.includes("orden") || t.includes("fabricacion") || t === "of";
        }) ||
        null;

    console.log(
        `[Enviar Salida]: Columnas relación detectadas -> ARTICULOS="${relArticulosCol?.id || 'N/A'}", OF="${relOrdenesCol?.id || 'N/A'}"`
    );

    const colMap = {
        relArticulos: relArticulosCol,
        relOrdenFabricacion: relOrdenesCol,
        sku: findCol((t) => t === "sku" || t.includes("sku") || t.includes("clave")),
        ordenFabricacion: findCol((t) => (t.includes("orden") && t.includes("fabricacion")) || t === "of" || t === "orden"),
        modulo: findCol((t) => (t.includes("modulo") || t.includes("paquete")) && !t.includes("submodulo")),
        submodulo: findCol((t) => t.includes("submodulo") || t.includes("subensamble")),
        familia: findCol((t) => t.includes("familia") || t.includes("categoria")),
        unidad: findCol((t) => t.includes("unidad") || t === "u m" || t === "um" || t.includes("medida")),
        cantidadRequerida: findCol(
            (t, c) =>
                (c.type === "numbers" || c.type === "numeric") &&
                (t.includes("requerid") || t.includes("solicitad") || (t.includes("cantidad") && !t.includes("entregad") && !t.includes("pendiente")))
        ),
        cantidadEntregada: findCol(
            (t, c) => (c.type === "numbers" || c.type === "numeric") && (t.includes("entregad") || t.includes("despachad"))
        ),
        pendiente: findCol((t, c) => (c.type === "numbers" || c.type === "numeric") && t.includes("pendiente")),
        estatusSurtido: findCol((t, c) => c.type === "status" || c.type === "color" || t.includes("estatus") || t.includes("estado"))
    };

    let defaultPendienteLabel = null;
    if (colMap.estatusSurtido?.settings_str) {
        try {
            const settings = JSON.parse(colMap.estatusSurtido.settings_str);
            const labelsList = Object.values(settings?.labels || {}).map((l) => String(l).trim()).filter(Boolean);
            defaultPendienteLabel =
                labelsList.find((l) => normalizeStr(l) === "pendiente") ||
                labelsList.find((l) => normalizeStr(l).includes("pendiente")) ||
                null;
        } catch {}
    }

    const folioPrefix = `${normalizeStr(orden.folio)} `;
    const existingGroup = (board.groups || []).find(
        (g) =>
            normalizeStr(g.title) === normalizeStr(orden.groupTitle) ||
            normalizeStr(g.title).startsWith(folioPrefix)
    );

    let groupId = existingGroup?.id || null;
    let grupoNuevo = false;

    if (!groupId) {
        const createGroupMut = `mutation ($boardId: ID!, $groupName: String!) {
            create_group(board_id: $boardId, group_name: $groupName) { id }
        }`;
        const gRes = await safeMondayCall(fetchMonday, createGroupMut, {
            boardId: BOARD_GESTION_SALIDA,
            groupName: orden.groupTitle
        });
        groupId = gRes?.data?.create_group?.id;
        grupoNuevo = true;
    }

    // Si el grupo ya existía, leer sus ítems actuales para evitar duplicar filas y reparar vínculos vacíos si los hubiera
    const existentesMap = new Map();
    const skuColRead = columns.find((col) => normalizeStr(col.title || "") === "sku" || normalizeStr(col.title || "").includes("sku"));

    if (!grupoNuevo && groupId) {
        const existQuery = `query ($boardId: [ID!], $groupId: [String!]) {
            boards(ids: $boardId) {
                groups(ids: $groupId) {
                    items_page(limit: 500) {
                        items {
                            id
                            name
                            column_values {
                                id
                                text
                                value
                                type
                                ... on MirrorValue { display_value }
                                ... on BoardRelationValue { display_value linked_item_ids }
                            }
                        }
                    }
                }
            }
        }`;
        const existRes = await safeMondayCall(fetchMonday, existQuery, {
            boardId: [BOARD_GESTION_SALIDA],
            groupId: [String(groupId)]
        });
        const existItems = existRes?.data?.boards?.[0]?.groups?.[0]?.items_page?.items || [];
        for (const it of existItems) {
            const cols = it.column_values || [];
            const modVal = colMap.modulo ? extractColText(cols.find((c) => c.id === colMap.modulo.id)) : "";
            const skuVal = skuColRead ? extractColText(cols.find((c) => c.id === skuColRead.id)) : "";
            const nameKey = `${normalizeStr(modVal)}__${normalizeStr(it.name)}`;
            existentesMap.set(nameKey, { id: it.id, cols });
            if (skuVal && skuVal !== "S/SKU") {
                existentesMap.set(`${normalizeStr(modVal)}__${skuVal.trim()}`, { id: it.id, cols });
            }
        }
    }

    const partidasPorInsertar = [];
    const partidasPorVincular = [];

    for (const p of partidas) {
        const skuKey = p.sku && p.sku !== "S/SKU" ? `${normalizeStr(p.moduloPaquete)}__${p.sku.trim()}` : null;
        const nameKey = `${normalizeStr(p.moduloPaquete)}__${normalizeStr(p.nombre)}`;
        const existente = (skuKey && existentesMap.get(skuKey)) || existentesMap.get(nameKey) || null;

        if (!existente) {
            partidasPorInsertar.push(p);
        } else {
            // Revisar si a la fila existente le faltaba conectar el Artículo o la Orden de Fabricación
            const relArtActual = colMap.relArticulos ? existente.cols.find((c) => c.id === colMap.relArticulos.id) : null;
            const relOfActual = colMap.relOrdenFabricacion ? existente.cols.find((c) => c.id === colMap.relOrdenFabricacion.id) : null;
            const faltaArt = Boolean(colMap.relArticulos && p.articuloId && getLinkedIds(relArtActual).length === 0);
            const faltaOf = Boolean(colMap.relOrdenFabricacion && orden.id && getLinkedIds(relOfActual).length === 0);

            if (faltaArt || faltaOf) {
                partidasPorVincular.push({ itemId: existente.id, p });
            }
        }
    }

    const setVal = (obj, colDef, val) => {
        if (!colDef || val === undefined || val === null || val === "") return;
        if (colDef.type === "board_relation" || colDef.type === "board-relation") {
            const numId = Number(val);
            if (!isNaN(numId) && numId > 0) obj[colDef.id] = { item_ids: [numId] };
        } else if (colDef.type === "numbers" || colDef.type === "numeric") {
            obj[colDef.id] = Number(val);
        } else if (colDef.type === "status" || colDef.type === "color") {
            obj[colDef.id] = { label: String(val) };
        } else if (colDef.type === "long_text") {
            obj[colDef.id] = { text: String(val) };
        } else {
            obj[colDef.id] = String(val);
        }
    };

    const createItemMut = `mutation ($boardId: ID!, $groupId: String!, $itemName: String!, $columnValues: JSON!) {
        create_item(
            board_id: $boardId,
            group_id: $groupId,
            item_name: $itemName,
            column_values: $columnValues
        ) { id }
    }`;

    const updateItemMut = `mutation ($boardId: ID!, $itemId: ID!, $columnValues: JSON!) {
        change_multiple_column_values(
            board_id: $boardId,
            item_id: $itemId,
            column_values: $columnValues
        ) { id }
    }`;

    const creados = [];
    const actualizados = [];
    const errores = [];
    const BATCH_SIZE = 6;

    // A) Insertar filas nuevas con ARTICULOS (18432236328) y ORDENES DE FABRICACION (18434500734) ya conectados
    for (let i = 0; i < partidasPorInsertar.length; i += BATCH_SIZE) {
        const batch = partidasPorInsertar.slice(i, i + BATCH_SIZE);
        await Promise.all(
            batch.map(async (p) => {
                const colValues = {};
                if (p.articuloId) setVal(colValues, colMap.relArticulos, p.articuloId);
                if (orden.id) setVal(colValues, colMap.relOrdenFabricacion, orden.id);
                setVal(colValues, colMap.sku, p.sku);
                setVal(colValues, colMap.ordenFabricacion, orden.folio);
                setVal(colValues, colMap.modulo, p.moduloPaquete);
                setVal(colValues, colMap.submodulo, p.submodulo);
                setVal(colValues, colMap.familia, p.familia);
                setVal(colValues, colMap.unidad, p.unidad);
                setVal(colValues, colMap.cantidadRequerida, p.cantidadRequerida);
                setVal(colValues, colMap.cantidadEntregada, 0);
                setVal(colValues, colMap.pendiente, p.cantidadRequerida);
                if (defaultPendienteLabel) {
                    setVal(colValues, colMap.estatusSurtido, defaultPendienteLabel);
                }

                try {
                    const resp = await safeMondayCall(fetchMonday, createItemMut, {
                        boardId: BOARD_GESTION_SALIDA,
                        groupId: String(groupId),
                        itemName: String(p.nombre || p.sku || "ARTICULO").slice(0, 255),
                        columnValues: JSON.stringify(colValues)
                    });
                    if (resp?.data?.create_item?.id) {
                        creados.push(resp.data.create_item.id);
                    } else if (resp?.errors) {
                        errores.push({ sku: p.sku, error: resp.errors });
                    }
                } catch (err) {
                    errores.push({ sku: p.sku, error: err.message });
                }
            })
        );

        if (i + BATCH_SIZE < partidasPorInsertar.length) {
            await sleep(160);
        }
    }

    // B) Reparar / conectar vínculos en filas existentes que aún no tenían ARTICULOS u OF vinculados
    for (let i = 0; i < partidasPorVincular.length; i += BATCH_SIZE) {
        const batch = partidasPorVincular.slice(i, i + BATCH_SIZE);
        await Promise.all(
            batch.map(async ({ itemId, p }) => {
                const colValues = {};
                if (p.articuloId) setVal(colValues, colMap.relArticulos, p.articuloId);
                if (orden.id) setVal(colValues, colMap.relOrdenFabricacion, orden.id);

                try {
                    const resp = await safeMondayCall(fetchMonday, updateItemMut, {
                        boardId: BOARD_GESTION_SALIDA,
                        itemId: String(itemId),
                        columnValues: JSON.stringify(colValues)
                    });
                    if (resp?.data?.change_multiple_column_values?.id) {
                        actualizados.push(itemId);
                    }
                } catch (err) {
                    errores.push({ itemId, error: err.message });
                }
            })
        );

        if (i + BATCH_SIZE < partidasPorVincular.length) {
            await sleep(160);
        }
    }

    return {
        boardId: BOARD_GESTION_SALIDA,
        groupId,
        groupTitle: orden.groupTitle,
        grupoNuevo,
        totalBom: partidas.length,
        omitidasPorExistir: partidas.length - partidasPorInsertar.length,
        totalInsertadas: creados.length,
        totalVinculadasEnExistentes: actualizados.length,
        totalErrores: errores.length
    };
}

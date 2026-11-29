import { Prisma } from "@prisma/client";
import { NextResponse } from "next/server";
import { getPowerSyncServerConfig } from "@/lib/offline-config";
import { prisma } from "@/lib/prisma";
import {
  buildTicketNumber,
  DEFAULT_TERMINAL_PREFIX,
  normalizeTerminalPrefix,
} from "@/lib/terminal/tickets";

type SyncModel = {
  upsert(args: {
    where: { id: string };
    update: Record<string, unknown>;
    create: Record<string, unknown>;
  }): Promise<unknown>;
  updateMany(args: {
    where: { id: string };
    data: Record<string, unknown>;
  }): Promise<{ count: number }>;
};

const CLOCK_SKEW_TOLERANCE_MS = 15 * 60 * 1000;
const OPEN_SESSION_FALLBACK_TOLERANCE_MS = 2 * 60 * 60 * 1000;

const SYSTEM_TIMESTAMP_FIELDS = new Set(["createdAt", "updatedAt", "deletedAt"]);
const DATE_FIELDS = [
  "createdAt",
  "updatedAt",
  "deletedAt",
  "quickCreatedAt",
  "reviewedAt",
  "checkIn",
  "checkOut",
  "openingDate",
  "closingDate",
  "countingDate",
] as const;

const BOOLEAN_FIELDS = [
  "active",
  "quickCreated",
  "pendingReview",
  "quickNotificationSeen",
] as const;

const INTEGER_FIELDS_BY_MODEL: Record<string, readonly string[]> = {
  productVariant: ["stock"],
  stockMovement: ["quantity"],
  saleItem: ["quantity", "returnedQuantity"],
};

const CLOSED_SESSION_PROTECTED_FIELDS = [
  "status",
  "closingDate",
  "closedById",
  "expectedAmount",
  "actualAmount",
  "difference",
  "countedById",
  "countingDate",
] as const;

/**
 * Este endpoint recibe las "colas de sincronización" (CRUD = Create, Read, Update, Delete)
 * que se hicieron en la tablet/computadora cuando estuvo sin internet.
 * Nuestra labor aquí es guardar todo en Postgres (Prisma) de forma idempotente
 * sin bloquear la cola ante colisiones de tickets, sesiones fantasma/viejas o FKs.
 */
export async function POST(request: Request) {
  try {
    const config = getPowerSyncServerConfig();
    if (!config.enabled) {
      return NextResponse.json(
        { error: "PowerSync deshabilitado por configuración" },
        { status: 503 }
      );
    }

    // Para entornos reales asegurate de verificar la sesión de la caja.
    // const session = await auth(); if (!session) return auth error.

    const rawPayload = await request.json();
    const operations = normalizeCrudPayloads(rawPayload);

    if (operations.length === 0) {
      return NextResponse.json({ ok: true, processed: 0 });
    }

    await prisma.$transaction(
      async (tx) => {
        for (const operation of operations) {
          await applyCrudOperation(tx, operation, rawPayload);
        }
      },
      {
        maxWait: 15000, // Esperar hasta 15 segundos para obtener una conexión del pool (por defecto 2s)
        timeout: 30000, // Permitir hasta 30 segundos para ejecutar la transacción (por defecto 5s)
      }
    );

    return NextResponse.json({ ok: true, processed: operations.length });
  } catch (error) {
    console.error("Local-First Sync Error:", error);
    return NextResponse.json(
      { error: "Error procesando sincronización", details: String(error) },
      { status: 500 }
    );
  }
}

function normalizeCrudPayload(raw: Record<string, unknown>) {
  const op = String(raw.op ?? "").toUpperCase();
  const table = String(raw.table ?? raw.type ?? "");
  const id = String(raw.id ?? "");
  const opData =
    raw.opData && typeof raw.opData === "object"
      ? (raw.opData as Record<string, unknown>)
      : raw.data && typeof raw.data === "object"
        ? (raw.data as Record<string, unknown>)
        : {};

  if (!op || !table || !id) {
    throw new Error(`Payload CRUD inválido: ${JSON.stringify(raw)}`);
  }

  return { op, table, id, opData };
}

function normalizeCrudPayloads(raw: unknown) {
  if (Array.isArray(raw)) {
    return raw.map((item) => normalizeCrudPayload(item as Record<string, unknown>));
  }

  return [normalizeCrudPayload(raw as Record<string, unknown>)];
}

async function applyCrudOperation(
  tx: Prisma.TransactionClient,
  operation: ReturnType<typeof normalizeCrudPayload>,
  rawPayload: unknown
) {
  const { op, table, opData, id } = operation;
  const modelName = getPrismaModelName(table);

  if (!modelName) {
    console.warn(`[POWERSYNC][SYNC] Tabla no reconocida`, rawPayload);
    throw new Error(`Tabla local-first ${table} no reconocida`);
  }

  const dbModel = (tx as unknown as Record<string, SyncModel | undefined>)[modelName];

  if (!dbModel) {
    throw new Error(`Modelo Prisma no disponible para la tabla ${table}`);
  }

  if (op === "PUT") {
    const sanitizedData = sanitizeData(opData || {}, modelName);
    const shouldApply = await prepareWritePayload(tx, modelName, "PUT", id, sanitizedData);
    if (!shouldApply) {
      return;
    }

    await dbModel.upsert({
      where: { id },
      update: sanitizedData,
      create: {
        id,
        ...sanitizedData,
      },
    });
    return;
  }

  if (op === "PATCH") {
    const sanitizedData = sanitizeData(opData || {}, modelName);
    const shouldApply = await prepareWritePayload(tx, modelName, "PATCH", id, sanitizedData);
    if (!shouldApply || Object.keys(sanitizedData).length === 0) {
      return;
    }

    const result = await dbModel.updateMany({
      where: { id },
      data: sanitizedData,
    });

    if (result.count === 0) {
      console.warn(`[POWERSYNC][SYNC] PATCH ignorado: ${modelName} ${id} no existe en servidor`);
    }
    return;
  }

  if (op === "DELETE") {
    await dbModel.updateMany({
      where: { id },
      data: { deletedAt: new Date() },
    });
    return;
  }

  throw new Error(`Operación CRUD no soportada: ${op}`);
}

/**
 * Valida reglas de integridad y resuelve conflictos antes de ejecutar PUT/PATCH.
 * Devuelve false si la operación debe omitirse de forma segura sin cortar la cola.
 */
async function prepareWritePayload(
  tx: Prisma.TransactionClient,
  modelName: string,
  op: "PUT" | "PATCH",
  id: string,
  data: Record<string, unknown>
): Promise<boolean> {
  if (modelName === "cashSession") {
    return prepareCashSessionWrite(tx, op, id, data);
  }

  if (modelName === "sale") {
    return prepareSaleWrite(tx, op, id, data);
  }

  if (modelName === "cashMovement") {
    return prepareCashMovementWrite(tx, op, id, data);
  }

  if (modelName === "saleItem") {
    return prepareSaleItemWrite(tx, op, id, data);
  }

  if (modelName === "stockMovement") {
    return prepareStockMovementWrite(tx, op, id, data);
  }

  if (modelName === "productVariant") {
    await resolveProductVariantSkuConflict(tx, id, data);
    return true;
  }

  if (modelName === "barcodeAlias") {
    return resolveBarcodeAliasConflict(tx, id, data);
  }

  if (modelName === "user") {
    await resolveUserDeviceIdConflict(tx, id, data);
    return true;
  }

  if (modelName === "shift" && op === "PUT") {
    return ensureValidUserId(tx, data, "userId", false);
  }

  return true;
}

async function prepareCashSessionWrite(
  tx: Prisma.TransactionClient,
  op: "PUT" | "PATCH",
  id: string,
  data: Record<string, unknown>
): Promise<boolean> {
  const existing = await tx.cashSession.findUnique({
    where: { id },
    select: {
      id: true,
      status: true,
      actualAmount: true,
      countingDate: true,
    },
  });

  if (op === "PATCH" && !existing) {
    console.warn(`[POWERSYNC][SYNC] PATCH CashSession ${id} ignorado: la sesión no existe en servidor`);
    return false;
  }

  if (existing) {
    const incomingStatus = typeof data.status === "string" ? data.status : undefined;

    // Nunca permitir que una sincronización vieja reabra una caja ya cerrada o pendiente de arqueo.
    if (existing.status === "CLOSED") {
      if (incomingStatus && incomingStatus !== "CLOSED") {
        console.warn(
          `[POWERSYNC][SYNC] ${op} CashSession ${id} ignorado: no se puede revertir de CLOSED a ${incomingStatus}`
        );
        return false;
      }

      if (existing.countingDate != null || existing.actualAmount != null) {
        if (op === "PUT") {
          // Conservar el cierre y arqueo autoritativo del servidor.
          if (data.deletedAt !== undefined) {
            for (const key of Object.keys(data)) {
              if (key !== "deletedAt" && key !== "updatedAt") {
                delete data[key];
              }
            }
          } else {
            return false;
          }
        } else {
          for (const field of CLOSED_SESSION_PROTECTED_FIELDS) {
            delete data[field];
          }
        }
      }
    } else if (existing.status === "PENDING_COUNT" && incomingStatus === "OPEN") {
      if (op === "PUT") {
        console.warn(
          `[POWERSYNC][SYNC] PUT CashSession ${id} ignorado: no se puede revertir de PENDING_COUNT a OPEN`
        );
        return false;
      }
      delete data.status;
    }
  } else {
    // Nuevo CashSession desde offline: evitar crear sesiones OPEN fantasma si ya existe una abierta o más nueva.
    const incomingStatus = typeof data.status === "string" ? data.status : "OPEN";
    if (incomingStatus === "OPEN") {
      const incomingOpeningDate = data.openingDate instanceof Date ? data.openingDate : null;
      const conflictingSession = await tx.cashSession.findFirst({
        where: {
          deletedAt: null,
          id: { not: id },
          OR: [
            { status: "OPEN" },
            ...(incomingOpeningDate ? [{ openingDate: { gt: incomingOpeningDate } }] : []),
          ],
        },
        select: { id: true, status: true },
      });

      if (conflictingSession) {
        console.warn(
          `[POWERSYNC][SYNC] CashSession offline ${id} descartada: ya existe sesión ${conflictingSession.id} (${conflictingSession.status})`
        );
        return false;
      }
    }

    await ensureValidUserId(tx, data, "openedById", false);
  }

  if (op === "PATCH" && data.openedById !== undefined) {
    await ensureValidUserId(tx, data, "openedById", false);
  }

  await ensureValidUserId(tx, data, "closedById", true);
  await ensureValidUserId(tx, data, "countedById", true);

  return true;
}

async function prepareSaleWrite(
  tx: Prisma.TransactionClient,
  op: "PUT" | "PATCH",
  id: string,
  data: Record<string, unknown>
): Promise<boolean> {
  const existingSale = await tx.sale.findUnique({
    where: { id },
    select: {
      id: true,
      ticketNumber: true,
      cashSessionId: true,
      createdAt: true,
    },
  });

  if (op === "PATCH" && !existingSale) {
    console.warn(`[POWERSYNC][SYNC] PATCH Sale ${id} ignorado: la boleta no existe en servidor`);
    return false;
  }

  if (op === "PUT" || data.cashSessionId !== undefined) {
    const incomingSessionId =
      typeof data.cashSessionId === "string" && data.cashSessionId.trim()
        ? data.cashSessionId.trim()
        : null;

    const candidateSessionId = incomingSessionId ?? existingSale?.cashSessionId ?? null;
    const saleTimestamp =
      data.createdAt instanceof Date
        ? data.createdAt
        : existingSale?.createdAt ?? new Date();

    const resolvedSessionId = await resolveCashSessionIdForTimestamp(
      tx,
      candidateSessionId,
      saleTimestamp
    );

    if (resolvedSessionId !== null) {
      data.cashSessionId = resolvedSessionId;
    } else if (op === "PUT") {
      data.cashSessionId = null;
    } else {
      delete data.cashSessionId;
    }
  }

  if (typeof data.ticketNumber === "string" && data.ticketNumber.trim()) {
    const requestedTicket = data.ticketNumber.trim();
    if (!existingSale || existingSale.ticketNumber !== requestedTicket) {
      data.ticketNumber = await resolveUniqueTicketNumber(tx, id, requestedTicket);
    }
  }

  if (op === "PUT") {
    const hasValidUser = await ensureValidUserId(tx, data, "userId", false);
    if (!hasValidUser) {
      return false;
    }
  } else if (data.userId !== undefined) {
    await ensureValidUserId(tx, data, "userId", false);
  }

  return true;
}

async function prepareCashMovementWrite(
  tx: Prisma.TransactionClient,
  op: "PUT" | "PATCH",
  id: string,
  data: Record<string, unknown>
): Promise<boolean> {
  const existingMovement =
    op === "PATCH"
      ? await tx.cashMovement.findUnique({
          where: { id },
          select: { id: true, sessionId: true, createdAt: true },
        })
      : null;

  if (op === "PATCH" && !existingMovement) {
    console.warn(`[POWERSYNC][SYNC] PATCH CashMovement ${id} ignorado: no existe en servidor`);
    return false;
  }

  if (op === "PUT" || data.sessionId !== undefined) {
    const incomingSessionId =
      typeof data.sessionId === "string" && data.sessionId.trim()
        ? data.sessionId.trim()
        : existingMovement?.sessionId ?? null;
    const movementTimestamp =
      data.createdAt instanceof Date
        ? data.createdAt
        : existingMovement?.createdAt ?? new Date();

    const resolvedSessionId = await resolveCashSessionIdForTimestamp(
      tx,
      incomingSessionId,
      movementTimestamp
    );

    if (!resolvedSessionId) {
      console.error(
        `[POWERSYNC][SYNC] CashMovement ${id} omitido: no hay CashSession válida para sessionId=${incomingSessionId ?? "null"}`
      );
      return false;
    }

    data.sessionId = resolvedSessionId;
  }

  return true;
}

async function prepareSaleItemWrite(
  tx: Prisma.TransactionClient,
  op: "PUT" | "PATCH",
  id: string,
  data: Record<string, unknown>
): Promise<boolean> {
  if (op === "PUT") {
    const saleId = typeof data.saleId === "string" ? data.saleId : "";
    const variantId = typeof data.variantId === "string" ? data.variantId : "";

    const saleExists = saleId
      ? await tx.sale.findUnique({ where: { id: saleId }, select: { id: true } })
      : null;
    if (!saleExists) {
      console.error(`[POWERSYNC][SYNC] SaleItem ${id} omitido: Sale ${saleId} no existe`);
      return false;
    }

    const variantExists = variantId
      ? await tx.productVariant.findUnique({ where: { id: variantId }, select: { id: true } })
      : null;
    if (!variantExists) {
      console.error(`[POWERSYNC][SYNC] SaleItem ${id} omitido: ProductVariant ${variantId} no existe`);
      return false;
    }
  }

  return true;
}

async function prepareStockMovementWrite(
  tx: Prisma.TransactionClient,
  op: "PUT" | "PATCH",
  id: string,
  data: Record<string, unknown>
): Promise<boolean> {
  if (op === "PUT") {
    const variantId = typeof data.variantId === "string" ? data.variantId : "";
    const variantExists = variantId
      ? await tx.productVariant.findUnique({ where: { id: variantId }, select: { id: true } })
      : null;

    if (!variantExists) {
      console.error(
        `[POWERSYNC][SYNC] StockMovement ${id} omitido: ProductVariant ${variantId} no existe`
      );
      return false;
    }
  }

  if (typeof data.supplierId === "string" && data.supplierId) {
    const supplierExists = await tx.supplier.findUnique({
      where: { id: data.supplierId },
      select: { id: true },
    });
    if (!supplierExists) {
      data.supplierId = null;
    }
  }

  return true;
}

/**
 * Resuelve la CashSession correcta para una operación en función de su timestamp:
 * 1. Si incomingSessionId apunta a una sesión OPEN válida, verifica que no exista
 *    otra sesión más nueva cuyo rango temporal cubra la operación.
 * 2. Si incomingSessionId apunta a una sesión cerrada, verifica que la fecha
 *    pertenezca al rango [openingDate, closingDate] de esa sesión (evita que una
 *    caja vieja como la del 4/11 siga absorbiendo boletas de días posteriores).
 * 3. Si incomingSessionId no existe (p. ej. sesión fantasma descartada) o es nulo,
 *    busca la sesión en Postgres cuyo rango temporal cubra el timestamp.
 */
async function resolveCashSessionIdForTimestamp(
  tx: Prisma.TransactionClient,
  incomingSessionId: string | null,
  timestamp: Date
): Promise<string | null> {
  const timeMs = timestamp.getTime();
  const maxOpeningForWindow = new Date(timeMs + CLOCK_SKEW_TOLERANCE_MS);
  const minClosingForWindow = new Date(timeMs - CLOCK_SKEW_TOLERANCE_MS);

  if (incomingSessionId) {
    const target = await tx.cashSession.findFirst({
      where: { id: incomingSessionId, deletedAt: null },
      select: { id: true, status: true, openingDate: true, closingDate: true },
    });

    if (target) {
      if (target.status === "OPEN") {
        const newerMatching = await tx.cashSession.findFirst({
          where: {
            deletedAt: null,
            id: { not: target.id },
            openingDate: {
              gt: target.openingDate,
              lte: maxOpeningForWindow,
            },
            OR: [{ closingDate: null }, { closingDate: { gte: minClosingForWindow } }],
          },
          orderBy: { openingDate: "desc" },
          select: { id: true },
        });

        return newerMatching ? newerMatching.id : target.id;
      }

      const openedOk = timeMs >= target.openingDate.getTime() - CLOCK_SKEW_TOLERANCE_MS;
      const closedOk =
        target.closingDate === null ||
        timeMs <= target.closingDate.getTime() + CLOCK_SKEW_TOLERANCE_MS;

      if (openedOk && closedOk) {
        return target.id;
      }

      console.warn(
        `[POWERSYNC][SYNC] cashSessionId ${incomingSessionId} (${target.status}, cierre ${target.closingDate?.toISOString() ?? "N/A"}) fuera de rango para ${timestamp.toISOString()}; reasignando`
      );
    } else {
      console.warn(
        `[POWERSYNC][SYNC] cashSessionId ${incomingSessionId} no existe en servidor; buscando sesión activa/correspondiente`
      );
    }
  }

  const matchingSession = await tx.cashSession.findFirst({
    where: {
      deletedAt: null,
      openingDate: { lte: maxOpeningForWindow },
      OR: [{ closingDate: null }, { closingDate: { gte: minClosingForWindow } }],
    },
    orderBy: { openingDate: "desc" },
    select: { id: true },
  });

  if (matchingSession) {
    return matchingSession.id;
  }

  // Fallback por desfase de reloj mayor (hasta 2h) respecto de la caja OPEN actual.
  const openSession = await tx.cashSession.findFirst({
    where: {
      status: "OPEN",
      deletedAt: null,
      openingDate: { lte: new Date(timeMs + OPEN_SESSION_FALLBACK_TOLERANCE_MS) },
    },
    orderBy: { openingDate: "desc" },
    select: { id: true },
  });

  return openSession?.id ?? null;
}

async function resolveUniqueTicketNumber(
  tx: Prisma.TransactionClient,
  saleId: string,
  requestedTicket: string
): Promise<string> {
  const conflict = await tx.sale.findFirst({
    where: {
      ticketNumber: requestedTicket,
      id: { not: saleId },
    },
    select: { id: true },
  });

  if (!conflict) {
    return requestedTicket;
  }

  const prefixMatch = requestedTicket.match(/^([A-Z0-9]+)-(\d+)$/i);
  const prefix = prefixMatch
    ? normalizeTerminalPrefix(prefixMatch[1])
    : DEFAULT_TERMINAL_PREFIX;

  const pattern =
    prefix === DEFAULT_TERMINAL_PREFIX
      ? `^(?:${prefix}-)?[0-9]+$`
      : `^${prefix}-[0-9]+$`;
  const maxRows = await tx.$queryRaw<Array<{ maxSeq: bigint | number | null }>>`
    SELECT MAX(CAST(substring("ticketNumber" FROM '([0-9]+)$') AS BIGINT)) AS "maxSeq"
    FROM "Sale"
    WHERE "ticketNumber" ~ ${pattern}
  `;

  let nextSeq = Number(maxRows[0]?.maxSeq ?? 0) + 1;
  let candidate = buildTicketNumber(prefix, nextSeq);

  while (
    await tx.sale.findFirst({
      where: { ticketNumber: candidate },
      select: { id: true },
    })
  ) {
    nextSeq += 1;
    candidate = buildTicketNumber(prefix, nextSeq);
  }

  console.warn(
    `[POWERSYNC][SYNC] Ticket duplicado ${requestedTicket} para Sale ${saleId}; reasignado a ${candidate}`
  );

  return candidate;
}

async function resolveProductVariantSkuConflict(
  tx: Prisma.TransactionClient,
  variantId: string,
  data: Record<string, unknown>
) {
  if (typeof data.sku !== "string" || !data.sku.trim()) {
    return;
  }

  const requestedSku = data.sku.trim();
  const conflict = await tx.productVariant.findFirst({
    where: { sku: requestedSku, id: { not: variantId } },
    select: { id: true },
  });

  if (!conflict) {
    data.sku = requestedSku;
    return;
  }

  const suffix = variantId.replace(/[^A-Za-z0-9]/g, "").slice(-4).toUpperCase() || "SYNC";
  let candidate = `${requestedSku}-${suffix}`;
  let attempt = 1;

  while (
    await tx.productVariant.findFirst({
      where: { sku: candidate, id: { not: variantId } },
      select: { id: true },
    })
  ) {
    attempt += 1;
    candidate = `${requestedSku}-${suffix}${attempt}`;
  }

  console.warn(
    `[POWERSYNC][SYNC] SKU duplicado ${requestedSku} para ProductVariant ${variantId}; reasignado a ${candidate}`
  );
  data.sku = candidate;
}

async function resolveBarcodeAliasConflict(
  tx: Prisma.TransactionClient,
  aliasId: string,
  data: Record<string, unknown>
): Promise<boolean> {
  if (typeof data.barcode !== "string" || !data.barcode.trim()) {
    return true;
  }

  const barcode = data.barcode.trim();
  const conflict = await tx.barcodeAlias.findFirst({
    where: { barcode, id: { not: aliasId } },
    select: { id: true },
  });

  if (conflict) {
    console.warn(
      `[POWERSYNC][SYNC] BarcodeAlias ${aliasId} omitido: barcode ${barcode} ya existe en ${conflict.id}`
    );
    return false;
  }

  data.barcode = barcode;
  return true;
}

async function resolveUserDeviceIdConflict(
  tx: Prisma.TransactionClient,
  userId: string,
  data: Record<string, unknown>
) {
  if (typeof data.deviceId !== "string" || !data.deviceId.trim()) {
    return;
  }

  const deviceId = data.deviceId.trim();
  const conflict = await tx.user.findFirst({
    where: { deviceId, id: { not: userId } },
    select: { id: true },
  });

  if (conflict) {
    console.warn(
      `[POWERSYNC][SYNC] deviceId duplicado ${deviceId} en User ${userId}; omitiendo campo`
    );
    delete data.deviceId;
  } else {
    data.deviceId = deviceId;
  }
}

async function ensureValidUserId(
  tx: Prisma.TransactionClient,
  data: Record<string, unknown>,
  field: string,
  nullable: boolean
): Promise<boolean> {
  const value = data[field];
  if (value === undefined || value === null || value === "") {
    if (nullable) {
      if (value === "") data[field] = null;
      return true;
    }

    const fallback = await tx.user.findFirst({
      where: { deletedAt: null },
      orderBy: { createdAt: "asc" },
      select: { id: true },
    });
    if (!fallback) return false;
    data[field] = fallback.id;
    return true;
  }

  if (typeof value !== "string") {
    return false;
  }

  const exists = await tx.user.findUnique({
    where: { id: value },
    select: { id: true },
  });

  if (exists) {
    return true;
  }

  if (nullable) {
    data[field] = null;
    return true;
  }

  const fallback = await tx.user.findFirst({
    where: { deletedAt: null },
    orderBy: { createdAt: "asc" },
    select: { id: true },
  });

  if (!fallback) {
    return false;
  }

  console.warn(
    `[POWERSYNC][SYNC] ${field}=${value} no existe en User; usando usuario fallback ${fallback.id}`
  );
  data[field] = fallback.id;
  return true;
}

function getPrismaModelName(sqliteTable: string) {
  const map: Record<string, string> = {
    // Nombres exactos desde AppSchema (Singulares Capitalizados)
    User: "user",
    Shift: "shift",
    CashSession: "cashSession",
    CashMovement: "cashMovement",
    Supplier: "supplier",
    Product: "product",
    ProductVariant: "productVariant",
    StockMovement: "stockMovement",
    Sale: "sale",
    SaleItem: "saleItem",
    BarcodeAlias: "barcodeAlias",
    // Fallback de plurales por si acaso
    users: "user",
    shifts: "shift",
    cashsessions: "cashSession",
    cashmovements: "cashMovement",
    suppliers: "supplier",
    products: "product",
    productvariants: "productVariant",
    stockmovements: "stockMovement",
    sales: "sale",
    saleitems: "saleItem",
    barcodealiases: "barcodeAlias",
  };
  return map[sqliteTable] || map[sqliteTable.toLowerCase()];
}

function parseSyncDate(value: string): Date | null {
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }

  const hasTimeZone = /(?:Z|[+-]\d{2}(?::?\d{2})?)$/i.test(trimmed);
  const normalized = hasTimeZone
    ? trimmed.replace(" ", "T")
    : `${trimmed.replace(" ", "T")}Z`;
  const parsed = new Date(normalized);

  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function sanitizeData(data: Record<string, unknown>, modelName: string) {
  const clean: Record<string, unknown> = { ...data };

  // Manejo de nulos en timestamps de sistema
  for (const field of SYSTEM_TIMESTAMP_FIELDS) {
    if (clean[field] === null || clean[field] === "") {
      delete clean[field];
    }
  }

  // Prisma espera Date para campos DateTime; PowerSync envía ISO strings.
  for (const field of DATE_FIELDS) {
    const value = clean[field];
    if (value === undefined || value === null) {
      continue;
    }

    if (typeof value === "string") {
      const parsed = parseSyncDate(value);
      if (parsed) {
        clean[field] = parsed;
      } else if (SYSTEM_TIMESTAMP_FIELDS.has(field)) {
        delete clean[field];
      } else {
        clean[field] = null;
      }
    }
  }

  // Manejo manual de Booleanos (SQLite envía 1 y 0 para los de tipo INTEGER)
  for (const field of BOOLEAN_FIELDS) {
    const value = clean[field];
    if (value === undefined) continue;

    if (value === 1 || value === "1" || value === "true" || value === true) {
      clean[field] = true;
    } else if (value === 0 || value === "0" || value === "false" || value === false) {
      clean[field] = false;
    } else if (value === null) {
      delete clean[field];
    }
  }

  // Normalizar enteros por si SQLite/JSON envía strings numéricos.
  const intFields = INTEGER_FIELDS_BY_MODEL[modelName];

  if (intFields) {
    for (const field of intFields) {
      const value = clean[field];
      if (value === undefined) continue;
      const numeric = Number(value);
      if (value !== null && value !== "" && Number.isFinite(numeric)) {
        clean[field] = Math.trunc(numeric);
      } else {
        delete clean[field];
      }
    }
  }

  if (modelName === "sale") {
    if (clean.ticketNumber != null) {
      const normalizedTicket = String(clean.ticketNumber).trim();
      if (normalizedTicket) {
        clean.ticketNumber = normalizedTicket;
      } else {
        delete clean.ticketNumber;
      }
    }

    if (clean.cashSessionId === null || clean.cashSessionId === "") {
      delete clean.cashSessionId;
    }
  }

  if (modelName === "cashMovement" && clean.sessionId === "") {
    delete clean.sessionId;
  }

  delete clean._metadata;

  return clean;
}

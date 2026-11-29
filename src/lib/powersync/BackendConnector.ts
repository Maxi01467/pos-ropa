import { PowerSyncBackendConnector, AbstractPowerSyncDatabase } from '@powersync/web';
import { getTerminalRequestHeaders } from '@/lib/terminal/terminal-headers';

type CrudEntry = Awaited<
  ReturnType<AbstractPowerSyncDatabase['getNextCrudTransaction']>
> extends { crud: Array<infer T> } | null | undefined
  ? T
  : never;

type LocalSaleRow = {
  ticketNumber: string | null;
  cashSessionId: string | null;
  userId: string | null;
  total: number | null;
  paymentMethod: string | null;
  cashAmount: number | null;
  transferAmount: number | null;
  createdAt: string | null;
  updatedAt: string | null;
};

type LocalCashSessionRow = {
  id: string;
  status: string | null;
  openingDate: string | null;
  closingDate: string | null;
};

const CLOCK_SKEW_TOLERANCE_MS = 15 * 60 * 1000;

function parseIsoMs(value: unknown): number | null {
  if (typeof value !== 'string' || !value.trim()) {
    return null;
  }
  const hasTimeZone = /(?:Z|[+-]\d{2}(?::?\d{2})?)$/i.test(value.trim());
  const normalized = hasTimeZone
    ? value.trim().replace(' ', 'T')
    : `${value.trim().replace(' ', 'T')}Z`;
  const ms = Date.parse(normalized);
  return Number.isNaN(ms) ? null : ms;
}

async function resolveValidLocalSessionId(
  database: AbstractPowerSyncDatabase,
  candidateSessionId: string | null,
  recordTimestamp: unknown
): Promise<string | null> {
  if (candidateSessionId) {
    const session = await database.getOptional<LocalCashSessionRow>(
      `SELECT id, status, openingDate, closingDate
       FROM "CashSession"
       WHERE id = ? AND deletedAt IS NULL
       LIMIT 1`,
      [candidateSessionId]
    );

    if (session) {
      if (session.status === 'OPEN') {
        return session.id;
      }

      // Si la caja se cerró antes de que subiera la cola, conservarla solo si la venta pertenece a ese turno
      const saleMs = parseIsoMs(recordTimestamp);
      const openMs = parseIsoMs(session.openingDate);
      const closeMs = parseIsoMs(session.closingDate);

      if (saleMs !== null && openMs !== null) {
        const afterOpen = saleMs >= openMs - CLOCK_SKEW_TOLERANCE_MS;
        const beforeClose = closeMs === null || saleMs <= closeMs + CLOCK_SKEW_TOLERANCE_MS;
        if (afterOpen && beforeClose) {
          return session.id;
        }
      }
    }
  }

  const activeOpenSession = await database.getOptional<{ id: string }>(
    `SELECT id
     FROM "CashSession"
     WHERE status = 'OPEN' AND deletedAt IS NULL
     ORDER BY openingDate DESC
     LIMIT 1`
  );

  return activeOpenSession?.id ?? candidateSessionId;
}

async function enrichCrudOperations(
  database: AbstractPowerSyncDatabase,
  crud: CrudEntry[]
) {
  return Promise.all(
    crud.map(async (entry) => {
      const opData: Record<string, unknown> = { ...(entry.opData ?? {}) };

      if (entry.table === 'Sale' && (entry.op === 'PUT' || entry.op === 'PATCH')) {
        const localSale = await database.getOptional<LocalSaleRow>(
          `SELECT ticketNumber, cashSessionId, userId, total, paymentMethod,
                  cashAmount, transferAmount, createdAt, updatedAt
           FROM "Sale"
           WHERE id = ?
           LIMIT 1`,
          [entry.id]
        );

        if (localSale) {
          if (entry.op === 'PUT') {
            const requiredFields: Array<keyof LocalSaleRow> = [
              'ticketNumber',
              'cashSessionId',
              'userId',
              'total',
              'paymentMethod',
              'cashAmount',
              'transferAmount',
              'createdAt',
              'updatedAt',
            ];

            for (const field of requiredFields) {
              const currentVal = opData[field];
              const localVal = localSale[field];
              if (
                (currentVal === undefined || currentVal === null || currentVal === '') &&
                localVal !== null &&
                localVal !== undefined
              ) {
                opData[field] = localVal;
              }
            }
          } else if (
            (opData.cashSessionId === undefined ||
              opData.cashSessionId === null ||
              opData.cashSessionId === '') &&
            localSale.cashSessionId
          ) {
            opData.cashSessionId = localSale.cashSessionId;
          }
        }

        const rawSessionId =
          typeof opData.cashSessionId === 'string' && opData.cashSessionId.trim()
            ? opData.cashSessionId.trim()
            : localSale?.cashSessionId ?? null;

        if (entry.op === 'PUT' || opData.cashSessionId !== undefined) {
          const resolvedSessionId = await resolveValidLocalSessionId(
            database,
            rawSessionId,
            opData.createdAt ?? localSale?.createdAt
          );

          if (resolvedSessionId) {
            if (resolvedSessionId !== rawSessionId) {
              console.warn(
                `[POWERSYNC][CONNECTOR] Sale ${entry.id}: cashSessionId corregido (${rawSessionId ?? 'null'} -> ${resolvedSessionId})`
              );
            }
            opData.cashSessionId = resolvedSessionId;
          }
        }
      }

      if (entry.table === 'SaleItem' && entry.op === 'PUT') {
        const localItem = await database.getOptional<Record<string, unknown>>(
          `SELECT saleId, variantId, quantity, priceAtTime, priceType, returnedQuantity, createdAt, updatedAt
           FROM "SaleItem"
           WHERE id = ?
           LIMIT 1`,
          [entry.id]
        );

        if (localItem) {
          for (const [key, val] of Object.entries(localItem)) {
            if (
              (opData[key] === undefined || opData[key] === null || opData[key] === '') &&
              val !== null &&
              val !== undefined
            ) {
              opData[key] = val;
            }
          }
        }
      }

      if (entry.table === 'CashMovement' && (entry.op === 'PUT' || entry.op === 'PATCH')) {
        const localMovement = await database.getOptional<Record<string, unknown>>(
          `SELECT sessionId, amount, type, reason, createdAt, updatedAt
           FROM "CashMovement"
           WHERE id = ?
           LIMIT 1`,
          [entry.id]
        );

        if (localMovement && entry.op === 'PUT') {
          for (const [key, val] of Object.entries(localMovement)) {
            if (
              (opData[key] === undefined || opData[key] === null || opData[key] === '') &&
              val !== null &&
              val !== undefined
            ) {
              opData[key] = val;
            }
          }
        }

        const rawSessionId =
          typeof opData.sessionId === 'string' && opData.sessionId.trim()
            ? opData.sessionId.trim()
            : (localMovement?.sessionId as string | null) ?? null;

        if (entry.op === 'PUT' || opData.sessionId !== undefined) {
          const resolvedSessionId = await resolveValidLocalSessionId(
            database,
            rawSessionId,
            opData.createdAt ?? localMovement?.createdAt
          );
          if (resolvedSessionId) {
            opData.sessionId = resolvedSessionId;
          }
        }
      }

      return {
        op: entry.op,
        table: entry.table,
        id: entry.id,
        opData,
      };
    })
  );
}

export class BackendConnector implements PowerSyncBackendConnector {
  /**
   * Obtiene un token JWT desde nuestro backend Next.js para verificar
   * que el dispositivo está autorizado a conectarse al motor PowerSync.
   */
  async fetchCredentials() {
    const terminalHeaders = await getTerminalRequestHeaders();
    const response = await fetch('/api/powersync/auth', {
      cache: 'no-store',
      headers: terminalHeaders,
    });

    if (!response.ok) {
      const bodyText = await response.text();
      console.error('[POWERSYNC][AUTH] error', response.status, bodyText);
      throw new Error(`Could not fetch PowerSync credentials: ${response.statusText}`);
    }

    const body = await response.json();
    return {
      endpoint: body.endpoint, // La URL de PowerSync (ej. https://xxx.powersync.com)
      token: body.token,       // El token firmado por tu backend
      expiresAt: body.expiresAt ? new Date(body.expiresAt) : undefined,
    };
  }

  /**
   * Este método es llamado por PowerSync cuando detecta conectividad
   * y existen cambios locales pendientes de subir.
   */
  async uploadData(database: AbstractPowerSyncDatabase) {
    let transaction = await database.getNextCrudTransaction();
    if (!transaction) {
      return;
    }

    try {
      while (transaction) {
        const operations = await enrichCrudOperations(database, transaction.crud);
        const terminalHeaders = await getTerminalRequestHeaders();
        const response = await fetch('/api/powersync/sync', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...terminalHeaders,
          },
          body: JSON.stringify(operations),
        });

        if (!response.ok) {
          const errText = await response.text();
          console.error(
            `[SYNC ERROR API] Batch size=${operations.length} Response:`,
            errText
          );
          throw new Error(
            `Fallo al sincronizar lote offline (${operations.length} operaciones). Details: ${errText}`
          );
        }

        await transaction.complete();

        if (!transaction.haveMore) {
          break;
        }

        transaction = await database.getNextCrudTransaction();
      }
    } catch (error) {
      console.error('Error subiendo datos offline a Next.js:', error);
      throw error;
    }
  }
}
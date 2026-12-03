import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '../db';
import { loads } from '../db/schema';
import { AuthError, currentAccount } from './account-auth';

export type LoadMapContext = { params: Promise<{ id: string }> };

export async function loadMapAccess(request: Request, context: LoadMapContext) {
  const account = await currentAccount(request);
  if (!account) throw new AuthError('Inicia sesión.', 401);
  const { id } = await context.params;
  if (!z.string().uuid().safeParse(id).success) throw new AuthError('Carga no encontrada.', 404);
  const db = getDb();
  const [load] = await db.select().from(loads).where(eq(loads.id, id)).limit(1);
  if (!load || (load.ownerId !== `account:${account.id}` && load.carrierId !== account.id)) {
    throw new AuthError('Carga no encontrada.', 404);
  }
  return { db, load, account };
}

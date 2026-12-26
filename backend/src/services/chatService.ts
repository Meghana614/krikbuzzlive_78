
import { getDb } from '../db/pool.js';
import type { UserRole } from '../db/types.js';
import { ApiError } from '../middleware/error.js';
import { checkChatRateLimit } from '../middleware/rateLimit.js';
import { sanitizeText } from '../utils/sanitize.js';
import { moderateChatMessage } from './aiService.js';

export interface PublicChatMessage {
  id: number;
  match_id: string;
  user_id: string;
  username: string;
  role: UserRole;
  message: string;
  created_at: string;
}

interface LegacyChatRow {
  id: number | string;
  match_id: string;
  user_id: number | string;
  message: string;
  created_at: string | Date;
}

export async function postChatMessage(input: {
  matchId: string;
  userId: string;
  username: string;
  role: UserRole;
  rawMessage: string;
}): Promise<{
  message: PublicChatMessage;
  moderationSource: 'groq' | 'fallback';
}> {
  const cleaned = sanitizeText(input.rawMessage);

  if (!cleaned) {
    throw new ApiError(
      400,
      'Message cannot be empty.',
      'VALIDATION_ERROR',
    );
  }

  if (cleaned.length > 300) {
    throw new ApiError(
      400,
      'Message must be 300 characters or fewer.',
      'VALIDATION_ERROR',
    );
  }

  const rate = checkChatRateLimit(input.userId);

  if (!rate.allowed) {
    throw new ApiError(
      429,
      `Rate limit exceeded: maximum 5 messages per 10 seconds. Try again in ${Math.ceil(rate.retryAfterMs / 1000)}s.`,
      'CHAT_RATE_LIMITED',
      { retryAfterMs: rate.retryAfterMs },
    );
  }

  const moderation = await moderateChatMessage(cleaned);

  if (!moderation.allowed) {
    throw new ApiError(
      422,
      moderation.reason ||
        'Your message was blocked by moderation guidelines. Please keep chat respectful!',
      'MESSAGE_MODERATED',
      { source: moderation.source },
    );
  }

  const db = getDb();

  // The existing Neon database has no matches table.
  // Verify the match using its existing balls records.
  const matchCheck = await db.query(
    `SELECT 1
     FROM balls
     WHERE match_id = $1
     LIMIT 1`,
    [input.matchId],
  );

  if (matchCheck.rows.length === 0) {
    throw new ApiError(
      404,
      `Match '${input.matchId}' not found.`,
      'MATCH_NOT_FOUND',
    );
  }

  const { rows } = await db.query<LegacyChatRow>(
    `INSERT INTO chat (match_id, user_id, text)
     VALUES ($1, $2::integer, $3)
     RETURNING id, match_id, user_id, text AS message, created_at`,
    [input.matchId, input.userId, cleaned],
  );

  const row = rows[0];

  return {
    message: {
      id: Number(row.id),
      match_id: row.match_id,
      user_id: String(row.user_id),
      username: input.username,
      role: input.role,
      message: row.message,
      created_at: new Date(row.created_at).toISOString(),
    },
    moderationSource: moderation.source,
  };
}

export async function getChatHistory(
  matchId = 'demo',
  limit = 100,
): Promise<PublicChatMessage[]> {
  const db = getDb();
  const safeLimit = Math.min(200, Math.max(1, Math.floor(limit)));

  const { rows } = await db.query<{
    id: number | string;
    match_id: string;
    user_id: number | string;
    user_name: string;
    user_role: UserRole;
    message: string;
    created_at: string | Date;
  }>(
    `SELECT
       c.id,
       c.match_id,
       c.user_id,
       u.name AS user_name,
       u.role AS user_role,
       c.text AS message,
       c.created_at
     FROM chat c
     INNER JOIN users u ON u.id = c.user_id
     WHERE c.match_id = $1
     ORDER BY c.id DESC
     LIMIT $2`,
    [matchId, safeLimit],
  );

  return rows.reverse().map((row) => ({
    id: Number(row.id),
    match_id: row.match_id,
    user_id: String(row.user_id),
    username: row.user_name,
    role: row.user_role,
    message: row.message,
    created_at: new Date(row.created_at).toISOString(),
  }));
}

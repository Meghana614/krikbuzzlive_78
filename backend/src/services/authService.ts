
import bcrypt from 'bcryptjs';
import { getDb } from '../db/pool.js';
import type { PublicUser, UserRole } from '../db/types.js';
import { ApiError } from '../middleware/error.js';
import { signToken } from '../middleware/auth.js';
import { sanitizeEmail, sanitizeText } from '../utils/sanitize.js';

interface DatabaseUser {
  id: number | string;
  name: string;
  email: string;
  password_hash?: string;
  role: UserRole;
  created_at: string | Date;
}

function toPublicUser(row: DatabaseUser): PublicUser {
  const createdAt = new Date(row.created_at);

  if (Number.isNaN(createdAt.getTime())) {
    throw new ApiError(500, 'Invalid user creation date.', 'DATABASE_ERROR');
  }

  return {
    id: String(row.id),
    name: row.name,
    email: row.email,
    role: row.role,
    created_at: createdAt.toISOString(),
  };
}

function validateUserId(id: string): string {
  if (!/^[1-9]\d*$/.test(id)) {
    throw new ApiError(400, 'Invalid user ID.', 'INVALID_USER_ID');
  }

  return id;
}

export async function signupUser(input: {
  name: string;
  email: string;
  password: string;
}): Promise<{ user: PublicUser; token: string }> {
  const db = getDb();
  const name = sanitizeText(input.name);
  const email = sanitizeEmail(input.email);

  if (name.length < 2) {
    throw new ApiError(400, 'Name must be at least 2 characters.', 'VALIDATION_ERROR');
  }

  const existing = await db.query<{ id: number | string }>(
    'SELECT id FROM users WHERE LOWER(email) = $1',
    [email],
  );

  if (existing.rows.length > 0) {
    throw new ApiError(409, 'An account with this email already exists.', 'EMAIL_EXISTS');
  }

  // Public signup always creates a fan account.
  const role: UserRole = 'fan';

  const passwordHash = await bcrypt.hash(
    input.password,
    process.env.NODE_ENV === 'test' ? 6 : 12,
  );

  const { rows } = await db.query<DatabaseUser>(
    `INSERT INTO users (name, email, password_hash, role)
     VALUES ($1, $2, $3, $4)
     RETURNING id, name, email, role, created_at`,
    [name, email, passwordHash, role],
  );

  const user = toPublicUser(rows[0]);

  const token = signToken({
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
  });

  return { user, token };
}

export async function loginUser(input: {
  email: string;
  password: string;
}): Promise<{ user: PublicUser; token: string }> {
  const db = getDb();
  const email = sanitizeEmail(input.email);

  const { rows } = await db.query<DatabaseUser>(
    `SELECT id, name, email, password_hash, role, created_at
     FROM users
     WHERE LOWER(email) = $1`,
    [email],
  );

  const record = rows[0];
  const passwordHash = record?.password_hash;

  if (!record || !passwordHash) {
    throw new ApiError(401, 'Invalid email or password.', 'INVALID_CREDENTIALS');
  }

  const valid = await bcrypt.compare(input.password, passwordHash);

  if (!valid) {
    throw new ApiError(401, 'Invalid email or password.', 'INVALID_CREDENTIALS');
  }

  const user = toPublicUser(record);

  const token = signToken({
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
  });

  return { user, token };
}

export async function getUserById(id: string): Promise<PublicUser | null> {
  const db = getDb();
  const validId = validateUserId(id);

  const { rows } = await db.query<DatabaseUser>(
    `SELECT id, name, email, role, created_at
     FROM users
     WHERE id = $1::integer`,
    [validId],
  );

  if (rows.length === 0) {
    return null;
  }

  return toPublicUser(rows[0]);
}

export async function listUsersForAdmin(): Promise<
  Array<PublicUser & {
    predictions_count: number;
    total_points: number;
    chat_count: number;
  }>
> {
  const db = getDb();

  const { rows } = await db.query<{
    id: number | string;
    name: string;
    email: string;
    role: UserRole;
    created_at: string | Date;
    predictions_count: string | number;
    total_points: string | number;
    chat_count: string | number;
  }>(
    `SELECT
       u.id,
       u.name,
       u.email,
       u.role,
       u.created_at,
       COALESCE(p.cnt, 0) AS predictions_count,
       COALESCE(p.pts, 0) AS total_points,
       COALESCE(c.cnt, 0) AS chat_count
     FROM users u
     LEFT JOIN (
       SELECT
         user_id,
         COUNT(*)::int AS cnt,
         COALESCE(SUM(points), 0)::int AS pts
       FROM predictions
       GROUP BY user_id
     ) p ON p.user_id = u.id
     LEFT JOIN (
       SELECT user_id, COUNT(*)::int AS cnt
       FROM chat
       GROUP BY user_id
     ) c ON c.user_id = u.id
     ORDER BY u.created_at DESC`,
  );

  return rows.map((row) => ({
    id: String(row.id),
    name: row.name,
    email: row.email,
    role: row.role,
    created_at: new Date(row.created_at).toISOString(),
    predictions_count: Number(row.predictions_count),
    total_points: Number(row.total_points),
    chat_count: Number(row.chat_count),
  }));
}

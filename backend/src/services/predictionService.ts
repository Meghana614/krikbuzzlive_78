
import { getDb, type DbClient } from '../db/pool.js';
import type { PredictionBucket } from '../db/types.js';
import { ApiError } from '../middleware/error.js';

const BUCKET_ORDER: PredictionBucket[] = ['0-5', '6-10', '11+'];

interface LegacyPredictionRow {
  id: number | string;
  match_id: string;
  user_id: number | string;
  innings: number;
  over_no: number;
  bucket: PredictionBucket;
  points: number;
  scored: boolean;
}

export function getBucketForRuns(totalRuns: number): PredictionBucket {
  if (totalRuns <= 5) return '0-5';
  if (totalRuns <= 10) return '6-10';
  return '11+';
}

export function scorePrediction(predicted: PredictionBucket, actualRuns: number): number {
  const actualBucket = getBucketForRuns(actualRuns);
  const diff = Math.abs(
    BUCKET_ORDER.indexOf(predicted) - BUCKET_ORDER.indexOf(actualBucket),
  );

  if (diff === 0) return 10;
  if (diff === 1) return 3;
  return 0;
}

export interface PredictionBadge {
  id: string;
  label: string;
  tone: 'emerald' | 'amber' | 'sky' | 'rose';
}

export function computeStreaksAndBadges(
  userPredictions: Array<{
    scored: boolean;
    points: number;
    innings: number;
    over_no: number;
  }>,
): { currentStreak: number; bestStreak: number; badges: PredictionBadge[] } {
  const scoredOrdered = [...userPredictions]
    .filter((p) => p.scored)
    .sort((a, b) => a.innings - b.innings || a.over_no - b.over_no);

  let bestStreak = 0;
  let running = 0;
  let exactHits = 0;
  let hitCount = 0;

  for (const p of scoredOrdered) {
    if (p.points > 0) {
      running += 1;
      hitCount += 1;
      if (p.points === 10) exactHits += 1;
      bestStreak = Math.max(bestStreak, running);
    } else {
      running = 0;
    }
  }

  const currentStreak = running;
  const totalPreds = userPredictions.length;
  const accuracy =
    scoredOrdered.length > 0 ? (hitCount * 100) / scoredOrdered.length : 0;

  const badges: PredictionBadge[] = [];

  if (exactHits >= 3) {
    badges.push({ id: 'oracle', label: 'Oracle', tone: 'amber' });
  }

  if (currentStreak >= 3) {
    badges.push({
      id: 'hot_streak',
      label: `${currentStreak}x Streak`,
      tone: 'rose',
    });
  } else if (bestStreak >= 3) {
    badges.push({
      id: 'streak_master',
      label: 'Streak Master',
      tone: 'rose',
    });
  }

  if (scoredOrdered.length >= 2 && accuracy >= 70) {
    badges.push({ id: 'sharp_eye', label: 'Sharp Eye', tone: 'emerald' });
  }

  if (totalPreds >= 5) {
    badges.push({ id: 'regular', label: 'Match Regular', tone: 'sky' });
  } else if (hitCount >= 1 && badges.length === 0) {
    badges.push({ id: 'first_call', label: 'First Hit', tone: 'emerald' });
  }

  return { currentStreak, bestStreak, badges };
}

function toPredictionResponse(row: LegacyPredictionRow) {
  return {
    ...row,
    id: String(row.id),
    user_id: String(row.user_id),
    innings: Number(row.innings) as 1 | 2,
    over_no: Number(row.over_no),
    points: Number(row.points),
    actual_runs: null,
    created_at: new Date().toISOString(),
  };
}

export async function submitPrediction(input: {
  matchId: string;
  userId: string;
  innings?: 1 | 2;
  overNo: number;
  bucket: PredictionBucket;
}) {
  const db = getDb();

  if (!Number.isInteger(input.overNo) || input.overNo < 1) {
    throw new ApiError(400, 'Invalid over number.', 'INVALID_OVER');
  }

  const matchRes = await db.query<{
    id: string;
    current_innings: number;
    overs_limit: number;
    status: string;
  }>(
    `SELECT id, current_innings, overs_limit, status
     FROM matches WHERE id = $1`,
    [input.matchId],
  );

  if (matchRes.rows.length === 0) {
    throw new ApiError(
      404,
      `Match '${input.matchId}' not found.`,
      'MATCH_NOT_FOUND',
    );
  }

  const match = matchRes.rows[0];

  if (match.status === 'completed') {
    throw new ApiError(
      409,
      'Match is already completed. Predictions are closed.',
      'PREDICTION_CLOSED',
    );
  }

  const innings = input.innings ?? Number(match.current_innings);

  if (innings < Number(match.current_innings)) {
    throw new ApiError(
      409,
      'Cannot predict for a previous innings.',
      'PREDICTION_LOCKED',
    );
  }

  if (input.overNo > Number(match.overs_limit)) {
    throw new ApiError(
      400,
      `Over number must be between 1 and ${match.overs_limit}.`,
      'INVALID_OVER',
    );
  }

  // Legacy Neon balls.over_no is zero-based.
  const legacyOverNo = input.overNo - 1;

  const startedCheck = await db.query<{ cnt: number }>(
    `SELECT COUNT(*)::int AS cnt
     FROM balls
     WHERE match_id = $1 AND innings = $2 AND over_no = $3`,
    [input.matchId, innings, legacyOverNo],
  );

  if (Number(startedCheck.rows[0]?.cnt ?? 0) > 0) {
    throw new ApiError(
      409,
      `Predictions for innings ${innings}, over ${input.overNo} are locked because the over has already started.`,
      'PREDICTION_LOCKED',
    );
  }

  const duplicateCheck = await db.query<{ id: number | string }>(
    `SELECT id FROM predictions
     WHERE match_id = $1 AND user_id = $2 AND innings = $3 AND over_no = $4`,
    [input.matchId, input.userId, innings, input.overNo],
  );

  if (duplicateCheck.rows.length > 0) {
    throw new ApiError(
      409,
      `You already submitted a prediction for innings ${innings}, over ${input.overNo}.`,
      'DUPLICATE_PREDICTION',
    );
  }

  const { rows } = await db.query<LegacyPredictionRow>(
    `INSERT INTO predictions
       (match_id, user_id, innings, over_no, bucket, points, scored)
     VALUES ($1, $2::integer, $3, $4, $5, 0, FALSE)
     RETURNING *`,
    [
      input.matchId,
      input.userId,
      innings,
      input.overNo,
      input.bucket,
    ],
  );

  return toPredictionResponse(rows[0]);
}

export async function scoreOverPredictions(
  matchId: string,
  innings: 1 | 2,
  overNo: number,
  client?: DbClient,
): Promise<{
  scoredCount: number;
  actualRuns: number;
  actualBucket: PredictionBucket;
}> {
  const executor = client ?? getDb();

  // API over numbers start at 1; legacy database over numbers start at 0.
  const legacyOverNo = overNo - 1;

  const ballsRes = await executor.query<{
    runs: number;
    extras: number;
  }>(
    `SELECT runs, extras FROM balls
     WHERE match_id = $1 AND innings = $2 AND over_no = $3`,
    [matchId, innings, legacyOverNo],
  );

  const actualRuns = ballsRes.rows.reduce(
    (sum, ball) => sum + Number(ball.runs) + Number(ball.extras),
    0,
  );

  const actualBucket = getBucketForRuns(actualRuns);

  const pendingRes = await executor.query<{
    id: number | string;
    bucket: PredictionBucket;
  }>(
    `SELECT id, bucket FROM predictions
     WHERE match_id = $1 AND innings = $2
       AND over_no = $3 AND scored = FALSE`,
    [matchId, innings, overNo],
  );

  let scoredCount = 0;

  for (const prediction of pendingRes.rows) {
    const points = scorePrediction(prediction.bucket, actualRuns);

    // The existing Neon table has no actual_runs column.
    await executor.query(
      `UPDATE predictions
       SET points = $1, scored = TRUE
       WHERE id = $2`,
      [points, prediction.id],
    );

    scoredCount += 1;
  }

  return { scoredCount, actualRuns, actualBucket };
}

export async function getUserPredictions(
  userId: string,
  matchId = 'demo',
) {
  const db = getDb();

  const { rows } = await db.query<LegacyPredictionRow>(
    `SELECT id, match_id, user_id, innings, over_no,
            bucket, points, scored
     FROM predictions
     WHERE user_id = $1::integer AND match_id = $2
     ORDER BY innings DESC, over_no DESC, id DESC`,
    [userId, matchId],
  );

  return rows.map(toPredictionResponse);
}

export interface LeaderboardEntry {
  rank: number;
  user_id: string;
  name: string;
  total_points: number;
  total_predictions: number;
  scored_predictions: number;
  exact_hits: number;
  adjacent_hits: number;
  accuracy_pct: number;
  current_streak: number;
  best_streak: number;
  badges: PredictionBadge[];
}

export async function getLeaderboard(
  matchId = 'demo',
  limit = 50,
): Promise<LeaderboardEntry[]> {
  const db = getDb();
  const safeLimit = Math.min(100, Math.max(1, Math.floor(limit)));

  const { rows } = await db.query<{
    user_id: number | string;
    name: string;
    total_points: number;
    total_predictions: number;
    scored_predictions: number;
    exact_hits: number;
    adjacent_hits: number;
  }>(
    `SELECT
       u.id AS user_id,
       u.name,
       COALESCE(SUM(p.points), 0)::int AS total_points,
       COUNT(p.id)::int AS total_predictions,
       COUNT(p.id) FILTER (WHERE p.scored = TRUE)::int AS scored_predictions,
       COUNT(p.id) FILTER (WHERE p.scored = TRUE AND p.points = 10)::int AS exact_hits,
       COUNT(p.id) FILTER (WHERE p.scored = TRUE AND p.points = 3)::int AS adjacent_hits
     FROM users u
     INNER JOIN predictions p
       ON p.user_id = u.id AND p.match_id = $1
     GROUP BY u.id, u.name
     ORDER BY total_points DESC, exact_hits DESC,
              adjacent_hits DESC, u.name ASC
     LIMIT $2`,
    [matchId, safeLimit],
  );

  const predRowsRes = await db.query<{
    user_id: number | string;
    innings: number;
    over_no: number;
    points: number;
    scored: boolean;
  }>(
    `SELECT user_id, innings, over_no, points, scored
     FROM predictions
     WHERE match_id = $1
     ORDER BY innings ASC, over_no ASC`,
    [matchId],
  );

  const byUser = new Map<
    string,
    Array<{
      innings: number;
      over_no: number;
      points: number;
      scored: boolean;
    }>
  >();

  for (const prediction of predRowsRes.rows) {
    const userKey = String(prediction.user_id);
    const predictions = byUser.get(userKey) ?? [];

    predictions.push({
      innings: Number(prediction.innings),
      over_no: Number(prediction.over_no),
      points: Number(prediction.points),
      scored: Boolean(prediction.scored),
    });

    byUser.set(userKey, predictions);
  }

  return rows.map((row, index) => {
    const userId = String(row.user_id);
    const scored = Number(row.scored_predictions);
    const exact = Number(row.exact_hits);
    const adjacent = Number(row.adjacent_hits);

    const {
      currentStreak,
      bestStreak,
      badges,
    } = computeStreaksAndBadges(byUser.get(userId) ?? []);

    return {
      rank: index + 1,
      user_id: userId,
      name: row.name,
      total_points: Number(row.total_points),
      total_predictions: Number(row.total_predictions),
      scored_predictions: scored,
      exact_hits: exact,
      adjacent_hits: adjacent,
      accuracy_pct:
        scored > 0
          ? Number((((exact + adjacent) * 100) / scored).toFixed(1))
          : 0,
      current_streak: currentStreak,
      best_streak: bestStreak,
      badges,
    };
  });
}

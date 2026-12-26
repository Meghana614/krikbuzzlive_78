
/**
 * Read-only compatibility with the existing Neon database.
 *
 * Existing database:
 * - Does not have a matches table.
 * - Stores over_no starting at 0.
 * - Uses NB, WD and none for extra_type.
 * - Stores wicket and legal as integer values.
 *
 * This adapter does not modify the database.
 */

async function loadLegacyBalls(matchId: string): Promise<BallRow[]> {
  const db = getDb();

  const { rows } = await db.query<BallRow>(
    `SELECT
       id,
       match_id,
       seq,
       innings,
       over_no + 1 AS over_no,
       ball_no,
       batter,
       NULL::text AS non_striker,
       bowler,
       runs,
       extras,
       CASE
         WHEN UPPER(extra_type) = 'WD' THEN 'wide'
         WHEN UPPER(extra_type) = 'NB' THEN 'no_ball'
         WHEN LOWER(extra_type) = 'none' THEN NULL
         ELSE LOWER(extra_type)
       END AS extra_type,
       CASE WHEN wicket::text IN ('1', 'true', 't') THEN TRUE ELSE FALSE END AS wicket,
       NULL::text AS dismissal_type,
       NULL::text AS dismissed_batter,
       CASE WHEN legal::text IN ('1', 'true', 't') THEN TRUE ELSE FALSE END AS legal,
       commentary,
       created_at
     FROM balls
     WHERE match_id = $1
     ORDER BY seq ASC`,
    [matchId],
  );

  return rows.map((b) => ({
    ...b,
    id: b.id,
    seq: Number(b.seq),
    innings: Number(b.innings) as 1 | 2,
    over_no: Number(b.over_no),
    ball_no: Number(b.ball_no),
    runs: Number(b.runs),
    extras: Number(b.extras),
    wicket: Boolean(b.wicket),
    legal: Boolean(b.legal),
    extra_type: b.extra_type as ExtraType,
    created_at: new Date(b.created_at).toISOString(),
  }));
}

async function getLegacyMatch(matchId: string): Promise<MatchRow | null> {
  if (matchId !== 'demo') return null;

  const db = getDb();

  const { rows } = await db.query<{
    first_created: string | Date | null;
    last_created: string | Date | null;
    max_innings: number | string | null;
    ball_count: number | string;
  }>(
    `SELECT
       MIN(created_at) AS first_created,
       MAX(created_at) AS last_created,
       MAX(innings) AS max_innings,
       COUNT(*) AS ball_count
     FROM balls
     WHERE match_id = $1`,
    [matchId],
  );

  const stats = rows[0];

  if (!stats || Number(stats.ball_count) === 0) return null;

  const createdAt = stats.first_created
    ? new Date(stats.first_created).toISOString()
    : new Date().toISOString();

  const updatedAt = stats.last_created
    ? new Date(stats.last_created).toISOString()
    : createdAt;

  return {
    id: 'demo',
    team_a: 'India',
    team_b: 'Australia',
    status: 'live',
    current_innings: Number(stats.max_innings ?? 1) === 2 ? 2 : 1,
    overs_limit: 20,
    toss_winner: null,
    toss_decision: null,
    result_summary: null,
    created_at: createdAt,
    updated_at: updatedAt,
  };
}

export async function listMatches(): Promise<MatchDetail[]> {
  const match = await getLegacyMatch('demo');

  if (!match) return [];

  return [await buildMatchDetail(match)];
}

export async function getMatchDetail(matchId: string): Promise<MatchDetail> {
  const match = await getLegacyMatch(matchId);

  if (!match) {
    throw new ApiError(404, `Match '${matchId}' not found.`, 'MATCH_NOT_FOUND');
  }

  return buildMatchDetail(match);
}

export async function buildMatchDetail(match: MatchRow): Promise<MatchDetail> {
  const normalizedBalls = await loadLegacyBalls(match.id);

  const innings1 = computeInningsSummary(match, 1, normalizedBalls, null);

  const target =
    match.current_innings === 2 || innings1.legalBalls > 0
      ? innings1.runs + 1
      : null;

  const innings2 = computeInningsSummary(
    match,
    2,
    normalizedBalls,
    match.current_innings === 2 ? innings1.runs + 1 : target,
  );

  const winProbability = computeWinProbabilityTimeline(
    match,
    normalizedBalls,
    innings1.runs,
  );

  const activeSummary =
    match.current_innings === 2 ? innings2 : innings1;

  const activeBalls = normalizedBalls.filter(
    (b) => b.innings === match.current_innings,
  );

  const completedOvers = Math.floor(activeSummary.legalBalls / 6);
  const ballsInCurrentOver = activeSummary.legalBalls % 6;

  let currentOverNo = completedOvers + 1;
  let hasBallInCurrentOver = false;

  if (activeBalls.length > 0) {
    const lastActive = activeBalls[activeBalls.length - 1];

    if (lastActive.legal && lastActive.ball_no >= 6) {
      currentOverNo = lastActive.over_no + 1;
      hasBallInCurrentOver = false;
    } else {
      currentOverNo = lastActive.over_no;
      hasBallInCurrentOver = true;
    }
  }

  const nextPredictableOver = Math.min(
    match.overs_limit,
    hasBallInCurrentOver ? currentOverNo + 1 : currentOverNo,
  );

  const lastSeq =
    normalizedBalls.length > 0
      ? normalizedBalls[normalizedBalls.length - 1].seq
      : 0;

  return {
    id: match.id,
    team_a: match.team_a,
    team_b: match.team_b,
    status: match.status,
    current_innings: Number(match.current_innings) as 1 | 2,
    overs_limit: Number(match.overs_limit),
    toss_winner: match.toss_winner,
    toss_decision: match.toss_decision,
    result_summary: match.result_summary,
    last_seq: lastSeq,
    created_at: new Date(match.created_at).toISOString(),
    updated_at: new Date(match.updated_at).toISOString(),
    innings: {
      1: innings1,
      2: innings2,
    },
    winProbability,
    active: {
      innings: Number(match.current_innings) as 1 | 2,
      battingTeam: activeSummary.battingTeam,
      bowlingTeam: activeSummary.bowlingTeam,
      runs: activeSummary.runs,
      wickets: activeSummary.wickets,
      overs: activeSummary.overs,
      completedOvers,
      currentOverNo: Math.min(match.overs_limit, currentOverNo),
      ballsInCurrentOver,
      runRate: activeSummary.runRate,
      target: match.current_innings === 2 ? innings1.runs + 1 : null,
      requiredRunRate:
        match.current_innings === 2 ? innings2.requiredRunRate : null,
      striker: activeSummary.striker,
      nonStriker: activeSummary.nonStriker,
      currentBowler: activeSummary.currentBowler,
      nextPredictableOver,
      predictionLockedForCurrentOver: hasBallInCurrentOver,
    },
    recentBalls: normalizedBalls.slice(-18).reverse(),
  };
}

export async function getBallsSince(
  matchId: string,
  sinceSeq = 0,
  limit = 500,
): Promise<BallRow[]> {
  const match = await getLegacyMatch(matchId);

  if (!match) {
    throw new ApiError(404, `Match '${matchId}' not found.`, 'MATCH_NOT_FOUND');
  }

  const safeSince = Number.isFinite(sinceSeq)
    ? Math.max(0, Math.floor(sinceSeq))
    : 0;

  const safeLimit = Math.min(
    1000,
    Math.max(1, Math.floor(limit)),
  );

  const balls = await loadLegacyBalls(matchId);

  return balls
    .filter((ball) => ball.seq > safeSince)
    .slice(0, safeLimit);
}

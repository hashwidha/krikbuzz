import path from 'node:path';
import { fileURLToPath } from 'node:url';
import bcrypt from 'bcrypt';
import { config } from '../config.js';
import { getPool, closePool } from './pool.js';
import { DEMO_TEAMS } from '../sim/teams.js';

export const BCRYPT_ROUNDS = 10;

export function buildInitialInningsState(battingTeam, bowlingTeam, batters, bowlers) {
  return {
    battingTeam,
    bowlingTeam,
    runs: 0,
    wickets: 0,
    legalBalls: 0,
    startedOver: 0,
    strikerId: Number(batters[0].id),
    nonStrikerId: Number(batters[1].id),
    nextBatterIdx: 2,
    currentBowlerId: null,
    lastOverBowlerId: null,
    bowlerBalls: Object.fromEntries(bowlers.map((b) => [String(b.id), 0])),
    bowlerStats: {},
    batterStats: {},
    fallOfWickets: [],
    target: null,
    innings1Score: null,
    result: null,
    paused: false,
  };
}

export async function seedDatabase(pool = getPool()) {
  if (!config.adminPassword) {
    throw new Error('ADMIN_PASSWORD must be set before seeding the database.');
  }
  const passwordHash = await bcrypt.hash(config.adminPassword, BCRYPT_ROUNDS);

  await pool.query(
    `INSERT INTO users (email, name, password_hash, role)
     VALUES ($1, $2, $3, 'admin')
     ON CONFLICT (email) DO NOTHING`,
    [config.adminEmail, config.adminName, passwordHash]
  );

  await pool.query(
    `INSERT INTO matches (id, team_a, team_b, status, game, innings, last_seq, state)
     VALUES ($1, $2, $3, 'live', 1, 1, 0, $4::jsonb)
     ON CONFLICT (id) DO NOTHING`,
    ['demo', DEMO_TEAMS.a.name, DEMO_TEAMS.b.name, JSON.stringify({ paused: false })]
  );

  // Seed fictional 11-player squads for demo match idempotently
  for (const teamKey of ['a', 'b']) {
    const team = DEMO_TEAMS[teamKey];
    for (const p of team.players) {
      await pool.query(
        `INSERT INTO players (match_id, team, name, batting_order, is_bowler)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (match_id, team, name) DO NOTHING`,
        ['demo', team.name, p.name, p.battingOrder, p.isBowler]
      );
    }
  }

  // Ensure initial JSONB state is populated if match has no balls yet
  const matchRes = await pool.query('SELECT * FROM matches WHERE id = $1', ['demo']);
  const match = matchRes.rows[0];
  if (match && (!match.state || !match.state.strikerId)) {
    const playersRes = await pool.query(
      'SELECT id, team, name, batting_order, is_bowler FROM players WHERE match_id = $1 ORDER BY batting_order ASC',
      ['demo']
    );
    const batters = playersRes.rows.filter((p) => p.team === match.team_a);
    const bowlers = playersRes.rows.filter((p) => p.team === match.team_b && p.is_bowler);
    const initState = buildInitialInningsState(match.team_a, match.team_b, batters, bowlers);
    await pool.query('UPDATE matches SET state = $1::jsonb WHERE id = $2', [
      JSON.stringify(initState),
      'demo',
    ]);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  seedDatabase()
    .then(() => {
      console.log(`Seeded admin (${config.adminEmail}), demo match, and 22 players.`);
    })
    .catch((err) => {
      console.error('Seed failed:', err);
      process.exitCode = 1;
    })
    .finally(() => closePool());
}

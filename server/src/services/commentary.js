import { query } from '../db/pool.js';
import { generateText } from './llm.js';
import { onBallCommitted } from '../sim/simulator.js';

function pickVariant(variants, seed) {
  return variants[Math.abs(Number(seed) || 0) % variants.length];
}

/**
 * Deterministic ball-by-ball commentary grounded strictly in the delivery facts.
 */
export function buildFallbackCommentary(ball) {
  const bowler = ball.bowler || 'The bowler';
  const batter = ball.batter || 'the batter';
  const overLabel = `${ball.over - 1}.${ball.ball}`;
  const scoreStr = `${ball.score.runs}/${ball.score.wickets}`;

  if (ball.wicket) {
    const how = ball.wicket.replace('_', ' ');
    return pickVariant(
      [
        `OUT! ${how.toUpperCase()}! ${bowler} breaks through against ${batter}. Score is ${scoreStr} (${overLabel}).`,
        `WICKET! ${batter} departs (${how}) off ${bowler}! Huge moment at ${scoreStr}.`,
        `Gone! ${bowler} strikes — ${batter} is ${how}. Team moves to ${scoreStr}.`,
      ],
      ball.seq
    );
  }

  if (ball.extraType === 'wide') {
    return pickVariant(
      [
        `Wide from ${bowler}! Strays down the leg side, +${ball.extraRuns} extra (${scoreStr}).`,
        `Called wide! ${bowler} will have to re-bowl ${overLabel}. Score ${scoreStr}.`,
      ],
      ball.seq
    );
  }

  if (ball.extraType === 'noball') {
    return pickVariant(
      [
        `No ball! ${bowler} oversteps, +${ball.extraRuns} extra to the total (${scoreStr}).`,
        `Front-foot no ball from ${bowler}! Extra run added, now ${scoreStr}.`,
      ],
      ball.seq
    );
  }

  if (ball.runsBat === 6) {
    return pickVariant(
      [
        `SIX! ${batter} launches ${bowler} high over the rope! Total leaps to ${scoreStr}.`,
        `Massive hit! ${batter} sends ${bowler} sailing into the stands for six (${scoreStr}).`,
        `Into the crowd! Clean strike by ${batter} off ${bowler} for 6.`,
      ],
      ball.seq
    );
  }

  if (ball.runsBat === 4) {
    return pickVariant(
      [
        `FOUR! Crisp stroke by ${batter} off ${bowler} races away to the boundary (${scoreStr}).`,
        `Pierces the gap! ${batter} finds the fence for four off ${bowler}.`,
        `Shot! ${batter} puts ${bowler} away to the rope — 4 runs.`,
      ],
      ball.seq
    );
  }

  if (ball.runsBat === 0) {
    return pickVariant(
      [
        `Dot ball. Tight line from ${bowler}, ${batter} defends solidly.`,
        `No run. ${bowler} beats the bat of ${batter} with a tidy delivery.`,
        `Good pressure from ${bowler} — ${batter} can't find the gap.`,
      ],
      ball.seq
    );
  }

  if (ball.runsBat === 1) {
    return pickVariant(
      [
        `${batter} works ${bowler} into the gap for a quick single (${scoreStr}).`,
        `Rotates the strike — 1 run for ${batter} off ${bowler}.`,
      ],
      ball.seq
    );
  }

  return pickVariant(
    [
      `${batter} tucks ${bowler} away cleanly for ${ball.runsBat} runs (${scoreStr}).`,
      `Good running! ${batter} picks up ${ball.runsBat} off ${bowler}.`,
    ],
    ball.seq
  );
}

/**
 * Generates commentary for a committed ball, stores it in PostgreSQL,
 * and returns `{ type: 'commentary', ballSeq, text }`.
 */
export async function generateAndStoreCommentary(ball) {
  const facts = {
    over: `${ball.over - 1}.${ball.ball}`,
    innings: ball.innings,
    batter: ball.batter,
    bowler: ball.bowler,
    runsBat: ball.runsBat,
    extraRuns: ball.extraRuns,
    extraType: ball.extraType,
    wicket: ball.wicket,
    score: `${ball.score.runs}/${ball.score.wickets} (${ball.score.overs} ov, RR ${ball.score.runRate})`,
  };

  const llmText = await generateText({
    system:
      'You are a concise, energetic live cricket commentator. Write ONE sentence (max 22 words) describing ONLY the given ball facts. Never invent players, scores, venues, or events not provided.',
    prompt: `Ball facts: ${JSON.stringify(facts)}`,
    maxTokens: 60,
    temperature: 0.6,
    timeoutMs: 4500,
  });

  const text = (llmText && llmText.replace(/\s+/g, ' ').trim().slice(0, 220)) || buildFallbackCommentary(ball);

  await query(
    'UPDATE balls SET commentary = $1 WHERE match_id = $2 AND seq = $3',
    [text, ball.matchId, ball.seq]
  );

  return { type: 'commentary', ballSeq: ball.seq, text };
}

/**
 * Hooks commentary generation into post-commit simulator events.
 * Runs asynchronously so live ball delivery latency stays low.
 */
export function registerCommentary(broadcastFn) {
  return onBallCommitted((matchId, payload) => {
    const ball = payload?.ballEvent;
    if (!ball) return;
    generateAndStoreCommentary(ball)
      .then((evt) => {
        if (evt && typeof broadcastFn === 'function') {
          broadcastFn(matchId, evt);
        }
      })
      .catch((err) => {
        console.error('[commentary] Failed to generate commentary:', err.message);
      });
  });
}

// ============================================================
//  BOWLING SIMULATION ENGINE — Vercel Serverless Function
//  Stateless: output = f(mode, skill, seed, ...)
//  Same inputs → identical JSON, always.
// ============================================================

// --- SEEDED PRNG: Mulberry32 ---
function createRng(seed) {
  let s = seed >>> 0;
  return function () {
    s |= 0;
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// --- Beta distribution sample (normal approx, clipped) ---
function betaSample(rng, a, b) {
  const mu = a / (a + b);
  const v = (a * b) / ((a + b) * (a + b) * (a + b + 1));
  const sigma = Math.sqrt(v);
  const u1 = rng();
  const u2 = rng();
  const z =
    Math.sqrt(-2 * Math.log(Math.max(u1, 1e-10))) *
    Math.cos(2 * Math.PI * u2);
  return Math.min(1, Math.max(0, mu + sigma * z));
}

// --- Roll pins with skill model ---
function rollPins(rng, skill, pinsStanding) {
  const pAll = Math.pow(skill, 1.2);
  if (rng() < pAll) return pinsStanding;
  const a = 1 + 6 * skill;
  const b = 1 + 5 * (1 - skill);
  const frac = betaSample(rng, a, b);
  return Math.min(pinsStanding, Math.floor(frac * pinsStanding));
}

// --- Frame simulation ---
function simulateFrame(skill, seed, isLastFrame) {
  const rng = createRng(seed);
  const roll1 = rollPins(rng, skill, 10);
  const isStrike = roll1 === 10;

  if (!isLastFrame) {
    if (isStrike) {
      return {
        skill, seed, is_last_frame: false,
        roll1: 10, is_strike: true, is_spare: false,
      };
    }
    const roll2 = rollPins(rng, skill, 10 - roll1);
    const isSpare = roll1 + roll2 === 10;
    return {
      skill, seed, is_last_frame: false,
      roll1, roll2, is_strike: false, is_spare: isSpare,
    };
  }

  // 10th frame
  let roll2, roll3;
  if (isStrike) {
    roll2 = rollPins(rng, skill, 10);
    if (roll2 === 10) {
      roll3 = rollPins(rng, skill, 10);
    } else {
      roll3 = rollPins(rng, skill, 10 - roll2);
    }
    return {
      skill, seed, is_last_frame: true,
      roll1: 10, roll2, roll3, is_strike: true, is_spare: false,
    };
  }

  roll2 = rollPins(rng, skill, 10 - roll1);
  const isSpare = roll1 + roll2 === 10;

  if (isSpare) {
    roll3 = rollPins(rng, skill, 10);
    return {
      skill, seed, is_last_frame: true,
      roll1, roll2, roll3, is_strike: false, is_spare: true,
    };
  }

  return {
    skill, seed, is_last_frame: true,
    roll1, roll2, is_strike: false, is_spare: false,
  };
}

// --- Full game simulation ---
function simulateGame(skill, seed) {
  const rng = createRng(seed);
  const rawFrames = [];

  for (let f = 0; f < 10; f++) {
    const isLast = f === 9;
    const r1 = rollPins(rng, skill, 10);
    const strike = r1 === 10;

    if (!isLast) {
      if (strike) {
        rawFrames.push({ rolls: [10], strike: true, spare: false });
      } else {
        const r2 = rollPins(rng, skill, 10 - r1);
        const spare = r1 + r2 === 10;
        rawFrames.push({ rolls: [r1, r2], strike: false, spare });
      }
    } else {
      let rolls = [r1];
      if (strike) {
        const r2 = rollPins(rng, skill, 10);
        rolls.push(r2);
        if (r2 === 10) rolls.push(rollPins(rng, skill, 10));
        else rolls.push(rollPins(rng, skill, 10 - r2));
      } else {
        const r2 = rollPins(rng, skill, 10 - r1);
        rolls.push(r2);
        if (r1 + r2 === 10) rolls.push(rollPins(rng, skill, 10));
      }
      const spare10 = !strike && rolls[0] + rolls[1] === 10;
      rawFrames.push({ rolls, strike, spare: spare10 });
    }
  }

  // Official scoring with flat roll list
  const flatRolls = [];
  for (const fr of rawFrames) flatRolls.push(...fr.rolls);

  const frames = [];
  let rollIdx = 0;
  let cumul = 0;

  for (let f = 0; f < 10; f++) {
    const fr = rawFrames[f];
    let frameScore;

    if (f < 9) {
      if (fr.strike) {
        frameScore =
          10 + (flatRolls[rollIdx + 1] || 0) + (flatRolls[rollIdx + 2] || 0);
        rollIdx += 1;
      } else if (fr.spare) {
        frameScore = 10 + (flatRolls[rollIdx + 2] || 0);
        rollIdx += 2;
      } else {
        frameScore = fr.rolls[0] + fr.rolls[1];
        rollIdx += 2;
      }
    } else {
      frameScore = fr.rolls.reduce((a, b) => a + b, 0);
    }

    cumul += frameScore;
    frames.push({
      frame_number: f + 1,
      rolls: fr.rolls,
      frame_score: frameScore,
      cumulative_score: cumul,
      is_strike: fr.strike,
      is_spare: fr.spare,
    });
  }

  return { skill, seed, total_score: cumul, frames };
}

// ============================================================
//  REQUEST HANDLER
// ============================================================
export default function handler(req, res) {
  // CORS headers — allow any origin to call this API
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  // Handle preflight
  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  const { mode, skill: skillStr, seed: seedStr, isLastFrame } = req.query;

  if (!mode) {
    return res.status(400).json({ error: "Missing required parameter: mode" });
  }

  const skill = parseFloat(skillStr ?? "0.5");
  const seed = parseInt(seedStr ?? "0", 10);

  if (isNaN(skill) || skill < 0 || skill > 1) {
    return res
      .status(400)
      .json({ error: "skill must be a float in [0, 1]" });
  }
  if (isNaN(seed)) {
    return res.status(400).json({ error: "seed must be an integer" });
  }

  // --- Frame mode ---
  if (mode === "frame") {
    const isLast = parseInt(isLastFrame ?? "0", 10) === 1;
    const result = simulateFrame(skill, seed, isLast);
    return res.status(200).json(result);
  }

  // --- Game mode ---
  if (mode === "game") {
    const result = simulateGame(skill, seed);
    return res.status(200).json(result);
  }

  // --- Viz mode: redirect to frontend with query params ---
  if (mode === "viz") {
    const vizUrl = `/?mode=viz&skill=${skill}&seed=${seed}`;
    return res.redirect(302, vizUrl);
  }

  return res.status(400).json({ error: `Unknown mode: ${mode}` });
}

const ESPN_SCOREBOARD =
  "https://site.api.espn.com/apis/site/v2/sports/soccer/eng.1/scoreboard";
const ESPN_STANDINGS =
  "https://site.api.espn.com/apis/v2/sports/soccer/eng.1/standings";
const OPTA_POWER_RANKINGS =
  "https://dataviz.theanalyst.com/opta-power-rankings/pr-reference.json";

const FIXTURE_FETCH_DAYS = 8;

function normalizeName(s) {
  return (s ?? "")
    .toLowerCase()
    .replace(/&/g, "and")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/**
 * Opta ranks ~14k clubs worldwide with no league field, so match by name.
 * Where names clash (Liverpool vs Liverpool Montevideo, a club's women's
 * side), the Premier League club is the highest rated, so keep the best.
 */
function buildOptaIndex(rows) {
  const byName = new Map();
  for (const row of rows) {
    if (row.currentRating == null) continue;
    for (const field of [
      row.contestantName,
      row.contestantShortName,
      row.contestantClubName,
    ]) {
      const key = normalizeName(field);
      if (!key) continue;
      const prev = byName.get(key);
      if (!prev || row.currentRating > prev.currentRating) {
        byName.set(key, row);
      }
    }
  }
  return byName;
}

function optaRatingFor(espnTeam, optaIndex) {
  for (const field of [
    espnTeam.displayName,
    espnTeam.shortDisplayName,
    espnTeam.name,
    espnTeam.location,
  ]) {
    const row = optaIndex.get(normalizeName(field));
    if (row) return row.currentRating;
  }
  return null;
}

function americanToDecimal(american) {
  const n = Number(american);
  if (Number.isNaN(n)) return null;
  if (n > 0) return 1 + n / 100;
  return 1 + 100 / Math.abs(n);
}

function impliedProbabilities(homeAmerican, drawAmerican, awayAmerican) {
  const dec = [
    americanToDecimal(homeAmerican),
    americanToDecimal(drawAmerican),
    americanToDecimal(awayAmerican),
  ];
  if (dec.some((d) => d == null)) return null;
  const raw = dec.map((d) => 1 / d);
  const total = raw.reduce((a, b) => a + b, 0);
  return {
    home: raw[0] / total,
    draw: raw[1] / total,
    away: raw[2] / total,
  };
}

function startOfWeek(date) {
  const d = new Date(date);
  const day = d.getDay();
  const diff = day === 0 ? -6 : 1 - day;
  d.setDate(d.getDate() + diff);
  d.setHours(0, 0, 0, 0);
  return d;
}

function endOfFixtureWindow(weekStart) {
  const d = new Date(weekStart);
  d.setDate(d.getDate() + 8);
  return d;
}

function isInFixtureWindow(kickoffIso, now = new Date()) {
  const kick = new Date(kickoffIso);
  const start = startOfWeek(now);
  const end = endOfFixtureWindow(start);
  return kick >= start && kick < end;
}

function espnDateParam(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}${m}${d}`;
}

function kickoffTime(event) {
  return event.competitions?.[0]?.startDate || event.date;
}

function getMoneylineClose(oddsBlock) {
  if (!oddsBlock?.moneyline) return null;
  const ml = oddsBlock.moneyline;
  const home = ml.home?.close?.odds ?? ml.home?.open?.odds;
  const draw = ml.draw?.close?.odds ?? ml.draw?.open?.odds;
  const away = ml.away?.close?.odds ?? ml.away?.open?.odds;
  if (home == null || draw == null || away == null) return null;
  return { home, draw, away };
}

function formatPct(p) {
  return `${(p * 100).toFixed(1)}%`;
}

function formatKickoffShort(iso) {
  const d = new Date(iso);
  return d.toLocaleString(undefined, {
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** 50% = red, 100% = green; below 50% stays red. */
function pctColor(p) {
  const t = Math.max(0, Math.min(1, (p - 0.5) / 0.5));
  const hue = 8 + t * 112;
  return `hsl(${hue} 62% 52%)`;
}

function buildFixtureMap(events) {
  /** @type {Map<string, { opponent: string, kickoff: string, winOrDraw: number }>} */
  const byTeamId = new Map();

  const upcoming = events.filter((e) => {
    const state = e.competitions?.[0]?.status?.type?.state;
    return state === "pre" || state === "in";
  });

  for (const event of upcoming) {
    const comp = event.competitions[0];
    const home = comp.competitors.find((c) => c.homeAway === "home");
    const away = comp.competitors.find((c) => c.homeAway === "away");
    if (!home?.team || !away?.team) continue;

    const ml = getMoneylineClose(comp.odds?.[0]);
    const implied = ml
      ? impliedProbabilities(ml.home, ml.draw, ml.away)
      : null;
    if (!implied) continue;

    const kickoff = comp.startDate || event.date;
    byTeamId.set(home.team.id, {
      opponent: away.team.shortDisplayName || away.team.displayName,
      kickoff,
      winOrDraw: implied.home + implied.draw,
    });
    byTeamId.set(away.team.id, {
      opponent: home.team.shortDisplayName || home.team.displayName,
      kickoff,
      winOrDraw: implied.away + implied.draw,
    });
  }

  return byTeamId;
}

function formatRating(rating) {
  return rating == null ? "—" : rating.toFixed(1);
}

function renderTable(teams, fixtureByTeamId, tbody) {
  tbody.replaceChildren();
  const sorted = [...teams].sort(
    (a, b) => (b.rating ?? -Infinity) - (a.rating ?? -Infinity)
  );

  sorted.forEach((team) => {
    const fx = fixtureByTeamId.get(team.id);
    const tr = document.createElement("tr");

    let pctCell;
    if (fx?.winOrDraw != null) {
      const width = Math.round(fx.winOrDraw * 100);
      const color = pctColor(fx.winOrDraw);
      const fixtureLabel = `vs ${fx.opponent}`;
      pctCell = `
        <td class="col-num col-pct">
          <div class="pct-bar">
            <span class="pct-value" style="color: ${color}">${formatPct(fx.winOrDraw)}</span>
            <div class="pct-track" aria-hidden="true">
              <div class="pct-fill" style="width: ${width}%; background: ${color}"></div>
            </div>
          </div>
        </td>`;
      tr.innerHTML = `
        <td class="col-rating">${formatRating(team.rating)}</td>
        <td class="team-cell">
          ${team.name}
          <span class="fixture-hint">${fixtureLabel} · ${formatKickoffShort(fx.kickoff)}</span>
        </td>
        ${pctCell}
      `;
    } else {
      tr.innerHTML = `
        <td class="col-rating">${formatRating(team.rating)}</td>
        <td class="team-cell">${team.name}</td>
        <td class="col-num col-pct muted-cell">—</td>
      `;
    }

    tbody.appendChild(tr);
  });
}

async function fetchJson(url, what) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Could not load ${what} (${res.status})`);
  return res;
}

async function loadTeams() {
  const res = await fetchJson(ESPN_STANDINGS, "Premier League teams");
  const data = await res.json();
  const entries = data.children?.[0]?.standings?.entries ?? [];
  return entries.map((e) => e.team);
}

async function loadOpta() {
  const res = await fetchJson(OPTA_POWER_RANKINGS, "Opta ratings");
  const lastModified = res.headers.get("last-modified");
  const rows = await res.json();
  return {
    index: buildOptaIndex(rows),
    updated: lastModified ? new Date(lastModified) : null,
  };
}

async function fetchScoreboardDay(yyyymmdd) {
  const res = await fetch(`${ESPN_SCOREBOARD}?dates=${yyyymmdd}`);
  if (!res.ok) {
    throw new Error(`Could not load fixtures (${res.status})`);
  }
  const data = await res.json();
  return data.events ?? [];
}

async function loadFixtures(now = new Date()) {
  const weekStart = startOfWeek(now);
  const dayParams = [];
  for (let i = 0; i < FIXTURE_FETCH_DAYS; i++) {
    const day = new Date(weekStart);
    day.setDate(weekStart.getDate() + i);
    dayParams.push(espnDateParam(day));
  }

  const batches = await Promise.all(dayParams.map(fetchScoreboardDay));
  const byId = new Map();
  for (const events of batches) {
    for (const event of events) {
      byId.set(event.id, event);
    }
  }

  return [...byId.values()].filter((e) =>
    isInFixtureWindow(kickoffTime(e), now)
  );
}

function matchweekLabel(now = new Date()) {
  const weekStart = startOfWeek(now);
  const weekEnd = new Date(endOfFixtureWindow(weekStart));
  weekEnd.setDate(weekEnd.getDate() - 1);
  return `${weekStart.toLocaleDateString(undefined, { day: "numeric", month: "short" })} – ${weekEnd.toLocaleDateString(undefined, { day: "numeric", month: "short" })}`;
}

async function main() {
  const metaEl = document.getElementById("page-meta");
  const statusEl = document.getElementById("status");
  const tbody = document.querySelector("#lms-table tbody");

  metaEl.textContent = `Matchweek ${matchweekLabel()}`;

  statusEl.textContent = "Loading…";

  try {
    const [espnTeams, opta, events] = await Promise.all([
      loadTeams(),
      loadOpta(),
      loadFixtures(),
    ]);
    const teams = espnTeams.map((t) => ({
      id: t.id,
      name: t.shortDisplayName || t.displayName,
      rating: optaRatingFor(t, opta.index),
    }));
    const updated = opta.updated
      ? ` · Ratings updated ${opta.updated.toLocaleDateString(undefined, { day: "numeric", month: "short" })}`
      : "";
    metaEl.textContent = `Matchweek ${matchweekLabel()}${updated}`;
    renderTable(teams, buildFixtureMap(events), tbody);
    statusEl.textContent = "";
  } catch (err) {
    statusEl.textContent = String(err);
    statusEl.classList.add("error");
  }
}

main();

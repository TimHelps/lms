const ESPN_SCOREBOARD =
  "https://site.api.espn.com/apis/site/v2/sports/soccer/eng.1/scoreboard";
const ESPN_STANDINGS =
  "https://site.api.espn.com/apis/v2/sports/soccer/eng.1/standings";
const OPTA_POWER_RANKINGS =
  "https://dataviz.theanalyst.com/opta-power-rankings/pr-reference.json";

const FIXTURE_FETCH_DAYS = 8;
const RATINGS_CACHE_KEY = "lms-opta-ratings-v1";
const SKELETON_ROWS = 20;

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

function renderSkeleton(tbody) {
  tbody.replaceChildren();
  for (let i = 0; i < SKELETON_ROWS; i++) {
    const tr = document.createElement("tr");
    tr.className = "skeleton-row";
    // Vary bar widths so the placeholder looks like a real list
    const nameWidth = 45 + ((i * 37) % 40);
    tr.innerHTML = `
      <td class="col-rating"><span class="skeleton" style="width: 2rem"></span></td>
      <td class="team-cell"><span class="skeleton" style="width: ${nameWidth}%"></span></td>
      <td class="col-num col-pct"><span class="skeleton" style="width: 6rem"></span></td>
    `;
    tbody.appendChild(tr);
  }
}

/** Saved ratings by ESPN team id, so repeat visits don't wait for Opta. */
function readCachedRatings() {
  try {
    const raw = localStorage.getItem(RATINGS_CACHE_KEY);
    if (!raw) return null;
    const data = JSON.parse(raw);
    return {
      byTeamId: data.byTeamId ?? {},
      updated: data.updated ? new Date(data.updated) : null,
    };
  } catch {
    return null;
  }
}

function saveCachedRatings(byTeamId, updated) {
  try {
    localStorage.setItem(
      RATINGS_CACHE_KEY,
      JSON.stringify({ byTeamId, updated: updated?.toISOString() ?? null })
    );
  } catch {
    // Storage full or disabled: just skip caching
  }
}

function formatShortDate(date) {
  return date.toLocaleDateString(undefined, { day: "numeric", month: "short" });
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
  const table = document.getElementById("lms-table");
  const tbody = table.querySelector("tbody");
  const matchweek = `Matchweek ${matchweekLabel()}`;

  const setMeta = (suffix = "") => {
    metaEl.textContent = suffix ? `${matchweek} · ${suffix}` : matchweek;
  };
  const showError = (err) => {
    statusEl.textContent = String(err);
    statusEl.classList.add("error");
  };

  setMeta();
  renderSkeleton(tbody);
  table.setAttribute("aria-busy", "true");

  // Start the big Opta download straight away, alongside the ESPN calls
  const optaPromise = loadOpta();
  optaPromise.catch(() => {});

  let espnTeams;
  let fixtures;
  try {
    const [teams, events] = await Promise.all([loadTeams(), loadFixtures()]);
    espnTeams = teams;
    fixtures = buildFixtureMap(events);
  } catch (err) {
    table.setAttribute("aria-busy", "false");
    tbody.replaceChildren();
    showError(err);
    return;
  }

  const render = (ratingFor) =>
    renderTable(
      espnTeams.map((t) => ({
        id: t.id,
        name: t.shortDisplayName || t.displayName,
        rating: ratingFor(t),
      })),
      fixtures,
      tbody
    );

  const cached = readCachedRatings();
  const cachedDate = cached?.updated
    ? `Ratings from ${formatShortDate(cached.updated)}`
    : "Saved ratings";
  if (cached) {
    render((t) => cached.byTeamId[t.id] ?? null);
    table.classList.add("ratings-stale");
    setMeta(`${cachedDate} · updating…`);
  }

  try {
    const opta = await optaPromise;
    const byTeamId = {};
    for (const t of espnTeams) byTeamId[t.id] = optaRatingFor(t, opta.index);
    saveCachedRatings(byTeamId, opta.updated);
    render((t) => byTeamId[t.id]);
    setMeta(
      opta.updated ? `Ratings updated ${formatShortDate(opta.updated)}` : ""
    );
  } catch (err) {
    if (cached) {
      setMeta(`${cachedDate} (couldn't refresh)`);
    } else {
      tbody.replaceChildren();
      showError(err);
    }
  } finally {
    table.classList.remove("ratings-stale");
    table.setAttribute("aria-busy", "false");
  }
}

main();

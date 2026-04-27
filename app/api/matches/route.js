import { NextResponse } from 'next/server';
import { buildDefaultCricketContext, calculateCricketProjection, getVenueProfile } from '../../lib/cricketModel';

export const dynamic = 'force-dynamic';

const BASE_URL = 'https://api.the-odds-api.com/v4';
const SAFE_THRESHOLD = 70;

function clampNumber(value, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return min;
  return Math.max(min, Math.min(max, number));
}

function buildTimeWindow(searchParams) {
  const daysAhead = clampNumber(searchParams.get('daysAhead') || process.env.ODDS_DAYS_AHEAD || 7, 1, 30);
  const hoursBack = clampNumber(searchParams.get('hoursBack') || process.env.ODDS_HOURS_BACK || 12, 0, 48);
  const now = new Date();
  const from = new Date(now.getTime() - hoursBack * 60 * 60 * 1000);
  const to = new Date(now.getTime() + daysAhead * 24 * 60 * 60 * 1000);
  return { daysAhead, hoursBack, now, from, to };
}

function isEventInsideWindow(event, from, to) {
  const commence = new Date(event?.commence_time);
  if (Number.isNaN(commence.getTime())) return false;
  return commence >= from && commence <= to;
}


function detectSport(sportObject) {
  const text = `${sportObject.key} ${sportObject.group} ${sportObject.title}`.toLowerCase();
  if (text.includes('cricket')) return 'Cricket';
  if (text.includes('tennis')) return 'Tennis';
  if (text.includes('soccer') || text.includes('football')) return 'Football';
  return sportObject.group || 'Sport';
}

function marketLabel(key, sport) {
  if (key === 'h2h') return sport === 'Football' ? 'Match Winner / 1X2' : 'Match Winner';
  if (key === 'totals') {
    if (sport === 'Cricket') return 'Total Runs';
    if (sport === 'Football') return 'Total Goals';
    if (sport === 'Tennis') return 'Total Games';
    return 'Total';
  }
  if (key === 'spreads') return sport === 'Football' ? 'Handicap' : 'Spread / Handicap';
  return key;
}

function statusForProbability(probability) {
  if (probability >= SAFE_THRESHOLD) return 'Still Safe';
  if (probability >= 65) return 'Borderline';
  return 'No Safe Bet';
}

function explainMarket(marketKey, probability, bookmakerCount, sport) {
  const base = `Market-implied probability after normalising bookmaker margin across ${bookmakerCount} bookmaker${bookmakerCount === 1 ? '' : 's'}.`;
  if (sport === 'Cricket' && marketKey === 'totals') {
    if (probability >= SAFE_THRESHOLD) return `${base} It clears the 70% threshold from odds consensus. Use the cricket live lab to re-check score, overs, wickets, venue, required rate, and projected total before treating it as locked.`;
    return `${base} Cricket totals need live context. This is below 70%, so the model skips unless live score inputs later improve the projection.`;
  }
  if (probability >= SAFE_THRESHOLD) return `${base} It clears the 70% discipline threshold, but should still be checked against team/player news, venue, and live context.`;
  if (probability >= 65) return `${base} It is close, but the model skips it because it is below 70%.`;
  if (marketKey === 'totals') return `${base} Totals are useful markets, but this line does not show enough consensus strength.`;
  return `${base} This outcome is not strong enough for a safe recommendation.`;
}

function average(values) {
  if (!values.length) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function normaliseMarkets(event, sport) {
  const groups = new Map();

  for (const bookmaker of event.bookmakers || []) {
    for (const market of bookmaker.markets || []) {
      for (const outcome of market.outcomes || []) {
        if (!outcome.price || Number(outcome.price) <= 1) continue;
        const pointText = outcome.point !== undefined ? ` ${outcome.point > 0 ? '+' : ''}${outcome.point}` : '';
        const groupKey = market.key === 'h2h' ? 'h2h' : `${market.key}:${outcome.point ?? 'main'}`;
        const outcomeName = `${outcome.name}${pointText}`;

        if (!groups.has(groupKey)) {
          groups.set(groupKey, {
            key: market.key,
            point: outcome.point,
            outcomes: new Map(),
            bookmakers: new Set()
          });
        }

        const group = groups.get(groupKey);
        group.bookmakers.add(bookmaker.title || bookmaker.key);

        if (!group.outcomes.has(outcomeName)) {
          group.outcomes.set(outcomeName, {
            name: outcomeName,
            prices: [],
            bestPrice: Number(outcome.price)
          });
        }

        const item = group.outcomes.get(outcomeName);
        item.prices.push(Number(outcome.price));
        item.bestPrice = Math.max(item.bestPrice, Number(outcome.price));
      }
    }
  }

  const results = [];

  for (const group of groups.values()) {
    const outcomes = [...group.outcomes.values()].map((outcome) => {
      const avgPrice = average(outcome.prices);
      return {
        ...outcome,
        avgPrice,
        rawImplied: avgPrice ? 1 / avgPrice : 0
      };
    });

    if (outcomes.length < 2) continue;

    const totalRaw = outcomes.reduce((sum, outcome) => sum + outcome.rawImplied, 0);
    if (!totalRaw) continue;

    for (const outcome of outcomes) {
      const probability = Math.round((outcome.rawImplied / totalRaw) * 100);
      results.push({
        market: marketLabel(group.key, sport),
        outcome: outcome.name,
        point: group.point,
        probability,
        bestOdds: outcome.bestPrice?.toFixed(2),
        safe: probability >= SAFE_THRESHOLD,
        status: statusForProbability(probability),
        reasoning: explainMarket(group.key, probability, group.bookmakers.size, sport)
      });
    }
  }

  return results
    .sort((a, b) => b.probability - a.probability)
    .slice(0, 12);
}

async function fetchJson(url) {
  const response = await fetch(url, { cache: 'no-store' });
  const text = await response.text();

  if (!response.ok) {
    throw new Error(`The Odds API error ${response.status}: ${text.slice(0, 240)}`);
  }

  return JSON.parse(text);
}

function sportMatchesRequested(sportObject, requestedSports) {
  const text = `${sportObject.key} ${sportObject.group} ${sportObject.title}`.toLowerCase();

  return requestedSports.some((requested) => {
    if (requested === 'football') return text.includes('soccer') || text.includes('football');
    return text.includes(requested);
  });
}

export async function GET(request) {
  const apiKey = process.env.ODDS_API_KEY;

  if (!apiKey || apiKey.includes('PASTE_YOUR')) {
    return NextResponse.json(
      { error: 'Missing ODDS_API_KEY. Add it to .env.local and restart npm run dev.' },
      { status: 400 }
    );
  }

  const { searchParams } = new URL(request.url);
  const timeWindow = buildTimeWindow(searchParams);
  const requestedSports = (searchParams.get('sports') || 'cricket,tennis,football')
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);

  const regions = process.env.ODDS_REGIONS || 'uk,eu,au';
  const markets = process.env.ODDS_MARKETS || 'h2h,spreads,totals';
  const maxSports = Number(process.env.MAX_SPORTS || 8);

  try {
    const sportsUrl = `${BASE_URL}/sports/?apiKey=${apiKey}`;
    const sports = await fetchJson(sportsUrl);

    const selectedSports = sports
      .filter((sport) => sport.active)
      .filter((sport) => !String(sport.key).includes('winner'))
      .filter((sport) => sportMatchesRequested(sport, requestedSports))
      .slice(0, maxSports);

    if (!selectedSports.length) {
      return NextResponse.json({ matches: [], source: 'The Odds API connected, but no selected sports are in season right now.' });
    }

    const oddsResponses = await Promise.allSettled(
      selectedSports.map(async (sport) => {
        const oddsUrl = `${BASE_URL}/sports/${sport.key}/odds?apiKey=${apiKey}&regions=${encodeURIComponent(regions)}&markets=${encodeURIComponent(markets)}&oddsFormat=decimal&dateFormat=iso&commenceTimeFrom=${encodeURIComponent(timeWindow.from.toISOString())}&commenceTimeTo=${encodeURIComponent(timeWindow.to.toISOString())}`;
        const events = await fetchJson(oddsUrl);
        return { sport, events };
      })
    );

    const matches = [];

    for (const result of oddsResponses) {
      if (result.status !== 'fulfilled') continue;
      const { sport, events } = result.value;
      const sportName = detectSport(sport);

      for (const event of events || []) {
        if (!isEventInsideWindow(event, timeWindow.from, timeWindow.to)) continue;
        const marketsList = normaliseMarkets(event, sportName);
        if (!marketsList.length) continue;

        const commence = new Date(event.commence_time);
        const now = new Date();
        const isLive = commence <= now;

        const matchPayload = {
          id: event.id,
          sport: sportName,
          league: sport.title || sport.group || sport.key,
          match: `${event.away_team || 'Away'} vs ${event.home_team || 'Home'}`,
          status: isLive ? 'Live' : 'Upcoming',
          startTime: commence.toLocaleString('en-PK', {
            dateStyle: 'medium',
            timeStyle: 'short',
            timeZone: 'Asia/Karachi'
          }),
          commenceTimeUtc: event.commence_time,
          venue: 'Venue not included in odds feed',
          source: `The Odds API live odds feed • next ${timeWindow.daysAhead} day${timeWindow.daysAhead === 1 ? '' : 's'}`,
          research: [
            'Live odds have been fetched from the API and converted into margin-normalised market probability.',
            sportName === 'Cricket'
              ? 'Cricket mode is enabled: open the match and enter score, overs, wickets, line, format, and venue to run live totals projection.'
              : 'This is a market-consensus layer. Add sport-specific stats APIs for deeper calibration.',
            'The model still skips every market below 70% calibrated probability.'
          ],
          markets: marketsList
        };

        if (sportName === 'Cricket') {
          const cricketContext = buildDefaultCricketContext(matchPayload);
          const cricketProjection = calculateCricketProjection(cricketContext);
          matchPayload.cricketContext = cricketContext;
          matchPayload.cricketProjection = cricketProjection;
          matchPayload.venueProfile = getVenueProfile(matchPayload.venue);
        }

        matches.push(matchPayload);
      }
    }

    matches.sort((a, b) => {
      const aTime = new Date(a.commenceTimeUtc || 0).getTime();
      const bTime = new Date(b.commenceTimeUtc || 0).getTime();
      if (aTime !== bTime) return aTime - bTime;
      const bBest = b.markets?.[0]?.probability || 0;
      const aBest = a.markets?.[0]?.probability || 0;
      return bBest - aBest;
    });

    return NextResponse.json({
      source: `The Odds API live odds feed + Cricket Live Model Lab • next ${timeWindow.daysAhead} day${timeWindow.daysAhead === 1 ? '' : 's'}`,
      threshold: SAFE_THRESHOLD,
      window: {
        from: timeWindow.from.toISOString(),
        to: timeWindow.to.toISOString(),
        daysAhead: timeWindow.daysAhead,
        hoursBack: timeWindow.hoursBack
      },
      fetchedAt: new Date().toISOString(),
      matches
    });
  } catch (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

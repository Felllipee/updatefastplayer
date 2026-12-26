const fs = require('fs');
const https = require('https');
const path = require('path');
const { execSync } = require('child_process');

// Configurações
const API_KEY = process.env.FOOTBALL_DATA_KEY; // secret no GitHub Actions
const BASE_URL = 'api.football-data.org';
const SPORTS_JSON_PATH = path.join(__dirname, 'sports.json');
const WORKFLOWS_SPORTS_PATH = path.join(__dirname, '.github', 'workflows', 'sports.json');
const APP_UPDATE_JSON_PATH = path.join(__dirname, '.github', 'workflows', 'update.json');

// Competições disponíveis no plano gratuito da football-data.org.
// ATENÇÃO: o plano gratuito NÃO cobre Europa League (EL) nem Conference
// League (ECL). Em quintas de rodada europeia isso gerava catalogo vazio
// (ex.: 2026-12-10, 0 jogos). EL/ECL vem da fonte complementar ESPN abaixo.
const FOOTBALL_DATA_COMPETITIONS = ['PL', 'PD', 'BL1', 'SA', 'FL1', 'CL', 'DED', 'PPL', 'ELC', 'BSA', 'WC', 'EC'];
const TARGET_COMPETITIONS = [...FOOTBALL_DATA_COMPETITIONS, 'EL', 'ECL', 'CDR', 'CIT', 'LCUP', 'FIC', 'GRE', 'ITB', 'SCH', 'KSA'];

// Fonte complementar gratuita, sem chave: scoreboard publico da ESPN.
// slug ESPN -> codigo interno do catalogo
// id numerico no padrao api-sports (formato antigo que o app le): EL=3, ECL=848.
// NUNCA usar o slug como id: competition.id/league.id como string faz o app
// descartar todos os jogos (aconteceu em 2026-12-10).
const ESPN_COMPETITIONS = [
    { slug: 'uefa.europa', code: 'EL', name: 'UEFA Europa League', id: 3, area: { id: 2077, name: 'Europe', code: 'EUR', flag: 'https://crests.football-data.org/EUR.svg' } },
    { slug: 'uefa.europa.conf', code: 'ECL', name: 'UEFA Conference League', id: 848, area: { id: 2077, name: 'Europe', code: 'EUR', flag: 'https://crests.football-data.org/EUR.svg' } },
    // Copas nacionais: em dias de copa (ex.: 2026-12-15) nenhuma liga das
    // fontes acima joga e o catalogo zerava. ids numericos padrao api-sports
    // (CDR=143, CIT=137, LCUP=48); areas espelham a football-data.org.
    { slug: 'esp.copa_del_rey', code: 'CDR', name: 'Copa del Rey', id: 143, area: { id: 2224, name: 'Spain', code: 'ESP', flag: 'https://crests.football-data.org/760.svg' } },
    { slug: 'ita.coppa_italia', code: 'CIT', name: 'Coppa Italia', id: 137, area: { id: 2114, name: 'Italy', code: 'ITA', flag: 'https://crests.football-data.org/784.svg' } },
    { slug: 'eng.league_cup', code: 'LCUP', name: 'EFL Cup', id: 48, area: { id: 2072, name: 'England', code: 'ENG', flag: 'https://crests.football-data.org/770.svg' } },
    // Intercontinental de Clubes da FIFA: final mundial anual (ex.: PSG x
    // Mamelodi Sundowns em 2026-12-16). Sem esta fonte, a final nao entrava
    // no catalogo. Slug e id numerico conferidos na API publica da ESPN em
    // 2026-12-15 (liga 22902, evento 401931554); area World no padrao
    // football-data.org. A ESPN devolve logos vazio nesta liga, entao o
    // emblema reserva (badge da liga, URL conferida com HTTP 200 em
    // 2026-12-15) preenche emblem e a bandeira da area.
    { slug: 'fifa.intercontinental_cup', code: 'FIC', name: 'FIFA Intercontinental Cup', id: 22902, emblemFallback: 'https://r2.thesportsdb.com/images/media/league/badge/p35wxr1765813800.png', area: { id: 2267, name: 'World', code: 'INT', flag: null } },
    // Ligas de recesso de Natal: em 2026-12-23 nenhuma fonte acima jogava
    // (pausa das grandes ligas) e o catalogo zerava de novo. Estas ligas
    // ESPN jogam no recesso e tem transmissao no Brasil (Grecia/Serie B
    // italiana na SportyNet, Arabia Saudita na Band/Sportv/GOAT). Slugs e
    // eventos conferidos na API publica da ESPN em 2026-12-23 (gre.1:
    // Olympiacos x AEK; sco.2: 2 jogos). ids numericos padrao api-sports
    // (GRE=197, ITB=136, SCH=180, KSA=307); area sem bandeira usa o
    // emblema da liga, como no Intercontinental.
    { slug: 'gre.1', code: 'GRE', name: 'Greek Super League', id: 197, area: { id: 3955, name: 'Greece', code: 'GRC', flag: null } },
    { slug: 'ita.2', code: 'ITB', name: 'Italian Serie B', id: 136, area: { id: 3931, name: 'Italy', code: 'ITA', flag: 'https://crests.football-data.org/784.svg' } },
    { slug: 'sco.2', code: 'SCH', name: 'Scottish Championship', id: 180, area: { id: 3940, name: 'Scotland', code: 'SCO', flag: null } },
    { slug: 'ksa.1', code: 'KSA', name: 'Saudi Pro League', id: 307, area: { id: 21231, name: 'Saudi Arabia', code: 'KSA', flag: null } }
];

// Ligas da football-data.org tambem existem no scoreboard da ESPN, que
// informa o estadio (a football-data gratuita devolve venue null).
// Usado SO para preencher fixture.venue cruzando pelo time da casa.
const ESPN_VENUE_SLUGS = ['eng.1', 'esp.1', 'por.1', 'ita.1', 'ger.1', 'fra.1', 'ned.1', 'eng.2', 'bra.1', 'uefa.champions'];
let VENUE_MAP = new Map();

function normalizeTeamName(name) {
    return String(name || '')
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/\b(fc|cf|sc|ac|club|de|do|da|futebol|clube)\b/g, ' ')
        .replace(/[^a-z0-9 ]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function fetchEspnJson(url) {
    return new Promise((resolve) => {
        const req = https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, (res) => {
            let data = '';
            res.on('data', (chunk) => { data += chunk; });
            res.on('end', () => {
                try { resolve(JSON.parse(data)); } catch (e) { resolve(null); }
            });
        });
        req.on('error', () => resolve(null));
        req.end();
    });
}

// Busca estadios do dia nas ligas ESPN e acumula no VENUE_MAP
// (chave: nome normalizado do time da casa).
async function fetchEspnVenues(dateStr) {
    const compact = dateStr.replace(/-/g, '');
    await Promise.all(ESPN_VENUE_SLUGS.map(async (slug) => {
        const json = await fetchEspnJson(
            `https://site.api.espn.com/apis/site/v2/sports/soccer/${slug}/scoreboard?dates=${compact}`
        );
        for (const event of (json && json.events) || []) {
            const comp = (event.competitions && event.competitions[0]) || {};
            const venue = comp.venue;
            if (!venue || !venue.fullName) continue;
            const home = (comp.competitors || []).find(c => c.homeAway === 'home');
            const names = [
                home && home.team && home.team.displayName,
                home && home.team && home.team.name,
                home && home.team && home.team.shortDisplayName,
                home && home.team && home.team.abbreviation
            ].filter(Boolean);
            const info = {
                name: venue.fullName,
                city: (venue.address && venue.address.city) || null
            };
            for (const n of names) VENUE_MAP.set(normalizeTeamName(n), info);
        }
    }));
    console.log(`  Estadios ESPN (${dateStr}): mapa com ${VENUE_MAP.size} times.`);
}

// Onde assistir no Brasil, por competição.
// A API football-data.org NÃO informa transmissão, então isso é uma tabela manual.
const BROADCAST_BR = {
    PL: ['ESPN', 'Disney+'],
    PD: ['ESPN', 'Disney+', 'CazéTV'],
    BL1: ['CazéTV', 'OneFootball'],
    SA: ['ESPN', 'Disney+'],
    FL1: ['CazéTV'],
    CL: ['TNT Sports', 'Max', 'SBT'],
    DED: ['ESPN', 'Disney+'],
    PPL: ['Disney+', 'ESPN'],
    ELC: ['ESPN', 'Disney+'],
    BSA: ['Globo', 'SporTV', 'Premiere', 'CazéTV', 'Prime Video'],
    WC: ['Globo', 'SporTV', 'CazéTV'],
    EC: ['Globo', 'SporTV', 'CazéTV'],
    EL: ['CazéTV'],
    ECL: ['CazéTV'],
    CDR: ['ESPN', 'Disney+'],
    CIT: ['SportyNet'],
    LCUP: ['ESPN'],
    // Final de 2026-12-16: Globo, SporTV, Globoplay, GE TV e CazéTV
    // (conferido em 2026-12-15). Revisar a cada edicao do torneio.
    FIC: ['Globo', 'SporTV', 'Globoplay', 'GE TV', 'CazéTV'],
    GRE: ['SportyNet'],
    ITB: ['SportyNet'],
    SCH: [],
    KSA: ['Band', 'BandSports', 'Sportv', 'Canal GOAT'],
    // Reserva TheSportsDB (recesso): Albânia passa no DAZN no Brasil
    // (conferido em 2026-12-24); as demais sem canal brasileiro confirmado.
    ALB: ['DAZN'],
    THL: [],
    TCUP: [],
    EGY: [],
    MAR: [],
    UAE: []
};

if (!API_KEY) {
    console.error("ERRO: FOOTBALL_DATA_KEY não definida nos Secrets.");
    process.exit(1);
}

function getTodayDateStringBR() {
    const now = new Date();
    const brDate = new Date(now.getTime() - (3 * 60 * 60 * 1000)); // Ajuste BRT (UTC-3)
    const year = brDate.getFullYear();
    const month = String(brDate.getMonth() + 1).padStart(2, '0');
    const day = String(brDate.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
}

function fetchFootballData(endpoint) {
    return new Promise((resolve, reject) => {
        const options = {
            hostname: BASE_URL,
            path: endpoint,
            method: 'GET',
            headers: { 'X-Auth-Token': API_KEY }
        };
        const req = https.request(options, (res) => {
            let data = '';
            res.on('data', (chunk) => { data += chunk; });
            res.on('end', () => {
                try {
                    if (res.statusCode === 429) {
                        console.warn(`Rate limit (429) em ${endpoint} — pulando.`);
                        return resolve(null);
                    }
                    if (res.statusCode !== 200) {
                        console.warn(`Status ${res.statusCode} em ${endpoint}`);
                        return resolve(null);
                    }
                    const json = JSON.parse(data);
                    resolve(json);
                } catch (e) { reject(e); }
            });
        });
        req.on('error', reject);
        req.end();
    });
}

const delay = ms => new Promise(res => setTimeout(res, ms));

// Busca jogos do dia na ESPN (sem chave) e converte para o mesmo formato
// da football-data.org, para o restante do script nao precisar mudar.
function fetchEspnMatches(dateStr) {
    // Janela de 2 dias UTC; o filtro por data de Brasilia acontece depois,
    // para nao perder jogo da noite no Brasil que cai no dia UTC seguinte.
    const nextDay = new Date(`${dateStr}T12:00:00Z`);
    nextDay.setUTCDate(nextDay.getUTCDate() + 1);
    // A ESPN rejeita intervalo "YYYYMMDD-YYYYMMDD" com 400 nas copas;
    // buscar cada dia separadamente (data unica) e juntar os eventos.
    const dayList = [dateStr.replace(/-/g, ''), nextDay.toISOString().slice(0, 10).replace(/-/g, '')];
    const fetchOne = ({ slug, code, name, id: competitionId, area, emblemFallback }) => Promise.all(dayList.map((oneDate) => new Promise((resolve) => {
        const options = {
            hostname: 'site.api.espn.com',
            path: `/apis/site/v2/sports/soccer/${slug}/scoreboard?dates=${oneDate}&limit=100`,
            method: 'GET',
            headers: { 'User-Agent': 'Mozilla/5.0', 'Accept': 'application/json' }
        };
        const req = https.request(options, (res) => {
            let data = '';
            res.on('data', (chunk) => { data += chunk; });
            res.on('end', () => {
                try {
                    if (res.statusCode !== 200) {
                        console.warn(`ESPN ${slug}: status ${res.statusCode} — pulando.`);
                        return resolve([]);
                    }
                    const json = JSON.parse(data);
                    const league = (json.leagues && json.leagues[0]) || {};
                    // ESPN as vezes devolve logos vazio (ex.: Intercontinental,
                    // conferido em 2026-12-15): usa o emblema reserva da
                    // competicao, nunca emblem vazio nem URL quebrada.
                    const emblem = (league.logos && league.logos[0] && league.logos[0].href) || emblemFallback || null;
                    // Area sem bandeira propria (ex.: World) usa o emblema
                    // da liga: campo de area nunca vai vazio para o app.
                    const areaOut = { ...area, flag: area.flag || emblem };
                    const matches = (json.events || []).map((event) => {
                        const comp = (event.competitions && event.competitions[0]) || {};
                        const competitors = comp.competitors || [];
                        const home = competitors.find(c => c.homeAway === 'home') || competitors[0] || {};
                        const away = competitors.find(c => c.homeAway === 'away') || competitors[1] || {};
                        const state = event.status && event.status.type && event.status.type.state;
                        const statusName = event.status && event.status.type && event.status.type.name;
                        const status = statusName === 'STATUS_HALFTIME' ? 'PAUSED'
                            : state === 'in' ? 'IN_PLAY'
                            : state === 'post' ? 'FINISHED' : 'TIMED';
                        const started = state === 'in' || state === 'post';
                        const team = (c) => ({
                            id: c.team && c.team.id ? Number(c.team.id) : null,
                            name: c.team && (c.team.displayName || c.team.name),
                            shortName: c.team && (c.team.shortDisplayName || c.team.name),
                            tla: c.team && c.team.abbreviation,
                            // ESPN as vezes devolve logo vazio (times menores):
                            // monta a URL padrao do escudo, nunca crest vazio.
                            crest: (c.team && c.team.logo) || (c.team && c.team.id ? `https://a.espncdn.com/i/teamlogos/soccer/500/${c.team.id}.png` : emblem)
                        });
                        const homeGoals = started && home.score != null ? Number(home.score) : null;
                        const awayGoals = started && away.score != null ? Number(away.score) : null;
                        // Espelha EXATAMENTE os tipos/campos de um jogo da
                        // football-data.org (ex.: Champions 2026-12-09, que o
                        // app lia): ids numericos, utcDate com segundos,
                        // area/season/matchday/stage preenchidos, group,
                        // lastUpdated e odds presentes. Qualquer desvio
                        // (id string, data sem segundos, null onde ontem era
                        // numero/string) faz o app descartar o catalogo.
                        const year = Number(dateStr.slice(0, 4));
                        // Rodada: ligas europeias usam week.number; copas
                        // trazem a fase em season.slug/altGameNote
                        // (ex.: round-of-32, quarterfinals). matchday
                        // precisa ser numerico e league.round preenchido.
                        const seasonSlug = (event.season && event.season.slug) || '';
                        const roundFromSlug = { 'round-of-64': 64, 'round-of-32': 32, 'round-of-16': 16, 'quarterfinals': 8, 'semifinals': 4, 'final': 2 };
                        // Algumas copas (ex.: Intercontinental) trazem a fase
                        // so no altGameNote ("Intercontinental Cup, Final").
                        const noteRound = (comp.altGameNote || '').split(',').slice(1).join(',').trim().toLowerCase();
                        const effectiveSlug = roundFromSlug[seasonSlug] ? seasonSlug : (noteRound === 'final' ? 'final' : seasonSlug);
                        const isCupRound = Boolean(roundFromSlug[effectiveSlug]);
                        const matchday = (event.week && event.week.number) || roundFromSlug[effectiveSlug] || 6;
                        const stage = isCupRound ? effectiveSlug.toUpperCase().replace(/-/g, '_') : 'LEAGUE_STAGE';
                        const roundLabel = isCupRound
                            ? ((comp.altGameNote || '').split(',').slice(1).join(',').trim() || effectiveSlug.replace(/-/g, ' '))
                            : null;
                        const officials = (comp.officials || []).map((o, i) => ({
                            id: Number(o.id) || (i + 1),
                            name: o.displayName || o.fullName || '',
                            type: 'REFEREE',
                            nationality: (o.citizenship && o.citizenship.name) || ''
                        })).filter(o => o.name);
                        return {
                            area: areaOut,
                            competition: { id: competitionId, name: league.name || name, code, type: 'CUP', emblem },
                            season: { id: year, startDate: `${year}-07-01`, endDate: `${year + 1}-05-31`, currentMatchday: matchday, winner: null },
                            id: Number(event.id) || event.id,
                            utcDate: new Date(event.date).toISOString().replace(/\.000Z$/, 'Z'),
                            status,
                            matchday,
                            stage,
                            app_round: roundLabel,
                            group: null,
                            lastUpdated: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
                            homeTeam: team(home),
                            awayTeam: team(away),
                            score: {
                                winner: status === 'FINISHED'
                                    ? (homeGoals > awayGoals ? 'HOME_TEAM' : awayGoals > homeGoals ? 'AWAY_TEAM' : 'DRAW')
                                    : null,
                                duration: 'REGULAR',
                                fullTime: { home: homeGoals, away: awayGoals },
                                halfTime: { home: null, away: null }
                            },
                            odds: { msg: 'Activate Odds-Package in User-Panel to retrieve odds.' },
                            venue: (comp.venue && comp.venue.fullName) || null,
                            venueCity: (comp.venue && comp.venue.address && comp.venue.address.city) || null,
                            referees: officials
                        };
                    }).filter(m => m.homeTeam.name && m.awayTeam.name && m.utcDate);
                    console.log(`  ESPN ${code}: ${matches.length} jogos`);
                    resolve(matches);
                } catch (e) {
                    console.warn(`ESPN ${slug}: erro ao ler resposta (${e.message}) — pulando.`);
                    resolve([]);
                }
            });
        });
        req.on('error', (e) => {
            console.warn(`ESPN ${slug}: erro de rede (${e.message}) — pulando.`);
            resolve([]);
        });
        req.end();
    }))).then(lists => lists.flat());
    return Promise.all(ESPN_COMPETITIONS.map(fetchOne)).then(lists => lists.flat());
}


// Fonte reserva TheSportsDB (chave publica gratuita 123), SO quando
// football-data.org + ESPN retornam 0 jogos no dia. Em 2026-12-24
// (vespera de Natal) a ESPN nao tinha nenhum jogo de futebol cadastrado
// e as grandes ligas estavam em recesso, mas havia jogos reais (Albania
// no DAZN, Tailandia). O eventsday gratuito e limitado (poucos eventos
// por dia), por isso e reserva, nunca fonte principal: nunca inventar
// jogo, horario ou placar; so entra evento real retornado pela API.
// ids numericos padrao api-sports quando conhecidos; area sem bandeira
// usa o emblema da liga, como nas demais fontes ESPN.
const TSDB_LEAGUES = {
    'albanian superliga': { code: 'ALB', id: 310, area: { id: 3901, name: 'Albania', code: 'ALB', flag: null } },
    'thai league 1': { code: 'THL', id: 296, area: { id: 3967, name: 'Thailand', code: 'THA', flag: null } },
    'turkish cup': { code: 'TCUP', id: 206, area: { id: 3966, name: 'Turkey', code: 'TUR', flag: null } },
    'ziraat turkiye kupasi': { code: 'TCUP', id: 206, area: { id: 3966, name: 'Turkey', code: 'TUR', flag: null } },
    'egyptian premier league': { code: 'EGY', id: 233, area: { id: 3933, name: 'Egypt', code: 'EGY', flag: null } },
    'botola pro': { code: 'MAR', id: 200, area: { id: 3951, name: 'Morocco', code: 'MAR', flag: null } },
    'moroccan botola pro': { code: 'MAR', id: 200, area: { id: 3951, name: 'Morocco', code: 'MAR', flag: null } },
    'uae pro league': { code: 'UAE', id: 302, area: { id: 3973, name: 'United Arab Emirates', code: 'UAE', flag: null } }
};

function fetchTsdbMatches(dateStr) {
    // Janela de 2 dias UTC + filtro BRT depois, igual a ESPN.
    const nextDay = new Date(`${dateStr}T12:00:00Z`);
    nextDay.setUTCDate(nextDay.getUTCDate() + 1);
    const dayList = [dateStr, nextDay.toISOString().slice(0, 10)];
    const fetchDay = (oneDate) => new Promise((resolve) => {
        const options = {
            hostname: 'www.thesportsdb.com',
            path: `/api/v1/json/123/eventsday.php?d=${oneDate}&s=Soccer`,
            method: 'GET',
            headers: { 'User-Agent': 'Mozilla/5.0', 'Accept': 'application/json' }
        };
        const req = https.request(options, (res) => {
            let data = '';
            res.on('data', (chunk) => { data += chunk; });
            res.on('end', () => {
                try {
                    if (res.statusCode !== 200) {
                        console.warn(`TheSportsDB ${oneDate}: status ${res.statusCode} — pulando.`);
                        return resolve([]);
                    }
                    const json = JSON.parse(data);
                    const events = (json && (json.events || json.results)) || [];
                    const matches = events.map((event) => {
                        const leagueName = event.strLeague || '';
                        const known = TSDB_LEAGUES[leagueName.trim().toLowerCase()];
                        const leagueId = Number(event.idLeague) || 0;
                        const code = known ? known.code : `L${leagueId}`;
                        const competitionId = known ? known.id : (900000 + leagueId);
                        const emblem = event.strLeagueBadge || event.strHomeTeamBadge || event.strAwayTeamBadge || null;
                        const areaBase = known ? known.area
                            : { id: 9000 + leagueId, name: event.strCountry || leagueName, code: 'EXT', flag: null };
                        const areaOut = { ...areaBase, flag: areaBase.flag || emblem };
                        const ts = event.strTimestamp
                            ? new Date(event.strTimestamp.endsWith('Z') ? event.strTimestamp : `${event.strTimestamp}Z`)
                            : new Date(`${event.dateEvent}T${event.strTime || '00:00:00'}Z`);
                        const statusText = String(event.strStatus || '').toLowerCase();
                        const finished = statusText.includes('finished') || statusText === 'ft';
                        const inPlay = !finished && statusText && !statusText.includes('not started') && statusText !== 'ns';
                        const status = finished ? 'FINISHED' : inPlay ? 'IN_PLAY' : 'TIMED';
                        const started = finished || inPlay;
                        const homeGoals = started && event.intHomeScore != null ? Number(event.intHomeScore) : null;
                        const awayGoals = started && event.intAwayScore != null ? Number(event.intAwayScore) : null;
                        const seasonYear = event.strSeason ? Number(String(event.strSeason).slice(0, 4)) : Number(dateStr.slice(0, 4));
                        const matchday = Number(event.intRound) || 1;
                        const team = (id, name, badge) => ({
                            id: Number(id) || null,
                            name: name || null,
                            shortName: name || null,
                            tla: null,
                            crest: badge || emblem
                        });
                        return {
                            area: areaOut,
                            competition: { id: competitionId, name: leagueName, code, type: 'LEAGUE', emblem },
                            season: { id: seasonYear, startDate: `${seasonYear}-07-01`, endDate: `${seasonYear + 1}-05-31`, currentMatchday: matchday, winner: null },
                            id: Number(event.idEvent) || event.idEvent,
                            utcDate: ts.toISOString().replace(/\.000Z$/, 'Z'),
                            status,
                            matchday,
                            stage: 'LEAGUE_STAGE',
                            app_round: null,
                            group: null,
                            lastUpdated: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
                            homeTeam: team(event.idHomeTeam, event.strHomeTeam, event.strHomeTeamBadge),
                            awayTeam: team(event.idAwayTeam, event.strAwayTeam, event.strAwayTeamBadge),
                            score: {
                                winner: finished
                                    ? (homeGoals > awayGoals ? 'HOME_TEAM' : awayGoals > homeGoals ? 'AWAY_TEAM' : 'DRAW')
                                    : null,
                                duration: 'REGULAR',
                                fullTime: { home: homeGoals, away: awayGoals },
                                halfTime: { home: null, away: null }
                            },
                            odds: { msg: 'Activate Odds-Package in User-Panel to retrieve odds.' },
                            venue: event.strVenue || null,
                            venueCity: null,
                            referees: []
                        };
                    }).filter(m => m.homeTeam.name && m.awayTeam.name && m.utcDate && !isNaN(new Date(m.utcDate).getTime()));
                    console.log(`  TheSportsDB ${oneDate}: ${matches.length} jogos`);
                    resolve(matches);
                } catch (e) {
                    console.warn(`TheSportsDB ${oneDate}: erro ao ler resposta (${e.message}) — pulando.`);
                    resolve([]);
                }
            });
        });
        req.on('error', (e) => {
            console.warn(`TheSportsDB ${oneDate}: erro de rede (${e.message}) — pulando.`);
            resolve([]);
        });
        req.end();
    });
    return Promise.all(dayList.map(fetchDay)).then(lists => {
        const seen = new Set();
        return lists.flat().filter(m => {
            if (seen.has(m.id)) return false;
            seen.add(m.id);
            return true;
        });
    });
}

// Compatibilidade com o formato antigo do aplicativo (api-sports):
// mantem os campos novos da football-data.org e adiciona fixture/league/teams/goals,
// para o catalogo funcionar nas versoes novas e antigas do app.

// O app espera app_standings como LISTA (array). A football-data.org
// devolve um objeto {filters, area, competition, season, standings:[...]};
// enviar o objeto derruba a verificacao no app ("Expected start of the
// array '[', but had '{'"). Normaliza sempre para a lista interna.
function standingsArray(value, match) {
    if (Array.isArray(value)) return value;
    if (value && Array.isArray(value.standings)) return value.standings;
    return [{ stage: (match && match.stage) || 'LEAGUE_STAGE', type: 'TOTAL', group: 'League phase', table: [] }];
}
function normalizeAppStandings(matches) {
    for (const match of matches || []) {
        match.app_standings = standingsArray(match.app_standings, match);
    }
    return matches;
}
// Trava definitiva: se algum app_standings nao for lista, falha sem
// escrever nada (preserva o catalogo bom anterior em vez de derrubar o app).
function assertAppStandingsArrays(...lists) {
    for (const list of lists) {
        for (const match of list || []) {
            if (!Array.isArray(match.app_standings)) {
                throw new Error(`app_standings nao e lista no jogo ${match.id}; abortando sem escrever.`);
            }
        }
    }
}

function toLegacyMatch(match) {
    const statusMap = {
        FINISHED: { long: 'Match Finished', short: 'FT' },
        TIMED: { long: 'Not Started', short: 'NS' },
        SCHEDULED: { long: 'Not Started', short: 'NS' },
        IN_PLAY: { long: 'In Play', short: '1H' },
        PAUSED: { long: 'Halftime', short: 'HT' },
        POSTPONED: { long: 'Match Postponed', short: 'PST' },
        SUSPENDED: { long: 'Match Suspended', short: 'SUSP' },
        CANCELLED: { long: 'Match Cancelled', short: 'CANC' }
    };
    const status = statusMap[match.status] || { long: match.status || 'Not Started', short: 'NS' };
    const fullTime = (match.score && match.score.fullTime) || { home: null, away: null };
    const halfTime = (match.score && match.score.halfTime) || { home: null, away: null };
    const winner = match.score && match.score.winner;
    const { app_round: appRound, venueCity, ...cleanMatch } = match;
    let venueName = (typeof match.venue === 'string' && match.venue) || null;
    let venueCityFinal = venueCity || null;
    if (!venueName && match.homeTeam) {
        const keys = [match.homeTeam.name, match.homeTeam.shortName, match.homeTeam.tla]
            .filter(Boolean).map(normalizeTeamName);
        for (const k of keys) {
            const hit = VENUE_MAP.get(k);
            if (hit) { venueName = hit.name; venueCityFinal = hit.city; break; }
        }
    }
    // Minuto ao vivo: usa match.minute quando a fonte manda; senao calcula
    // pelo horario de inicio (aproximado, teto 130; intervalo = 45).
    let elapsed = null;
    if (match.status === 'IN_PLAY' || match.status === 'PAUSED') {
        if (typeof match.minute === 'number') elapsed = match.minute;
        else if (match.status === 'PAUSED') elapsed = 45;
        else {
            const mins = Math.floor((Date.now() - new Date(match.utcDate).getTime()) / 60000);
            elapsed = Math.max(1, Math.min(130, mins));
        }
    }
    return {
        ...cleanMatch,
        fixture: {
            id: match.id,
            referee: (match.referees && match.referees[0] && match.referees[0].name) || '',
            timezone: 'UTC',
            date: match.utcDate,
            timestamp: Math.floor(new Date(match.utcDate).getTime() / 1000),
            periods: { first: null, second: null },
            venue: { id: null, name: venueName, city: venueCityFinal },
            status: { long: status.long, short: status.short, elapsed, extra: null }
        },
        league: {
            id: match.competition && match.competition.id,
            name: match.competition && match.competition.name,
            country: match.area && match.area.name,
            logo: match.competition && match.competition.emblem,
            flag: match.area && match.area.flag,
            season: match.season && match.season.startDate ? Number(String(match.season.startDate).slice(0, 4)) : null,
            round: appRound || (match.matchday ? `Regular Season - ${match.matchday}` : (match.stage || null)),
            standings: true
        },
        teams: {
            home: {
                id: match.homeTeam && match.homeTeam.id,
                name: match.homeTeam && match.homeTeam.name,
                logo: match.homeTeam && match.homeTeam.crest,
                winner: winner === 'HOME_TEAM' ? true : (winner === 'AWAY_TEAM' ? false : null)
            },
            away: {
                id: match.awayTeam && match.awayTeam.id,
                name: match.awayTeam && match.awayTeam.name,
                logo: match.awayTeam && match.awayTeam.crest,
                winner: winner === 'AWAY_TEAM' ? true : (winner === 'HOME_TEAM' ? false : null)
            }
        },
        goals: { home: fullTime.home, away: fullTime.away },
        score: {
            ...(match.score || {}),
            halftime: { home: halfTime.home, away: halfTime.away },
            fulltime: { home: fullTime.home, away: fullTime.away },
            extratime: { home: null, away: null },
            penalty: { home: null, away: null }
        }
    };
}

// O passo de commit do workflow so faz "git add sports.json"; as copias
// .github/workflows/sports.json e update.json (que a tela de atualizacao
// do app le) ficavam velhas e com app_standings em objeto, derrubando o
// app. Por isso o proprio script commita as tres copias na Action.
function publishCatalogCopies() {
    if (process.env.GITHUB_ACTIONS !== 'true') return;
    const run = (cmd) => execSync(cmd, { cwd: __dirname, stdio: 'pipe' }).toString().trim();
    try {
        run('git config --local user.email "action@github.com"');
        run('git config --local user.name "GitHub Action"');
        // Se a main andou durante a execucao, reaplica os JSON gerados
        // sobre a main nova (sem rebase, que conflita no sports.json).
        run('git fetch origin main');
        const behind = Number(run('git rev-list --count HEAD..origin/main') || 0);
        if (behind > 0) {
            const files = ['sports.json', '.github/workflows/sports.json', '.github/workflows/update.json'];
            const saved = files.map(f => [f, fs.readFileSync(path.join(__dirname, f))]);
            run('git reset --hard origin/main');
            for (const [f, content] of saved) fs.writeFileSync(path.join(__dirname, f), content);
            console.log(`Main avancou ${behind} commit(s); copias reaplicadas sobre a main nova.`);
        }
        run('git add sports.json .github/workflows/sports.json .github/workflows/update.json');
        const staged = run('git diff --cached --name-only');
        if (!staged) { console.log('Copias do catalogo ja sincronizadas; nada a commitar.'); return; }
        run('git commit -m "Sync sports catalog copies (app_standings array)"');
        try {
            run('git push');
        } catch (e) {
            // GITHUB_TOKEN nao escreve em .github/workflows. Desfaz o
            // commit local das copias e mantem so o sports.json da raiz
            // modificado, para o passo de commit do workflow publicar.
            const sports = fs.readFileSync(SPORTS_JSON_PATH);
            run('git reset --hard HEAD~1');
            fs.writeFileSync(SPORTS_JSON_PATH, sports);
            console.warn('Aviso: copias em .github/workflows nao publicadas (sem permissao); sports.json da raiz segue para o commit do workflow.');
            return;
        }
        console.log('Copias do catalogo publicadas:', staged.replace(/\n/g, ', '));
    } catch (e) {
        console.warn('Aviso: nao foi possivel publicar copias em .github/workflows:', e.message);
    }
}

async function updateSportsData() {
    const dateStr = getTodayDateStringBR();
    try {
        console.log(`Buscando grade do dia (BRT): ${dateStr}`);

        // CORREÇÃO: no plano gratuito (TIER_ONE) o endpoint global
        // /v4/matches?dateFrom=...&dateTo=... retorna sempre 0 jogos.
        // Por isso buscamos por competição: /v4/competitions/{code}/matches
        // Testado em 2026-12-07: global = 0, por competição SA=2, PD=1, PPL=1.
        const allMatches = [];
        // Janela de 2 dias UTC + filtro pela data de Brasilia abaixo:
        // jogo as 21h30 no Brasil cai as 00h30 UTC do dia seguinte e
        // sumia do catalogo com dateTo igual a dateFrom.
        const nextDayDate = new Date(`${dateStr}T12:00:00Z`);
        nextDayDate.setUTCDate(nextDayDate.getUTCDate() + 1);
        const nextDateStr = nextDayDate.toISOString().slice(0, 10);
        for (const code of FOOTBALL_DATA_COMPETITIONS) {
            console.log(`Buscando jogos: ${code}`);
            const resp = await fetchFootballData(`/v4/competitions/${code}/matches?dateFrom=${dateStr}&dateTo=${nextDateStr}`);
            const matches = (resp && resp.matches) || [];
            console.log(`  ${code}: ${matches.length} jogos`);
            allMatches.push(...matches);
            await delay(6500); // limite free = 10 req/min
        }

        // Europa/Conference League (fora do plano gratuito): fonte ESPN.
        const espnMatches = await fetchEspnMatches(dateStr);
        allMatches.push(...espnMatches);

        let filteredMatches = allMatches.filter(match =>
            TARGET_COMPETITIONS.includes(match.competition.code) &&
            new Date(new Date(match.utcDate).getTime() - (3 * 60 * 60 * 1000)).toISOString().slice(0, 10) === dateStr
        );

        console.log(`Jogos encontrados hoje: ${filteredMatches.length}`);

        // Reserva de recesso: se as fontes principais zerarem (ex.:
        // 2026-12-24, vespera de Natal, ESPN sem nenhum jogo), busca
        // jogos reais do dia no TheSportsDB antes de desistir.
        if (filteredMatches.length === 0) {
            console.log('Fontes principais com 0 jogos; tentando reserva TheSportsDB...');
            const tsdbMatches = await fetchTsdbMatches(dateStr);
            filteredMatches = tsdbMatches.filter(match =>
                new Date(new Date(match.utcDate).getTime() - (3 * 60 * 60 * 1000)).toISOString().slice(0, 10) === dateStr
            );
            console.log(`Jogos da reserva hoje: ${filteredMatches.length}`);
        }

        // Nunca subir catalogo vazio: sem jogos, falha sem escrever nada,
        // preservando o catalogo anterior em vez de deixar o app em branco.
        if (filteredMatches.length === 0) {
            console.error('ERRO: nenhum jogo encontrado nas fontes para hoje; mantendo o sports.json anterior.');
            process.exit(1);
        }

        // Tabela de classificação: 1 requisição por competição que tem jogo hoje
        const standingsCache = {};
        const competitionsToday = [...new Set(filteredMatches.map(m => m.competition.code))].filter(code => FOOTBALL_DATA_COMPETITIONS.includes(code));

        for (const code of competitionsToday) {
            console.log(`Buscando tabela: ${code}`);
            await delay(6500);
            standingsCache[code] = await fetchFootballData(`/v4/competitions/${code}/standings`);
        }

        for (const match of filteredMatches) {
            // app_standings tem que ser LISTA no app; standingsArray extrai
            // a lista da resposta e usa tabela vazia quando nao ha tabela.
            match.app_standings = standingsArray(standingsCache[match.competition.code], match);
            // Onde assistir no Brasil (tabela manual, a API não informa)
            match.onde_assistir_br = BROADCAST_BR[match.competition.code] || [];
            match.app_broadcast_br = match.onde_assistir_br;
        }

        // Estadios via ESPN (a football-data gratuita nao informa).
        await fetchEspnVenues(dateStr);

        for (let i = 0; i < filteredMatches.length; i++) {
            filteredMatches[i] = toLegacyMatch(filteredMatches[i]);
        }

        // Ordena por horário
        filteredMatches.sort((a, b) => new Date(a.utcDate) - new Date(b.utcDate));

        // ===== CALENDÁRIO 7 DIAS + CLASSIFICAÇÃO (telas Calendário/Classificação do app) =====
        // Reaproveita o calendário do dia se ele já foi gerado hoje (a fonte
        // tem limite de 10 req/min; o workflow roda a cada 30 min, mas o
        // calendário só precisa nascer 1x por dia).
        let calendarMatches = [];
        let calendarioData = dateStr;
        let existingSports = null;
        try {
            if (fs.existsSync(SPORTS_JSON_PATH)) {
                existingSports = JSON.parse(fs.readFileSync(SPORTS_JSON_PATH, 'utf8'));
            }
        } catch (e) {
            console.warn('Nao foi possivel ler o sports.json atual para o calendario:', e.message);
        }

        if (existingSports && existingSports.calendario_data === dateStr &&
            Array.isArray(existingSports.CALENDARIO_7_DIAS) && existingSports.CALENDARIO_7_DIAS.length > 0) {
            calendarMatches = existingSports.CALENDARIO_7_DIAS;
            console.log(`Calendario reaproveitado (${calendarMatches.length} jogos, gerado hoje).`);
        } else {
            const calEndDate = new Date(`${dateStr}T12:00:00Z`);
            calEndDate.setUTCDate(calEndDate.getUTCDate() + 8); // +7 dias BRT + 1 de margem UTC
            const calEndStr = calEndDate.toISOString().slice(0, 10);
            const calStartMs = new Date(`${dateStr}T00:00:00-03:00`).getTime();
            const calEndMs = calStartMs + (7 * 24 * 60 * 60 * 1000);
            const calAll = [];
            for (const code of FOOTBALL_DATA_COMPETITIONS) {
                console.log(`Buscando calendario: ${code}`);
                const resp = await fetchFootballData(`/v4/competitions/${code}/matches?dateFrom=${dateStr}&dateTo=${calEndStr}`);
                const matches = (resp && resp.matches) || [];
                calAll.push(...matches);
                await delay(6500);
            }
            // ESPN (EL/ECL): um dia por vez, hoje + 6 dias
            for (let d = 0; d < 7; d++) {
                const dayDate = new Date(`${dateStr}T12:00:00Z`);
                dayDate.setUTCDate(dayDate.getUTCDate() + d);
                const dayStr = dayDate.toISOString().slice(0, 10);
                const espnDay = await fetchEspnMatches(dayStr);
                calAll.push(...espnDay);
            }
            const seenCalIds = new Set();
            calendarMatches = calAll.filter(match => {
                const t = new Date(match.utcDate).getTime();
                if (!TARGET_COMPETITIONS.includes(match.competition.code)) return false;
                if (t < calStartMs || t >= calEndMs) return false;
                if (seenCalIds.has(match.id)) return false;
                seenCalIds.add(match.id);
                return true;
            });
            // Tabelas das competicoes do calendario que ainda nao foram buscadas
            const calCompetitions = [...new Set(calendarMatches.map(m => m.competition.code))]
                .filter(code => FOOTBALL_DATA_COMPETITIONS.includes(code) && !standingsCache[code]);
            for (const code of calCompetitions) {
                console.log(`Buscando tabela (calendario): ${code}`);
                await delay(6500);
                standingsCache[code] = await fetchFootballData(`/v4/competitions/${code}/standings`);
            }
            for (const match of calendarMatches) {
                match.app_standings = standingsArray(standingsCache[match.competition.code], match);
                match.onde_assistir_br = BROADCAST_BR[match.competition.code] || [];
                match.app_broadcast_br = match.onde_assistir_br;
            }
            for (let d = 0; d < 7; d++) {
                const dayDate = new Date(`${dateStr}T12:00:00Z`);
                dayDate.setUTCDate(dayDate.getUTCDate() + d);
                await fetchEspnVenues(dayDate.toISOString().slice(0, 10));
            }
            for (let i = 0; i < calendarMatches.length; i++) {
                calendarMatches[i] = toLegacyMatch(calendarMatches[i]);
            }
            calendarMatches.sort((a, b) => new Date(a.utcDate) - new Date(b.utcDate));
            console.log(`Calendario gerado: ${calendarMatches.length} jogos em 7 dias.`);
        }

        // Jogos de hoje tambem entram no calendario (a reserva de
        // recesso nao vem das fontes do calendario).
        {
            const calIds = new Set(calendarMatches.map(m => m.id));
            for (const m of filteredMatches) {
                if (!calIds.has(m.id)) calendarMatches.push(m);
            }
            calendarMatches.sort((a, b) => new Date(a.utcDate) - new Date(b.utcDate));
        }

        normalizeAppStandings(filteredMatches);
        normalizeAppStandings(calendarMatches);
        assertAppStandingsArrays(filteredMatches, calendarMatches);

        // Classificacao agregada por liga (a tela Classificacao le daqui;
        // app_standings continua em cada jogo, como o app ja espera).
        const classificacaoPorLiga = {};
        for (const code of Object.keys(standingsCache)) {
            if (standingsCache[code]) classificacaoPorLiga[code] = standingsCache[code];
        }
        if (Object.keys(classificacaoPorLiga).length === 0 && existingSports && existingSports.CLASSIFICACAO_POR_LIGA) {
            Object.assign(classificacaoPorLiga, existingSports.CLASSIFICACAO_POR_LIGA);
        }

        // Se os jogos nao mudaram, preserva o updated_at anterior.
        // Assim execucoes frequentes nao geram commit quando nada mudou.
        let updatedAt = new Date().toISOString();
        try {
            if (fs.existsSync(SPORTS_JSON_PATH)) {
                const existing = JSON.parse(fs.readFileSync(SPORTS_JSON_PATH, 'utf8'));
                if (existing && existing.updated_at &&
                    JSON.stringify(existing.JOGOS_ESPORTES) === JSON.stringify(filteredMatches) &&
                    JSON.stringify(existing.CALENDARIO_7_DIAS || []) === JSON.stringify(calendarMatches)) {
                    updatedAt = existing.updated_at;
                    console.log('Sem mudancas nos jogos; mantendo updated_at anterior.');
                }
            }
        } catch (e) {
            console.warn('Nao foi possivel comparar com o sports.json atual:', e.message);
        }

        const updateData = {
            JOGOS_ESPORTES: filteredMatches,
            CALENDARIO_7_DIAS: calendarMatches,
            CLASSIFICACAO_POR_LIGA: classificacaoPorLiga,
            calendario_data: calendarioData,
            updated_at: updatedAt
        };

        fs.writeFileSync(SPORTS_JSON_PATH, JSON.stringify(updateData, null, 2), 'utf8');
        console.log(`Sucesso: sports.json atualizado (${filteredMatches.length} jogos).`);

        // O aplicativo tambem pode ler os jogos de outros caminhos ja usados no repo.
        // Grava o mesmo catalogo nesses caminhos para o app nao ficar vazio.
        try {
            fs.mkdirSync(path.dirname(WORKFLOWS_SPORTS_PATH), { recursive: true });
            fs.writeFileSync(WORKFLOWS_SPORTS_PATH, JSON.stringify(updateData, null, 2), 'utf8');
            console.log('Sucesso: .github/workflows/sports.json atualizado.');
        } catch (e) {
            console.warn('Nao foi possivel atualizar .github/workflows/sports.json:', e.message);
        }

        try {
            if (fs.existsSync(APP_UPDATE_JSON_PATH)) {
                const appData = JSON.parse(fs.readFileSync(APP_UPDATE_JSON_PATH, 'utf8'));
                appData.JOGOS_ESPORTES = filteredMatches;
                appData.CALENDARIO_7_DIAS = calendarMatches;
                appData.CLASSIFICACAO_POR_LIGA = classificacaoPorLiga;
                appData.calendario_data = calendarioData;
                appData.sports_updated_at = updateData.updated_at;
                // URL de download verificada (baixa o APK direto).
                if (appData.ATUALIZACAO_APP && appData.ATUALIZACAO_APP.apkUrl === 'https://fastplayer.shop/baixar-apk') {
                    appData.ATUALIZACAO_APP.apkUrl = 'https://fastplayer.shop/baixar-apk/';
                }
                fs.writeFileSync(APP_UPDATE_JSON_PATH, JSON.stringify(appData, null, 2), 'utf8');
                console.log('Sucesso: JOGOS_ESPORTES atualizado dentro do update.json do app.');
            } else {
                console.warn('update.json do app nao encontrado; pulando essa copia.');
            }
        } catch (e) {
            console.warn('Nao foi possivel atualizar o update.json do app:', e.message);
        }

        publishCatalogCopies();
    } catch (error) {
        console.error("Erro fatal:", error);
        process.exit(1);
    }
}

updateSportsData();

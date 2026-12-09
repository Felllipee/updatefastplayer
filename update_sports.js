const fs = require('fs');
const https = require('https');
const path = require('path');

// Configurações
const API_KEY = process.env.FOOTBALL_DATA_KEY; // secret no GitHub Actions
const BASE_URL = 'api.football-data.org';
const SPORTS_JSON_PATH = path.join(__dirname, 'sports.json');
const WORKFLOWS_SPORTS_PATH = path.join(__dirname, '.github', 'workflows', 'sports.json');
const APP_UPDATE_JSON_PATH = path.join(__dirname, '.github', 'workflows', 'update.json');

// Competições disponíveis no plano gratuito da football-data.org
const TARGET_COMPETITIONS = ['PL', 'PD', 'BL1', 'SA', 'FL1', 'CL', 'DED', 'PPL', 'ELC', 'BSA', 'WC', 'EC'];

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
    EC: ['Globo', 'SporTV', 'CazéTV']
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


// Compatibilidade com o formato antigo do aplicativo (api-sports):
// mantem os campos novos da football-data.org e adiciona fixture/league/teams/goals,
// para o catalogo funcionar nas versoes novas e antigas do app.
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
    return {
        ...match,
        fixture: {
            id: match.id,
            referee: (match.referees && match.referees[0] && match.referees[0].name) || null,
            timezone: 'UTC',
            date: match.utcDate,
            timestamp: Math.floor(new Date(match.utcDate).getTime() / 1000),
            periods: { first: null, second: null },
            venue: { id: null, name: null, city: null },
            status: { long: status.long, short: status.short, elapsed: null, extra: null }
        },
        league: {
            id: match.competition && match.competition.id,
            name: match.competition && match.competition.name,
            country: match.area && match.area.name,
            logo: match.competition && match.competition.emblem,
            flag: match.area && match.area.flag,
            season: match.season && match.season.startDate ? Number(String(match.season.startDate).slice(0, 4)) : null,
            round: match.matchday ? `Regular Season - ${match.matchday}` : (match.stage || null),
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

async function updateSportsData() {
    const dateStr = getTodayDateStringBR();
    try {
        console.log(`Buscando grade do dia (BRT): ${dateStr}`);

        // CORREÇÃO: no plano gratuito (TIER_ONE) o endpoint global
        // /v4/matches?dateFrom=...&dateTo=... retorna sempre 0 jogos.
        // Por isso buscamos por competição: /v4/competitions/{code}/matches
        // Testado em 2026-12-07: global = 0, por competição SA=2, PD=1, PPL=1.
        const allMatches = [];
        for (const code of TARGET_COMPETITIONS) {
            console.log(`Buscando jogos: ${code}`);
            const resp = await fetchFootballData(`/v4/competitions/${code}/matches?dateFrom=${dateStr}&dateTo=${dateStr}`);
            const matches = (resp && resp.matches) || [];
            console.log(`  ${code}: ${matches.length} jogos`);
            allMatches.push(...matches);
            await delay(6500); // limite free = 10 req/min
        }

        const filteredMatches = allMatches.filter(match =>
            TARGET_COMPETITIONS.includes(match.competition.code)
        );

        console.log(`Jogos encontrados hoje: ${filteredMatches.length}`);

        // Tabela de classificação: 1 requisição por competição que tem jogo hoje
        const standingsCache = {};
        const competitionsToday = [...new Set(filteredMatches.map(m => m.competition.code))];

        for (const code of competitionsToday) {
            console.log(`Buscando tabela: ${code}`);
            await delay(6500);
            standingsCache[code] = await fetchFootballData(`/v4/competitions/${code}/standings`);
        }

        for (const match of filteredMatches) {
            match.app_standings = standingsCache[match.competition.code] || null;
            // Onde assistir no Brasil (tabela manual, a API não informa)
            match.onde_assistir_br = BROADCAST_BR[match.competition.code] || [];
            match.app_broadcast_br = match.onde_assistir_br;
        }

        for (let i = 0; i < filteredMatches.length; i++) {
            filteredMatches[i] = toLegacyMatch(filteredMatches[i]);
        }

        // Ordena por horário
        filteredMatches.sort((a, b) => new Date(a.utcDate) - new Date(b.utcDate));

        // Se os jogos nao mudaram, preserva o updated_at anterior.
        // Assim execucoes frequentes nao geram commit quando nada mudou.
        let updatedAt = new Date().toISOString();
        try {
            if (fs.existsSync(SPORTS_JSON_PATH)) {
                const existing = JSON.parse(fs.readFileSync(SPORTS_JSON_PATH, 'utf8'));
                if (existing && existing.updated_at &&
                    JSON.stringify(existing.JOGOS_ESPORTES) === JSON.stringify(filteredMatches)) {
                    updatedAt = existing.updated_at;
                    console.log('Sem mudancas nos jogos; mantendo updated_at anterior.');
                }
            }
        } catch (e) {
            console.warn('Nao foi possivel comparar com o sports.json atual:', e.message);
        }

        const updateData = {
            JOGOS_ESPORTES: filteredMatches,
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
                appData.sports_updated_at = updateData.updated_at;
                fs.writeFileSync(APP_UPDATE_JSON_PATH, JSON.stringify(appData, null, 2), 'utf8');
                console.log('Sucesso: JOGOS_ESPORTES atualizado dentro do update.json do app.');
            } else {
                console.warn('update.json do app nao encontrado; pulando essa copia.');
            }
        } catch (e) {
            console.warn('Nao foi possivel atualizar o update.json do app:', e.message);
        }
    } catch (error) {
        console.error("Erro fatal:", error);
        process.exit(1);
    }
}

updateSportsData();

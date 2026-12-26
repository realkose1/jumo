// Vercel Cron → APNs push sender for Jumo.
//
// Detects events for the Korean players (match start, goal/assist/card by a
// Korean player, final result) from the same sources the app uses —
// API-Football for soccer (covers friendlies & cups that ESPN league
// scoreboards miss; exact player-ID event attribution), MLB StatsAPI for
// baseball — de-duplicates them against a Supabase `push_log` table, and
// delivers an APNs alert to every device whose followed players are involved.
// Asian Games national-team matches (NATIONAL_TEAMS) are the exception: no
// per-player notifications go out for them — instead every Korea goal and the
// final result are broadcast to all devices (see nationalMatchEvents()).
//
// Required env vars (Vercel → Project → Settings → Environment Variables):
//   APIFOOTBALL_KEY same key the /api/apifootball proxy uses (soccer detection)
//   APNS_KEY        contents of the AuthKey_XXXX.p8 (with real newlines or \n)
//   APNS_KEY_ID     the 10-char Key ID of that key
//   APNS_TEAM_ID    your Apple Developer Team ID (P7ZN2XXS75)
//   APNS_BUNDLE_ID  com.realkose.jumo
//   APNS_HOST       api.push.apple.com  (sandbox: api.sandbox.push.apple.com)
//   SUPABASE_URL            https://pxchmolcruhxbmvomsyy.supabase.co
//   SUPABASE_SERVICE_KEY    Supabase service_role key (server-side only)
//   PUSH_CRON_SECRET        optional shared secret to gate manual calls
//
// Schedule it in vercel.json (see repo). Tables: see db/push.sql.

const http2 = require('http2');
const crypto = require('crypto');

// ── Korean player registry (mirror of the app's ALL_PLAYERS) ────────────────
// afTeamId / afPlayerId: API-Football team & player ids — fixtures are matched by
// team id and goals/cards by player id (exact; no fuzzy name matching).
const PLAYERS = [
  { id: 1,  name: '손흥민', nameEn: 'Son Heung-min', sport: 'soccer', team: 'LAFC',        afTeamId: 1616, afPlayerId: 186, espnLeague: 'usa.1', espnTeamId: 18966 },
  { id: 2,  name: '이강인', nameEn: 'Lee Kang-in', sport: 'soccer', team: 'Atletico',    afTeamId: 530,  afPlayerId: 927, espnLeague: 'esp.1', espnTeamId: 1068 },
  { id: 3,  name: '김민재', nameEn: 'Kim Min-jae', sport: 'soccer', team: 'Bayern',      afTeamId: 157,  afPlayerId: 2897, espnLeague: 'ger.1', espnTeamId: 132 },
  { id: 6,  name: '황희찬', nameEn: 'Hwang Hee-chan', sport: 'soccer', team: 'Schalke',     afTeamId: 174,  afPlayerId: 24888, espnLeague: 'ger.1', espnTeamId: 133 },
  { id: 7,  name: '황인범', nameEn: 'Hwang In-beom', sport: 'soccer', team: 'Porto',       afTeamId: 212,  afPlayerId: 2901, espnLeague: 'por.1', espnTeamId: 437 },
  { id: 8,  name: '조규성', nameEn: 'Cho Gue-sung', sport: 'soccer', team: 'Midtjylland', afTeamId: 397,  afPlayerId: 34211, espnLeague: 'den.1', espnTeamId: 572 },
  { id: 25, name: '이한범', nameEn: 'Lee Han-Beom', sport: 'soccer', team: 'Club Brugge', afTeamId: 569,  afPlayerId: 237218, espnLeague: 'bel.1', espnTeamId: 570 },
  { id: 19, name: '오현규', nameEn: 'Oh Hyeon-gyu', sport: 'soccer', team: 'Besiktas',    afTeamId: 549,  afPlayerId: 34710, espnLeague: 'tur.1', espnTeamId: 1895 },
  { id: 20, name: '양현준', nameEn: 'Yang Hyun-jun', sport: 'soccer', team: 'Celtic',      afTeamId: 247,  afPlayerId: 304958, espnLeague: 'sco.1', espnTeamId: 256 },
  { id: 21, name: '백승호', nameEn: 'Paik Seung-ho', sport: 'soccer', team: 'Birmingham',  afTeamId: 54,   afPlayerId: 2909, espnLeague: 'eng.2', espnTeamId: 392 },
  { id: 22, name: '배준호', nameEn: 'Bae Jun-ho', sport: 'soccer', team: 'Stoke',       afTeamId: 75,   afPlayerId: 357286, espnLeague: 'eng.2', espnTeamId: 336 },
  { id: 23, name: '엄지성', nameEn: 'Eom Ji-sung', sport: 'soccer', team: 'Swansea',     afTeamId: 76,   afPlayerId: 237050, espnLeague: 'eng.2', espnTeamId: 318 },
  { id: 24, name: '설영우', nameEn: 'Seol Young-woo', sport: 'soccer', team: 'Augsburg',    afTeamId: 170,  afPlayerId: 197985, espnLeague: 'ger.1', espnTeamId: 3841 },
  { id: 26, name: '이재성', nameEn: 'Lee Jae-sung', sport: 'soccer', team: 'Mainz',        afTeamId: 164,  afPlayerId: 2906, espnLeague: 'ger.1', espnTeamId: 2950 },
  { id: 27, name: '홍현석', nameEn: 'Hong Hyun-seok', sport: 'soccer', team: 'Midtjylland',  afTeamId: 397,  afPlayerId: 26519, espnLeague: 'den.1', espnTeamId: 572 },
  { id: 28, name: '정우영', nameEn: 'Jeong Woo-yeong', sport: 'soccer', team: 'Union Berlin', afTeamId: 182,  afPlayerId: 512, espnLeague: 'ger.1', espnTeamId: 598 },
  { id: 29, name: '카스트로프', nameEn: 'Jens Castrop', sport: 'soccer', team: 'Gladbach',   afTeamId: 163,  afPlayerId: 280358, espnLeague: 'ger.1', espnTeamId: 268 },
  { id: 30, name: '박승수', nameEn: 'Park Seung-soo', sport: 'soccer', team: 'Newcastle U21', afTeamId: 7199, afPlayerId: 423714, espnLeague: null, espnTeamId: null },
  { id: 31, name: '김지수', nameEn: 'Kim Ji-soo', sport: 'soccer', team: 'Brentford',    afTeamId: 55,   afPlayerId: 356237, espnLeague: 'eng.1', espnTeamId: 337 },
  { id: 32, name: '양민혁', nameEn: 'Yang Min-hyeok', sport: 'soccer', team: 'Westerlo',     afTeamId: 261,  afPlayerId: 423708, espnLeague: 'bel.1', espnTeamId: 606 },
  { id: 33, name: '이태석', nameEn: 'Lee Tae-seok', sport: 'soccer', team: 'Austria Wien', afTeamId: 601,  afPlayerId: 237220, espnLeague: 'aut.1', espnTeamId: 1382 },
  { id: 9,  name: '김하성', en: 'kim',       sport: 'baseball', team: 'Braves',      mlbTeam: 'Atlanta Braves', mlbId: 673490 },
  { id: 17, name: '이정후', en: 'lee',       sport: 'baseball', team: 'Giants',      mlbTeam: 'San Francisco Giants', mlbId: 808982 },
  { id: 18, name: '김혜성', en: 'kim',       sport: 'baseball', team: 'Dodgers',     mlbTeam: 'Los Angeles Dodgers', mlbId: 808975 },
  { id: 34, name: '송성문', en: 'song',      sport: 'baseball', team: 'Padres',      mlbTeam: 'San Diego Padres', mlbId: 823550 },
  { id: 35, name: '김민수', nameEn: 'Kim Min-su', sport: 'soccer', team: 'Rangers', afTeamId: 257, afPlayerId: 397941, espnLeague: 'sco.1', espnTeamId: 257 },
  { id: 37, name: '송민규', nameEn: 'Song Min-kyu', sport: 'soccer', team: 'Nacional', afTeamId: 225, afPlayerId: 34598, espnLeague: 'por.1', espnTeamId: 3472 },
  { id: 38, name: '정상빈', nameEn: 'Jeong Sang-bin', sport: 'soccer', team: 'St. Louis', afTeamId: 20787, afPlayerId: 237047, espnLeague: 'usa.1', espnTeamId: 21812 },
  // 김예건: ESPN 은 세르비아 리그를 안 다뤄 espn* 는 null(박승수와 같은 AF 전용). 팀 598·선수 606918 은 2026-12-03 AF 실측.
  { id: 36, name: '김예건', nameEn: 'Kim Ye-geon', sport: 'soccer', team: 'Crvena Zvezda', afTeamId: 598, afPlayerId: 606918, espnLeague: null, espnTeamId: null },
];

// 아시안게임 U23 대표팀(리그 803, 팀 10177 'Korea Republic U23'). 이 경기는 개인
// 라인업이 아니라 대표팀 소집 자체이고, 알림도 개인(출전/골/도움/카드)이 아니라
// 대한민국의 골·경기 결과를 팀 단위로 전원에게 방송한다(팔로우 여부 무관, 설정
// 'national' 로만 끔) — 그래서 더 이상 소집 선수 명단(playerIds)을 들고 있지
// 않는다. 방송 이벤트 생성은 아래 nationalMatchEvents() 참고.
const NATIONAL_TEAMS = { 10177: { name: '대한민국 U-23' }, 17: { name: '대한민국' } }; // 17 = A대표팀 'South Korea'

// 대표팀 차출 등으로 소속팀 명단에서 빠져 있는 선수(ids = PLAYERS.id, 날짜는 KST). 이 기간엔
// 소속팀 경기의 개인 알림(라인업 '명단 제외'·출전·결과·골)을 아예 만들지 않는다 — 앱의
// MANUAL_AVAILABILITY(index.html)와 같은 명단·기간을 유지할 것. 응원방 피드(cheer-feed)도
// 이 표로 소속팀 경기에서 그 선수를 뺀다.
// (2026-09-20 제보: 아시안게임 차출 선수에게 소속팀 '명단 포함되지 않았다' 알림이 갔다.)
const MANUAL_OUT = [
  { ids: [20, 23, 22, 31, 32, 30], from: '2026-09-07', to: '2026-10-04', reason: '아시안게임 차출' },
  { ids: [1, 2, 3, 6, 7, 8, 25, 19, 21, 24, 26, 33, 35], from: '2026-09-21', to: '2026-10-07', reason: 'A대표팀 소집' },
  { ids: [36], from: '2026-09-21', to: '2026-10-07', reason: '올림픽 대표팀 소집' },
];
// 대표팀 경기의 vs 문구는 소속팀명이 아니라 대표팀명을 쓴다(예: 'Qatar U23 vs 대한민국 U-23').
// AF 는 올림픽(U-21) 대표팀 친선도 10177('Korea Republic U23')로 준다 — 아시안게임(803)이 아니면 '올림픽 대표팀'.
const natNameFor = (id, leagueId) => (Number(id) === 10177 && leagueId != null && leagueId !== 803) ? '올림픽 대표팀' : NATIONAL_TEAMS[id]?.name;
const COUNTRY_KO = {"Japan": "일본", "China": "중국", "China PR": "중국", "Saudi Arabia": "사우디아라비아", "Qatar": "카타르", "Iran": "이란", "Iraq": "이라크", "Uzbekistan": "우즈베키스탄", "Australia": "호주", "United Arab Emirates": "UAE", "UAE": "UAE", "Jordan": "요르단", "Oman": "오만", "Bahrain": "바레인", "Kuwait": "쿠웨이트", "Syria": "시리아", "Lebanon": "레바논", "Palestine": "팔레스타인", "Yemen": "예멘", "Vietnam": "베트남", "Thailand": "태국", "Indonesia": "인도네시아", "Malaysia": "말레이시아", "Philippines": "필리핀", "Singapore": "싱가포르", "Myanmar": "미얀마", "Cambodia": "캄보디아", "Laos": "라오스", "Hong Kong": "홍콩", "Chinese Taipei": "대만", "Taiwan": "대만", "Korea DPR": "북한", "North Korea": "북한", "Kyrgyzstan": "키르기스스탄", "Kyrgyz Republic": "키르기스스탄", "Tajikistan": "타지키스탄", "Turkmenistan": "투르크메니스탄", "Kazakhstan": "카자흐스탄", "India": "인도", "Bangladesh": "방글라데시", "Nepal": "네팔", "Mongolia": "몽골", "Brazil": "브라질", "Argentina": "아르헨티나", "Uruguay": "우루과이", "Paraguay": "파라과이", "Colombia": "콜롬비아", "Chile": "칠레", "Peru": "페루", "Ecuador": "에콰도르", "Venezuela": "베네수엘라", "Bolivia": "볼리비아", "Mexico": "멕시코", "USA": "미국", "United States": "미국", "Canada": "캐나다", "Costa Rica": "코스타리카", "Panama": "파나마", "Jamaica": "자메이카", "Honduras": "온두라스", "England": "잉글랜드", "France": "프랑스", "Germany": "독일", "Spain": "스페인", "Portugal": "포르투갈", "Italy": "이탈리아", "Netherlands": "네덜란드", "Belgium": "벨기에", "Croatia": "크로아티아", "Serbia": "세르비아", "Switzerland": "스위스", "Austria": "오스트리아", "Poland": "폴란드", "Denmark": "덴마크", "Sweden": "스웨덴", "Norway": "노르웨이", "Iceland": "아이슬란드", "Scotland": "스코틀랜드", "Wales": "웨일스", "Ireland": "아일랜드", "Republic of Ireland": "아일랜드", "Turkey": "튀르키예", "Türkiye": "튀르키예", "Greece": "그리스", "Czech Republic": "체코", "Czechia": "체코", "Ukraine": "우크라이나", "Hungary": "헝가리", "Romania": "루마니아", "Morocco": "모로코", "Egypt": "이집트", "Nigeria": "나이지리아", "Senegal": "세네갈", "Ghana": "가나", "Cameroon": "카메룬", "Tunisia": "튀니지", "Algeria": "알제리", "Ivory Coast": "코트디부아르", "Cote D'Ivoire": "코트디부아르", "South Africa": "남아공", "New Zealand": "뉴질랜드"};
const countryKo = (name, olympic) => {
  const m = /^(.*?)\s+U-?(\d{2})$/.exec(name || ''); const base = m ? m[1] : name; const ko = COUNTRY_KO[base];
  if (!ko) return name; if (!m) return ko; return olympic ? `${ko} 올림픽팀` : `${ko} U-${m[2]}`;
};
// 대표팀 경기의 상대국은 한글로(앱 COUNTRY_KO 와 같은 표).
const teamLabel = (team, leagueId) => (NATIONAL_TEAMS[team?.id] && natNameFor(team.id, leagueId))
  || countryKo(team?.name || '', Number(leagueId) !== 803 && /U-?2\d$/.test(team?.name || '')) || team?.name || '';

// 아시안게임 U23 대표팀 명단(KFA 등번호 발표 2026-09-14, id 는 API-Football 클럽
// 스쿼드 기준 2026-09-15). 김민승은 K3 소속이라 AF 에 색인이 안 돼 afId 가 없다 —
// 이런 선수는 agPlayerName() 이 정규화한 영문명으로만 매칭한다.
const AG_SQUAD = [
  { afId: 237229, name: '김준홍', nameEn: 'Kim Joon-Hong', number: 1, pos: 'GK' },
  { afId: null,   name: '김민승', nameEn: 'Kim Min-Seung', number: 12, pos: 'GK' },
  { afId: 237228, name: '이승환', nameEn: 'Lee Seung-Hwan', number: 21, pos: 'GK' },
  { afId: 472263, name: '강민준', nameEn: 'Kang Min-Jun', number: 2, pos: 'DF' },
  { afId: 403340, name: '최우진', nameEn: 'Choi Woo-Jin', number: 3, pos: 'DF' },
  { afId: 356197, name: '박성훈', nameEn: 'Park Seong-Hun', number: 4, pos: 'DF' },
  { afId: 356237, name: '김지수', nameEn: 'Kim Ji-Soo', number: 5, pos: 'DF' },
  { afId: 409426, name: '최석현', nameEn: 'Choi Seok-Hyun', number: 16, pos: 'DF' },
  { afId: 510885, name: '박경섭', nameEn: 'Park Kyung-Sub', number: 20, pos: 'DF' },
  { afId: 453266, name: '배현서', nameEn: 'Bae Hyun-Seo', number: 22, pos: 'DF' },
  { afId: 453969, name: '신민하', nameEn: 'Shin Min-Ha', number: 23, pos: 'DF' },
  { afId: 304951, name: '이기혁', nameEn: 'Lee Gi-Hyuk', number: 6, pos: 'MF' },
  { afId: 237050, name: '엄지성', nameEn: 'Eom Ji-Sung', number: 7, pos: 'MF' },
  { afId: 403349, name: '이승원', nameEn: 'Lee Seung-Won', number: 8, pos: 'MF' },
  { afId: 357286, name: '배준호', nameEn: 'Bae Jun-Ho', number: 10, pos: 'MF' },
  { afId: 304958, name: '양현준', nameEn: 'Yang Hyun-Jun', number: 11, pos: 'MF' },
  { afId: 363021, name: '강상윤', nameEn: 'Kang Sang-Yoon', number: 13, pos: 'MF' },
  { afId: 355171, name: '이현주', nameEn: 'Lee Hyun-Ju', number: 14, pos: 'MF' },
  { afId: 403353, name: '황도윤', nameEn: 'Hwang Do-Yoon', number: 15, pos: 'MF' },
  { afId: 423708, name: '양민혁', nameEn: 'Yang Min-Hyeok', number: 17, pos: 'MF' },
  { afId: 423714, name: '박승수', nameEn: 'Park Seung-Soo', number: 19, pos: 'MF' },
  { afId: 308648, name: '이영준', nameEn: 'Lee Young-Jun', number: 9, pos: 'FW' },
  { afId: 423711, name: '김명준', nameEn: 'M. Kim', number: 18, pos: 'FW' },
];
const normEnName = (s) => (s || '').toLowerCase().replace(/[^a-z]/g, '');
// AF 이벤트/라인업 선수 객체 → 아시안게임 명단 한글 이름. id 우선, 없으면(김민승처럼
// AF 색인이 안 된 선수) 정규화한 영문명으로, 그것도 안 맞으면 AF 원본 이름 그대로.
function agPlayerName(afPlayer) {
  const byId = AG_SQUAD.find((p) => p.afId != null && p.afId === afPlayer?.id);
  if (byId) return byId.name;
  const byName = AG_SQUAD.find((p) => normEnName(p.nameEn) === normEnName(afPlayer?.name));
  if (byName) return byName.name;
  return afPlayer?.name || '';
}

// 이벤트(골·도움·카드)가 낡았는지. 종료 경기 전체가 낡았거나(staleResult), 라이브
// 중인데 이벤트 시점이 현재 진행 시각보다 30분 넘게 과거거나(장애 복구 후 몰아보기),
// 킥오프+경기 분(후반은 하프타임 15분 가산)으로 어림한 이벤트 실제 시각이 지금보다
// 30분 넘게 과거면 낡았다. 마지막 조건은 배포·장애 직후 이미 끝난 경기의 골이
// 새 알림처럼 뒤늦게 나가는 것을 막는다(2026-09-15 대표팀 방송 배포 직후 사례).
function isStaleEvent(ev, { staleResult, isLive, elapsedNow, kickoffMs }) {
  if (staleResult) return true;
  const el = ev.time?.elapsed;
  if (el == null) return false;
  if (isLive && elapsedNow != null && elapsedNow - el > 30) return true;
  if (kickoffMs) {
    const evMs = kickoffMs + (el + (el > 45 ? 15 : 0)) * 60 * 1000;
    if (Date.now() - evMs > 30 * 60 * 1000) return true;
  }
  return false;
}

// 골/도움/카드/VAR취소 키를 이벤트 배열의 인덱스(i) 대신 (선수 또는 팀, 분)으로
// 만든다. API-Football 이 VAR로 취소된 골 이벤트를 배열에서 통째로 지우면 인덱스가
// 밀리면서 그 뒤 골들이 새 인덱스로 다시 '새 이벤트'처럼 잡혀 중복 알림이 나갔다 —
// 이제 인덱스에 의존하지 않는 안정 키를 쓴다. minuteKey() 는 분(추가시간 포함, 접미사
// 없음)만 돌려주고, stableKey() 가 같은 접두사가 이미 나온 횟수만큼 -2, -3 을 붙인다
// (같은 선수가 같은 분에 이벤트를 두 번 만드는 드문 경우 대비).
function minuteKey(ev) {
  return `${ev.time?.elapsed}${ev.time?.extra ? `+${ev.time.extra}` : ''}`;
}
function stableKey(prefix, counts) {
  const n = (counts.get(prefix) || 0) + 1;
  counts.set(prefix, n);
  return n === 1 ? prefix : `${prefix}-${n}`;
}
// API-Football 의 VAR 이벤트(type:'Var') 중 '골 취소'만 판정한다. 'Goal cancelled' /
// 'Goal Disallowed' 류만 잡고, 'Goal confirmed'/'Penalty confirmed'/'Penalty
// cancelled' 등은 취소된 골이 아니므로(또는 애초에 골이 아니므로) 제외한다.
function isVarGoalCancelled(detail) {
  return /goal (cancelled|disallowed)/i.test(detail || '');
}

// 대표팀 경기의 골·최종결과 방송 이벤트를 만든다. 순수 함수로 분리해 테스트하기
// 쉽게 한다 — 실제 발송 여부(silent)·대상(broadcast)은 호출부/센더가 결정한다.
function nationalMatchEvents({ fx, fid, evd, home, away, isLive, isFinal, elapsedNow, staleResult, kickoffMs }) {
  const out = [];
  const homeId = fx.teams?.home?.id, awayId = fx.teams?.away?.id;
  const tally = {}; // teamId → 누적 득점 (자책골 포함). VAR 로 취소돼도 여기서는 빼지
  // 않는다(4번: 근사치로 둔다 — 취소 반영은 fx.goals 로 오는 최종 스코어가 이미
  // 정확하므로 경기 종료 알림엔 영향 없고, 골 알림 본문의 중간 스코어만 아주 잠깐
  // 어긋날 수 있다).
  const keyCounts = new Map(); // 같은 접두사 중복 시 -2, -3 을 붙이기 위한 카운터
  (evd?.response || []).forEach((ev) => {
    if (ev.type === 'Var') {
      if (!isVarGoalCancelled(ev.detail)) return;
      const tid = ev.team?.id;
      if (!NATIONAL_TEAMS[tid]) return; // 상대팀 골 취소는 방송하지 않는다
      const min = minuteKey(ev);
      const scorer = ev.player?.id
        ? `${PLAYERS.find((p) => p.afPlayerId === ev.player?.id)?.name || agPlayerName(ev.player) || ev.player?.name || ''} `
        : '';
      const h = tally[homeId] || 0, a = tally[awayId] || 0;
      const staleEv = isStaleEvent(ev, { staleResult, isLive, elapsedNow, kickoffMs });
      out.push({
        key: stableKey(`af-nat-goalcancel-${fid}-${min}`, keyCounts), players: [],
        kind: 'national', broadcast: true, matchId: String(fid),
        title: `🇰🇷 ${natNameFor(tid, fx.league?.id) || '대한민국'} 골 취소`,
        body: `${min}' ${scorer}골이 VAR 판정으로 취소됐습니다. ${home} ${h} : ${a} ${away}`,
        silent: staleEv,
      });
      return;
    }
    if (ev.type !== 'Goal' || ev.detail === 'Missed Penalty') return;
    // API-Football 은 정상 골·자책골 모두 ev.team 을 '득점이 반영되는 팀'으로
    // 기록한다 — 자책골도 ev.team.id 를 그대로 득점 팀 삼아 누적하면 된다.
    const tid = ev.team?.id;
    if (tid != null) tally[tid] = (tally[tid] || 0) + 1;
    if (!NATIONAL_TEAMS[tid]) return; // 상대팀 득점은 방송하지 않는다
    const min = minuteKey(ev);
    const scorer = ev.detail === 'Own Goal'
      ? '상대 자책골 '
      : `${PLAYERS.find((p) => p.afPlayerId === ev.player?.id)?.name || agPlayerName(ev.player) || ev.player?.name || ''} `;
    const pen = ev.detail === 'Penalty' ? '페널티킥 ' : '';
    const h = tally[homeId] || 0, a = tally[awayId] || 0;
    const staleEv = isStaleEvent(ev, { staleResult, isLive, elapsedNow, kickoffMs });
    out.push({
      key: stableKey(`af-nat-goal-${fid}-${tid}-${min}`, keyCounts), players: [],
      kind: 'national', broadcast: true, matchId: String(fid),
      title: `🇰🇷 ${natNameFor(tid, fx.league?.id) || '대한민국'} 골!`,
      body: `${min}' ${scorer}${pen}골! ${home} ${h} : ${a} ${away}`,
      silent: staleEv,
    });
  });

  if (isFinal) {
    const gh = fx.goals?.home ?? 0, ga = fx.goals?.away ?? 0;
    const koreaHome = !!NATIONAL_TEAMS[homeId];
    const natName = natNameFor(NATIONAL_TEAMS[homeId] ? homeId : awayId, fx.league?.id) || '대한민국';
    const shootout = fx.score?.penalty?.home != null;
    const compKo = /Asian Games/i.test(fx.league?.name || '') ? '아시안게임 경기가'
      : /Friendl/i.test(fx.league?.name || '') ? '친선 경기가'
      : /World Cup/i.test(fx.league?.name || '') ? '월드컵 경기가' : '대표팀 경기가';
    let title, body = `${home} ${gh} : ${ga} ${away} · ${compKo} 끝났습니다.`;
    if (shootout) {
      const ph = fx.score.penalty.home ?? 0, pa = fx.score.penalty.away ?? 0;
      const koreaWon = koreaHome ? ph > pa : pa > ph;
      title = koreaWon ? `🇰🇷 ${natName} 승리!` : `🇰🇷 ${natName} 패배`;
      body += ` (승부차기 ${ph} : ${pa})`;
    } else {
      const diff = koreaHome ? gh - ga : ga - gh;
      title = diff > 0 ? `🇰🇷 ${natName} 승리!` : diff < 0 ? `🇰🇷 ${natName} 패배` : `🇰🇷 ${natName} 무승부`;
    }
    out.push({
      key: `af-result-${fid}`, players: [],
      kind: 'national', broadcast: true, matchId: String(fid),
      title, body, silent: staleResult,
    });
  }
  return out;
}

const norm = (s) => (s || '').toLowerCase().replace(/[.\s-]/g, '');
const teamMatches = (compName, playerTeam) => {
  const a = norm(compName), b = norm(playerTeam);
  return a && b && (a.includes(b) || b.includes(a));
};

// ── Korean grammar: pick 이/가, 을/를 by whether the name ends in a batchim ──
function hasBatchim(str) {
  const ch = (str || '').trim().slice(-1).charCodeAt(0);
  if (ch < 0xAC00 || ch > 0xD7A3) return false; // not a Hangul syllable
  return (ch - 0xAC00) % 28 !== 0;
}
const josa = (str, withBatchim, withoutBatchim) => (hasBatchim(str) ? withBatchim : withoutBatchim);
/** 라인업 발표: 같은 경기의 다른 우리 선수 팀 명단을 킥오프 이만큼 전까지 기다려 한 알림으로 모은다 */
const LINEUP_HOLD_MS = 45 * 60 * 1000;
/** 라인업 발표 감시를 킥오프 이만큼 전부터 시작한다(리그마다 60~75분 전 발표) */
const LINEUP_WATCH_MS = 80 * 60 * 1000;
// 축구 크론이 볼 날짜(UTC 기준 오늘에서 며칠 떨어졌는지).
//  · 오늘은 항상.
//  · 어제는 UTC 오전(08시 전)에만 — 늦게 끝난 경기의 결과 알림용이라 하루 종일 볼 이유가 없다
//    (2분마다 1콜 = 하루 720콜 낭비).
//  · 내일은 UTC 자정까지 LINEUP_WATCH_MS(80분) 안쪽일 때만(22:40~). UTC 00:00~01:20 에 시작하는
//    경기(한국 09:00~10:20 — 미국 동부 저녁 MLS 등)는 라인업 감시 창이 자정 전에 열리는데, 오늘
//    목록만 보면 자정이 지나야 그 경기가 보여서 라인업 알림이 최대 80분 늦었다. 라이브 패치에도
//    안 실려 앱이 그 시간대에 '곧 시작할 경기를 서버가 모른다'고 보고 로딩 표시를 띄웠다.
//    내일 목록도 오늘과 같은 캐시(sf_cache, 3분)를 거치므로 AF 호출은 하루 최대 약 20콜 는다.
function soccerDateOffsets(now = new Date()) {
  const mins = now.getUTCHours() * 60 + now.getUTCMinutes();
  const offs = now.getUTCHours() < 8 ? [-1, 0] : [0];
  if (mins >= 24 * 60 - LINEUP_WATCH_MS / 60000) offs.push(1);
  return offs;
}
// e.g. "손흥민, 황희찬가" / "이강인이" — attaches 이/가 after the last listed name.
const namesWithJosa = (names) => {
  const joined = names.join(', ');
  return joined + josa(names[names.length - 1], '이', '가');
};

// 라인업 발표 알림 글. 한 사람이면 예전 그대로, 같은 경기의 우리 선수 여럿(코리안 더비·같은 팀 동료)이
// 한 번에 정해졌으면 한 알림에 모은다. entries: [{ name, status: 'start' | 'bench' | 'out' }]
const LINEUP_LABEL = { start: '선발', bench: '벤치 출발', out: '명단 제외' };
function lineupBody(vs, entries) {
  if (entries.length === 1) {
    const { name, status } = entries[0];
    const j = josa(name, '이', '가');
    return status === 'start' ? `${vs} — ${name}${j} 선발로 나섭니다.`
      : status === 'bench' ? `${vs} — ${name}${j} 벤치에서 출발합니다.`
      : `${vs} — ${name}${j} 이번 경기 명단에 포함되지 않았습니다.`;
  }
  const groups = ['start', 'bench', 'out']
    .map((s) => [s, entries.filter((e) => e.status === s).map((e) => e.name)])
    .filter(([, names]) => names.length);
  if (groups.length === 1) {
    const [s, names] = groups[0];
    const tail = s === 'start' ? '모두 선발로 나섭니다.' : s === 'bench' ? '모두 벤치에서 출발합니다.' : '모두 이번 경기 명단에 포함되지 않았습니다.';
    return `${vs} — ${names.join('·')} ${tail}`;
  }
  return `${vs} — ${groups.map(([s, names]) => `${names.join('·')} ${LINEUP_LABEL[s]}`).join(', ')}`;
}
// 한 기기가 받을 라인업 알림: 그 기기가 팔로우하는 선수만 모은다. 양쪽 팀 선수가 함께면 '코리안 더비'
function lineupAlertFor(ev, playerIds) {
  const mine = ev.lineup.filter((e) => playerIds.includes(e.id));
  const list = mine.length ? mine : ev.lineup;
  const derby = new Set(list.map((e) => e.side)).size > 1;
  return { title: derby ? '⚽ 코리안 더비 라인업 발표' : '⚽ 라인업 발표', body: lineupBody(ev.vs, list) };
}

// ── APNs (token-based, ES256 JWT over HTTP/2) ───────────────────────────────
function apnsJWT() {
  const key = (process.env.APNS_KEY || '').replace(/\\n/g, '\n');
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const head = b64({ alg: 'ES256', kid: process.env.APNS_KEY_ID });
  const body = b64({ iss: process.env.APNS_TEAM_ID, iat: Math.floor(Date.now() / 1000) });
  const sig = crypto.sign('SHA256', Buffer.from(`${head}.${body}`), { key, dsaEncoding: 'ieee-p1363' });
  return `${head}.${body}.${sig.toString('base64url')}`;
}

function sendOne(client, token, payload, jwt) {
  return new Promise((resolve) => {
    const req = client.request({
      ':method': 'POST', ':path': `/3/device/${token}`,
      authorization: `bearer ${jwt}`,
      'apns-topic': process.env.APNS_BUNDLE_ID,
      'apns-push-type': 'alert', 'apns-priority': '10',
    });
    let status = 0, data = '';
    req.setEncoding('utf8');
    req.on('response', (h) => { status = h[':status']; });
    req.on('data', (d) => { data += d; });
    req.on('end', () => resolve({ status, data }));
    req.on('error', () => resolve({ status: 0, data: 'error' }));
    req.end(JSON.stringify(payload));
  });
}

// 라이브 액티비티 갱신 전송. 일반 알림과 헤더가 다르다:
//  - apns-topic 에 '.push-type.liveactivity' 를 붙여야 한다
//  - apns-push-type 은 'liveactivity'
// content-state 의 키 이름은 위젯의 ContentState 프로퍼티명과 정확히 같아야
// 한다(다르면 조용히 무시된다).
function sendLiveActivity(client, token, jwt, contentState, { end = false } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const aps = {
    timestamp: now,
    event: end ? 'end' : 'update',
    'content-state': contentState,
    'stale-date': now + 3 * 3600,
  };
  if (end) aps['dismissal-date'] = now + 60 * 30;   // 종료 후 30분 뒤 사라짐
  return new Promise((resolve) => {
    const req = client.request({
      ':method': 'POST', ':path': `/3/device/${token}`,
      authorization: `bearer ${jwt}`,
      'apns-topic': `${process.env.APNS_BUNDLE_ID}.push-type.liveactivity`,
      'apns-push-type': 'liveactivity',
      'apns-priority': '10',
    });
    let status = 0, data = '';
    req.setEncoding('utf8');
    req.on('response', (h) => { status = h[':status']; });
    req.on('data', (d) => { data += d; });
    req.on('end', () => resolve({ status, data }));
    req.on('error', () => resolve({ status: 0, data: 'error' }));
    req.end(JSON.stringify({ aps }));
  });
}

// ── Supabase REST helpers (service role) ────────────────────────────────────
const sbHeaders = () => ({
  apikey: process.env.SUPABASE_SERVICE_KEY,
  authorization: `Bearer ${process.env.SUPABASE_SERVICE_KEY}`,
  'content-type': 'application/json',
});
async function sbSelect(table, query) {
  const r = await fetch(`${process.env.SUPABASE_URL}/rest/v1/${table}?${query}`, { headers: sbHeaders() });
  return r.ok ? r.json() : [];
}
// 이벤트 키를 한 번에 넣고, '새로 들어간 것'만 돌려준다(= 아직 안 보낸 알림).
// event_key UNIQUE + resolution=ignore-duplicates 라 중복은 조용히 무시된다.
//
// 예전엔 이벤트마다 POST 를 한 번씩, 그것도 순차로 보냈다. 경기가 많은 날은
// 수십~수백 왕복이 되고, Supabase 가 느려지면 한 실행이 크론 주기(2분)를 넘겨
// 다음 실행과 겹쳤다 — 겹칠수록 DB 부하가 늘어 더 느려지는 악순환이었다
// (실측: 모든 테이블 응답이 6~80초까지 늘어짐).
async function sbInsertLogBulk(keys) {
  if (!keys.length) return new Set();
  const r = await fetch(`${process.env.SUPABASE_URL}/rest/v1/push_log`, {
    method: 'POST',
    headers: { ...sbHeaders(), Prefer: 'resolution=ignore-duplicates,return=representation' },
    body: JSON.stringify(keys.map((event_key) => ({ event_key }))),
  });
  if (!r.ok) return new Set();   // 실패하면 이번 실행은 보내지 않는다(중복 발송 방지)
  const rows = await r.json().catch(() => []);
  return new Set(Array.isArray(rows) ? rows.map((x) => x.event_key) : []);
}

// ── 관리용: 앱 동시 접속자 수 ───────────────────────────────────────────────
// GET /api/online?secret=<PUSH_CRON_SECRET> (vercel.json 이 이 함수의 ?op=online 으로 돌린다).
// 새 함수 파일을 만들지 않고 여기에 얹었다 — Hobby 요금제는 배포당 함수가 12개까지인데
// api/ 가 이미 12개다. 집계는 db/presence.sql 의 app_presence_stats() 가 한다.
async function onlineStats(res) {
  res.setHeader('Cache-Control', 'no-store');
  if (!process.env.SUPABASE_SERVICE_KEY) return res.status(500).json({ error: 'missing env (SUPABASE_SERVICE_KEY)' });
  try {
    const r = await fetch(`${process.env.SUPABASE_URL}/rest/v1/rpc/app_presence_stats`, {
      method: 'POST', headers: sbHeaders(), body: '{}', signal: AbortSignal.timeout(8000),
    });
    const body = await r.json().catch(() => null);
    if (r.status === 404) return res.status(503).json({ error: 'db/presence.sql 을 Supabase SQL Editor 에서 먼저 실행하세요' });
    if (!r.ok) return res.status(502).json({ error: 'supabase', status: r.status, detail: body });
    return res.status(200).json(body);
  } catch (e) {
    return res.status(502).json({ error: 'supabase', detail: e?.message });
  }
}

// ── Event collection ────────────────────────────────────────────────────────
const J = (u) => fetch(u).then((r) => (r.ok ? r.json() : null)).catch(() => null);

// ── Soccer via API-Football ─────────────────────────────────────────────────
// The app's own data source — unlike ESPN league scoreboards it includes
// friendlies and cup ties, and events carry player IDs for exact attribution.
// Cost per run: 2 fixtures calls (UTC yesterday+today, same boundary reason as
// baseball) + 1 events call per live Korean fixture. Finished fixtures get one
// events pass, then an `af-done-{id}` marker in push_log stops further calls.
const AF_LIVE = new Set(['1H', 'HT', '2H', 'ET', 'BT', 'P', 'INT', 'LIVE']);
const AF_FINAL = new Set(['FT', 'AET', 'PEN']);

function afGet(path) {
  const key = process.env.APIFOOTBALL_KEY;
  return fetch(`https://v3.football.api-sports.io${path}`, { headers: { 'x-apisports-key': key } })
    .then((r) => (r.ok ? r.json() : null))
    .then((j) => {
      // 사용량 집계(프록시와 같은 테이블). 실패는 무시한다.
      const errs = j && j.errors;
      const errKeys = Array.isArray(errs) ? errs : Object.keys(errs || {});
      fetch(`${process.env.SUPABASE_URL}/rest/v1/af_usage`, {
        method: 'POST',
        headers: { ...sbHeaders(), 'Content-Type': 'application/json', Prefer: 'return=minimal' },
        body: JSON.stringify({ path: path.replace(/^\//, '').split('?')[0], source: 'cron',
          ok: !!j && errKeys.length === 0, rate_limited: errKeys.includes('rateLimit') || errKeys.includes('requests') }),
      }).catch(() => {});
      return j;
    })
    .catch(() => null);
}

async function alreadyLogged(eventKey) {
  const rows = await sbSelect('push_log', `event_key=eq.${encodeURIComponent(eventKey)}&select=event_key`);
  return Array.isArray(rows) && rows.length > 0;
}

// ─── sf_cache 날짜 행 슬림(쓰기 시점) ──────────────────────────
// index.html 의 같은 이름 헬퍼와 짝이다(이쪽이 서버 사본). 두 쪽 모두 같은
// sf_cache 날짜 행을 쓰므로, 어느 쪽이 채웠든 앱이 읽는 내용이 같아야 한다.
// AF 일일 목록은 전 세계 경기 1,100~1,600건(1~1.6MB)인데 앱은 콜드 스타트마다
// 어제·오늘·내일 세 행을 읽는다 — 그대로 두면 3MB 가까이 내려받는다.
// 모양(AF 원본 객체)은 유지하고 행·필드만 줄인다. 읽는 쪽은 옛 전체 모양
// 행도 그대로 처리한다(전체 모양은 슬림 모양의 상위집합).
const AF_KEEP_LEAGUES = new Set([
  39, 40, 45, 46, 48, 702,  // 잉글랜드: EPL·챔피언십·FA컵·EFL 트로피·리그컵·PL2(박승수)
  140, 141,                 // 스페인: 라리가·세군다
  78, 81,                   // 독일: 분데스리가·DFB 포칼
  135, 61, 88, 94,          // 세리에 A·리그 앙·에레디비시·프리메이라리가
  144, 119, 179, 203,       // 벨기에·덴마크·스코틀랜드·튀르키예
  253, 218, 286,            // MLS·오스트리아 분데스리가·세르비아 수페르리가
  2, 3, 848, 531, 15,       // UCL·UEL·UECL·UEFA 슈퍼컵·클럽 월드컵
  803,                      // 아시안게임(대표팀)
  667, 10,                  // 친선(클럽·대표팀)
]);
// 서버 사본은 팀 id 로 잡는다(PLAYERS.afTeamId + 대표팀). 앱 사본은 팀 이름으로
// 잡으므로, 같은 행을 두 쪽이 번갈아 써도 우리 경기는 어느 쪽에서도 안 빠진다.
const AF_KEEP_TEAM_IDS = new Set([
  ...PLAYERS.map((p) => p.afTeamId).filter(Boolean),
  ...Object.keys(NATIONAL_TEAMS).map(Number),
]);

function slimAfFixtures(fixtures) {
  if (!Array.isArray(fixtures)) return fixtures;
  const out = [];
  for (const f of fixtures) {
    const tracked = AF_KEEP_TEAM_IDS.has(f?.teams?.home?.id) || AF_KEEP_TEAM_IDS.has(f?.teams?.away?.id);
    if (!tracked && !AF_KEEP_LEAGUES.has(f?.league?.id)) continue;
    const fx = f.fixture || {}, lg = f.league || {};
    // 아무도 안 읽는 필드는 버린다: fixture.periods/referee, league.flag/logo/standings.
    // fixture.venue 는 앱 경기 상세가 venue.city 를 쓰므로 남긴다.
    out.push({
      ...f,
      fixture: { id: fx.id, date: fx.date, timezone: fx.timezone, timestamp: fx.timestamp,
                 venue: fx.venue, status: fx.status },
      league: { id: lg.id, name: lg.name, country: lg.country, round: lg.round, season: lg.season },
    });
  }
  return out;
}

// 날짜별 경기 목록: Supabase sf_cache 를 먼저 보고, 낡았을 때만 AF 를 부른다.
// 크론은 2분마다 도는데 이 목록은 그렇게 자주 바뀌지 않는다.
async function fixturesForDate(date) {
  const FRESH_MS = 3 * 60 * 1000;
  try {
    const rows = await sbSelect('sf_cache', `date=eq.${date}&select=events,updated_at`);
    const row = Array.isArray(rows) && rows[0];
    // 슬림 이후로는 '경기 0건'도 정상 결과다(추적 팀·화이트리스트 리그가 하나도
    // 없는 날). length 를 요구하면 그런 날엔 2분마다 AF 를 다시 부른다.
    if (row && Array.isArray(row.events) &&
        Date.now() - new Date(row.updated_at).getTime() < FRESH_MS) {
      // at: 이 목록(상태·점수)이 실제로 확보된 시각 — 라이브 패치의 신선도 판단용.
      return { response: row.events, at: row.updated_at };
    }
  } catch (e) { /* 캐시 불가 → 그냥 AF 로 */ }
  const data = await afGet(`/fixtures?date=${date}`);
  if (Array.isArray(data?.response) && data.response.length) {
    // 캐시에도, 이 실행의 처리 대상에도 슬림한 목록을 쓴다 — 캐시 적중 경로가
    // 돌려주는 것과 같은 내용이어야 실행마다 결과가 달라지지 않는다.
    const slim = slimAfFixtures(data.response);
    try {
      await fetch(`${process.env.SUPABASE_URL}/rest/v1/sf_cache`, {
        method: 'POST',
        headers: { ...sbHeaders(), 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates' },
        body: JSON.stringify({ date, events: slim, updated_at: new Date().toISOString() }),
      });
    } catch (e) { /* 저장 실패는 무시 */ }
    return { ...data, response: slim, at: new Date().toISOString() };
  }
  return data;
}

// 경기별 라인업: 한 번 받아 sf_cache 에 넣고 이후엔 거기서 읽는다.
// 라이브 액티비티는 '이 선수가 실제로 뛰는가'를 매 실행 알아야 하는데,
// 예전엔 시작 알림을 이미 보낸 경기의 라인업 조회를 건너뛰어(lineupSettled)
// squad 를 모른 채 involved[0] 로 폴백했다 — 그래서 명단에 없는 선수가
// 잠금화면에 '출전 중'으로 떴다(김지수·조규성 제보).
// 라인업은 경기 중 바뀌지 않으므로(교체는 events 로 들어온다) 캐시해도 안전하다.
// 이름 비교 키 — 성·이름 순서가 소스마다 달라('Oh Hyeon-Gyu'/'Hyeon-gyu Oh') 토큰을 정렬한다.
const nameKeyOf = (s) => (s || '').toLowerCase().replace(/[.\-]/g, ' ').split(/\s+/).filter(Boolean).sort().join('');

// espnFallback: AF 에 명단이 없을 때 ESPN 로스터를 돌려주는 함수(선택).
// 2026-09-11 베식타시-에르주룸은 종료 뒤에도 AF 에 라인업이 아예 없어서 시작·종료
// 알림이 하나도 안 나갔다(앱은 ESPN 폴백으로 '풀타임'을 표시). ESPN 로스터엔
// AF 선수 id 가 없으므로 우리 선수(involved)만 이름으로 붙여 id 목록을 만든다 —
// 호출부는 startXI/subs 에 우리 선수 id 가 있는지만 본다.
async function lineupSquad(fid, espnFallback = null, involved = []) {
  const key = `af-lineup-${fid}`;
  try {
    const rows = await sbSelect('sf_cache', `date=eq.${key}&select=events`);
    const row = Array.isArray(rows) && rows[0];
    if (row && row.events && Array.isArray(row.events.startXI)) return row.events;
  } catch (e) { /* 캐시 불가 → AF 로 */ }
  const lu = await afGet(`/fixtures/lineups?fixture=${fid}`);
  const teams = lu?.response || [];
  let out = null;
  // 발표 전에는 '팀 껍데기'(startXI 빈 배열)가 오므로 채워졌을 때만 인정한다.
  if (teams.length && teams.some((t) => (t.startXI || []).length)) {
    const ids = (list) => (list || []).map((e) => e.player?.id).filter((x) => x != null);
    out = {
      startXI: teams.flatMap((t) => ids(t.startXI)),
      subs: teams.flatMap((t) => ids(t.substitutes)),
    };
  } else if (espnFallback && involved.length) {
    const rosters = await espnFallback().catch(() => null);
    // 우리 선수 소속팀 로스터가 선발 11명까지 차 있을 때만 믿는다. 한쪽 팀만 온
    // 상태를 받아들이면 빈 목록이 '명단 제외'로 확정·캐시돼 영영 안 고쳐진다.
    const ownOk = rosters && involved.some((p) => rosters.some((t) =>
      String(t.team?.id) === String(p.espnTeamId) && (t.roster || []).filter((a) => a.starter).length >= 11));
    if (ownOk) {
      const match = (a) => involved.find((p) => nameKeyOf(p.nameEn).length >= 6 &&
        nameKeyOf(a.athlete?.displayName) === nameKeyOf(p.nameEn));
      const startXI = [], subs = [];
      rosters.forEach((t) => (t.roster || []).forEach((a) => {
        const p = match(a); if (!p) return;
        (a.starter ? startXI : subs).push(p.afPlayerId);
      }));
      // 우리 선수가 로스터에 한 명도 없으면 '명단에 없음'이 확정된 것이므로 빈 목록을
      // 그대로 돌려준다(null 과 구분 — null 은 '아직 모름').
      out = { startXI, subs, source: 'espn' };
    }
  }
  if (!out) return null;
  try {
    await fetch(`${process.env.SUPABASE_URL}/rest/v1/sf_cache`, {
      method: 'POST',
      headers: { ...sbHeaders(), 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates' },
      body: JSON.stringify({ date: key, events: out, updated_at: new Date().toISOString() }),
    });
  } catch (e) { /* 저장 실패는 무시 */ }
  return out;
}

// ─── 라이브 패치(앱 첫 화면용) ───────────────────────────────────────
// 앱은 실행 직후 지난 실행의 목록(로컬 캐시)을 먼저 그리고 1~3초 뒤 새 목록으로
// 바꾼다. 그 사이 히어로·오늘 경기가 낡은 점수로 보이지 않도록, 크론이 이미 받아
// 둔 데이터로 '우리 경기의 상태·점수·골' 요약을 매 실행 남긴다(추가 AF 호출은 우리
// 경기가 라이브일 때의 live=all 1콜뿐 — overlayLiveFixtures).
// 앱은 이 행 하나만 받아(수 KB) 캐시 위에 얹는다 — index.html applyLivePatch.
//   at: 실행 시각(크론 생존 판정) · fat/gat: 축구/야구 데이터를 실제로 확보한 시각
//   fixtures[afFixtureId] = { s, el, h, a, ko, p: { [afPlayerId]: { g, a, r? } }, u, fx }
//     p.r: 진행 중·종료 경기의 우리 선수 평점(AF games.rating, 소수 둘째 자리). 뛴 선수만.
//     p.m: 끝난 경기에서 양 팀 평점 1위(MOM)면 평점 받은 선수 수 n(ratingMap; 16 이상이라 항상 참 — 옛 앱은 참/거짓으로만 본다).
//     u: { [afPlayerId]: { r: 's'|'b'|'x', i?, o? } } — 진행 중·종료 경기의 우리 선수 출전 정보
//        (선발·벤치·명단 제외, 교체 투입·아웃 분). 라인업을 알 때만.
//     l: { [afPlayerId]: 's'|'b'|'x' } — 시작 전 경기의 발표된 라인업(선발·벤치·명단 제외).
//        라인업 알림을 만들며 판정한 값 그대로다. 발표 뒤 킥오프까지 이어 싣는다(carryPlayerInfo).
//        앱은 이걸로 경기 전 '출전 예상'을 '선발 출전·벤치 대기·미출전'으로 바꾼다 — 그래서 앱이
//        '지난 목록 + 패치'만으로 최신 화면인지 판단할 수 있다(index.html lpCovers).
//     fx: 슬림 AF 원본(patchFx) — 앱 목록에 없는 경기를 앱이 바로 카드로 만든다
//   games[gamePk]        = { s, h, a, inn, ko, hn, an, hid, aid, hc, ac, v, ph, pa }
//     (앱 MLB 는 ESPN id 라 팀명+시각으로 붙는다. hid/aid·hc/ac·v·ph/pa(각 팀 우리 선수 id)는
//      앱 목록에 없는 경기를 앱이 임시 카드(mlbpatch-<gamePk>)로 만들 때 쓴다)
// 지연: 크론 2분 주기 + 실행 시간(수집 수 초, live=all 보강 포함) → 실제 변화가 앱에 닿기까지
// 대략 2~3분(최악 ~4분: 직전 실행 직후의 변화 + AF 자체 지연). 앱은 실행·복귀 때마다 다시 받는다.
function newLivePatch() {
  return { at: new Date().toISOString(), fat: null, gat: null, fixtures: {}, games: {} };
}
// 끝난 경기는 af-done 마감 뒤로 이벤트를 다시 받지 않아(호출 절약) 이번 회차 패치에 u·p 가
// 빠진다. 그러면 밤사이 끝난 경기를 아침에 열 때 앱 캐시의 경기 전 값('출전 예상')을 고칠
// 재료가 없어 전체 갱신까지 '출전 여부 확인 중'이 돌았다(제보). 직전 패치에 있던 값을
// 이어 붙인다 — Supabase 읽기 1번, AF 호출 없음. 실패하면 이어 붙이지 않고 그냥 쓴다.
// 시작 전 경기의 라인업(l)도 같다 — 전원 판정이 끝나면(af-lineup-done) 라인업 조회를 멈추므로
// 그 뒤 회차는 직전 패치의 l 을 킥오프까지 이어 싣는다. 이번 회차가 일부만 판정했으면 합친다.
// 시작한 뒤에는 잇지 않는다(그때부터는 교체까지 반영한 u 가 맡는다).
function carryPlayerInfo(patch, prev) {
  if (!patch || !patch.fixtures || !prev) return patch;
  for (const [id, f] of Object.entries(patch.fixtures)) {
    const o = prev[id];
    if (!o) continue;
    if (AF_FINAL.has(f.s)) {
      if (!f.u && o.u) f.u = o.u;
      if (!f.p && o.p) f.p = o.p;
    } else if (!AF_LIVE.has(f.s) && o.l) {
      f.l = { ...o.l, ...(f.l || {}) };
    }
  }
  return patch;
}
async function carryFinalPlayerInfo(patch) {
  try {
    const r = await fetch(`${process.env.SUPABASE_URL}/rest/v1/sf_cache?select=events&date=eq.live-patch`,
      { headers: sbHeaders() });
    const rows = r.ok ? await r.json() : null;
    const prev = Array.isArray(rows) ? rows[0]?.events?.fixtures : null;
    carryPlayerInfo(patch, prev);
  } catch (e) { /* 다음 실행이 다시 시도한다 */ }
}
// fixtures?id= 응답의 선수 기록에서 우리 선수 평점(r)을 뽑아 pm(골·도움 맵)에 붙인 항목들을
// 돌려준다. 평점은 뛴 선수만 있다(벤치·명단 제외는 null). 끝난 경기는 af-done 뒤로 다시 받지
// 않으므로 carryPlayerInfo 가 p 째로 이어 싣는다.
// m: 끝난 경기에서 그 선수가 양 팀 평점 1위(MOM)면 평점 받은 선수 수 n — 앱 afIsTopRated 와 같은 규칙
// (양 팀 기록이 다 있고 평점 받은 선수 16명 이상, 동점 1위도 포함).
function ratingMap(fxr, pm = {}) {
  const out = {};
  const teams = (fxr && fxr.players) || [];
  const fin = ['FT', 'AET', 'PEN'].includes(fxr?.fixture?.status?.short);
  let max = 0, n = 0;
  for (const t of teams) for (const e of t.players || []) {
    const r = parseFloat(e.statistics?.[0]?.games?.rating);
    if (r > 0) { n++; if (r > max) max = r; }
  }
  const momOk = fin && teams.length >= 2 && n >= 16;
  for (const t of teams) {
    for (const e of t.players || []) {
      const id = e.player?.id;
      const r = parseFloat(e.statistics?.[0]?.games?.rating);
      if (!SOCCER_AF_IDS.has(id) || !(r > 0)) continue;
      out[id] = { ...(pm[id] || { g: 0, a: 0 }), r: Math.round(r * 100) / 100 };
      if (momOk && r >= max) out[id].m = n;
    }
  }
  return out;
}
// 라인업 알림 판정(decided: [{ p, status: 'start'|'bench'|'out' }]) → 패치의 l 맵.
function preLineupMap(decided) {
  const out = {};
  for (const { p, status } of decided || []) {
    if (!p || !p.afPlayerId) continue;
    out[p.afPlayerId] = status === 'start' ? 's' : status === 'bench' ? 'b' : 'x';
  }
  return out;
}
const SOCCER_AF_IDS = new Set(PLAYERS.filter((p) => p.sport === 'soccer' && p.afPlayerId).map((p) => p.afPlayerId));
// 한 번의 요청으로 덮어쓴다. 아무것도 확보하지 못한 실행(AF·statsapi 모두 실패)은
// 쓰지 않는다 — 직전 패치가 남아 있다가 10분 뒤 앱에서 자연히 무효가 된다.
async function writeLivePatch(patch) {
  if (!patch || (!patch.fat && !patch.gat)) return;
  await carryFinalPlayerInfo(patch);
  patch.at = new Date().toISOString();   // 쓰는 시각 = 앱의 '크론 생존' 판단 기준
  try {
    await fetch(`${process.env.SUPABASE_URL}/rest/v1/sf_cache`, {
      method: 'POST',
      headers: { ...sbHeaders(), 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates' },
      body: JSON.stringify({ date: 'live-patch', events: patch, updated_at: patch.at }),
    });
  } catch (e) { console.warn('live-patch', e?.message); }
}

// 패치에 싣는 경기 원본(슬림 AF 모양의 부분집합). 앱 목록(로컬 캐시·공유 홈 목록)에
// 없는 경기 — 목록 저장 뒤에 잡힌 경기, 밤새 낡은 홈 목록, 캐시가 아예 없는 첫 실행 —
// 를 앱이 전체 갱신(1~3초)을 기다리지 않고 transformApiFootballFixture 로 바로 카드로
// 만들 수 있게 한다. 그 함수가 읽는 필드만 남긴다(경기당 ~0.7KB, 추적 경기만이라 수~수십 KB).
function patchFx(f) {
  const fx = f.fixture || {}, lg = f.league || {};
  const team = (t) => (t ? { id: t.id, name: t.name, logo: t.logo } : null);
  const out = {
    fixture: { id: fx.id, date: fx.date, status: fx.status,
               venue: fx.venue ? { name: fx.venue.name, city: fx.venue.city } : null },
    league: { id: lg.id, name: lg.name, country: lg.country, round: lg.round, season: lg.season },
    teams: { home: team(f.teams?.home), away: team(f.teams?.away) },
    goals: f.goals || null,
    score: f.score || null,
  };
  if (lg.logo) out.league.logo = lg.logo;
  return out;
}

// ─── 라이브 보강(/fixtures?live=all) ──────────────────────────────
// 날짜 목록은 최대 3분 재사용된다(fixturesForDate) — 그 상태·점수로 만든 패치와 알림은
// 크론 주기(2분)까지 더해 2~4분 늦는다. 우리 경기가 '움직이는' 동안(진행 중, 또는 킥오프
// 직전·직후인데 아직 NS)만 실행당 한 번 live=all 을 불러 그 경기들의 상태·점수·분을
// 바로잡는다. lists 의 경기 객체를 그 자리에서 고치므로 아래 알림 로직도 같은 값을 본다
// (시작 알림·라이브 액티비티가 조금 빨라질 뿐, 종료 판정은 여전히 날짜 목록의 FT 로).
// 비용: 라이브 창이 있는 실행마다 1콜 — 하루 라이브 2~6시간이면 60~180콜, 최대 720콜.
// 반환: null(부르지 않음·실패) | { at, complete } — complete 는 움직이는 경기를 전부 덮었는가.
async function overlayLiveFixtures(lists, teamIds, nowMs = Date.now()) {
  const tracked = (f) => teamIds.has(f?.teams?.home?.id) || teamIds.has(f?.teams?.away?.id);
  const moving = [];
  for (const data of lists) {
    for (const f of data?.response || []) {
      if (!tracked(f)) continue;
      const st = f.fixture?.status?.short;
      const ko = new Date(f.fixture?.date || 0).getTime();
      if (!ko) continue;
      const since = nowMs - ko;
      // 킥오프 4시간이 지나도 '진행 중'인 건 AF 가 갱신을 멈춘 경기 — 그걸로 매번 부르지 않는다.
      // NS 는 킥오프 3분 전~30분 후만(지연·미갱신 하부 리그로 몇 시간씩 부르지 않게).
      if ((AF_LIVE.has(st) && since < 4 * 3600e3) || (st === 'NS' && since > -3 * 60e3 && since < 30 * 60e3)) {
        moving.push(f);
      }
    }
  }
  if (!moving.length) return null;
  const data = await afGet('/fixtures?live=all');
  const errs = data?.errors;
  const errN = Array.isArray(errs) ? errs.length : Object.keys(errs || {}).length;
  if (!Array.isArray(data?.response) || errN) return null;
  const at = new Date().toISOString();
  const byId = new Map();
  for (const f of data.response) if (tracked(f) && f.fixture?.id) byId.set(f.fixture.id, f);
  let complete = true;
  for (const f of moving) {
    const l = byId.get(f.fixture.id);
    if (!l) {
      // live=all 에 없는데 목록상 진행 중 = 방금 끝났을 공산이 크다(최종 점수·FT 는 모른다).
      // NS 인 경기는 live=all 에 없는 게 곧 '아직 시작 전'이라는 최신 정보다.
      if (AF_LIVE.has(f.fixture?.status?.short)) complete = false;
      continue;
    }
    if (l.fixture?.status) f.fixture.status = l.fixture.status;
    if (l.goals) f.goals = l.goals;
    if (l.score) f.score = l.score;
  }
  return { at, complete };
}

async function collectSoccer(events, liveStates, patch = null) {
  if (!process.env.APIFOOTBALL_KEY) { console.warn('soccer: APIFOOTBALL_KEY missing'); return; }
  // ── ESPN 라인업 폴백 ────────────────────────────────────────────────
  // AF 는 라인업을 킥오프 직전(실측 8~22분 전)에야 낸다. ESPN 은 같은 경기를
  // 30분 전에 냈다. AF 가 아직 안 냈을 때만 ESPN 을 본다.
  // (서버에서 부르므로 UA 차단 이슈가 없다 — 앱은 프록시 /api/espn 을 쓴다.)
  const espnEventIds = new Map();   // `${league}:${teamId}:${kickoffMs}` → eventId|null
  const espnGet = async (path, qs = '') => {
    try {
      const r = await fetch(`https://site.api.espn.com/apis/site/v2/sports/${path}${qs}`);
      return r.ok ? await r.json() : null;
    } catch { return null; }
  };
  const espnLineup = async (p, kickoffMs) => {
    if (!p.espnLeague || !p.espnTeamId) return null;
    const key = `${p.espnLeague}:${p.espnTeamId}:${kickoffMs}`;
    let evId = espnEventIds.get(key);
    if (evId === undefined) {
      // 팀 일정 엔드포인트는 지난 경기만 준다 — 예정 경기는 날짜별 scoreboard.
      const ymd = (d) => new Date(d).toISOString().slice(0, 10).replace(/-/g, '');
      evId = null;
      for (const off of [0, -1, 1]) {
        const sb = await espnGet(`soccer/${p.espnLeague}/scoreboard`,
          `?dates=${ymd(kickoffMs + off * 86400000)}`);
        const hit = (sb?.events || []).find((e) =>
          Math.abs(new Date(e.date).getTime() - kickoffMs) < 6 * 3600 * 1000 &&
          (e.competitions?.[0]?.competitors || []).some((c) => String(c.team?.id) === String(p.espnTeamId)));
        if (hit) { evId = hit.id; break; }
      }
      espnEventIds.set(key, evId);
    }
    if (!evId) return null;
    const sum = await espnGet(`soccer/${p.espnLeague}/summary`, `?event=${evId}`);
    const rosters = sum?.rosters || [];
    if (!rosters.some((t) => (t.roster || []).some((a) => a.starter))) return null;
    return rosters;
  };

  // 차출 명단은 모듈 위쪽 MANUAL_OUT(응원방 피드 api/cheer-feed.js 도 같은 표를 쓴다).
  const today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);   // KST 날짜
  const manualOut = new Set(MANUAL_OUT.filter((m) => today >= m.from && today <= m.to).flatMap((m) => m.ids));
  const soccer = PLAYERS.filter((p) => p.sport === 'soccer' && !manualOut.has(p.id));
  const ymd = (off) => new Date(Date.now() + off * 86400000).toISOString().slice(0, 10);
  const seenFixtures = new Set(); // a fixture can appear in both date responses

  // 오늘 + (UTC 오전엔) 어제 + (UTC 자정 80분 전부터는) 내일 — soccerDateOffsets 참고.
  const dates = soccerDateOffsets().map(ymd);

  // 날짜별 경기 목록은 앱도 sf_cache 에 채운다 — 같은 캐시를 읽어 중복 조회를
  // 없앤다. 오늘 목록은 3분이면 충분히 신선하다(상태 변화는 경기별 조회로 본다).
  // 목록을 먼저 다 받아 두는 건 라이브 보강(/fixtures?live=all)을 실행당 한 번만 하기 위해서다.
  const lists = [];
  for (const date of dates) lists.push(await fixturesForDate(date));
  const trackedTeamIds = new Set([
    ...soccer.map((p) => p.afTeamId).filter(Boolean),
    ...Object.keys(NATIONAL_TEAMS).map(Number),
  ]);
  const liveOverlay = await overlayLiveFixtures(lists, trackedTeamIds);

  for (const data of lists) {
    // 패치의 축구 데이터 시각 = 사용한 날짜 목록 중 가장 오래된 것. 라이브 보강이
    // '움직이는 경기'를 전부 덮었으면 나머지(종료·먼 예정)는 그 사이 바뀔 게 없으니
    // 보강 시각을 쓴다. 하나라도 못 덮었으면(방금 끝나 live=all 에서 빠진 경기) 목록 시각 그대로.
    const dataAt = (liveOverlay && liveOverlay.complete) ? liveOverlay.at : data?.at;
    if (patch && dataAt) {
      const t = new Date(dataAt).toISOString();   // Supabase(+00:00)·JS(Z) 표기를 맞춘 뒤 비교
      if (!patch.fat || t < patch.fat) patch.fat = t;
    }
    for (const fx of data?.response || []) {
      const fid = fx.fixture?.id;
      if (!fid || seenFixtures.has(fid)) continue;
      let involved = soccer.filter((p) => fx.teams?.home?.id === p.afTeamId || fx.teams?.away?.id === p.afTeamId);
      // 대표팀(아시안게임) 경기 — 소속팀 id 로는 안 잡히니 NATIONAL_TEAMS 로 따로 확인한다.
      // 개인 알림(출전/골/도움/카드)은 대표팀 경기에 내지 않으므로 소집 선수를
      // involved 에 얹지 않는다 — involved 는 그대로 비워 둬서 아래 개인 알림
      // 코드(출전/결과/골/도움/카드)가 자연히 아무것도 만들지 않게 하고, 대신
      // nationalMatchEvents() 가 팀 단위로 방송한다.
      const homeNational = NATIONAL_TEAMS[fx.teams?.home?.id];
      const awayNational = NATIONAL_TEAMS[fx.teams?.away?.id];
      const isNationalMatch = !!(homeNational || awayNational);
      if (!involved.length && !isNationalMatch) continue;
      seenFixtures.add(fid);

      const st = fx.fixture.status?.short;
      const isLive = AF_LIVE.has(st), isFinal = AF_FINAL.has(st);
      const kickoffMs = new Date(fx.fixture?.date || 0).getTime();
      const elapsedNow = fx.fixture.status?.elapsed;
      // 2026-09-06 09:04 KST: AF 일일 한도가 새벽 1시경 소진돼 8시간 동안 크론이
      // 아무것도 못 봤고, 09시 리셋 때 한꺼번에 몰아서 4~7시간 전에 끝난 경기의
      // '경기 종료' 알림 4건이 동시에 나갔다. 장애 후 캐치업이라도 이미 지난
      // 소식을 새 알림처럼 보내면 안 된다 — 아래 stale 판정이 true 인 이벤트는
      // silent 로 표시해 push_log 에는 기록하되(재시도·중복 방지) 실제 발송은
      // 건너뛴다.
      const staleResult = isFinal && kickoffMs && Date.now() - kickoffMs > 3.5 * 60 * 60 * 1000; // 경기는 보통 2시간, 킥오프 3.5시간 후 종료 알림은 낡은 소식
      const staleStart = isLive && ((elapsedNow != null && elapsedNow > 30) || (kickoffMs && Date.now() - kickoffMs > 45 * 60 * 1000));

      // 라이브 패치: 진행 중·종료, 그리고 24시간 안에 시작할(또는 시작이 늦어진) 경기.
      // 아래의 continue(라인업 대기·이미 마감)보다 먼저 남겨야 빠지지 않는다.
      if (patch) {
        const til = kickoffMs - Date.now();
        if (isLive || isFinal || (kickoffMs && til > -3 * 3600e3 && til <= 24 * 3600e3)) {
          patch.fixtures[fid] = {
            s: st || null, el: elapsedNow ?? null,
            h: fx.goals?.home ?? null, a: fx.goals?.away ?? null,
            ko: fx.fixture?.date || null,
            fx: patchFx(fx),
          };
        }
      }

      const home = teamLabel(fx.teams.home, fx.league?.id), away = teamLabel(fx.teams.away, fx.league?.id);
      const vs = `${home} vs ${away}`;
      const names = involved.map((p) => p.name);

      // ── 라인업 발표 알림: 킥오프 80분 전부터 감시, 발표 즉시 선발/벤치/제외 푸시 ──
      // (리그마다 60~75분 전 발표. 발표 전엔 빈 응답 → 다음 실행에서 재시도,
      //  처리 완료되면 af-lineup-done 마커로 이후 lineups 호출 자체를 중단.)
      if (!isLive && !isFinal) {
        // 대표팀(아시안게임) 경기는 라인업 발표 감시를 하지 않는다 — 이 블록의 ESPN
        // 폴백은 소속팀 espnTeamId 로 조회하는데, 대표팀 경기에는 맞지 않는다.
        // (경기 시작 전이므로 어차피 알림은 없다 — 아래 continue 는 그대로 탄다.)
        if (isNationalMatch) continue;
        const til = new Date(fx.fixture.date).getTime() - Date.now();
        const inWindow = (st === 'NS' || st === 'TBD') && til > 0 && til <= LINEUP_WATCH_MS;
        if (inWindow && !(await alreadyLogged(`af-lineup-done-${fid}`))) {
          const lu = await afGet(`/fixtures/lineups?fixture=${fid}`);
          let teams = lu?.response || [];
          // AF 가 아직 안 냈으면 ESPN 을 본다. ESPN 응답을 AF 형태로 맞춰
          // 아래 매칭 코드를 그대로 쓴다(선수 id 는 다르므로 이름으로 붙는다).
          // '안 냈다'의 기준은 우리 선수 소속팀이다 — AF 는 한 팀만 먼저 내기도
          // 하는데(2026-09-06 RSL 만 있고 LAFC 는 빈 채로 옴), 그때 상대팀이
          // 있다고 ESPN 을 건너뛰면 우리 선수 판정이 다음 실행까지 밀린다.
          const ownXI = (p) => (teams.find((t) => t.team?.id === p.afTeamId)?.startXI || []).length;
          if (involved.some((p) => !ownXI(p))) {
            const rosters = await espnLineup(involved[0], new Date(fx.fixture.date).getTime());
            if (rosters) {
              const conv = (a) => ({ player: { id: null, name: a.athlete?.displayName || '' } });
              teams = rosters.map((t) => ({
                team: {
                  name: t.team?.displayName || '',
                  id: involved.find((q) => String(q.espnTeamId) === String(t.team?.id))?.afTeamId ?? null,
                },
                startXI: (t.roster || []).filter((a) => a.starter).map(conv),
                substitutes: (t.roster || []).filter((a) => !a.starter).map(conv),
              }));
            }
          }
          // API-Football 은 발표 전에도 '팀 껍데기'(startXI 가 빈 배열)를 돌려줄 때가
          // 있다. teams.length 만 보면 그걸 발표로 오인해 전원을 '명단 제외'로 잘못
          // 알리고, af-lineup-done 마커까지 남겨 진짜 발표를 영영 놓친다.
          // → 실제 선발 명단이 채워졌을 때만 발표로 본다.
          if (teams.some((t) => (t.startXI || []).length)) {
            // 이름 비교는 어순을 무시한다 — ESPN 은 'Kim Min-Jae'/'Min-jae Kim' 처럼
            // 소스마다 성·이름 순서가 뒤집힌다. 토큰을 정렬해 키로 만든다.
            const nameKey = (s) => (s || '').toLowerCase().replace(/[.\-]/g, ' ').split(/\s+/).filter(Boolean).sort().join('');
            // 벤치 명단이 아직 없는 팀(선발 11명만 나온 상태)에서는 '명단 제외'를 단정하지
            // 않는다. ESPN 은 선발을 먼저 내고 벤치를 나중에 채우는데, 그 사이에 확인하면
            // 벤치 선수를 '제외'로 잘못 알리고 af-lineup-done 까지 찍혀 정정 기회가 없다
            // (제보: 김민재가 명단에 있는데 '포함되지 않았다'고 옴).
            //
            // 또한 판정은 반드시 '그 선수 자신의 팀'만 봐야 한다. 2026-09-06 Real Salt
            // Lake vs LAFC 경기에서 AF 가 홈팀(RSL)만 먼저 발표하고 LAFC 항목은 비어
            // 있었는데, teams 배열에 RSL 이 있다는 이유만으로 '벤치를 안다'고 판단해
            // LAFC 소속 손흥민을 RSL 명단에서 못 찾고 '명단 제외'로 잘못 알렸다(그리고
            // af-lineup-done 마커까지 찍혀 정정되지 않았다). → 상대팀 데이터는 아예
            // 보지 않고, 선수 자신의 팀(own) 항목이 채워졌을 때만 판정한다.
            let allDecided = true;
            const decided = [];
            for (const p of involved) {
              const own = teams.find((t) => t.team?.id === p.afTeamId);
              if (!own || !(own.startXI || []).length) { allDecided = false; continue; } // 우리 팀 명단 아직 미발표
              const hit = (e) => e?.player && (e.player.id === p.afPlayerId ||
                (nameKey(e.player.name).length >= 6 && nameKey(e.player.name) === nameKey(p.nameEn || '')));
              const inXI = (own.startXI || []).some(hit);
              const onBench = (own.substitutes || []).some(hit);
              if (!inXI && !onBench && !(own.substitutes || []).length) { allDecided = false; continue; } // 벤치 명단 아직 미발표
              decided.push({ p, status: inXI ? 'start' : onBench ? 'bench' : 'out' });
            }
            // 라이브 패치: 판정된 선수의 라인업(l). 알림은 아래에서 묶어 보내려고 미룰 수 있지만
            // 앱 화면은 아는 만큼 바로 보여 준다.
            if (patch && patch.fixtures[fid] && decided.length) {
              const lm = preLineupMap(decided);
              if (Object.keys(lm).length) patch.fixtures[fid].l = lm;
            }
            // 같은 경기의 우리 선수(코리안 더비 등)는 한 알림에 모아 보낸다. 상대 팀 명단이 아직이면
            // 킥오프 LINEUP_HOLD_MS 전까지는 먼저 정해진 선수 알림도 기다렸다가 같이 보낸다(그 뒤엔 정해진 만큼 먼저).
            // 기다리는 동안 라인업 조회는 원래도 남은 선수 때문에 계속하던 것이라 AF 호출이 늘지 않는다.
            const hold = !allDecided && decided.length && til > LINEUP_HOLD_MS;
            if (!hold) {
              for (const { p, status } of decided) {
                const side = p.afTeamId === fx.teams?.home?.id ? 'home' : 'away';
                const lineup = { id: p.id, name: p.name, status, side };
                // 키는 선수마다(이미 보낸 선수는 다시 안 보낸다). 보낼 때 같은 group 끼리 한 알림으로 합친다
                events.push({ key: `af-lineup-${fid}-${p.id}`, players: [p.id], matchId: String(fid),
                  kind: 'lineup', group: `af-lineup-${fid}`, vs, lineup,
                  title: '⚽ 라인업 발표', body: lineupBody(vs, [lineup]) });
              }
            }
            // 전원 판정이 끝났을 때만 감시를 끝낸다. 보류된 선수는 다음 실행에서 다시 본다.
            if (allDecided) events.push({ key: `af-lineup-done-${fid}`, players: [] }); // 감시 종료 마커(무발송)
          }
        }
        continue;
      }

      // Finished & fully processed on an earlier run → skip (saves the events call).
      if (isFinal && await alreadyLogged(`af-done-${fid}`)) continue;

      let starters = null, squad = null;
      if (!isNationalMatch) {
        // 야구와 같은 이유 — 팀 경기라고 다 뛰는 게 아니다. 라인업으로 실제 출전을
        // 확인한 뒤 대상을 좁힌다. 라인업이 아직/끝내 없으면 사실을 단정하지 않고 건너뛴다.
        // 라인업은 캐시를 거치므로 매 실행 불러도 AF 호출이 늘지 않는다.
        // (예전엔 시작 알림 후 조회를 건너뛰어 출전 여부를 알 수 없었다.)
        if (isLive || isFinal) {
          const lu = await lineupSquad(fid, () => espnLineup(involved[0], new Date(fx.fixture.date).getTime()), involved);
          if (lu) {
            starters = involved.filter((p) => lu.startXI.includes(p.afPlayerId));
            squad = involved.filter((p) => lu.startXI.includes(p.afPlayerId) || lu.subs.includes(p.afPlayerId));
          }
        }

        if (isLive && starters && starters.length) {
          const sNames = starters.map((p) => p.name);
          events.push({ key: `af-start-${fid}`, players: starters.map((p) => p.id), matchId: String(fid),
            kind: 'start', title: `⚽ ${vs}`, body: `${namesWithJosa(sNames)} 출전하는 경기가 시작됐습니다.`, silent: staleStart });
        }
        if (isFinal && squad && squad.length) {
          events.push({ key: `af-result-${fid}`, players: squad.map((p) => p.id), matchId: String(fid),
            kind: 'result', title: '⚽ 경기 종료', body: `${home} ${fx.goals?.home ?? 0} : ${fx.goals?.away ?? 0} ${away}, 경기가 종료됐습니다.`, silent: staleResult });
        }
      }
      // (대표팀 경기는 위 개인 출전/결과 알림을 만들지 않는다 — 킥오프 알림도,
      // 라인업 확정(squad)도 없다. 골·최종결과는 evd 를 받은 뒤 아래에서
      // nationalMatchEvents() 로 팀 단위 방송을 만든다.)

      // Per-play events — matched by API-Football player id (exact, no name fuzz).
      // fixtures?id= 로 받는다 — 같은 1콜에 이벤트(/fixtures/events 응답과 같은 배열)와 선수
      // 기록(평점)이 함께 온다(2026-12-08 실측: 이벤트 20건 동일). 평점을 라이브 패치에 실어
      // 앱이 실행 직후부터 보여준다 — 예전엔 앱 전체 갱신이 끝나야 떴다(제보). AF 호출 수는 같다.
      // 실패(null·errors)는 예전 이벤트 호출 실패와 똑같이 다룬다. 응답 모양이 다르면 예전 경로로.
      const fxd = await afGet(`/fixtures?id=${fid}`);
      const fxr = Array.isArray(fxd?.response) ? fxd.response[0] : null;
      const fxErrs = fxd?.errors;
      const fxFailed = !fxd || (Array.isArray(fxErrs) ? fxErrs.length > 0 : Object.keys(fxErrs || {}).length > 0);
      const evd = (fxr && Array.isArray(fxr.events)) ? { response: fxr.events }
        : fxFailed ? fxd
        : await afGet(`/fixtures/events?fixture=${fid}`);

      // 라이브 패치: 우리 선수 골·도움(앱 상세 계산과 같은 규칙 — 자책골·실축 PK 제외).
      // 이벤트를 받은 회차에만 싣는다(p 가 없으면 앱은 기존 값을 그대로 둔다).
      // 소속팀 경기 선수는 0 도 싣고, 대표팀 경기는 기록이 있는 선수만.
      if (patch && patch.fixtures[fid] && Array.isArray(evd?.response)) {
        const pm = {};
        for (const p of involved) if (p.afPlayerId) pm[p.afPlayerId] = { g: 0, a: 0 };
        const bump = (id, k) => { if (!SOCCER_AF_IDS.has(id)) return; (pm[id] = pm[id] || { g: 0, a: 0 })[k]++; };
        for (const ev of evd.response) {
          if (ev.type !== 'Goal' || ev.detail === 'Missed Penalty') continue;
          if (ev.detail !== 'Own Goal') bump(ev.player?.id, 'g');
          if (ev.assist?.id) bump(ev.assist.id, 'a');
        }
        Object.assign(pm, ratingMap(fxr, pm));
        if (Object.keys(pm).length) patch.fixtures[fid].p = pm;
        // 우리 선수 출전 정보(u) — 위 라인업(lineupSquad, 캐시라 추가 AF 호출 없음)과 교체
        // 이벤트로 판정한다. 앱은 실행 직후 캐시 목록의 경기 전 값('출전 예상')을 전체 갱신이
        // 끝날 때까지 들고 있어, 45분째 뛰는 선수에게 '선발 예상 90%'가 떴다(제보). 앱
        // lpLineupKp 가 그 경기 전 값만 이걸로 바꾼다(상세가 판정한 값은 건드리지 않는다).
        //   r: 's' 선발 · 'b' 벤치 · 'x' 명단 제외, i/o: 교체 투입·아웃 분(AF: player=OUT, assist=IN)
        // 라인업을 아직 모르면(squad null) 싣지 않는다 — 앱은 '출전 여부 확인 중'으로 둔다.
        if (squad) {
          const um = {};
          for (const p of involved) {
            if (!p.afPlayerId) continue;
            const u = { r: starters.some((q) => q.id === p.id) ? 's' : squad.some((q) => q.id === p.id) ? 'b' : 'x' };
            for (const ev of evd.response) {
              if (ev.type !== 'subst') continue;
              if (ev.assist?.id === p.afPlayerId) u.i = ev.time?.elapsed ?? null;
              if (ev.player?.id === p.afPlayerId) u.o = ev.time?.elapsed ?? null;
            }
            um[p.afPlayerId] = u;
          }
          if (Object.keys(um).length) patch.fixtures[fid].u = um;
        }
      }

      if (isNationalMatch) {
        const natEvents = nationalMatchEvents({ fx, fid, evd, home, away, isLive, isFinal, elapsedNow, staleResult, kickoffMs });
        events.push(...natEvents);

        // ── 사라짐 폴백(대표팀) ──────────────────────────────────────────
        // AF 가 Var 이벤트 없이 골 이벤트 자체를 통째로 지우는 경우가 있다(취소
        // 확정 후 정리). 라이브 경기에 한해 이전에 기록한 af-nat-goal-* 키 중
        // 이번 회차엔 없는 것을 찾아 취소로 간주한다. 종료된 경기는 절대 하지
        // 않는다(AF 의 경기 후 정리 작업이 스팸을 낼 수 있다).
        if (isLive) {
          const currentNatGoalKeys = new Set(
            natEvents.filter((e) => e.key.startsWith('af-nat-goal-')).map((e) => e.key));
          const priorNat = await sbSelect('push_log', `event_key=like.af-nat-goal-${fid}-*&select=event_key`);
          for (const row of (priorNat || [])) {
            const k = row.event_key;
            if (!k || currentNatGoalKeys.has(k)) continue;
            const m = k.match(/^af-nat-goal-(\d+)-\d+-(.+)$/);
            if (!m) continue;
            const min = m[2];
            const elapsedGuess = parseInt(min, 10);
            const staleEv = isStaleEvent({ time: { elapsed: elapsedGuess } }, { staleResult, isLive, elapsedNow, kickoffMs });
            events.push({
              key: k.replace(/^af-nat-goal-(\d+)-\d+-/, 'af-nat-goalcancel-$1-'), players: [],
              kind: 'national', broadcast: true, matchId: String(fid),
              title: `🇰🇷 ${natNameFor(homeNational ? fx.teams?.home?.id : fx.teams?.away?.id, fx.league?.id) || '대한민국'} 골 취소`,
              // 이벤트 자체가 사라져 득점자를 다시 알 수 없다 — VAR 문구 없이 취소만 알린다.
              body: `${min}' 골이 취소됐습니다. ${home} ${fx.goals?.home ?? 0} : ${fx.goals?.away ?? 0} ${away}`,
              silent: staleEv,
            });
          }
        }
      }

      // ── 라이브 액티비티 상태 (잠금화면·다이나믹 아일랜드) ──────────────
      // 알림과 달리 중복 제거를 타지 않는다 — 점수·분이 바뀔 때마다 갱신해야
      // 하므로 매 실행 만들어 두고, 아래에서 토큰이 있는 경기만 실제로 보낸다.
      // 대표팀 경기는 개인 출전을 모르니(squad 없음) 라이브 액티비티 자체를 건너뛴다.
      if (liveStates && (isLive || isFinal) && !isNationalMatch) {
        // 우리 선수마다 골·도움·교체·상태 문구를 따로 센다(코리안 더비면 여럿).
        // 골·도움은 위 패치 p·앱 상세 계산과 같은 규칙 — 자책골·실축 PK 제외.
        // 교체 이벤트: player = 나가는 선수, assist = 들어오는 선수(AF 규칙, 앱과 동일).
        const statOf = (p) => {
          let g = 0, a = 0, subIn = false, subOff = false;
          const id = p.afPlayerId;
          for (const ev of (id ? (evd?.response || []) : [])) {
            if (ev.type === 'subst') {
              if (ev.assist?.id === id) subIn = true;
              if (ev.player?.id === id) subOff = true;
            } else if (ev.type === 'Goal' && ev.detail !== 'Missed Penalty') {
              if (ev.player?.id === id && ev.detail !== 'Own Goal') g++;
              if (ev.assist?.id === id) a++;
            }
          }
          const starter = !!starters && starters.some((q) => q.id === p.id);
          const inSquad = !!squad && squad.some((q) => q.id === p.id);
          // 상태 문구 — 앱 liveActivityLine(index.html 라이브 액티비티 effect)과 같은 어휘.
          // 바꾸면 양쪽을 같이. 라인업을 모르면(squad 없음) 단정하지 않고 비운다.
          // '교체 아웃'을 먼저 본다 — 선발이든 교체 투입이든 나갔으면 교체 아웃(벤치 아님).
          const line = !squad ? '' : !inSquad ? '미출전'
            : subOff ? '교체 아웃' : starter ? '선발 출전' : subIn ? '교체 출전' : '벤치';
          const onPitch = inSquad && !subOff && (starter || subIn);
          return { p, g, a, line, inSquad, onPitch };
        };
        const stats = involved.map(statOf);
        // 단일 선수 필드(playerLine 등 — players 를 모르는 옛 빌드가 쓴다)의 주인공.
        // 앱과 같은 순서로 고른다: 기록(골·도움) 있는 선수 → 지금 뛰는 선수 → 뛰었던 선수 → 첫 선수.
        // squad 는 선발+벤치다. 라인업을 받아왔는데 그 안에 없으면 이 경기에
        // 나설 수 없는 선수라 고르지 않는다(전원 없으면 아래 '미출전' 종료).
        // squad 가 null 이면 라인업을 아직 모르는 것이라 단정하지 않는다(involved 에서).
        const pool = squad ? stats.filter((s) => s.inSquad) : stats;
        const meS = pool.find((s) => s.g || s.a) || pool.find((s) => s.onPitch)
          || pool.find((s) => s.line === '교체 아웃') || pool[0];
        const el = fx.fixture.status?.elapsed;
        if (squad && !squad.length) {
          // 라인업이 나왔는데 우리 선수가 없다 = 미출전. 앱이 '출전 예상' 단계에서
          // 이미 띄웠을 수 있으니 여기서 내려준다.
          liveStates.push({
            matchId: String(fid), ended: true,
            state: {
              homeScore: fx.goals?.home ?? 0, awayScore: fx.goals?.away ?? 0,
              minute: isFinal ? '종료' : (el != null ? `${el}'` : ''),
              status: isFinal ? 'final' : 'live',
              playerLine: '미출전', playerGoals: 0, playerAssists: 0,
            },
          });
        } else if (meS) liveStates.push({
          matchId: String(fid),
          ended: isFinal,
          state: {
            homeScore: fx.goals?.home ?? 0,
            awayScore: fx.goals?.away ?? 0,
            minute: isFinal ? '종료' : st === 'HT' ? '하프타임' : (el != null ? `${el}'` : ''),
            status: isFinal ? 'final' : st === 'HT' ? 'halftime' : 'live',
            // 골·도움이 있으면 그게 핵심이라 위젯이 배지로 띄운다.
            // 경기가 끝났으면 상태 문구를 비운다 — '종료'인데 '출전 중'이라고
            // 적혀 나가는 문제가 있었다(제보). 배지는 이미 '종료'를 보여준다.
            // 문구 어휘는 위 statOf 참고(앱 liveActivityLine 과 같다).
            playerLine: (meS.g || meS.a) ? '' : isFinal ? '' : meS.line,
            playerGoals: meS.g,
            playerAssists: meS.a,
            // 이 경기의 우리 선수 전원(코리안 더비). 서버는 기기마다 어느 선수로 띄웠는지
            // 모르므로(live_activity_tokens 엔 token·match_id 뿐) 전원을 싣고, 위젯이
            // 액티비티 주인공(attributes.playerName)을 이름으로 찾아 그린 뒤 나머지 중 실제로
            // 뛴 선수를 곁들인다. 앱 sync 의 players(index.html 라이브 액티비티 effect)와 같은
            // 모양 {name,line,goals,assists}·같은 어휘 — 바꾸면 양쪽(+위젯 PlayerState)을 같이.
            // name 은 앱 kp.name 과 같은 한글 이름이어야 한다(PLAYERS 는 앱 ALL_PLAYERS 의 거울).
            // 종료 뒤에도 문구를 그대로 싣는다 — 누가 뛰었는지 위젯이 알아야 해서다. 종료 시
            // 문구를 숨기는 건 위젯(status == final)이 한다. 옛 빌드는 이 키를 무시한다.
            players: stats.map((s) => ({ name: s.p.name, line: s.line, goals: s.g, assists: s.a })),
          },
        });
      }
      // 골/도움/카드/VAR취소 키 중복 카운터 — 이 경기(fid) 안에서만 유효.
      const clubKeyCounts = new Map();
      const fixtureClubEvents = [];
      (evd?.response || []).forEach((ev) => {
        const min = minuteKey(ev);
        const minDisp = ev.time?.elapsed != null ? `${min}'` : '';
        const staleEv = isStaleEvent(ev, { staleResult, isLive, elapsedNow, kickoffMs });
        if (ev.type === 'Var' && isVarGoalCancelled(ev.detail)) {
          const p = involved.find((q) => q.afPlayerId === ev.player?.id);
          if (p) {
            fixtureClubEvents.push({
              key: stableKey(`af-goalcancel-${fid}-${p.id}-${min}`, clubKeyCounts), players: [p.id], matchId: String(fid),
              kind: 'goal', title: '⚽ 골 취소', body: `${vs} 경기 ${minDisp}, ${p.name}의 골이 VAR 판정으로 취소됐습니다.`, silent: staleEv,
            });
          }
          return;
        }
        involved.forEach((p) => {
          const isPlayer = ev.player?.id === p.afPlayerId;
          const isAssist = ev.assist?.id === p.afPlayerId;
          if (ev.type === 'Goal' && ev.detail !== 'Missed Penalty') {
            if (isPlayer && ev.detail !== 'Own Goal') {
              const pen = ev.detail === 'Penalty' ? '페널티킥으로 ' : '';
              fixtureClubEvents.push({ key: stableKey(`af-goal-${fid}-${p.id}-${min}`, clubKeyCounts), players: [p.id], matchId: String(fid),
                kind: 'goal', title: `⚽ ${p.name} 골!`, body: `${vs} 경기 ${minDisp}, ${p.name}${josa(p.name, '이', '가')} ${pen}골을 터뜨렸습니다!`, silent: staleEv });
            } else if (isAssist) {
              fixtureClubEvents.push({ key: stableKey(`af-assist-${fid}-${p.id}-${min}`, clubKeyCounts), players: [p.id], matchId: String(fid),
                kind: 'assist', title: `⚽ ${p.name} 도움!`, body: `${vs} 경기 ${minDisp}, ${p.name}${josa(p.name, '이', '가')} 도움을 기록했습니다!`, silent: staleEv });
            }
          } else if (ev.type === 'Card' && isPlayer) {
            if (ev.detail === 'Red Card') {
              fixtureClubEvents.push({ key: stableKey(`af-red-${fid}-${p.id}-${min}`, clubKeyCounts), players: [p.id], matchId: String(fid),
                kind: 'card', title: `⚽ ${p.name} 퇴장`, body: `${vs} 경기 ${minDisp}, ${p.name}${josa(p.name, '이', '가')} 퇴장당했습니다.`, silent: staleEv });
            } else if (ev.detail === 'Yellow Card') {
              fixtureClubEvents.push({ key: stableKey(`af-yellow-${fid}-${p.id}-${min}`, clubKeyCounts), players: [p.id], matchId: String(fid),
                kind: 'card', title: `⚽ ${p.name} 경고`, body: `${vs} 경기 ${minDisp}, ${p.name}${josa(p.name, '이', '가')} 경고를 받았습니다.`, silent: staleEv });
            }
          }
        });
      });
      events.push(...fixtureClubEvents);

      // ── 사라짐 폴백(클럽) ────────────────────────────────────────────────
      // AF 가 Var 이벤트 없이 골 이벤트 자체를 통째로 지우는 경우가 있다. 라이브
      // 경기에 한해(종료 경기는 AF 의 사후 정리가 스팸을 낼 수 있어 제외) 이전에
      // 기록한 af-goal-* 키 중 이번 회차엔 없는 것을 찾아 취소로 간주한다.
      if (isLive && involved.length) {
        const currentGoalKeys = new Set(
          fixtureClubEvents.filter((e) => e.key.startsWith(`af-goal-${fid}-`)).map((e) => e.key));
        const priorGoal = await sbSelect('push_log', `event_key=like.af-goal-${fid}-*&select=event_key`);
        for (const row of (priorGoal || [])) {
          const k = row.event_key;
          if (!k || currentGoalKeys.has(k)) continue;
          const m = k.match(/^af-goal-\d+-(\d+)-(.+)$/);
          if (!m) continue;
          const pid = Number(m[1]), min = m[2];
          const p = involved.find((q) => q.id === pid) || PLAYERS.find((q) => q.id === pid);
          if (!p) continue;
          const elapsedGuess = parseInt(min, 10);
          const staleEv = isStaleEvent({ time: { elapsed: elapsedGuess } }, { staleResult, isLive, elapsedNow, kickoffMs });
          events.push({
            key: k.replace(/^af-goal-/, 'af-goalcancel-'), players: [p.id], matchId: String(fid),
            kind: 'goal', title: '⚽ 골 취소',
            // 이벤트 자체가 사라져 VAR 여부를 알 수 없다 — VAR 문구 없이 취소만 알린다.
            body: `${vs} 경기 ${min}', ${p.name}의 골이 취소됐습니다.`,
            silent: staleEv,
          });
        }
      }

      // Mark finished fixtures as fully processed AFTER their events were parsed.
      // 단, 라인업을 못 받은 회차(한도 초과·AF 지연)에 찍으면 결과 알림이 영영
      // 나가지 않는다 — 명단을 확인했거나, 종료 후 2시간이 지나 더 기다릴 이유가
      // 없을 때만 마감한다. (명단 없는 경기는 2시간 동안 2분마다 1콜 = 60콜 상한)
      const longDone = kickoffMs && Date.now() - kickoffMs > (2 * 60 + 120) * 60 * 1000;
      if (isFinal && (isNationalMatch || squad !== null || longDone)) {
        events.push({ key: `af-done-${fid}`, players: [], silent: true });
      }
    }
  }
}

// ── 대표팀 다음 경기 확정 알림 ──────────────────────────────────────────
// 토너먼트는 조별리그가 끝나야 다음 경기(상대·일시)가 생긴다. 한 시간에 한 번
// 대표팀의 다음 경기 2개를 조회해 처음 보는 경기면 전원에게 방송한다
// (앱 홈·일정에는 날짜 캐시로 자동 반영되지만, 알림은 여기서만 나간다).
// 2분 크론이라 정각 직후 회차(분 < 2)에만 돈다 → AF 하루 24콜.
const ROUND_KO = [
  [/final/i, '결승'], [/semi/i, '준결승'], [/quarter/i, '8강'], [/round of 16|16/i, '16강'],
  [/3rd place|bronze/i, '3·4위전'], [/group/i, '조별리그'],
];
const roundKo = (round) => (ROUND_KO.find(([re]) => re.test(round || '')) || [])[1] || (round || '');
const kstLabel = (iso) => {
  const d = new Date(iso);
  const p = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false, weekday: 'short' }).formatToParts(d)
    .reduce((a, x) => (a[x.type] = x.value, a), {});
  return `${p.month}/${p.day}(${p.weekday}) ${p.hour}:${p.minute} KST`;
};
async function collectNationalSchedule(events) {
  if (new Date().getUTCMinutes() >= 2) return;
  for (const [teamId, nat] of Object.entries(NATIONAL_TEAMS)) {
    const j = await afGet(`/fixtures?team=${teamId}&next=2`);
    for (const fx of j?.response || []) {
      const fid = fx.fixture?.id;
      if (!fid || !fx.fixture?.date) continue;
      // 킥오프 3시간 이내면 이미 홈에 떠 있는 경기 — 새 소식이 아니다.
      if (new Date(fx.fixture.date).getTime() - Date.now() < 3 * 60 * 60 * 1000) continue;
      const home = teamLabel(fx.teams?.home, fx.league?.id), away = teamLabel(fx.teams?.away, fx.league?.id);
      const opp = fx.teams?.home?.id === Number(teamId) ? away : home;
      const round = roundKo(fx.league?.round);
      events.push({
        key: `af-nat-sched-${fid}`, players: [], kind: 'national', broadcast: true, matchId: String(fid),
        title: `🇰🇷 ${natNameFor(teamId, fx.league?.id) || nat.name} 다음 경기 확정`,
        body: `${round ? round + ' · ' : ''}vs ${opp} · ${kstLabel(fx.fixture.date)}`,
      });
    }
  }
}

// ── 시즌 종료 판정(앱 선수 탭 '시즌 종료' 배지) ─────────────────────────────
// 팀마다 '마지막 공식 경기'와 '다음 공식 경기'를 본다. 다음 경기가 없거나 다른 시즌이면 시즌이
// 끝난 것이다 — 플레이오프에서 떨어진 MLS 팀(다음 경기 없음), 월드시리즈가 끝난 MLB 팀(다음
// 경기가 2027 시즌). 겨울 휴식기는 다음 경기가 같은 시즌이라 아니다(2026-12-08 실측: 미트윌란
// 12/06 리그 → 2027-02-21 리그, 둘 다 season 2026). 친선경기는 시즌이 달라 보이니 뺀다.
// 결과는 sf_cache 'season-status' 한 행 — 앱은 수백 바이트만 받는다:
//   { v, at, teams: { 'af:<teamId>'|'mlb:<teamId>': { over, last, next, at, retryAt? } },
//     players: { [PLAYERS.id]: { over, next } } }
// 팀은 하루에 한 번, 또는 예정돼 있던 다음 경기가 끝났을 시각이 지나면(방금 경기를 치렀으면)
// 다시 본다. AF 는 다시 볼 팀당 2콜(last·next), 실행당 4팀까지 — 대개 하루 수십 콜.
// MLB 는 statsapi(무료). 실패하면 직전 값을 두고 1시간 뒤에 다시 본다.
const SEASON_STATUS_KEY = 'season-status';
const MLB_TEAM_IDS = { 'Atlanta Braves': 144, 'San Francisco Giants': 137, 'Los Angeles Dodgers': 119, 'San Diego Padres': 135 };
const AF_FRIENDLY_LEAGUES = new Set([667, 10]);   // Friendlies Clubs, Friendlies(국가대표)
const AF_PLAYED = new Set(['FT', 'AET', 'PEN', 'AWD', 'WO']);
const AF_GONE = new Set(['CANC', 'ABD']);
function seasonVerdict(last, next) {
  if (!last) return null;   // 치른 공식 경기를 못 찾으면 모른다(배지 없음)
  return { over: !next || String(next.season) !== String(last.season), last: last.at, next: next ? next.at : null };
}
const afErr = (j) => !j || !Array.isArray(j.response) ||
  (Array.isArray(j.errors) ? j.errors.length > 0 : Object.keys(j.errors || {}).length > 0);
async function afSeasonFacts(teamId) {
  const [l, n] = await Promise.all([afGet(`/fixtures?team=${teamId}&last=10`), afGet(`/fixtures?team=${teamId}&next=10`)]);
  if (afErr(l) || afErr(n)) return null;
  const official = (f) => f?.fixture?.date && f.league && !AF_FRIENDLY_LEAGUES.has(f.league.id) && !/friendl/i.test(f.league.name || '');
  const g = (f) => ({ at: f.fixture.date, season: f.league.season });
  const byAt = (a, b) => Date.parse(a.at) - Date.parse(b.at);
  const last = l.response.filter((f) => official(f) && AF_PLAYED.has(f.fixture.status?.short)).map(g).sort(byAt).pop() || null;
  const next = n.response.filter((f) => official(f) && !AF_PLAYED.has(f.fixture.status?.short) && !AF_GONE.has(f.fixture.status?.short)).map(g).sort(byAt)[0] || null;
  return seasonVerdict(last, next);
}
async function mlbSeasonFacts(teamId, now = Date.now()) {
  const ymd = (ms) => new Date(ms).toISOString().slice(0, 10);
  // 정규시즌·포스트시즌만(시범경기 S 제외). 앞뒤 200일이면 비시즌(11~3월)에도 양쪽이 잡힌다.
  const j = await J(`https://statsapi.mlb.com/api/v1/schedule?sportId=1&teamId=${teamId}&gameType=R,F,D,L,W`
    + `&startDate=${ymd(now - 200 * 864e5)}&endDate=${ymd(now + 200 * 864e5)}`
    + '&fields=dates,games,gameDate,season,status,abstractGameState,detailedState');
  if (!j || !Array.isArray(j.dates)) return null;
  const games = j.dates.flatMap((d) => d.games || [])
    .filter((x) => x.gameDate && !/Postponed|Cancel|Suspended/i.test(x.status?.detailedState || ''))
    .map((x) => ({ at: x.gameDate, season: x.season, done: x.status?.abstractGameState === 'Final' }))
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const last = games.filter((x) => x.done).pop() || null;
  const next = games.find((x) => !x.done) || null;
  return seasonVerdict(last, next);
}
function seasonTeamKey(p) {
  if (p.sport === 'soccer' && p.afTeamId) return `af:${p.afTeamId}`;
  if (p.sport === 'baseball' && MLB_TEAM_IDS[p.mlbTeam]) return `mlb:${MLB_TEAM_IDS[p.mlbTeam]}`;
  return null;
}
function seasonDue(t, now) {
  if (!t) return true;
  if (t.retryAt && now < t.retryAt) return false;
  if (now - (t.at || 0) > 24 * 3600e3) return true;
  // 예정돼 있던 다음 경기가 끝났을 시각(킥오프 + 150분)이 지났으면 결과가 바뀌었을 수 있다.
  return !!t.next && now > Date.parse(t.next) + 150 * 60e3 && now - (t.at || 0) > 30 * 60e3;
}
async function collectSeasonStatus(now = Date.now(), { maxAf = 4 } = {}) {
  // 읽기 실패와 '행 없음'을 가른다 — 실패를 빈 행으로 보면 다른 팀 값을 지운 채로 덮어쓴다.
  const r = await fetch(`${process.env.SUPABASE_URL}/rest/v1/sf_cache?date=eq.${SEASON_STATUS_KEY}&select=events`,
    { headers: sbHeaders() }).catch(() => null);
  const rows = r && r.ok ? await r.json().catch(() => null) : null;
  if (!Array.isArray(rows)) return null;
  const prev = rows[0]?.events || {};
  const teams = { ...(prev.teams || {}) };
  const keys = [...new Set(PLAYERS.map(seasonTeamKey).filter(Boolean))];
  let afLeft = maxAf, changed = false;
  for (const key of keys) {
    if (!seasonDue(teams[key], now)) continue;
    const [kind, id] = key.split(':');
    if (kind === 'af') { if (afLeft <= 0) continue; afLeft--; }
    const v = kind === 'af' ? await afSeasonFacts(id) : await mlbSeasonFacts(id, now);
    teams[key] = v ? { ...v, at: now } : { ...(teams[key] || {}), retryAt: now + 3600e3 };
    changed = true;
  }
  if (!changed) return null;
  const players = {};
  for (const p of PLAYERS) {
    const t = teams[seasonTeamKey(p)];
    if (t && typeof t.over === 'boolean') players[p.id] = { over: t.over, next: t.next || null };
  }
  const events = { v: 1, at: new Date(now).toISOString(), teams, players };
  await fetch(`${process.env.SUPABASE_URL}/rest/v1/sf_cache`, {
    method: 'POST',
    headers: { ...sbHeaders(), 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates' },
    body: JSON.stringify({ date: SEASON_STATUS_KEY, events, updated_at: events.at }),
  });
  return events;
}

async function collectBaseball(events, patch = null) {
  // MLB 경기는 미국 현지(주로 저녁) 기준 날짜로 등록돼 UTC 날짜와 어긋난다. UTC '오늘'만
  // 조회하면 미국 저녁(=UTC 다음날)에 진행 중인 경기를 통째로 놓친다(soccer는 ESPN
  // scoreboard를 날짜 없이 받아 무관). 어제~오늘(UTC) 범위로 조회해 진행/종료 경기를 모두
  // 포착한다. 같은 경기가 여러 번 잡혀도 gamePk 기반 push_log 중복 제거로 한 번만 발송된다.
  const ymd = (off) => new Date(Date.now() + off * 86400000).toISOString().slice(0, 10);
  const sched = await J(`https://statsapi.mlb.com/api/v1/schedule?sportId=1&startDate=${ymd(-1)}&endDate=${ymd(0)}&hydrate=team,linescore`);
  if (patch && sched) patch.gat = new Date().toISOString();
  for (const day of sched?.dates || []) {
    for (const g of day.games || []) {
      const home = g.teams?.home?.team?.name || '', away = g.teams?.away?.team?.name || '';
      const involved = PLAYERS.filter((p) => p.sport === 'baseball' && (teamMatches(home, p.mlbTeam) || teamMatches(away, p.mlbTeam)));
      if (!involved.length) continue;
      const vs = `${away} vs ${home}`;
      const st = g.status?.abstractGameState; // Preview | Live | Final
      const gameMs = new Date(g.gameDate || 0).getTime();
      // 라이브 패치: 진행 중·종료·24시간 안 예정. 연기·취소(abstract 는 Final)는 뺀다 —
      // 점수 없는 '종료'로 잘못 덮이지 않게.
      if (patch && !/Postponed|Cancel|Suspended/i.test(g.status?.detailedState || '')) {
        const til = gameMs - Date.now();
        if (st === 'Live' || st === 'Final' || (st === 'Preview' && gameMs && til > -3 * 3600e3 && til <= 24 * 3600e3)) {
          const ls = g.linescore || {};
          const ht = g.teams?.home?.team || {}, at = g.teams?.away?.team || {};
          const sideIds = (name) => involved.filter((p) => teamMatches(name, p.mlbTeam)).map((p) => p.id);
          patch.games[g.gamePk] = {
            s: st, h: g.teams?.home?.score ?? null, a: g.teams?.away?.score ?? null,
            // 'Top 5' · 'Middle 5' · 'Bottom 5' · 'End 5'
            inn: st === 'Live' && ls.currentInning ? `${ls.inningState || ls.inningHalf || ''} ${ls.currentInning}`.trim() : '',
            ko: g.gameDate || null, hn: home, an: away,
            // 앱 목록에 없는 경기를 카드로 만들 재료(buildMlbMatchFromPatch) — 팀 id(로고 =
            // mlbstatic team-logos/{id}.svg)·약칭, 구장, 각 팀의 우리 선수 id(PLAYERS.id = 앱 ALL_PLAYERS.id).
            hid: ht.id ?? null, aid: at.id ?? null, hc: ht.abbreviation || '', ac: at.abbreviation || '',
            v: g.venue?.name || '', ph: sideIds(home), pa: sideIds(away),
          };
        }
      }
      if (st !== 'Live' && st !== 'Final') continue;

      // 팀이 경기한다고 선수가 뛰는 건 아니다 — 박스스코어로 실제 출전을 확인한 뒤
      // 발송한다(엔트리 제외·부상·벤치인데 '출전' 알림이 가던 문제).
      const box = await J(`https://statsapi.mlb.com/api/v1/game/${g.gamePk}/boxscore`);
      const entryOf = (p) => {
        for (const side of ['home', 'away']) {
          const pl = box?.teams?.[side]?.players?.[`ID${p.mlbId}`];
          if (pl) return pl;
        }
        return null;
      };
      const batOf = (p) => entryOf(p)?.stats?.batting || null;
      const isStarter = (p) => !!entryOf(p)?.battingOrder;          // 선발 라인업
      const didPlay = (p) => {
        const e = entryOf(p);
        if (!e) return false;
        if (e.battingOrder) return true;
        const b = e.stats?.batting || {};
        const pit = e.stats?.pitching || {};
        return (parseInt(b.gamesPlayed ?? 0) || 0) > 0 || (parseInt(b.plateAppearances ?? 0) || 0) > 0
            || (parseInt(b.atBats ?? 0) || 0) > 0 || (parseInt(pit.gamesPlayed ?? 0) || 0) > 0;
      };

      if (st === 'Live') {
        const starters = involved.filter(isStarter);
        if (starters.length) {
          const names = starters.map((p) => p.name);
          // 경기 시작 후 1시간 넘게 지나서야 잡힌 경우('시작됐습니다'가 이제 와서
          // 나가면 이상하다) — 캐치업 상황이므로 조용히 기록만 하고 발송은 건너뛴다.
          const silentStart = !!(gameMs && Date.now() - gameMs > 60 * 60 * 1000);
          events.push({ key: `mlb-start-${g.gamePk}`, players: starters.map((p) => p.id), matchId: String(g.gamePk),
            kind: 'start', title: `⚾ ${vs}`, body: `${namesWithJosa(names)} 출전하는 경기가 시작됐습니다.`, silent: silentStart });
        }
      }

      // Batting box → home-run moments (live) + a performance line on the result.
      {
        // 종료 후 5시간이 지난 결과(경기당 최대 3~4시간 소요 감안)는 낡은 소식으로
        // 본다. Live 중엔 홈런 시점을 타임스탬프로 알 수 없어 그대로 보낸다.
        const staleFinal = !!(st === 'Final' && gameMs && Date.now() - gameMs > 5 * 60 * 60 * 1000);
        // Home runs: one push per HR, keyed by cumulative count so a 2-HR game fires twice.
        for (const p of involved) {
          const bat = batOf(p);
          const hr = parseInt(bat?.homeRuns ?? 0) || 0;
          for (let n = 1; n <= hr; n++) {
            events.push({ key: `mlb-hr-${g.gamePk}-${p.id}-${n}`, players: [p.id], matchId: String(g.gamePk),
              kind: 'goal', title: `⚾ ${p.name} 홈런!`, body: `${vs} 경기, ${p.name}${josa(p.name, '이', '가')} 홈런을 쳤습니다!`, silent: staleFinal });
          }
        }
        if (st === 'Final') {
          const played = involved.filter(didPlay);
          if (!played.length) continue;      // 아무도 안 뛴 경기는 알리지 않는다
          const hs = g.teams?.home?.score, as = g.teams?.away?.score;
          const lines = played.map((p) => {
            const bat = batOf(p);
            if (!bat) return null;
            const ab = parseInt(bat.atBats ?? 0) || 0, h = parseInt(bat.hits ?? 0) || 0;
            const hr = parseInt(bat.homeRuns ?? 0) || 0, rbi = parseInt(bat.rbi ?? 0) || 0;
            const parts = [`${ab}타수 ${h}안타`]; if (hr) parts.push(`${hr}홈런`); if (rbi) parts.push(`${rbi}타점`);
            return `${p.name} ${parts.join(' ')}`;
          }).filter(Boolean);
          const perf = lines.length ? ` · ${lines.join(', ')}` : '';
          events.push({ key: `mlb-result-${g.gamePk}`, players: played.map((p) => p.id), matchId: String(g.gamePk),
            kind: 'result', title: '⚾ 경기 종료', body: `${away} ${as} : ${hs} ${home}, 경기가 종료됐습니다.${perf}`, silent: staleFinal });
        }
      }
    }
  }
}

module.exports = async (req, res) => {
  // Optional gate for manual invocations.
  const secret = process.env.PUSH_CRON_SECRET;
  if (secret && req.query?.secret !== secret && req.headers['x-cron-secret'] !== secret) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  // 접속자 수는 비밀키가 설정돼 있을 때만 보여 준다(크론 실행 없이 바로 답한다).
  if (req.query?.op === 'online') return secret ? onlineStats(res) : res.status(401).json({ error: 'unauthorized' });
  // 서울 지하철 라이브 푸시 체인 하트비트 — 끊긴 체인을 되살린다(2초 제한, 실패해도 Jumo 동작엔 영향 없음)
  try {
    const hb = fetch('https://seoul-subway-lyart.vercel.app/api/la?op=kick', { signal: AbortSignal.timeout(2000) }).catch(() => {});
    globalThis[Symbol.for('@vercel/request-context')]?.get?.()?.waitUntil?.(hb);
  } catch (e) { /* 무시 */ }
  if (!process.env.APNS_KEY || !process.env.SUPABASE_SERVICE_KEY) {
    return res.status(500).json({ error: 'missing env (APNS_KEY / SUPABASE_SERVICE_KEY)' });
  }

  const events = [];
  const liveStates = [];
  const livePatch = newLivePatch();
  try { await collectSoccer(events, liveStates, livePatch); } catch (e) { console.warn('soccer', e?.message); }
  try { await collectBaseball(events, livePatch); } catch (e) { console.warn('mlb', e?.message); }
  // 수집이 중간에 실패해도 그때까지 모은 것은 남긴다(각 수집기가 위에서 개별 catch).
  // 알림 발송(아래, 느릴 수 있음)보다 먼저 써서 앱이 최대한 빨리 받게 한다.
  await writeLivePatch(livePatch);
  try { await collectNationalSchedule(events); } catch (e) { console.warn('nat-sched', e?.message); }
  try { await collectSeasonStatus(); } catch (e) { console.warn('season', e?.message); }

  // ── 라이브 액티비티 갱신 ────────────────────────────────────────────────
  // 알림 중복 제거(fresh)와 무관하게 먼저 처리한다 — 새 '알림'이 없어도
  // 점수·분은 계속 바뀌므로 잠금화면은 갱신돼야 한다.
  let liveSent = 0;
  if (liveStates.length) {
    try {
      const ids = liveStates.map((l) => l.matchId);
      const rows = await sbSelect('live_activity_tokens',
        `match_id=in.(${ids.map(encodeURIComponent).join(',')})&select=token,match_id`);
      if (Array.isArray(rows) && rows.length) {
        const jwtLA = apnsJWT();
        const cl = http2.connect(`https://${process.env.APNS_HOST || 'api.push.apple.com'}`);
        try {
          for (const l of liveStates) {
            for (const r of rows.filter((x) => String(x.match_id) === l.matchId)) {
              const res2 = await sendLiveActivity(cl, r.token, jwtLA, l.state, { end: l.ended });
              if (res2.status === 200) liveSent++;
            }
          }
        } finally { cl.close(); }
      }
    } catch (e) { console.warn('liveactivity', e?.message); }
  }

  // De-dup: keep only events not already in push_log. 한 번의 요청으로 끝낸다.
  const seenKey = new Set();
  const uniqueEvents = events.filter((ev) => ev.key && !seenKey.has(ev.key) && seenKey.add(ev.key));
  const inserted = await sbInsertLogBulk(uniqueEvents.map((ev) => ev.key));
  // 같은 경기 라인업(group)은 이번에 새로 정해진 선수끼리 한 알림으로 합친다 (코리안 더비에 알림 두 개가 따로 가지 않게)
  const fresh = [];
  const groups = new Map();
  for (const ev of uniqueEvents.filter((e) => inserted.has(e.key))) {
    if (!ev.group) { fresh.push(ev); continue; }
    const g = groups.get(ev.group);
    if (g) { g.players.push(...ev.players); g.lineup.push(ev.lineup); continue; }
    const merged = { ...ev, players: [...ev.players], lineup: [ev.lineup] };
    groups.set(ev.group, merged);
    fresh.push(merged);
  }
  if (!fresh.length) return res.status(200).json({ checked: events.length, sent: 0, liveSent });

  // Load all device tokens once.
  // notif_prefs 컬럼이 아직 없는 환경(마이그레이션 전/롤백)에서도 알림이 끊기지
  // 않게 한 번 더 시도한다. sbSelect 는 실패를 빈 배열로 돌려주므로, 컬럼이 없으면
  // 토큰 0개 = 아무에게도 안 보냄이 되어 푸시가 통째로 멈춘다(조용한 장애).
  // 폴백으로 받아오면 notif_prefs 가 undefined 라 allows() 가 전부 통과시킨다.
  let tokens = await sbSelect('device_tokens', 'select=token,player_ids,notif_prefs');
  if (!tokens.length) tokens = await sbSelect('device_tokens', 'select=token,player_ids');
  const jwt = apnsJWT();
  const client = http2.connect(`https://${process.env.APNS_HOST || 'api.push.apple.com'}`);
  let sent = 0, failed = 0, silenced = 0;
  // 알림 종류별 on/off. notif_prefs 가 없거나(구버전 앱) 해당 키가 없으면 보낸다 —
  // 설정을 모르는 기기의 알림을 조용히 끊는 것보다 낫다. 명시적으로 false 일 때만 막는다.
  const allows = (t, kind) => {
    if (!kind) return true;
    const p = t.notif_prefs;
    if (!p || typeof p !== 'object') return true;
    return p[kind] !== false;
  };
  try {
    for (const ev of fresh) {
      // silent 이벤트는 push_log 엔 이미 기록됐으니(처리 완료로 간주돼 재시도되지
      // 않는다) 여기서 실제 발송만 건너뛴다 — 뒤늦은 캐치업으로 낡은 알림이 나가는
      // 것을 막는다(af-done 처럼 원래 players:[] 라 자동으로 안 나가던 것과 달리,
      // 이제 진짜 알림에도 stale 판정이 붙으므로 이 체크가 필요하다).
      if (ev.silent) { silenced++; continue; }
      // 대표팀 경기는 팔로우와 무관하게 앱이 모두에게 보여주므로 알림도 전원에게
      // (설정 'national' 로만 끔) — player_ids 매칭을 건너뛴다.
      const targets = ev.broadcast
        ? tokens.filter((t) => allows(t, ev.kind))
        : tokens.filter((t) => Array.isArray(t.player_ids)
            && ev.players.some((pid) => t.player_ids.includes(pid))
            && allows(t, ev.kind));
      // matchId를 함께 보내면 앱이 알림 탭 시 해당 경기 상세로 바로 이동한다.
      // (축구=AF fixture id로 앱 경기 id와 일치. 야구는 gamePk라 앱 id와 달라
      //  앱이 제목·본문의 팀명으로 폴백 매칭한다.)
      const payload = { aps: { alert: { title: ev.title, body: ev.body }, sound: 'default' }, data: { key: ev.key, matchId: ev.matchId || null } };
      for (const t of targets) {
        // 라인업은 기기마다 그 기기가 팔로우하는 선수만 모아 쓴다 (둘 다 팔로우하면 한 알림에 둘 다)
        const alert = ev.lineup ? lineupAlertFor(ev, t.player_ids) : null;
        const r = await sendOne(client, t.token, alert ? { ...payload, aps: { ...payload.aps, alert } } : payload, jwt);
        if (r.status === 200) sent++; else failed++;
      }
    }
  } finally { client.close(); }

  return res.status(200).json({ checked: events.length, fresh: fresh.length, sent, failed, silenced, liveSent });
};

module.exports.nationalMatchEvents = nationalMatchEvents;
module.exports.lineupBody = lineupBody;
module.exports.lineupAlertFor = lineupAlertFor;
module.exports.isStaleEvent = isStaleEvent;
module.exports.minuteKey = minuteKey;
module.exports.stableKey = stableKey;
module.exports.isVarGoalCancelled = isVarGoalCancelled;
module.exports.patchFx = patchFx;
module.exports.carryPlayerInfo = carryPlayerInfo;
module.exports.ratingMap = ratingMap;
module.exports.collectSeasonStatus = collectSeasonStatus;
module.exports.seasonDue = seasonDue;
module.exports.preLineupMap = preLineupMap;
module.exports.soccerDateOffsets = soccerDateOffsets;
module.exports.overlayLiveFixtures = overlayLiveFixtures;
// 응원방 피드(api/cheer-feed.js)가 같은 선수 표·대표팀·차출 명단·팀명 규칙을 쓴다(복제 금지).
module.exports.PLAYERS = PLAYERS;
module.exports.NATIONAL_TEAMS = NATIONAL_TEAMS;
module.exports.MANUAL_OUT = MANUAL_OUT;
module.exports.natNameFor = natNameFor;
module.exports.countryKo = countryKo;
module.exports.teamMatches = teamMatches;

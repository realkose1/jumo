const https = require('https');

const NAVER_CLIENT_ID = process.env.NAVER_CLIENT_ID;
const NAVER_CLIENT_SECRET = process.env.NAVER_CLIENT_SECRET;

const naverSearch = (path) => new Promise((resolve, reject) => {
  const r = https.request({
    hostname: 'openapi.naver.com',
    path,
    method: 'GET',
    headers: {
      'X-Naver-Client-Id': NAVER_CLIENT_ID,
      'X-Naver-Client-Secret': NAVER_CLIENT_SECRET,
    },
  }, naverRes => {
    // 청크를 문자열로 이어 붙이면 한글 같은 멀티바이트 문자가 청크 경계에서 깨진다
    // (실측: 뉴스 요약에 '기���'). setEncoding 의 StringDecoder 가 경계를 이어 준다.
    naverRes.setEncoding('utf8');
    let body = '';
    naverRes.on('data', c => body += c);
    naverRes.on('end', () => resolve({ status: naverRes.statusCode, body }));
  });
  r.on('error', reject);
  r.setTimeout(8000, () => { r.destroy(); reject(new Error('timeout')); });
  r.end();
});

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (req.method === 'OPTIONS') { res.status(200).end(); return; }

  if (!NAVER_CLIENT_ID || !NAVER_CLIENT_SECRET) {
    res.status(500).json({ error: 'missing NAVER credentials' });
    return;
  }

  // 뉴스 탭 첫 목록 묶음 — 검색어 20여 개를 한 번에 받아 하나의 응답으로 돌려준다.
  // 검색어 목록이 모든 사용자에게 같아 엣지 캐시를 함께 쓴다: 앱은 요청 하나로(캐시가 맞으면 0.1초)
  // 최신 목록을 받는다. 예전엔 앱이 검색어마다 200ms 씩 흘려 보내 5초 넘게 걸려, 그동안
  // 지난번에 저장해 둔 옛 목록이 보였다.
  if (req.query.op === 'bundle') {
    const qs = String(req.query.q || '').split('|').map(x => x.trim()).filter(Boolean).slice(0, 30);
    const slim = (d) => (d && Array.isArray(d.items))
      ? { items: d.items.map(({ title, originallink, link, description, pubDate }) => ({ title, originallink, link, description, pubDate })) }
      : null;
    const one = async (q) => {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const r = await naverSearch(`/v1/search/news.json?query=${encodeURIComponent(q)}&display=20&sort=date&start=1`);
          if (r.status === 200) return slim(JSON.parse(r.body));
        } catch {}
        if (attempt === 0) await new Promise(r => setTimeout(r, 600));   // 429(버스트 제한)·일시 오류는 한 번 더
      }
      return null;
    };
    // 네이버 버스트 제한 — 한꺼번에 쏘지 않고 120ms 씩 흘린다.
    const results = await Promise.all(qs.map((q, i) => new Promise(r => setTimeout(r, i * 120)).then(() => one(q))));
    const ok = results.filter(Boolean).length;
    if (qs.length && ok >= qs.length * 0.8) {
      res.setHeader('Cache-Control', 'public, s-maxage=120, stale-while-revalidate=600');
    }
    res.status(200).json({ at: Date.now(), results });
    return;
  }

  const query = req.query.query || '';
  // 숫자 파라미터는 정수로 걸러 범위를 자른다(경로에 그대로 붙으므로 검증 필수).
  // 네이버 제약: display 1~100, start 1~1000. start 는 뉴스 탭 무한 스크롤 페이징용.
  const toInt = (v, def, min, max) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def; };
  const display = toInt(req.query.display, 20, 1, 100);
  const start = toInt(req.query.start, 1, 1, 1000);
  const sort = req.query.sort === 'sim' ? 'sim' : 'date';
  const data = await naverSearch(`/v1/search/news.json?query=${encodeURIComponent(query)}&display=${display}&sort=${sort}&start=${start}`);

  // 같은 검색어를 여러 사용자가 연달아 부른다 — 성공한 응답만 엣지에 1분 캐시(뉴스 탭 첫 조회가
  // 검색어 25개라 캐시가 맞으면 목록이 훨씬 빨리 뜬다). 429 등 실패는 캐시하지 않는다.
  if (data.status === 200) res.setHeader('Cache-Control', 'public, s-maxage=60, stale-while-revalidate=120');
  res.status(data.status).setHeader('Content-Type', 'application/json').end(data.body);
};

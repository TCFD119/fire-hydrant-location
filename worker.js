export default {
  async fetch(request, env, ctx) {
    if (request.method === 'GET') {
      return new Response('OK', { status: 200 });
    }
    if (request.method !== 'POST') {
      return new Response('Method Not Allowed', { status: 405 });
    }

    const token = env.CHANNEL_ACCESS_TOKEN || '26xutuU5VZT+r1fzYhwAdIu54cW4djXcpjDaZgD9sa4lDB3XVvVWc2Z8IfMODwaBO9pf6+yKAWqPJ+cxiMgLs 2RGnZdugoYlcYxH/lE7mTpW3halS6xeDOrwBLBns6lSFqLmHFxsLjSf7qId8UlTWwdB04t89/1O/w1cDnyilFU=';
    const secret = env.CHANNEL_SECRET || ''; // 選填：填入 Channel secret 啟用簽章驗證
    const hydrantsUrl = env.HYDRANTS_JSON_URL || 'https://tcfd119.github.io/fire-hydrant-location/hydrants.json';
    const mapBaseUrl = 'https://tcfd119.github.io/fire-hydrant-location/';
    const hoseLengthM = 20;

    const rawBody = await request.text();

    // 選填：驗證 LINE X-Line-Signature
    if (secret) {
      const signature = request.headers.get('x-line-signature') || '';
      const valid = await verifyLineSignature(secret, rawBody, signature);
      if (!valid) {
        return new Response('Invalid signature', { status: 401 });
      }
    }

    let payload;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return new Response('Bad Request', { status: 400 });
    }

    const events = Array.isArray(payload.events) ? payload.events : [];
    for (const event of events) {
      if (event.type !== 'message' || event.message?.type !== 'text') continue;

      const text = (event.message.text || '').trim();
      const match = text.match(/^\/?(?:查)?水源\s+(.+)$/u);
      if (!match) continue;

      const queryAddr = match[1].trim();
      const replyText = await buildHydrantReply(queryAddr, hydrantsUrl, mapBaseUrl, hoseLengthM);
      await replyLineText(event.replyToken, replyText, token);
    }

    return new Response('OK', { status: 200 });
  },
};

async function verifyLineSignature(secret, body, signature) {
  if (!signature) return false;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sigBuf = await crypto.subtle.sign('HMAC', key, enc.encode(body));
  const expected = btoa(String.fromCharCode(...new Uint8Array(sigBuf)));
  return expected === signature;
}

async function geocodeByArcGIS(address) {
  const normalized = /[市縣]/u.test(address) ? address : `台中市${address}`;
  const url =
    'https://geocode.arcgis.com/arcgis/rest/services/World/GeocodeServer/findAddressCandidates' +
    `?f=json&maxLocations=1&countryCode=TWN&SingleLine=${encodeURIComponent(normalized)}`;

  const res = await fetch(url, { cf: { cacheTtl: 86400, cacheEverything: true } });
  if (!res.ok) return { ok: false };
  const data = await res.json();
  const cand = data?.candidates?.[0];
  if (!cand?.location) return { ok: false };

  return {
    ok: true,
    address: cand.address || normalized,
    lat: Number(cand.location.y),
    lng: Number(cand.location.x),
  };
}

async function loadHydrants(hydrantsUrl) {
  const cache = caches.default;
  const cacheKey = new Request(hydrantsUrl);
  let res = await cache.match(cacheKey);

  if (!res) {
    res = await fetch(hydrantsUrl, { cf: { cacheTtl: 3600, cacheEverything: true } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const cloned = new Response(res.body, {
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'public, max-age=3600',
      },
    });
    await cache.put(cacheKey, cloned.clone());
    return await cloned.json();
  }
  return await res.json();
}

function calcDistanceMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

async function buildHydrantReply(queryAddr, hydrantsUrl, mapBaseUrl, hoseLengthM) {
  const geo = await geocodeByArcGIS(queryAddr);
  if (!geo.ok) {
    return `⚠️ 找不到地址「${queryAddr}」的座標，請補上路名與門牌號碼再試一次。`;
  }

  let hydrants;
  try {
    hydrants = await loadHydrants(hydrantsUrl);
  } catch {
    return '⚠️ 無法讀取 GitHub 上的消防栓資料檔，請確認 hydrants.json 網址是否可公開存取。';
  }

  if (!Array.isArray(hydrants) || hydrants.length === 0) {
    return '⚠️ 消防栓資料檔為空或格式不符。';
  }

  const ranked = hydrants
    .map((h) => ({
      type: h.type || '未知',
      name: h.name || '未命名消防栓',
      lat: Number(h.lat),
      lng: Number(h.lng),
      dist: calcDistanceMeters(geo.lat, geo.lng, Number(h.lat), Number(h.lng)),
    }))
    .filter((h) => Number.isFinite(h.lat) && Number.isFinite(h.lng))
    .sort((a, b) => a.dist - b.dist)
    .slice(0, 5);

  const lines = [
    '🔥【火場水源派遣資訊】',
    `📍 參考目標：${geo.address}（${geo.lat.toFixed(5)}, ${geo.lng.toFixed(5)}・ArcGIS 地址定位）`,
    '',
    '🌐 開啟戰術地圖 (直接看圖)：',
    `${mapBaseUrl}?lat=${geo.lat}&lng=${geo.lng}`,
    '',
    `🗺️ Google 地圖：https://www.google.com/maps/dir/?api=1&destination=${geo.lat},${geo.lng}`,
    '',
    '🧯【最鄰近 5 支消防栓】',
  ];

  ranked.forEach((h, i) => {
    const dist = Math.round(h.dist);
    const hoses = Math.max(1, Math.ceil(dist / hoseLengthM));
    lines.push('');
    lines.push(`${i + 1}. [${h.type}] ${h.name}`);
    lines.push(`   📏 距離：${dist}m (約需 ${hoses} 條水帶)`);
    lines.push(`   🧭 導航：https://www.google.com/maps/dir/?api=1&destination=${h.lat},${h.lng}`);
  });

  return lines.join('\n');
}

async function replyLineText(replyToken, text, accessToken) {
  await fetch('https://api.line.me/v2/bot/message/reply', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({
      replyToken,
      messages: [{ type: 'text', text }],
    }),
  });
}

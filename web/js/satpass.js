/* RL3D — 관측 위치·가시 판정·통과 예측·오늘 밤 목록(P6-2·P12-1·P12-2). sats.js 에서 분리(P12-23). */

// ── 관측 위치 + 통과 예측 (P6-2) ──────────────────────────────────────────────
const DIRS8 = ["북", "북동", "동", "남동", "남", "남서", "서", "북서"];
function azToCompass(azDeg) {
  return DIRS8[Math.round((((azDeg % 360) + 360) % 360) / 45) % 8];
}

function showObserverMarker() {
  if (!observer) return;
  if (!observerMarker) {
    const el = document.createElement("div");
    el.className = "obs-marker";
    el.textContent = "📍";
    observerMarker = new maplibregl.Marker({ element: el, anchor: "bottom" });
  }
  observerMarker.setLngLat([observer.lng, observer.lat]).addTo(map);
}

/** "지도를 클릭해 관측 위치 지정" 모드 진입. 다음 지도 클릭이 위치를 확정한다. */
function beginSetObserver() {
  settingObserver = true;
  map.getCanvas().style.cursor = "crosshair";
  showStatus("지도를 클릭해 관측 위치를 지정하세요");
}

function onMapClickForObserver(e) {
  if (!settingObserver) return;
  settingObserver = false;
  map.getCanvas().style.cursor = "";
  showStatus(null);
  // 지정 경로가 셋(검색·좌표·지도 클릭)이라 **한 곳으로 모은다**(P13-6) —
  // 갈라지면 한 경로만 저장을 빠뜨리거나 목록을 안 갱신하는 일이 조용히 생긴다.
  setObserver(e.lngLat.lat, e.lngLat.lng);
}

// ── 가시 판정 (P12-1) ─────────────────────────────────────────────────────────
// "기하학적으로 지나간다"와 "실제로 눈에 보인다"는 다르다. visual 그룹의 존재 이유가
// 후자인데 그 판정이 없었다. 두 조건을 함께 봐야 한다:
//   ① 관측자가 어둡다 (해가 졌다)  ② 위성은 아직 햇빛을 받는다 (지구 그림자 밖)
// 태양 위치는 map.js 의 sunEquatorial/gmstHours 를 그대로 쓴다 — 터미네이터(P6-3)가
// 이미 쓰던 계산이라 두 벌 만들지 않는다. index.html 로드 순서상 map.js 가 먼저다.

const EARTH_RADIUS_KM = 6378.137;
// 시민박명 종료. 이보다 태양이 낮으면 하늘이 충분히 어둡다고 본다.
// −12°(항해박명)·−18°(천문박명)로 올릴수록 엄격해지고 통과 수가 줄어든다.
const DARK_SUN_ELEV = -6;

/** 태양 방향 단위벡터(ECI, 지구중심). 거리는 판정에 필요 없어 방향만 쓴다. */
function sunEciUnit(date) {
  const { alpha, delta } = sunEquatorial(julianDay(date));
  const a = alpha * DEG, d = delta * DEG;
  return { x: Math.cos(d) * Math.cos(a), y: Math.cos(d) * Math.sin(a), z: Math.sin(d) };
}

/** 위성이 햇빛을 받는가 — 원통 그림자 근사.
 *
 * 반그림자·대기 굴절은 무시한다(수 초 차이라 "볼 만한 통과" 판단을 바꾸지 않는다).
 * 태양 쪽 반구에 있으면 무조건 조명. 반대쪽이면 태양축에서의 수직거리가 지구
 * 반지름보다 클 때만 조명이다.
 */
function isSunlit(posEci, sunUnit) {
  if (!posEci) return false;
  const dot = posEci.x * sunUnit.x + posEci.y * sunUnit.y + posEci.z * sunUnit.z;
  if (dot >= 0) return true;                       // 태양 쪽 반구
  const r2 = posEci.x * posEci.x + posEci.y * posEci.y + posEci.z * posEci.z;
  const perp = Math.sqrt(Math.max(0, r2 - dot * dot));   // 태양축에서의 수직거리
  return perp > EARTH_RADIUS_KM;
}

/** 관측지에서 본 태양 고도(도). 음수가 클수록 어둡다. */
function observerSunElev(obs, date) {
  const jd = julianDay(date);
  const { alpha, delta } = sunEquatorial(jd);
  const ha = (gmstHours(jd) * 15 + obs.lng - alpha) * DEG;   // 시간각
  const phi = obs.lat * DEG, dec = delta * DEG;
  const sinEl = Math.sin(phi) * Math.sin(dec) + Math.cos(phi) * Math.cos(dec) * Math.cos(ha);
  return Math.asin(Math.max(-1, Math.min(1, sinEl))) / DEG;
}

/** 시각별 태양 정보를 미리 계산해 둔다 — 위성마다 다시 구하면 같은 값을 수백 번 만든다.
 *  (2026-09-11 실측: visual 157개 × 24시간 30초 간격 = 전파 45만 회 / 413ms) */
function sunTable(obs, start, end, stepMs) {
  const table = [];
  for (let t = start; t <= end; t += stepMs) {
    const date = new Date(t);
    table.push({ t, unit: sunEciUnit(date), dark: observerSunElev(obs, date) < DARK_SUN_ELEV });
  }
  return table;
}

// 최대고도를 다듬을 때의 시간 허용치. 천정 근처 위성은 초당 약 1° 움직여 이보다 넓으면 표시 정수가 틀린다.
const PASS_REFINE_TOL_MS = 1000;
const GOLDEN = (Math.sqrt(5) - 1) / 2;

/** 시각 t 의 고도·방위·ECI 위치. 전파가 실패하면 null. */
function lookAt(rec, observerGd, t) {
  const date = new Date(t);
  let pv;
  try { pv = satellite.propagate(rec, date); } catch (_) { return null; }
  if (!pv || !pv.position) return null;
  const ecf = satellite.eciToEcf(pv.position, satellite.gstime(date));
  const look = satellite.ecfToLookAngles(observerGd, ecf);
  return { el: look.elevation / DEG, az: look.azimuth / DEG, pos: pv.position };
}

/** [lo, hi] 안의 가장 높은 고도를 황금분할로 찾는다. 간격 안에서 고도는 한 봉우리다. 못 찾으면 null. */
function peakIn(rec, observerGd, lo, hi) {
  if (!(hi > lo)) return null;
  let best = null;
  const elAt = (t) => {
    const look = lookAt(rec, observerGd, t);
    if (!look) return -Infinity;
    if (!best || look.el > best.el) best = look;
    return look.el;
  };
  let a = lo, b = hi;
  let c = b - GOLDEN * (b - a), d = a + GOLDEN * (b - a);
  let fc = elAt(c), fd = elAt(d);
  while (b - a > PASS_REFINE_TOL_MS) {
    if (fc > fd) { b = d; d = c; fd = fc; c = b - GOLDEN * (b - a); fc = elAt(c); }
    else { a = c; c = d; fc = fd; d = a + GOLDEN * (b - a); fd = elAt(d); }
  }
  return best;
}

/** 보이는 시각 inT 와 안 보이는 시각 outT 사이에서, 보이는 쪽의 경계를 이분법으로 찾는다. */
function visibleEdge(rec, obs, observerGd, inT, outT) {
  let a = inT, b = outT;
  while (Math.abs(b - a) > PASS_REFINE_TOL_MS) {
    const mid = (a + b) / 2;
    const date = new Date(mid);
    const look = lookAt(rec, observerGd, mid);
    const lit = !!look && observerSunElev(obs, date) < DARK_SUN_ELEV && isSunlit(look.pos, sunEciUnit(date));
    if (lit) a = mid; else b = mid;
  }
  return a;
}

/**
 * 표본 간격 사이의 꼭대기를 다듬는다. 표본만 보면 꼭대기를 건너뛰어 항상 낮게 나온다 —
 * Skyfield 대조(2026-11-05, 통과 1,742건)에서 85° 이상 통과의 중앙 2.82° · 최대 12.89° 낮았고 정수 표시 18.9% 가 달랐다.
 * 보이는 구간은 위성이 오르는 도중 그림자로 들어가면 경계가 꼭대기라, 그 경계도 찾는다.
 */
function refinePassPeaks(p, rec, obs, observerGd, stepMs) {
  const clampedPeak = (t, lo, hi) => peakIn(rec, observerGd, Math.max(t - stepMs, lo), Math.min(t + stepMs, hi));
  const peak = clampedPeak(p.peakT, p.start, p.end);
  if (peak && peak.el > p.maxEl) { p.maxEl = peak.el; p.maxAz = peak.az; }
  if (p.visPeakT !== undefined) {
    let lo = p.visStart, hi = p.visEnd;
    if (p.visPeakT === p.visEnd && p.visEnd < p.end) hi = visibleEdge(rec, obs, observerGd, p.visEnd, p.visEnd + stepMs);
    if (p.visPeakT === p.visStart && p.visStart > p.start) lo = visibleEdge(rec, obs, observerGd, p.visStart, p.visStart - stepMs);
    const vis = clampedPeak(p.visPeakT, lo, hi);
    if (vis && vis.el > p.visMaxEl) p.visMaxEl = vis.el;
    // 두 탐색의 허용치 안에서 보이는 쪽이 살짝 높게 나올 수 있다 — 통과 전체의 최대는 그보다 낮을 수 없다
    if (p.visMaxEl > p.maxEl) p.maxEl = p.visMaxEl;
  }
  delete p.peakT;
  delete p.visPeakT;
  return p;
}

// 통과를 내다보는 시간. 재진입 예보도 여기까지만 걷는다.
const PASS_HOURS = 24;

/**
 * 통과 창 안에 재진입이 예보되면 며칠 뒤인지(0 = 이미), 아니면 null (P117).
 * SGP4 는 대기권 아래로도 위치를 내서 **타 버린 뒤의 통과**까지 예보했다 — 실측(2026-12-19 캐시): 패널이
 * "이미 재진입했을 수 있습니다" 라고 하는 STARLINK-5040 에 런던 통과 2건(1.2 · 2.7시간 뒤).
 */
function passDecayDays(rec, startMs, hours = PASS_HOURS) {
  return decayForecastDays(rec, startMs, hours / 24);
}

/** 관측지 기준, 향후 hours시간의 위성 통과(고도>minEl 연속 구간)를 계산.
 * 그 안에 재진입이 예보되면 거기서 멈춘다(P117).
 *
 * 통과마다 `visible` 을 붙인다(P12-1) — 그 통과 중 **한 순간이라도** 관측자가 어둡고
 * 위성이 햇빛을 받으면 true. 걸러내지 않고 표시만 하는 이유는, 전파 수신·안테나 목적이면
 * 낮 통과도 의미가 있어서다(화면의 체크박스로 사용자가 고른다).
 *
 * sun 을 넘기면 미리 계산한 태양표를 쓴다(P12-2 가 157개 위성에 같은 표를 공유).
 * 안 넘기면 이 함수가 직접 만든다 — 위성 1개짜리 기존 호출부는 고치지 않아도 된다.
 */
function computePasses(rec, obs, hours = PASS_HOURS, stepSec = 30, minEl = 10, sun = null, startMs = null) {
  const observerGd = { latitude: obs.lat * DEG, longitude: obs.lng * DEG, height: 0 };
  const passes = [];
  let cur = null;
  const stepMs = stepSec * 1000;
  // **시간축은 태양표가 정한다** (P21-2). 표는 job 이 만들어질 때 한 번 만들어지는데
  // 여기서 `Date.now()` 를 다시 부르면 아래 `table[i]` 가 그만큼 어긋난다 — "오늘 밤" 탭은
  // 조각 처리라 호출이 뒤로 갈수록 벌어진다(2026-09-17 실측: 61초 경과 → **2칸**,
  // 1,441개 중 '어둠' 판정이 달라지는 지점 4개. 작지만, 작다는 것과 맞다는 것은 다르다).
  //
  // 덤으로 **위성마다 창이 조금씩 달라지던 것**도 사라진다 — 한 job 은 한 창을 본다.
  // `startMs` 는 표가 없을 때 시각을 주입하는 길이다. 없으면 예전처럼 지금부터다
  // (안에서 `Date.now()` 만 부르면 테스트가 이 함수를 잴 수 없다 — P19 에서 같은 자리를 겪었다).
  //
  // ⚠ `t` 없는 표를 넘기는 호출부가 있다(테스트가 조명 조건만 바꿔 끼울 때).
  //    그때는 표가 시간축을 못 정하므로 `startMs`/`Date.now()` 로 물러난다.
  const start = (sun && sun.length && isFinite(sun[0].t)) ? sun[0].t
    : (startMs != null ? startMs : Date.now());
  const decay = passDecayDays(rec, start, hours);
  if (decay === 0) return passes;
  const end = start + (decay == null ? hours / 24 : decay) * 86400000;
  const table = sun || sunTable(obs, start, end, stepMs);
  let i = 0;
  for (let t = start; t <= end; t += stepMs, i++) {
    const look = lookAt(rec, observerGd, t);
    if (!look) continue;
    const elDeg = look.el;
    const azDeg = look.az;
    if (elDeg >= minEl) {
      const sky = table[i];
      // 관측자가 밝으면 조명 판정 자체를 건너뛴다(어차피 안 보인다) — 계산도 아낀다.
      const lit = !!sky && sky.dark && isSunlit(look.pos, sky.unit);
      if (!cur) cur = { start: t, startAz: azDeg, maxEl: elDeg, maxAz: azDeg, peakT: t, visible: lit };
      else if (elDeg > cur.maxEl) { cur.maxEl = elDeg; cur.maxAz = azDeg; cur.peakT = t; }
      if (lit) {
        cur.visible = true;
        if (cur.visStart === undefined) cur.visStart = t;
        cur.visEnd = t;
        if (elDeg > (cur.visMaxEl || -90)) { cur.visMaxEl = elDeg; cur.visPeakT = t; }
      }
      cur.end = t; cur.endAz = azDeg;
    } else if (cur) {
      passes.push(refinePassPeaks(cur, rec, obs, observerGd, stepMs)); cur = null;
    }
  }
  if (cur) passes.push(refinePassPeaks(cur, rec, obs, observerGd, stepMs));  // 창 끝에서 진행 중이던 통과도 포함
  return passes;
}

function fmtPassTime(ms) {
  const f = dateFormatter(Object.assign({
    month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  }, tzOpts()));
  return f ? f.format(new Date(ms)) : "";
}

/**
 * 행에 찍을 시각·최대고도·분 — **셋이 같은 구간**을 말하게 한다(P108).
 *
 * 가시 통과는 "언제 보이기 시작하는가"가 알고 싶은 값이라 시각·고도는 조명 구간을 썼는데, 분만 통과
 * 전체였다. 그래서 "☀ 19:11 · 22분" 이 실제로는 2분만 보였고, 새벽에 그림자에서 나오는 통과는
 * 시작+분이 통과 끝을 넘어갔다(2026-10-02 실측 서울 저궤도: 보이는 통과 229건 중 105건 분이 다름 ·
 * 53건 끝을 넘김 · 정지궤도는 "18:40부터 1440분").
 */
function passShown(p) {
  const vis = p.visible && p.visStart !== undefined;
  const from = vis ? p.visStart : p.start;
  const to = vis && p.visEnd !== undefined ? p.visEnd : p.end;
  return {
    when: from,
    el: vis && p.visMaxEl !== undefined ? p.visMaxEl : p.maxEl,
    dur: Math.max(1, Math.round((to - from) / 60000)),
  };
}

/** 통과 1건을 목록 행으로. 가시 통과는 ☀ 로 표시하고 조명 구간 시각을 앞세운다. */
function passRow(p, name) {
  const dir = `${azToCompass(p.startAz)}→${azToCompass(p.endAz)}`;
  const { when, el, dur } = passShown(p);
  const mark = p.visible ? `<span class="pass-vis" title="관측자가 어둡고 위성이 햇빛을 받는다">☀</span>` : "";
  const dim = p.visible ? "" : " pass-row-dim";
  return `<div class="pass-row${dim}">` +
    (name ? `<div class="pass-name">${escapeHtml(name)}</div>` : "") +
    `<div class="pass-time">${mark}${escapeHtml(fmtPassTime(when))}</div>` +
    `<div class="pass-meta">${escapeHtml(dir)} · 최대고도 ${Math.round(el)}° · ${dur}분</div>` +
    `</div>`;
}

function visibleOnly() {
  const el = document.getElementById("toggle-visible-only");
  return el ? el.checked : true;
}

function showPasses() {
  if (!selectedSat || !observer) return;
  const now = Date.now();
  const all = computePasses(selectedSat.rec, observer, PASS_HOURS, 30, 10, null, now);
  const decay = passDecayDays(selectedSat.rec, now);
  const decayNote = decay == null ? "" :
    `<div class="decay decay-soon">🔥 ${escapeHtml(decayText(decay))}<div class="decay-note">` +
    (decay === 0 ? "그래서 통과를 계산하지 않았습니다" : "그 뒤의 통과는 뺐습니다") + `</div></div>`;
  const onlyVis = visibleOnly();
  // `visible` 은 조명만 본다(관측자가 어둡고 위성이 햇빛). 저궤도 밖은 그래도 맨눈으로 안 보인다 — "오늘 밤" 탭이 빼는 이유와
  // 같은 기준인데 이 패널만 "눈에 보이는 것만" 이라고 했다(P126). 망원경·수신용으로는 쓸모가 있어 목록은 남긴다
  const far = orbitBand(selectedSat.rec) !== "leo";
  const farNote = far
    ? `<div class="pass-obs">🔭 멀리 도는 위성이라 <b>맨눈으로는 보이지 않습니다</b>. ☀ 는 밤하늘에서 햇빛을 받는다는 뜻입니다</div>` : "";
  const passes = onlyVis ? all.filter((p) => p.visible) : all;
  const panel = document.getElementById("pass-panel");
  const body = document.getElementById("pass-body");
  const head =
    `<h2>🛰 ${escapeHtml(selectedSat.name)} 통과 예측</h2>` +
    `<div class="pass-obs">관측지 ${observer.lat.toFixed(3)}, ${observer.lng.toFixed(3)} · 향후 24시간 · 최대고도 10° 이상` +
    (onlyVis ? ` · <b>${far ? "밤에 햇빛을 받는 것만" : "눈에 보이는 것만"}</b>` : "") + `</div>` + farNote + decayNote;
  if (passes.length === 0) {
    // 빈 이유를 구분해 알려준다 — "계산이 안 된 것"과 "조건에 안 맞는 것"은 다르다.
    const why = onlyVis && all.length > 0
      ? `통과는 ${all.length}건 있지만 <b>${far ? "밤에 햇빛을 받는" : "눈에 보이는"} 것은 없습니다</b>(낮이거나 위성이 지구 그림자 안).`
      : "예측된 통과가 없습니다.";
    body.innerHTML = head + `<div class="pass-empty">${why}</div>`;
  } else {
    body.innerHTML = head + passes.map((p) => passRow(p, null)).join("");
  }
  openRightPanel("pass-panel");
}

// ── 오늘 밤 볼 만한 통과 (P12-2) ──────────────────────────────────────────────
// 지금까지는 위성을 **1개 골라야** 통과를 볼 수 있었다 — 무엇을 고를지 모르면 못 쓴다.
// 관심 위성 + visual 그룹을 한 번에 훑어 최대고도 순으로 세운다.
const TONIGHT_HOURS = 24;

/**
 * 훑을 대상: **지금 로드된 위성 전부**(norad 중복 제거).
 *
 * 원래는 `관심 위성이면 항상 포함`이라는 조건이 있었는데 두 가지로 틀렸다(2026-09-12 점검):
 * ① `favSats` 는 **Set** 인데 `.includes()` 를 불러 **예외로 죽었다** — 관측지가 있는 상태의
 *    "오늘 밤" 탭이 도입(v1.7.0) 이래 줄곧 아무 일도 안 했다(화면에는 오류가 안 보인다).
 * ② 예외를 고쳐도 그 조건은 **아무 일도 하지 않는다**: `satrecs` 에는 `loadSatellites` 가
 *    SGP4 레코드를 만든 것만 담으므로 `rec` 없는 항목이 없다.
 *
 * 관심 위성이라도 **TLE 가 로드돼 있지 않으면 훑을 수 없다** — 그건 그룹 선택의 문제지
 * 이 함수가 해결할 수 있는 것이 아니다.
 */
/**
 * "오늘 밤" 계산 대상. **저궤도만** 본다 (2026-09-16).
 *
 * 전에는 로드된 위성 **전부**를 돌았다. 그런데 실측해 보니 **가장 비싼 것이 가장 쓸모없는
 * 결과**를 냈다: GEO 는 200건에 14.3초로 LEO(7.6초)의 두 배인데 — 정지궤도는 지평선 위에
 * *계속* 떠 있어 통과 구간이 길게 잡힌다 — 정작 **육안 관측 대상이 아니다**(등급 10 이상).
 * MEO(GPS)도 같다. 이 탭의 이름이 곧 기준이다: *눈으로 볼 만한* 통과.
 */
function tonightTargets() {
  const seen = new Set();
  const out = [];
  for (const r of satrecs) {
    if (!r || !r.rec) continue;          // 방어 — 없으면 통과 계산에서 죽는다
    if (r.band && r.band !== "leo") continue;   // GEO·MEO 는 육안 대상이 아니다
    if (seen.has(r.norad)) continue;
    seen.add(r.norad);
    out.push(r);
  }
  return out;
}

// 한 조각에 처리할 위성 수. **조각 하나가 곧 UI 가 멈추는 최대 시간**이다.
// 2026-09-16 실측(실제 캐시 2,256건): 25건이면 한 조각 중앙 675ms · 최대 796ms 로
// 클릭이 한 박자 밀리는 게 느껴진다 → 10건(≈270ms)으로 줄였다.
// 더 줄이면 조각 사이 오버헤드와 진행률 다시 그리기가 늘기 시작한다.
const TONIGHT_CHUNK = 10;

/**
 * "오늘 밤" 계산을 **조각으로 나눠 도는 작업**을 만든다 (2026-09-16).
 *
 * 전에는 한 번에 다 돌았다 — 실측 **위성당 약 50ms**, 1,000건이면 **52.8초**다.
 * 그동안 UI 스레드가 잡혀 있어 **앱 전체가 얼어붙는다**(마우스도 안 먹는다).
 * 기본 그룹(`stations`+`visual` 176건)으로도 **9초**라, 큰 그룹을 켜야만 드러나는
 * 문제가 아니었다. 계산량 자체는 그대로 두고 **쪼개서** 돌린다.
 *
 * 순수 구조로 둔 것은 테스트 때문이다: `setTimeout` 으로 돌리는 부분을 얇게 남기고,
 * 판정·집계는 `step()` 을 직접 불러 잰다.
 */
function tonightJob(obs, hours = TONIGHT_HOURS, stepSec = 30, now = null) {
  // `now` 는 **테스트가 시각을 고정하기 위한 것**이다(P32 에서 CI 가 빨개져 알았다):
  // 같은 입력으로 두 번 계산해 비교할 때, 두 호출 사이에 시간이 흐르면 최대고도가
  // 미세하게 달라져 **반올림 경계에서 갈린다**(CI 실측 `67` 대 `66`). 앱은 늘 지금을 쓴다.
  const start = now == null ? Date.now() : now, end = start + hours * 3600 * 1000;
  const table = sunTable(obs, start, end, stepSec * 1000);
  const targets = tonightTargets();
  const rows = [];
  let i = 0;
  return {
    total: targets.length,
    get done() { return i >= targets.length; },
    get progress() { return targets.length ? i / targets.length : 1; },
    /** 다음 조각을 처리하고 끝났는지 돌려준다. */
    step(n = TONIGHT_CHUNK) {
      const until = Math.min(i + n, targets.length);
      for (; i < until; i++) {
        const r = targets[i];
        let passes;
        try { passes = computePasses(r.rec, obs, hours, stepSec, 10, table); } catch (_) { continue; }
        for (const p of passes) {
          if (p.visible) rows.push({ name: r.name, norad: r.norad, pass: p });
        }
      }
      return this.done;
    },
    /** 최대고도 순 — "가장 높이 뜨는 것"이 가장 잘 보이는 것이다. */
    result() {
      rows.sort((a, b) => (b.pass.visMaxEl || b.pass.maxEl) - (a.pass.visMaxEl || a.pass.maxEl));
      return rows;
    },
  };
}

/**
 * 이미 지나간 통과를 걸러낸다. 순수 함수 (P19-2).
 *
 * 목록은 **탭을 열 때 한 번** 계산되고 그 뒤로 멈춰 있었다 — 몇 시간 켜 두면 *이미 끝난*
 * 통과가 "오늘 밤 볼 만한 것"인 양 맨 위에 남는다(최대고도 순이라 더 그렇다).
 * **다시 계산하면 안 된다** — 실측 61초짜리다. 끝난 줄을 빼는 데는 시각 비교면 충분하다.
 */
function dropPastPasses(rows, nowMs) {
  return (rows || []).filter((r) => {
    const p = r && r.pass;
    if (!p) return false;
    const end = p.visEnd !== undefined ? p.visEnd : p.end;
    return !(end <= nowMs);      // 끝나지 않은 것만 남긴다
  });
}

/** 끝까지 한 번에 돌린다 — **테스트 전용 기준 구현**. 앱은 나눠 도는 경로만 쓴다(P19-0);
 *  테스트가 두 경로의 결과가 같은지 대조하는 데 쓴다(전면 감사 F-009: 주석이 앱 경로라 말했다). */
function computeTonight(obs, hours = TONIGHT_HOURS, stepSec = 30, now = null) {
  const job = tonightJob(obs, hours, stepSec, now);
  while (!job.step(Infinity)) { /* 한 번에 끝난다 */ }
  return job.result();
}

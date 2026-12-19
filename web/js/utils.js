/* RL3D — 이스케이프·시간 포맷·발사 조회 같은 순수 유틸. */

/**
 * 날짜 포매터 캐시 (P20-1).
 *
 * `d.toLocaleString(로캘, 옵션)` 은 **부를 때마다 포매터를 새로 만든다.** 목록 한 행에
 * 한 번씩 불리면 그게 화면 비용의 대부분이 된다 — 2026-09-17 실측에서 2,144행 재렌더
 * 107.7ms 중 **82.5ms(77%)** 가 이 한 줄이었고, 아카이브 5년(1,803건)을 불러 두면
 * 검색 키 한 타가 **89.3ms** 였다(슬라이더 드래그 30틱이면 2.68초).
 * 같은 옵션이면 포매터를 하나만 만들어 돌려쓴다 — 같은 실측에서 **87.3ms → 2.0ms**.
 *
 * 키는 옵션을 그대로 직렬화한 것이라 **시간대 모드(`timeZoneMode`)가 바뀌면 자동으로
 * 갈라진다** — 모드 전환 때 캐시를 비울 필요가 없다(비우는 것을 잊으면 화면이 옛 시간대로
 * 굳는데, 그런 종류의 버그는 조용하다).
 *
 * `Intl` 은 모르는 시간대 이름에 `RangeError` 를 던진다(`fmtDateInZone` 주석 참조).
 * 여기서는 **null 을 돌려주고 부르는 쪽이 판단한다** — 지어내지 않는다.
 */
const _dateFmtCache = new Map();
function dateFormatter(opts) {
  const key = JSON.stringify(opts);
  let f = _dateFmtCache.get(key);
  if (f === undefined) {
    try { f = new Intl.DateTimeFormat("ko-KR", opts); }
    catch (_) { f = null; }
    _dateFmtCache.set(key, f);   // 실패도 캐시한다 — 매번 던지고 잡는 것도 비용이다
  }
  return f;
}

// ── 유틸 ─────────────────────────────────────────────────────────────────────
function escapeHtml(s) {
  if (s == null) return "";
  return String(s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/**
 * 검색어가 이 글에 맞는가 — **단어마다 어딘가에 있으면** 맞다(순서·공백 수 무관). 순수 함수.
 * 통째 부분문자열로 찾던 때는 `falcon starlink` 가 0건이었다(실제 이름은
 * "Falcon 9 Block 5 | Starlink …" — 단어별로는 12건). 공백 두 칸만 쳐도 0건이 됐다(P74).
 */
function matchesQuery(hay, q) {
  const words = String(q || "").toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const h = String(hay || "").toLowerCase();
  return words.every((w) => h.includes(w));
}

/** 라이브+아카이브 합본 재계산(라이브 id 우선, 아카이브 중복 제거). */
// ── 겹치는 요청 (P26) ─────────────────────────────────────────────────────────
/** 이 키의 요청을 지금 보내도 되나. 보낼 수 있으면 표시하고 true. */
function beginLoad(key) {
  if (inFlight.has(key)) return false;
  inFlight.add(key);
  return true;
}
/** 요청이 끝났다(성공·실패 무관 — `finally` 에서 부른다. 안 부르면 그 키가 영영 막힌다). */
function endLoad(key) { inFlight.delete(key); }
/** 이 종류의 최신 요청 번호를 하나 올려 받는다. 응답 뒤 `isLatest` 로 확인한다. */
function nextSeq(kind) { return ++loadSeq[kind]; }
/** 받아 둔 번호가 아직 최신인가. 아니면 그 사이 더 새 요청이 나갔다는 뜻이다. */
function isLatest(kind, token) { return loadSeq[kind] === token; }

function rebuildAll() {
  const seen = new Set(launches.map((d) => d.id));
  allLaunches = launches.concat(archiveLaunches.filter((d) => !seen.has(d.id)));
}

function findLaunch(id) {
  return allLaunches.find((x) => String(x.id) === String(id));
}

function showStatus(msg) {
  const el = document.getElementById("status");
  if (!msg) { el.classList.add("hidden"); return; }
  el.textContent = msg;
  el.classList.remove("hidden");
}

/**
 * 시각 표시 옵션 — **모든 포맷터가 여기 한 곳을 거친다**(P13-5).
 * 갈라지면 화면의 한쪽은 현지, 한쪽은 UTC 가 되고 그건 표기가 없는 것보다 나쁘다.
 */
function tzOpts() {
  return timeZoneMode === "utc" ? { timeZone: "UTC" } : {};
}

/**
 * 지금 쓰는 시간대의 이름 — `UTC` 또는 실행 PC 의 시간대(`GMT+9` · `KST`). 순수 함수가 아니다
 * (모드와 브라우저 설정을 읽는다). 이름을 못 구하면 빈 문자열이다 — **지어내지 않는다**.
 */
function tzName() {
  if (timeZoneMode === "utc") return "UTC";
  const f = dateFormatter({ timeZoneName: "short" });
  if (!f) return "";
  const z = f.formatToParts(new Date()).find((p) => p.type === "timeZoneName");
  return (z && z.value) || "";
}

/** 시각 문자열 뒤에 붙일 접미사(` UTC` · ` GMT+9`). 이름이 없으면 아무것도 안 붙인다. */
function tzSuffix() {
  const n = tzName();
  return n ? " " + n : "";
}

/**
 * 시간대 설정과 화면 표기를 함께 바꾼다(P13-5).
 *
 * **툴바 버튼이 현재 시간대를 상시 보여주는 것**이 이 기능의 핵심이다 — 시각마다 접미사를
 * 붙이면 화면이 지저분해지고, 아무 데도 안 붙이면 지금 상태로 돌아간다.
 */
function setTimeZoneMode(mode) {
  timeZoneMode = mode === "utc" ? "utc" : "local";
  const btn = document.getElementById("tz-btn");
  if (btn) {
    const n = tzName();
    // 툴바가 빡빡하다 — 이모지와 이름 사이 공백을 빼 폭을 아낀다(P13-5 캡처에서 줄이 밀렸다)
    btn.textContent = "🕓" + (n || (timeZoneMode === "utc" ? "UTC" : "현지"));
    btn.classList.toggle("active", timeZoneMode === "utc");
    btn.title = timeZoneMode === "utc"
      ? "시각을 UTC 로 보고 있습니다 — 눌러서 현지 시각으로 (단축키 T)"
      : "시각을 현지 시각으로 보고 있습니다 — 눌러서 UTC 로 (단축키 T)";
  }
}

/** 토글 — 바뀐 시간대를 **이미 열려 있는 화면에도** 반영한다(안 하면 다시 열 때까지 옛 시각이 남는다). */
function toggleTimeZone() {
  setTimeZoneMode(timeZoneMode === "utc" ? "local" : "utc");
  saveSettings({ timeZone: timeZoneMode });
  refreshTimeViews();
}

/** 시각이 찍혀 있는 열린 화면들을 다시 그린다. */
function refreshTimeViews() {
  applyFilters();                                   // 사이드바 목록의 날짜
  if (typeof onTimeline === "function") onTimeline();  // 타임라인 라벨
  const panel = document.getElementById("panel");
  if (panel && !panel.classList.contains("hidden") && panelLaunchId) {
    const d = findLaunch(panelLaunchId);
    if (d) openPanel(d);
  }
  if (!document.getElementById("pass-panel").classList.contains("hidden")) showPasses();
  if (sidebarTab === "tonight") renderTonightList();
}

function fmtDate(iso, withZone) {
  if (!iso) return "미정";
  const d = new Date(iso);
  if (isNaN(d)) return escapeHtml(iso);
  const f = dateFormatter(Object.assign({
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit",
  }, tzOpts()));
  if (!f) return escapeHtml(iso);
  return f.format(d) + (withZone ? tzSuffix() : "");
}

/**
 * **발사장 현지** 시각(P14-2) — `America/Chicago` 같은 IANA 이름으로 찍는다.
 *
 * 툴바 스위치(P13-5)는 일부러 안 건드린다. "발사장 현지"는 **발사마다 다른 값**이라
 * 툴바가 상시 표시할 수 없고, 목록·타임라인에는 적용할 대상조차 정해지지 않는다
 * (한 화면에 발사장이 여럿이다). 그래서 상세 패널 한 줄로만 둔다.
 *
 * **`Intl` 은 모르는 시간대 이름에 `RangeError` 를 던진다** — 실행 PC 의 ICU 판이
 * 우리 것보다 낡으면 새로 생긴 이름에서 그렇게 되고, 그 예외 하나가 패널 전체를
 * 날린다. 읽을 수 없으면 **null 을 돌려주고 그 줄만 빠진다.**
 */
function fmtDateInZone(iso, tz) {
  if (!iso || !tz) return null;
  const d = new Date(iso);
  if (isNaN(d)) return null;
  const f = dateFormatter({
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", timeZone: tz,
  });
  return f ? f.format(d) : null;   // 모르는 시간대 — 지어내지 않는다
}

/** 그 시간대의 짧은 이름(`GMT+8`). 못 구하면 빈 문자열 — 여기서도 지어내지 않는다. */
function zoneShortName(iso, tz) {
  if (!tz) return "";
  const f = dateFormatter({ timeZone: tz, timeZoneName: "short" });
  if (!f) return "";
  const z = f.formatToParts(new Date(iso || Date.now())).find((p) => p.type === "timeZoneName");
  return (z && z.value) || "";
}

/**
 * 발사장 현지 시각 문자열 — **지금 보고 있는 표기와 같으면 null**(같은 줄을 두 번 쓰지 않는다).
 *
 * 오프셋을 비교하지 않고 **찍힌 문자열을 비교한다** — 결과가 같은지가 중요하지
 * 어떤 경로로 같아졌는지는 중요하지 않다(일본 발사장은 한국과 같은 GMT+9 다).
 */
function padLocalTimeText(d) {
  if (d && !launchTimeKnown(d)) return null;   // 자리값을 현지 시각으로 옮기면 없는 정밀도가 둘이 된다(P119)
  const t = fmtDateInZone(d && d.net, d && d.pad_timezone);
  if (!t) return null;
  if (t === fmtDate(d.net)) return null;     // 내 시각과 같은 줄 — 생략
  const z = zoneShortName(d.net, d.pad_timezone);
  return z ? t + " " + z : t;
}

/** net까지 남은 시간 → "T-02:14:33" / 지났으면 "T+…" */
function countdown(iso) {
  if (!iso) return "";
  const diff = new Date(iso).getTime() - Date.now();
  const sign = diff >= 0 ? "T-" : "T+";
  let s = Math.floor(Math.abs(diff) / 1000);
  const d = Math.floor(s / 86400); s -= d * 86400;
  const h = Math.floor(s / 3600); s -= h * 3600;
  const m = Math.floor(s / 60); s -= m * 60;
  const pad = (n) => String(n).padStart(2, "0");
  return sign + (d > 0 ? `${d}일 ` : "") + `${pad(h)}:${pad(m)}:${pad(s)}`;
}

// ── 발사 시각의 정밀도 (P27) ──────────────────────────────────────────────────
/**
 * LL2 `net_precision` → **이 값으로 어디까지 말해도 되는가**.
 *
 * 규칙이 세 곳에 세 이름으로 흩어져 있었다(`PRECISE_NET`·`ORDINAL_NET`·`FOCUS_PRECISIONS`).
 * 각각은 옳았지만 한 곳을 고칠 때 나머지를 찾을 길이 없었고, **정작 가장 눈에 띄는
 * 카운트다운에는 아무 규칙도 안 걸려 있었다** — 예정 발사의 78%가 "언제인지 모르는"
 * 값인데 화면은 `T-99일 14:26:02` 라고 초까지 셌다(28건이 같은 문자열이었다).
 *
 * 등급: 3=시·분까지 확정 · 2=시간 단위 · 1=날짜만 · 0=그보다 흐림.
 * **모르는 값은 0으로 본다** — LL2 가 새 표기를 내놓아도 "모른다"로 떨어지는 쪽이 안전하다.
 */
const NET_PRECISION_RANK = { Second: 3, Minute: 3, Hour: 2, Day: 1 };
function netRank(precision) {
  const r = NET_PRECISION_RANK[precision];
  return r === undefined ? 0 : r;
}

/**
 * 흐린 정밀도를 사람 말로. **UTC 기준으로 연·월을 읽는다.**
 *
 * LL2 의 미정 표기는 그 구간의 **끝을 UTC 자정**으로 준다(실측: 흐린 정밀도 37건의 시각이
 * 전부 `00:00:00Z`). 지금 이 데이터에서는 현지로 읽어도 결과가 같다 —
 * **실측으로 확인했다: 37건 중 연·월이 달라지는 것은 0건.** 그래도 UTC 로 읽는다:
 * `…T23:00:00Z` 같은 값이 한 번이라도 오면 **한 해를 통째로 잘못 말하게 되고**,
 * 그때는 화면에 `2027년 중` 이라고 적힐 뿐 아무 경고도 안 난다.
 */
function vagueWhen(iso, precision) {
  const t = new Date(iso);
  if (!isFinite(t.getTime())) return "시기 미정";
  const y = t.getUTCFullYear();
  const p = String(precision || "");
  if (p.startsWith("Month")) return `${y}년 ${t.getUTCMonth() + 1}월 중`;
  const q = p.match(/^Quarter\s*([1-4])$/);
  if (q) return `${y}년 ${q[1]}분기 중`;
  const h = p.match(/^Year Half\s*([12])$/);
  if (h) return `${y}년 ${h[1] === "1" ? "상" : "하"}반기 중`;
  // 모르는 표기(LL2 가 새로 내놓은 값 등)도 **연도는 참이다** — 아무 말도 안 하느니
  // 확실히 참인 만큼만 말한다.
  return `${y}년 중`;
}

/** 시각(시 단위 이상)이 정해진 발사인가. 정밀도 필드가 아예 없는 옛 캐시는 예전처럼 시각을 믿는다. */
function launchTimeKnown(d) {
  return !d.net_precision || netRank(d.net_precision) >= 2;
}

/**
 * 상세 패널의 "발사 시각" 한 줄(P119). 시각이 안 정해진 발사의 `net` 은 LL2 가 채운 **자리값**(그 기간 끝의 UTC 자정)이라
 * 그대로 찍으면 "2027년 1월 중" 바로 아래에 "2027. 01. 31. AM 09:00" 이 선다 — 2026-12-19 실측 예정 49건 중 31건.
 * 날짜만 확정이면 날짜까지만(자리값이 UTC 자정이라 UTC 로 읽는다), 그보다 흐리면 카운트다운이 이미 기간을 말하므로 "미정".
 */
function launchWhenText(d) {
  if (!d.net || launchTimeKnown(d)) return fmtDate(d.net, true);
  if (netRank(d.net_precision) === 1) {
    const t = new Date(d.net);
    const f = dateFormatter({ year: "numeric", month: "2-digit", day: "2-digit", timeZone: "UTC" });
    return f && !isNaN(t) ? f.format(t) : "미정";
  }
  return d.outcome === "upcoming" ? "미정" : vagueWhen(d.net, d.net_precision);
}

/** 날짜만 확정된 발사 — **초를 세지 않는다.** 시각을 모르는데 시계를 보여주면 안 된다. */
function coarseCountdown(iso) {
  const t = new Date(iso).getTime();
  if (!isFinite(t)) return "";
  const days = Math.floor((t - Date.now()) / 86400000);
  if (days === 0) return "오늘 중";
  if (days === 1) return "내일 중";
  return days > 0 ? `T-${days}일` : `T+${-days}일`;
}

/**
 * 화면에 적을 카운트다운. **정밀도를 보는 유일한 창구**다 — 여덟 곳이 이걸 쓴다.
 * `countdown()` 은 이제 "시·분까지 확정된 발사"에만 간접적으로 쓰인다.
 */
/**
 * 예정 발사가 시각을 이만큼 넘기면 `T+…` 대신 **결과 대기**라고 말한다(P80).
 * 첫 한 시간은 실제로 비행 중일 수 있다(집중 화면도 T+30분까지 남긴다). 그 뒤의 `예정 · T+1일 03:12`
 * 는 데이터가 결과를 모르는 것(캐시가 낡았거나 LL2 가 아직 안 고침)인데, 초를 세며 목록 **맨 위**에 선다 —
 * 예정은 시각이 이른 순이라 지난 것이 가장 위다. 실측: 지금 캐시를 72시간 낡게 두면 맨 위 5줄 중 3줄.
 */
const OVERDUE_MS = 60 * 60 * 1000;

/** 지난 시간 → "3시간" · "2일". 순수 함수. */
function lateText(ms) {
  const h = Math.floor(ms / 3600000);
  return h < 24 ? `${h}시간` : `${Math.floor(h / 24)}일`;
}

function countdownText(d) {
  if (!d || !d.net) return "";
  const rank = netRank(d.net_precision);
  // **흐린 정밀도는 판정하지 않는다** — 월·연 미정은 NET 이 그 기간 경계의 00:00 UTC 라(실측 39건 전부),
  // NET 으로 재면 "10월 중" 발사가 10월 1일 01시에 벌써 결과 대기가 된다. 날짜만 확정이면 그날이 끝난 뒤부터.
  if (d.outcome === "upcoming" && rank >= 1) {
    const since = Date.now() - new Date(d.net).getTime();
    const dayWindow = rank === 1 ? 24 * 3600000 : 0;   // 날짜만 확정 → 그날 하루가 예정 창
    if (since - dayWindow > OVERDUE_MS) return `결과 대기 · ${lateText(since)} 전 예정`;
  }
  if (rank >= 3) return countdown(d.net);
  if (rank >= 1) return coarseCountdown(d.net);
  return vagueWhen(d.net, d.net_precision);
}

const OUTCOME_LABEL = {
  upcoming: "예정", success: "성공", failure: "실패", partial: "부분 실패",
};

// 범주형 필드 한국어 매핑(고유명사는 번역하지 않고 원문 유지).
// 매핑에 없는 값은 tr()이 원문을 그대로 돌려준다.
const STATUS_KO = {
  "Launch Successful": "발사 성공",
  "Launch Failure": "발사 실패",
  "Launch was a Partial Failure": "부분 실패",
  "Go for Launch": "발사 준비 완료",
  "To Be Determined": "일정 미정",
  "To Be Confirmed": "일정 미확정",
  "In Flight": "비행 중",
  "Hold": "발사 보류",
  "Payload Deployed": "탑재체 전개 완료",
};
const ORBIT_KO = {
  "Low Earth Orbit": "지구 저궤도(LEO)",
  "Medium Earth Orbit": "지구 중궤도(MEO)",
  "Geostationary Transfer Orbit": "정지천이궤도(GTO)",
  "Geostationary Orbit": "정지궤도(GEO)",
  "Sun-Synchronous Orbit": "태양동기궤도(SSO)",
  "Polar Orbit": "극궤도",
  "Elliptical Orbit": "타원궤도",
  "Suborbital": "준궤도",
  "Lunar Orbit": "달 궤도",
  "Mars Orbit": "화성 궤도",
  "Sun-Earth L2": "태양–지구 L2",
  // P81 — 2025 아카이브 + 2026 실측에서 영문 그대로 뜨던 값(6건)
  "Geosynchronous Orbit": "지구동기궤도(GSO)",
  "Geosynchronous Transfer Orbit": "지구동기천이궤도",
  "Supersynchronous Transfer Orbit": "초동기천이궤도(SSTO)",
  "Heliocentric L1": "태양–지구 L1",
  "Asteroid": "소행성",
  "Lunar flyby": "달 근접 비행",   // P109 — Artemis II. LL2 원문의 소문자 그대로 키로 둔다
  "Unknown": "미상",
};
const MISSION_TYPE_KO = {
  "Communications": "통신",
  "Earth Science": "지구 과학",
  "Government/Top Secret": "정부/기밀",
  "Test Flight": "시험 비행",
  "Technology": "기술 시연",
  "Navigation": "항법",
  "Planetary Science": "행성 과학",
  "Astrophysics": "천체물리",
  "Resupply": "보급",
  "Human Exploration": "유인 탐사",
  "Lunar Exploration": "달 탐사",
  "Dedicated Rideshare": "전용 라이드셰어",
  "Mission Extension": "임무 연장",
  "Tourism": "우주 관광",
  // P81 — 실측에서 영문 그대로 뜨던 값(5건)
  "Suborbital": "준궤도 비행",
  "Heliophysics": "태양물리",
  "Biology": "생물학",
  "Space Situational Awareness": "우주 상황 인식",   // P109 — Blue Ring-1
  "Unknown": "미상",
};
// 참여 기관의 성격(P15-5). 라이브 18곳 실측에 네 값만 나왔다.
const AGENCY_TYPE_KO = {
  "Government": "정부",
  "Private": "민간",
  "Commercial": "상업",
  "Multinational": "다국적",
  "Educational": "교육",
  "Unknown": "미상",
};
const COUNTRY_KO = {
  USA: "미국", CHN: "중국", RUS: "러시아", KOR: "대한민국", JPN: "일본",
  FRA: "프랑스", IND: "인도", DEU: "독일", ITA: "이탈리아", GBR: "영국",
  ESP: "스페인", NZL: "뉴질랜드", LUX: "룩셈부르크", UKR: "우크라이나",
  IRN: "이란", ISR: "이스라엘", BRA: "브라질", CAN: "캐나다", AUS: "호주",
  SGP: "싱가포르",   // P83 — 실측 440건에서 유일하게 표에 없던 코드
  // P95 — LL2 가 발사 주체를 모를 때 주는 값(2026-09-30 캐시의 Owlet-01, 주체 "Unknown").
  // 표에 없으면 상세 패널에 "국가 ???", 통계에 "???" 막대가 그대로 떴다
  "???": "미상",
};

// 발사 순서 이벤트 이름(P13-1). LL2 `type.abbrev` 는 영어 약어라 그대로는 안 읽힌다.
// **표에 없으면 원문 그대로 나간다**(`tr`) — 새 이벤트가 생겨도 화면이 비지 않는다.
const TIMELINE_KO = {
  "GO for Prop Load": "추진제 주입 승인",
  "Stage 1 LOX Load": "1단 액체산소 주입",
  "Stage 2 LOX Load": "2단 액체산소 주입",
  "Stage 1 LNG Load": "1단 액화천연가스 주입",
  "Stage 2 LNG Load": "2단 액화천연가스 주입",
  "Stage 1 RP-1 Load": "1단 등유(RP-1) 주입",
  "Stage 2 RP-1 Load": "2단 등유(RP-1) 주입",
  "Stage 1 Propellant Load Complete": "1단 주입 완료",
  "Stage 2 Propellant Load Complete": "2단 주입 완료",
  "Engine Chill": "엔진 예냉",
  "GO for Launch": "발사 승인",
  "Flame Deflector Activation": "화염 유도판 가동",
  "Ignition": "점화",
  "Liftoff": "리프트오프",
  "Max-Q": "최대 동압(Max-Q)",
  "MECO": "1단 엔진 정지(MECO)",
  "Stage 1 Separation": "1단 분리",
  "Stage 2 Separation": "2단 분리",
  "Fairing Separation": "페어링 분리",
  "SES-1": "2단 엔진 점화",
  "SES-2": "2단 엔진 재점화",
  "SECO-1": "2단 엔진 정지(SECO)",
  "SECO-2": "2단 엔진 2차 정지",
  "SEB-2": "2단 엔진 2차 연소",
  "Booster Boostback Burn Startup": "부스터 귀환 연소 시작",
  "Booster Boostback Burn Shutdown": "부스터 귀환 연소 종료",
  "Entry Burn Startup": "재진입 연소 시작",
  "Entry Burn Shutdown": "재진입 연소 종료",
  "Stage 1 Landing Burn": "1단 착륙 연소",
  "Stage 1 Landing": "1단 착륙",
  "Atmospheric Entry": "대기권 재진입",
  "Landing Flip": "착륙 자세 전환",
  "Payload Separation": "탑재체 분리",
  "Payload Deployment Sequence Start": "탑재체 전개 시작",
  "Payload Deployment Sequence End": "탑재체 전개 종료",
  // P83 — 실제 순서표 239건(2025 아카이브 + 2026)의 이벤트 102종 중 영문 그대로 뜨던 70종.
  // 가장 흔한 넷(Startup 178 · Tank Press 162 · Prop Load 157 · Starlink Deployment 133)이 여기 있었다.
  "Startup": "엔진 시동",
  "Tank Press": "탱크 가압",
  "Prop Load": "추진제 주입",
  "Prop Load Complete": "추진제 주입 완료",
  "Stage 1 Propellant Load": "1단 추진제 주입",
  "Stage 2 Propellant Load": "2단 추진제 주입",
  "Stage 2 LH2 Load": "2단 액체수소 주입",
  "Starlink Deployment": "스타링크 위성 전개",
  "Supersonic": "초음속 돌파",
  "Kármán Line": "카르만 선 통과",
  "SES": "2단 엔진 점화(SES)",
  "SECO": "2단 엔진 정지(SECO)",
  "SES-3": "2단 엔진 3차 점화",
  "SECO-3": "2단 엔진 3차 정지",
  "SES-4": "2단 엔진 4차 점화",
  "SECO-4": "2단 엔진 4차 정지",
  "SES-5": "2단 엔진 5차 점화",
  "SECO-5": "2단 엔진 5차 정지",
  "BECO": "부스터 엔진 정지(BECO)",
  "SBECO": "측면 부스터 엔진 정지(SBECO)",
  "Stage 1 Flip": "1단 자세 전환",
  "Stage 2 Orientation Maneuver": "2단 자세 제어",
  "Stage 3 Ignition": "3단 점화",
  "Stage 3 Cutoff": "3단 엔진 정지",
  "Stage 3 Separation": "3단 분리",
  "Kick Stage Ignition": "킥 스테이지 점화",
  "Kick Stage Burn": "킥 스테이지 연소",
  "Kick Stage Cut-off": "킥 스테이지 정지",
  "Kick Stage Separation": "킥 스테이지 분리",
  "Booster Ignition": "부스터 점화",
  "Booster Separation": "부스터 분리",
  "Booster Transonic": "부스터 천음속 통과",
  "Booster Hot Stage Jettison": "부스터 핫스테이징 링 분리",
  "Boosters Separation": "부스터 분리",
  "Boosters Flip": "부스터 자세 전환",
  "Boosters Boostback Burn Startup": "부스터 귀환 연소 시작",
  "Boosters Boostback Burn Shutdown": "부스터 귀환 연소 종료",
  "Boosters Entry Burn Startup": "부스터 재진입 연소 시작",
  "Boosters Entry Burn Shutdown": "부스터 재진입 연소 종료",
  "Boosters Landing Burn": "부스터 착륙 연소",
  "Boosters Landing": "부스터 착륙",
  "SRB Separation": "고체 부스터 분리",
  "Starship Transonic": "스타십 천음속 통과",
  "Starship Subsonic": "스타십 아음속 진입",
  "Starship Landing Burn": "스타십 착륙 연소",
  "Starship Landing Burn Shutdown": "스타십 착륙 연소 종료",
  "Starship Landing": "스타십 착수·착륙",
  // Flight 15 순서표 — 궤도에서 세 번(T+5266·26135·74515초) "조기 귀환이 필요한지 상태 점검", 착륙 뒤 T+81154초 타워 포획
  "Starship Return Check": "스타십 귀환 대비 상태 점검",
  "Starship Catch": "스타십 타워 포획",
  "Excitement Guaranteed": "관전 포인트",
  "Battery Hotswap": "배터리 전원 전환",
  "Orbital Insertion Burn Start": "궤도 진입 연소 시작",
  "Orbital Insertion Burn End": "궤도 진입 연소 종료",
  "Deorbit Burn Start": "궤도 이탈 연소 시작",
  "Deorbit Burn End": "궤도 이탈 연소 종료",
  "Crew Access Arm Retract": "승무원 탑승 통로 후퇴",
  "Dragon LES Arm": "드래곤 비상 탈출 장치 활성",
  "Dragon Internal Power": "드래곤 내부 전원 전환",
  "Dragon Separation": "드래곤 분리",
  "Dragon Nosecode Open": "드래곤 노즈콘 개방",   // LL2 원문 오타(Nosecone) 그대로가 키다
  "Internal Power": "내부 전원 전환",
  "Payload Power On": "탑재체 전원 켜짐",
  "Water Deluge": "방음 살수 시작",
  "Weather Check": "기상 확인",
  "Ready Poll": "발사 준비 점검",
  "Terminal Count": "최종 카운트다운",
  "Webcast live": "중계 시작",
  "Mission End": "임무 종료",
  "RCT Ignition": "자세 제어 추력기 점화",
  "CLG Start": "폐루프 유도 시작",
  "MON Passivation": "산화제(MON) 배출·안전화",
  "MMH Passivation": "연료(MMH) 배출·안전화",
  // P109 — 2026 아카이브를 처음 받아 나온 55종. Pad Clear 는 두 발사, Stage 4 Separation 은 Vikram-I, 나머지는 전부 Artemis II 한 건이다
  // Pad Clear 는 두 뜻이다 — Artemis II T-50:00 은 인원 철수, Vikram-I T+0:10 은 로켓이 발사대를 벗어남. 표는 시각을 모르니 중립으로 쓴다
  "Pad Clear": "발사대 클리어",
  "Stage 4 Separation": "4단 분리",
  "Countdown Start": "카운트다운 시작",
  "Built-In Hold": "계획된 카운트다운 대기",
  "Resume T-Clock": "카운트다운 재개",
  "Launch Team On Stations": "발사팀 위치 배치",
  "Test Director Briefing": "시험 책임자 브리핑",
  "Prop Load Preparations": "추진제 주입 준비",
  "All Stages Replenish": "전 단 추진제 보충",
  "RS-25 Preparations": "RS-25 엔진 준비",
  "GLS Activation": "지상 발사 시퀀서(GLS) 가동",
  "Rocket Cavity Inerting": "로켓 내부 공간 불활성화",
  "Short Purge": "단시간 퍼지",
  "TPS Scan": "열 차폐(TPS) 점검",
  "Stage Pad Rescue": "발사대 구조팀 대기",
  "Pad Closeout": "발사대 마무리 작업",
  "Core Stage Power On": "코어 스테이지 전원 켜짐",
  "Core Stage Batteries Charging": "코어 스테이지 배터리 충전",
  "Core Stage LOX Transfer Chill": "코어 스테이지 액체산소 이송 라인 예냉",
  "Core Stage LOX Prop Chill": "코어 스테이지 액체산소 계통 예냉",
  "Core Stage LOX Slow Fill": "코어 스테이지 액체산소 저속 주입",
  "Core Stage LOX Fast Fill": "코어 스테이지 액체산소 고속 주입",
  "Core Stage LOX Topping": "코어 스테이지 액체산소 최종 주입",
  "Core Stage LOX Replenish": "코어 스테이지 액체산소 보충",
  "Core Stage LH2 Chill": "코어 스테이지 액체수소 예냉",
  "Core Stage LH2 Slow Fill": "코어 스테이지 액체수소 저속 주입",
  "Core Stage LH2 Fast Fill": "코어 스테이지 액체수소 고속 주입",
  "Core Stage LH2 Topping": "코어 스테이지 액체수소 최종 주입",
  "Core Stage LH2 Replenish": "코어 스테이지 액체수소 보충",
  "ICPS Power On": "ICPS 상단 전원 켜짐",
  "ICPS Power Off": "ICPS 상단 전원 꺼짐",
  "ICPS LOX Prop Chill": "ICPS 상단 액체산소 계통 예냉",
  "ICPS LOX Fast Fill": "ICPS 상단 액체산소 고속 주입",
  "ICPS LOX Topping": "ICPS 상단 액체산소 최종 주입",
  "ICPS LOX Replenish": "ICPS 상단 액체산소 보충",
  "ICPS LOX Vent & Relief Test": "ICPS 상단 액체산소 배기·압력 방출 시험",
  "ICPS LH2 Chill": "ICPS 상단 액체수소 예냉",
  "ICPS LH2 Fast Fill": "ICPS 상단 액체수소 고속 주입",
  "ICPS LH2 Topping": "ICPS 상단 액체수소 최종 주입",
  "ICPS LH2 Replenish": "ICPS 상단 액체수소 보충",
  "ICPS LH2 Vent & Relief Test": "ICPS 상단 액체수소 배기·압력 방출 시험",
  "Orion Power On": "오리온 전원 켜짐",
  "Orion Batteries Charging": "오리온 배터리 충전",
  "Orion Comms On": "오리온 통신 시작",
  "Orion Comms Transition": "오리온 통신 전환",
  "Orion Cold Soak": "오리온 저온 안정화",
  "Orion Boarding": "오리온 승무원 탑승",
  "Flight Crew To Pad": "승무원 발사대로 이동",
  "Closeout Crew Assemble": "마무리 작업팀 집결",
  "Closeout Crew To White Room": "마무리 작업팀 화이트룸 이동",
  "Visors Down": "헬멧 바이저 내림",
  "Hatch Closure": "승무원 해치 닫음",
  "Hatch Seal Checks": "해치 밀폐 점검",
  "Hatch Closeouts": "해치 마무리 작업",
  "LAS Hatch Closure": "발사 중단 시스템(LAS) 해치 닫음",
};

/** 절대 시각의 시:분:초 — 순서표에서 "몇 시에 일어나나"를 보여줄 때만 쓴다(P13-1). */
function fmtClock(ms) {
  const d = new Date(ms);
  if (isNaN(d)) return "";
  const f = dateFormatter(
    Object.assign({ hour: "2-digit", minute: "2-digit", second: "2-digit" }, tzOpts()));
  return f ? f.format(d) : "";
}

function tr(map, v) {
  if (v == null) return v;
  return map[v] || v;  // 매핑 없으면 원문 유지
}

/**
 * LL2 의 "모름" 자리값인가 — `Unknown` · `Unknown Pad` · `Unknown F9`(P122). 이름이 아니라 **아직 안 정해졌다**는 뜻이다.
 * 임무 이름의 `Unknown Payload` 는 여기서 안 다룬다(LL2 가 붙인 임무명이다).
 */
function isUnknownName(v) {
  return /^unknown\b/i.test(String(v == null ? "" : v));
}

/** 발사대 이름 — 자리값이면 사람 말로. 이름이 없으면 null(줄을 안 그린다). */
function padNameText(name) {
  if (!name) return null;
  return isUnknownName(name) ? "발사대 미정" : name;
}

/** 국가코드(단일 또는 콤마 다국) → 한국어. 다국이면 "유럽 다국적" 등으로. */
function countryKo(code) {
  if (!code) return "";
  if (code.includes(",")) return "다국적";
  return COUNTRY_KO[code] || code;
}

// ── 상세 패널·관점 화면 공용 행 (P14-4) ──────────────────────────────────────
// 발사 상세와 위성 상세가 같이 쓴다 — 분리 전에는 발사 상세 쪽에 있어서
// 위성 상세가 역방향으로 의존하는 모양이었다.
function row(k, v) {
  if (!v) return "";
  return `<div class="row"><div class="k">${escapeHtml(k)}</div><div class="v">${escapeHtml(v)}</div></div>`;
}

/**
 * 클릭하면 그 대상(발사장·기관·로켓·계열)만의 관점 화면으로 가는 행.
 *
 * `note` 는 **보이기만 하는 덧말**이다(P15-4 의 `변형 10종`). `data-val` 은 조회 키라
 * 여기에 섞으면 관점 화면이 아무것도 못 찾는다 — 그래서 표시와 키를 갈라 둔다.
 */
function entityRow(k, v, kind, note) {
  if (!v) return "";
  return `<div class="row"><div class="k">${escapeHtml(k)}</div><div class="v">` +
    `<button class="site-link" data-kind="${kind}" data-val="${escapeHtml(v)}">` +
    `${escapeHtml(v)}${note ? " · " + escapeHtml(note) : ""} ›</button></div></div>`;
}

// ── 오버레이 상단 기준선 (P34-2) ─────────────────────────────────────────────
/**
 * 툴바 아래에 오버레이(사이드바·상세 패널·위성 그룹)를 놓을 y 좌표.
 *
 * **툴바 높이는 창 폭에 따라 변한다.** 자연 폭이 1,065px 이라 창이 1,085px 보다 좁으면
 * 두 줄이 되는데(2026-09-23 헤드리스 Edge 실측), CSS 는 `top: 92px` 로 **한 줄일 때의
 * 값을 박아 두고 있었다.** 그래서 창을 1,024px 로 줄이면 사이드바 탭 넷(발사·위성·관심·
 * 오늘 밤)이 통째로 툴바 뒤로 들어가고, **누르면 그 자리의 툴바 버튼이 눌린다** —
 * 실측에서 탭 자리를 누르면 `↻ 갱신`(강제 API 요청)과 `☰ 목록` 이 잡혔다.
 * 앱의 최소 창은 900×600 이라 **허용된 크기 안에서 일어난다.**
 *
 * 하한 92px 은 한 줄 툴바일 때의 기존 값이다 — 툴바를 못 재면(스텁·아직 없음) 그대로 둔다.
 */
function uiTopFromToolbar(bottom) {
  if (typeof bottom !== "number" || !isFinite(bottom)) return 92;
  return Math.max(92, Math.round(bottom) + 6);
}

/** 툴바를 재서 `--ui-top` 에 반영한다. 창 크기가 바뀔 때마다 다시 부른다. */
function syncUiTop() {
  const tb = document.getElementById("toolbar");
  if (!tb || typeof tb.getBoundingClientRect !== "function") return;
  const r = tb.getBoundingClientRect();
  if (!r) return;
  const root = document.documentElement;
  if (!root || !root.style || typeof root.style.setProperty !== "function") return;
  root.style.setProperty("--ui-top", uiTopFromToolbar(r.bottom) + "px");
}

/**
 * 발사가 속한 해 — **UTC 기준**(P118). 못 읽으면 null.
 * 연도 아카이브(`net__gte=…-01-01T00:00:00Z`)와 LL2 의 "연내 N번째"가 UTC 해로 센다. 현지 해로 세면 한국에서는
 * UTC 12-31 15시 뒤의 발사가 다음 해로 넘어가, 새해 첫날 "2027년 전 세계 궤도 발사 지금까지 3백 건" 이 된다.
 */
function launchYear(net) {
  const y = net ? new Date(net).getUTCFullYear() : NaN;
  return isNaN(y) ? null : y;
}
function currentLaunchYear() { return new Date().getUTCFullYear(); }

/** 팝오버가 창 가장자리에서 떨어져 있을 최소 여백(px). */
const POPOVER_EDGE_GAP = 8;

/**
 * 툴바 오버플로 팝오버(⋯)가 **창 오른쪽 밖으로 나가지 않게** 왼쪽으로 민다(P86).
 * 팝오버는 `⋯` 의 왼쪽 끝에 붙어 오른쪽으로 펼쳐진다. 사이드바를 연 채 창 폭이 936~956px 이면
 * `⋯` 가 툴바 첫 줄 오른쪽 끝에 놓여 **배경·통계 버튼이 화면 밖**이었다(실측 · 앱 최소 창 900px 안).
 * CSS 로 오른쪽에 붙이면 892~932px 에서 왼쪽으로 넘쳐 더 나빴다 — 그래서 재서 민다.
 * `syncUiTop` 처럼 utils.js 에 두는 것은 레이아웃 테스트가 실제 브라우저에서 이걸 부르기 때문이다.
 */
function placeToolbarMore() {
  const box = document.getElementById("toolbar-more");
  if (!box || typeof box.getBoundingClientRect !== "function" || !box.style) return;
  box.style.left = "";
  const r = box.getBoundingClientRect();
  if (!r || !r.width) return;   // 닫혀 있으면 잴 것이 없다
  const over = r.right - (window.innerWidth - POPOVER_EDGE_GAP);
  if (over > 0) box.style.left = -Math.ceil(over) + "px";
}

// ── 오른쪽 패널은 한 번에 하나 (P36-1) ──────────────────────────────────────
/**
 * 상세(`panel`) · 통과 예측(`pass-panel`) · 통계(`stats-panel`)는 **같은 클래스·같은
 * 자리**다(`.panel` — 오른쪽 320px). 여는 쪽이 나머지를 안 닫아서, 둘이 뜨면 **완전히
 * 포개졌다**(2026-09-23 실측: 겹침 320×394 = 패널 전체).
 *
 * 그래서 이런 일이 난다: **통계를 연 채 지도에서 발사를 클릭하면** 상세 패널이 열리지만
 * 통계가 그 위에 정확히 덮여 있어 **아무 일도 안 일어난 것처럼 보인다.** 닫기 버튼도
 * 셋이 같은 점에 포개져, 한 번 닫으면 뒤에 있던 다른 패널이 나타난다.
 */
const RIGHT_PANELS = ["panel", "pass-panel", "stats-panel"];
function openRightPanel(id) {
  for (const pid of RIGHT_PANELS) {
    const node = document.getElementById(pid);
    if (node) node.classList.toggle("hidden", pid !== id);
  }
}

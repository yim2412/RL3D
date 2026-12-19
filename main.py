"""RL3D — pywebview 창 생성 + JS↔파이썬 브릿지.

파이썬은 네트워크/캐싱을 담당(api_client)하고, JS는 받은 JSON을 지도에 그린다.
리소스 경로는 PyInstaller onefile 대비 _MEIPASS 경유(resource_path).
로그 설정·시작 진단은 여기(진입점)에서만 한다 — applog / startup 참조.
"""

import logging
import os
import platform
import socket
import sys
import time
import urllib.parse
import webbrowser
from wsgiref.simple_server import WSGIServer

import webview
from webview.http import BottleServer

import api_client
import applog
import startup

log = logging.getLogger(__name__)
# 프론트(JS)가 남기는 로그는 이름을 갈라 둔다 — 파이썬 오류와 섞이면
# 로그를 볼 때 어느 쪽이 터진 건지 구분할 수 없다(P23-1).
weblog = logging.getLogger("rl3d.web")

WEB_LOG_MAX_CHARS = 2000   # JS 가 보내는 한 건의 상한(브릿지 입력은 신뢰하지 않는다)

__version__ = "1.67.35"   # 배포 단위. 올릴 때 CHANGELOG.md 도 함께 갱신한다.


# 내장 서버가 아직 받지 못한 접속을 몇 개까지 세워 두는가. 파이썬 기본값은 5 인데 화면은 파일 30개 가까이를 한꺼번에 부른다.
# 시작할 때 파이썬이 잠깐 바쁘면 넘친 접속이 거절되고, 앱 파일 하나가 빠진 채 화면이 뜬다(P134 실측).
SERVER_BACKLOG = 128
SERVER_READY_SEC = 10   # 서버 하나가 접속을 받기 시작할 때까지 기다리는 한도
SERVER_TRIES = 3        # 안 열리면 다른 포트로 다시 띄우는 횟수
# Chromium 이 접속을 막는 포트(1023 이상만). pywebview 는 이것도 무작위로 고르고, 그러면 빈 창이 뜬다.
BLOCKED_PORTS = frozenset([1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566,
                           6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080])


def widen_server_backlog():
    """pywebview 내장 서버의 접속 대기열을 늘린다. 서버를 만드는 `webview.start()` 보다 먼저 불러야 한다."""
    WSGIServer.request_queue_size = SERVER_BACKLOG


def server_ready(server, timeout=SERVER_READY_SEC):
    """내장 서버가 실제로 접속을 받는가. 받을 때까지 기다리고, 스레드가 죽었거나 한도를 넘기면 False."""
    end = time.monotonic() + timeout
    while server.thread.is_alive() and time.monotonic() < end:
        try:
            socket.create_connection(("127.0.0.1", server.port), timeout=1).close()
            return True
        except OSError:
            time.sleep(0.02)
    return False


class ReadyServer(BottleServer):
    """접속을 받기 시작한 뒤에야 돌아오는 내장 서버 (P134).

    pywebview 는 서버 스레드를 띄우고 결과를 안 본 채 창을 연다. 막힌 포트를 고르면 빈 창이 **로그 한 줄 없이** 남는다
    (실측 · 페이지가 없으니 프론트의 오류 보고도 안 돈다). 포트를 못 열어 스레드가 죽은 경우도 여기서 거른다.
    늦게 열리는 것만으로는 빈 창이 안 남았다(4초 늦춰도 WebView2 가 스스로 다시 열었다).
    """

    @classmethod
    def start_server(cls, urls, http_port, keyfile=None, certfile=None):
        for attempt in range(1, SERVER_TRIES + 1):
            started = super().start_server(urls, http_port, keyfile, certfile)
            server = started[2]
            if server.port not in BLOCKED_PORTS and server_ready(server):
                return started
            log.warning("내장 서버를 쓸 수 없다(포트 %s · %d/%d번째)", server.port, attempt, SERVER_TRIES)
        return started   # 창은 띄운다 — 늦게라도 열리면 다시 켜서 쓸 수 있다


def resource_path(rel):
    """개발/온파일 exe 양쪽에서 동작하는 리소스 경로."""
    base = getattr(sys, "_MEIPASS", os.path.dirname(os.path.abspath(__file__)))
    return os.path.join(base, rel)


# 복원한 창이 "잡아서 옮길 수 있을" 최소 노출 크기(제목표시줄 정도).
MIN_VISIBLE_W, MIN_VISIBLE_H = 120, 40


def _rect_visible(x, y, width, height, areas):
    """창 사각형이 화면 영역 중 하나와 충분히 겹치는가(순수 함수 — 테스트 대상).

    areas 는 (x, y, w, h) 튜플 목록.
    """
    for ax, ay, aw, ah in areas:
        if (min(x + width, ax + aw) - max(x, ax) >= MIN_VISIBLE_W
                and min(y + height, ay + ah) - max(y, ay) >= MIN_VISIBLE_H):
            return True
    return False


def _monitor_areas():
    """모니터 작업영역 [(x, y, w, h)]. 못 읽으면 None(= 판단 불가)."""
    try:
        import clr  # pythonnet (win)
        clr.AddReference("System.Windows.Forms")
        from System.Windows.Forms import Screen

        return [(s.WorkingArea.X, s.WorkingArea.Y,
                 s.WorkingArea.Width, s.WorkingArea.Height)
                for s in Screen.AllScreens]
    except Exception:
        return None


def order_screens(screens):
    """사용자가 보는 모니터 번호 순서로 정렬 — **주 모니터가 1번**, 나머지가 그 뒤.

    `Screen.AllScreens` 의 순서는 사용자의 "디스플레이 1/2"와 무관하다(2026-09-11 실측:
    이 PC 는 AllScreens[0] 이 보조, [1] 이 주였다). 그대로 인덱싱하면 `=2` 가 **주
    모니터**를 가리켜, "보조에서 테스트한다"는 규칙이 조용히 지켜지지 않는다.
    순수 함수라 테스트 대상 — screens 는 `.Primary` 를 가진 객체 목록이면 된다.
    """
    primary = [s for s in screens if s.Primary]
    others = [s for s in screens if not s.Primary]
    return primary + others


def _all_screens():
    """실제 모니터 목록(`.Primary`·`.Bounds` 를 가진 객체). pythonnet 이 없으면 예외."""
    import clr  # pythonnet (win)
    clr.AddReference("System.Windows.Forms")
    from System.Windows.Forms import Screen
    return list(Screen.AllScreens)


def dev_window_pos(width, height, screens_fn=_all_screens):
    """개발 테스트 규칙: 창을 지정 모니터(기본 2번=보조)에 중앙 배치.

    환경변수 RL3D_DEV_MONITOR 가 설정됐을 때만 동작. 값은 **주 모니터를 1번으로 세는**
    번호이고(order_screens), 숫자가 아니거나 범위를 벗어나면 첫 비주(非主) 모니터.
    배포 exe 는 이 변수가 없어 OS 기본 위치에 뜬다.
    좌표를 못 구하면 (None, None) → pywebview 기본값 사용.
    """
    sel = os.environ.get("RL3D_DEV_MONITOR")
    if sel is None:
        return None, None
    # 화면 목록은 주입받는다(P69) — 번호 고르기가 한 번 조용히 틀렸던 자리인데(위 order_screens),
    # 실제 화면을 안에서 불러 **테스트가 못 쟀다.** 기본값은 그대로 실제 화면이다.
    try:
        screens = order_screens(screens_fn())
        target = None
        if sel.isdigit() and int(sel) >= 1:
            idx = int(sel) - 1
            if idx < len(screens):
                target = screens[idx]
        if target is None:  # 번호 미지정/범위밖 → 첫 비주 모니터
            target = next((s for s in screens if not s.Primary), None)
        if target is None:
            return None, None
        b = target.Bounds
        x = b.X + max(0, (b.Width - width) // 2)
        y = b.Y + max(0, (b.Height - height) // 2)
        return x, y
    except Exception:
        return None, None


class Api:
    """window.pywebview.api.* 로 노출되는 브릿지."""

    def get_launches(self, force=False):
        return api_client.get_launches(force=force)

    def get_satellites(self, force=False, groups=None):
        return api_client.get_satellites(force=force, groups=groups)

    def get_satcat(self, groups=None, force=False):
        return api_client.get_satcat(groups=groups, force=force)

    def get_satellite_groups(self):
        return api_client.satellite_group_catalog()

    def get_archive(self, year):
        return api_client.get_archive(year)

    def get_settings(self):
        return api_client.load_settings()

    def save_settings(self, patch):
        return api_client.save_settings(patch)

    def open_url(self, url):
        """중계 링크 등을 기본 브라우저에서 연다.

        앱 창(WebView2) 안에서 열면 지도로 돌아올 방법이 없으므로 외부 브라우저로 보낸다.
        API가 준 URL을 그대로 실행하는 셈이라 http/https 만 허용한다(file:// 등 차단).
        """
        try:
            parsed = urllib.parse.urlparse(str(url))
        except ValueError:
            return False
        if parsed.scheme not in ("http", "https") or not parsed.netloc:
            return False
        webbrowser.open(parsed.geturl())
        return True

    def check_update(self, force=False):
        """GitHub 최신 릴리스와 이 앱의 버전을 비교한다(P12-12)."""
        return api_client.check_update(__version__, force)

    def log(self, level, message):
        """프론트(JS)에서 난 예외를 파이썬 로그로 받는다 (P23-1).

        `applog.install_excepthook()` 이 파이썬에 해 주는 일을 JS 에도 해 주는 통로다 —
        GUI 에서는 traceback 이 아무 데도 안 남고, WebView2 의 콘솔은 `pythonw` 로
        띄우면 볼 수조차 없다.

        **절대 던지지 않는다.** 여기서 예외가 나면 JS 쪽 보고 경로가 그걸 또 보고해
        재귀한다. 레벨은 화이트리스트로만 받고 길이는 자른다(브릿지 입력이라 신뢰하지 않는다).
        """
        try:
            text = str(message)[:WEB_LOG_MAX_CHARS]
            if level == "warning":
                weblog.warning("%s", text)
            else:
                weblog.error("%s", text)
        except Exception:   # noqa: BLE001 — 보고 경로는 실패해도 조용히 끝낸다
            return False
        return True

    def ping(self):
        return "pong"


def _is_int(v):
    return isinstance(v, int) and not isinstance(v, bool)   # True 는 int 이지만 창 크기가 아니다


def restored_geometry(saved, width, height, x, y, areas_fn):
    """저장된 창 상태 → (width, height, x, y). **순수 판정** — 창 없이 테스트가 잰다.

    전면 감사: 이 판정이 창을 띄우는 `_run()` 안에 있어 **조건을 뒤집어도 아무 테스트도
    실패하지 않았다**(F-021), 그리고 `window` 가 dict 가 아니면(손으로 고친 설정)
    `.get` 에서 죽어 **매 실행 크래시 안내**가 떴다(F-011).
    `areas_fn` 은 모니터 영역을 읽는 함수 — 위치를 복원할 때만 부른다(비싸다).
    """
    if not isinstance(saved, dict):
        return width, height, x, y
    if _is_int(saved.get("width")) and _is_int(saved.get("height")):
        width, height = saved["width"], saved["height"]
    if x is None and _is_int(saved.get("x")) and _is_int(saved.get("y")):
        # 보조 모니터에서 창을 옮긴 뒤 그 모니터를 떼면 저장된 좌표가 어느 화면에도
        # 없는 자리가 된다 — 그대로 복원하면 창이 보이지 않는 곳에 떠서 앱이 안 뜬
        # 것처럼 보인다. 못 읽는 환경(areas is None)에선 판단하지 않고 그대로 쓴다.
        areas = areas_fn()
        if areas is None or _rect_visible(saved["x"], saved["y"], width, height, areas):
            x, y = saved["x"], saved["y"]
    return width, height, x, y


def _run():
    """창을 띄우는 본체. 시작 중 예외는 main() 이 잡아 안내한다."""
    api = Api()
    width, height = 1280, 800

    removed = api_client.cleanup_legacy_cache()  # 구조가 바뀌기 전 캐시 파일 청소
    if removed:
        log.info("옛 캐시 정리: %s", ", ".join(removed))

    dev_mode = os.environ.get("RL3D_DEV_MONITOR") is not None
    x, y = dev_window_pos(width, height)

    # 개발 모니터 지정이 없을 때만 저장된 창 상태를 복원(P8-9). dev 위치는 저장 안 함.
    if not dev_mode:
        width, height, x, y = restored_geometry(
            api_client.load_settings().get("window"), width, height, x, y, _monitor_areas)

    kwargs = dict(
        url=resource_path(os.path.join("web", "index.html")),
        js_api=api,
        width=width,
        height=height,
        min_size=(900, 600),
        background_color="#0b0f1a",
    )
    if x is not None and y is not None:
        kwargs["x"], kwargs["y"] = x, y
    window = webview.create_window(
        "RL3D v{} — 로켓 발사 & 위성 추적".format(__version__), **kwargs)

    # 종료 시 창 위치·크기 저장(개발 모드 제외 — dev 모니터 위치가 배포에 새지 않게).
    if not dev_mode:
        def _save_geometry(*_):
            try:
                api_client.save_settings({"window": {
                    "x": window.x, "y": window.y,
                    "width": window.width, "height": window.height,
                }})
            except Exception as e:   # noqa: BLE001
                log.warning("창 상태 저장 실패: %s", e)  # 저장 실패가 종료를 막진 않는다
        window.events.closing += _save_geometry

    log.info("창 생성 %dx%d at (%s, %s)", width, height, x, y)
    widen_server_backlog()
    webview.start(server=ReadyServer)
    log.info("정상 종료")


def main():
    """로그 설정 → 시작 진단 → 창. 시작 실패는 안내 대화상자로 알린다(P12-10)."""
    log_file = applog.setup(api_client.APP_DIR)
    applog.install_excepthook()
    log.info("RL3D v%s 시작", __version__)
    # 로그만 받아서는 **어떤 환경인지 몰랐다**(P30-2). 재현에 필요한 것만 한 줄로.
    # 이 앱의 `%APPDATA%` 경로는 한글 사용자명을 지나갈 수 있고, 그 자체가 과거에 문제를 냈다.
    log.info("환경: %s · Python %s · 캐시 %s · 설정 %s",
             platform.platform(), platform.python_version(),
             api_client.CACHE_DIR, api_client.SETTINGS_PATH)

    startup.check_webview2()  # 없어도 계속 진행 — 사용자가 상황을 보게 한다(P12-11)

    try:
        _run()
    except Exception as e:   # noqa: BLE001 — 시작 실패를 사용자에게 알리는 마지막 자리
        startup.report_crash(e, log_file)
        raise


if __name__ == "__main__":
    main()

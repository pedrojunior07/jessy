import os
import io
import time
import uuid
import threading
import tempfile
import concurrent.futures
import requests as _requests
from flask import Flask, request, jsonify, send_file, g
from flask_cors import CORS
import yt_dlp
from db import get_dashboard_data, log_request, run_migrations

app = Flask(__name__)
CORS(app)
run_migrations()

DOWNLOADS_DIR = os.path.join(os.path.dirname(__file__), "downloads")
os.makedirs(DOWNLOADS_DIR, exist_ok=True)
WHATSAPP_LIMIT_BYTES = 2 * 1024 * 1024 * 1024
AUTO_SEND_BYTES = 50 * 1024 * 1024
VIDEO_CONFIRM_BYTES = 100 * 1024 * 1024  # acima disto pergunta ao user antes de baixar


@app.before_request
def _start_timer():
    g.request_started_at = time.perf_counter()


@app.after_request
def _log_request(response):
    started_at = getattr(g, "request_started_at", None)
    if started_at is not None and request.path != "/health":
        duration_ms = (time.perf_counter() - started_at) * 1000
        try:
            log_request(request.path, request.method, response.status_code, duration_ms)
        except Exception as exc:
            print(f"[DB] request logging error: {exc}")
    return response


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def cleanup_file(path: str, delay: int = 300) -> None:
    """Delete a file after `delay` seconds to free disk space."""
    def _delete():
        import time
        time.sleep(delay)
        try:
            if os.path.exists(path):
                os.remove(path)
        except Exception:
            pass
    threading.Thread(target=_delete, daemon=True).start()


def save_upload(field_name: str = "file") -> tuple[str, str]:
    """Save an uploaded file to DOWNLOADS_DIR. Returns (filepath, original_filename)."""
    if field_name not in request.files:
        raise ValueError(f"No file uploaded under field '{field_name}'")
    f = request.files[field_name]
    original = f.filename or "upload"
    uid = uuid.uuid4().hex
    ext = os.path.splitext(original)[1]
    dest = os.path.join(DOWNLOADS_DIR, f"{uid}{ext}")
    f.save(dest)
    return dest, original


def detect_platform(url: str) -> str:
    url_lower = url.lower()
    platforms = {
        "youtube.com": "YouTube", "youtu.be": "YouTube",
        "facebook.com": "Facebook", "fb.watch": "Facebook",
        "instagram.com": "Instagram",
        "tiktok.com": "TikTok",
        "twitter.com": "Twitter/X", "x.com": "Twitter/X",
        "vimeo.com": "Vimeo",
        "dailymotion.com": "Dailymotion",
        "twitch.tv": "Twitch",
        "reddit.com": "Reddit",
    }
    for domain, name in platforms.items():
        if domain in url_lower:
            return name
    return "Unknown"


import shutil
import glob as _glob

def find_ffmpeg() -> str | None:
    """Return path to ffmpeg executable, searching common locations if not in PATH."""
    # 1. PATH normal
    found = shutil.which("ffmpeg")
    if found:
        return found
    # 2. Localização do WinGet no Windows
    patterns = [
        r"C:/Users/*/AppData/Local/Microsoft/WinGet/Packages/Gyan.FFmpeg*/ffmpeg-*/bin/ffmpeg.exe",
        r"C:/Program Files/ffmpeg*/bin/ffmpeg.exe",
        r"C:/ffmpeg*/bin/ffmpeg.exe",
    ]
    for pattern in patterns:
        matches = _glob.glob(pattern, recursive=True)
        if matches:
            return matches[0].replace("\\", "/")
    return None

FFMPEG_PATH = find_ffmpeg()

def has_ffmpeg() -> bool:
    return FFMPEG_PATH is not None


COOKIES_FILE = os.path.join(os.path.dirname(__file__), "cookies.txt")

def _is_instagram(url: str) -> bool:
    return "instagram.com" in url.lower()

def _is_tiktok(url: str) -> bool:
    return "tiktok.com" in url.lower()


def base_ydl_opts(url: str = "", output_path: str | None = None) -> dict:
    common = {
        "quiet": True,
        "no_warnings": True,
        "noplaylist": True,
        "http_headers": {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
            "Accept-Language": "en-US,en;q=0.9",
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        },
    }
    if ((_is_instagram(url) or _is_tiktok(url)) and os.path.exists(COOKIES_FILE)):
        common["cookiefile"] = COOKIES_FILE
    if output_path:
        common["outtmpl"] = output_path
    return common


def format_bytes(size: int | None) -> str:
    if size is None:
        return "desconhecido"
    units = ["B", "KB", "MB", "GB", "TB"]
    value = float(size)
    index = 0
    while value >= 1024 and index < len(units) - 1:
        value /= 1024
        index += 1
    return f"{value:.1f} {units[index]}"


def sanitize_filename(value: str, fallback: str = "download") -> str:
    cleaned = "".join(c for c in (value or fallback) if c.isalnum() or c in " -_.").strip()
    return cleaned[:80] or fallback


def estimate_size_bytes(duration: int | float | None, bitrate_kbps: int | float | None) -> int | None:
    if not duration or not bitrate_kbps:
        return None
    return int(float(duration) * float(bitrate_kbps) * 1000 / 8)


def estimate_format_size(format_data: dict, duration: int | float | None = None) -> int | None:
    if format_data.get("filesize"):
        return int(format_data["filesize"])
    if format_data.get("filesize_approx"):
        return int(format_data["filesize_approx"])
    if format_data.get("tbr") and duration:
        return estimate_size_bytes(duration, format_data.get("tbr"))
    return None


def resolve_media_target(value: str) -> dict:
    raw = (value or "").strip()
    if not raw:
        raise ValueError("url or query is required")

    requested = raw if raw.startswith(("http://", "https://")) else f"ytsearch1:{raw}"
    opts = {**base_ydl_opts(raw), "skip_download": True, "extract_flat": False}

    with yt_dlp.YoutubeDL(opts) as ydl:
        info = ydl.extract_info(requested, download=False)

    if "entries" in info:
        entries = [entry for entry in (info.get("entries") or []) if entry]
        if not entries:
            raise ValueError("Nenhum resultado encontrado")
        info = entries[0]

    webpage_url = info.get("webpage_url") or raw
    if webpage_url and not webpage_url.startswith("http") and info.get("id"):
        webpage_url = f"https://www.youtube.com/watch?v={info['id']}"

    return {
        "input": raw,
        "target_url": webpage_url or raw,
        "title": info.get("title") or raw,
        "duration": info.get("duration") or 0,
        "uploader": info.get("uploader") or "",
        "thumbnail": info.get("thumbnail"),
        "platform": detect_platform(webpage_url or raw),
        "info": info,
    }


def search_media_candidates(query: str, limit: int = 10) -> list[dict]:
    requested = f"ytsearch{max(1, min(limit, 10))}:{query.strip()}"
    opts = {
        **base_ydl_opts(""),
        "skip_download": True,
        "extract_flat": False,
    }

    with yt_dlp.YoutubeDL(opts) as ydl:
        info = ydl.extract_info(requested, download=False)

    entries = [entry for entry in (info.get("entries") or []) if entry]
    results = []
    for entry in entries[:limit]:
        webpage_url = entry.get("webpage_url")
        if webpage_url and not webpage_url.startswith("http") and entry.get("id"):
            webpage_url = f"https://www.youtube.com/watch?v={entry['id']}"
        results.append({
            "title": entry.get("title") or query,
            "url": webpage_url or entry.get("url") or "",
            "uploader": entry.get("uploader") or entry.get("channel") or "",
            "duration": entry.get("duration") or 0,
            "duration_label": f"{int((entry.get('duration') or 0) // 60)}m{int((entry.get('duration') or 0) % 60)}s" if entry.get("duration") else "-",
            "view_count": entry.get("view_count"),
        })
    return results


def build_audio_options(info: dict) -> list[dict]:
    duration = info.get("duration") or 0
    options = []
    for bitrate in (64, 128, 192, 320):
        estimated = estimate_size_bytes(duration, bitrate)
        if estimated and estimated > WHATSAPP_LIMIT_BYTES:
            continue
        options.append({
            "id": f"mp3-{bitrate}",
            "kind": "mp3",
            "label": f"MP3 {bitrate} kbps",
            "audio_bitrate_kbps": bitrate,
            "estimated_size_bytes": estimated,
            "estimated_size_label": format_bytes(estimated),
            "auto_send": bool(estimated and estimated <= AUTO_SEND_BYTES),
        })
    return options


def build_video_options(info: dict) -> list[dict]:
    """Retorna opções de vídeo ordenadas do melhor para o pior (maior resolução primeiro).
    O primeiro item é sempre a melhor qualidade disponível (HD)."""
    duration = info.get("duration") or 0
    formats = info.get("formats") or []
    candidates = {}

    for fmt in formats:
        height = fmt.get("height")
        if not height or height < 144 or height > 2160 or fmt.get("vcodec") == "none":
            continue
        estimated = estimate_format_size(fmt, duration)
        current = candidates.get(height)
        if current is None or (estimated or 0) > (current.get("_estimated") or 0):
            candidates[height] = {"height": height, "_estimated": estimated}

    options = []
    # Ordenar do maior para o menor (melhor qualidade primeiro)
    for height in sorted(candidates.keys(), reverse=True):
        estimated = candidates[height]["_estimated"]
        if estimated and estimated > WHATSAPP_LIMIT_BYTES:
            continue
        options.append({
            "id": f"mp4-{height}",
            "kind": "mp4",
            "label": f"MP4 {height}p",
            "max_height": height,
            "estimated_size_bytes": estimated,
            "estimated_size_label": format_bytes(estimated),
            # HD = ≥720p; grande = estimativa >100MB
            "is_hd": height >= 720,
            "needs_confirm": bool(estimated and estimated > VIDEO_CONFIRM_BYTES),
        })

    if not options:
        options.append({
            "id": "mp4-best",
            "kind": "mp4",
            "label": "MP4 melhor disponivel",
            "max_height": None,
            "estimated_size_bytes": None,
            "estimated_size_label": "desconhecido",
            "is_hd": True,
            "needs_confirm": False,
        })

    return options[:6]


def get_download_ydl_opts(fmt: str, output_path: str, url: str = "", selection: dict | None = None) -> dict:
    common = base_ydl_opts(url, output_path)
    selection = selection or {}

    if fmt == "mp3":
        preferred_quality = str(selection.get("audio_bitrate_kbps") or 192)
        if has_ffmpeg():
            return {
                **common,
                "format": "bestaudio/best",
                "ffmpeg_location": os.path.dirname(FFMPEG_PATH),
                "postprocessors": [{
                    "key": "FFmpegExtractAudio",
                    "preferredcodec": "mp3",
                    "preferredquality": preferred_quality,
                }],
            }
        return {
            **common,
            "format": "bestaudio[ext=m4a]/bestaudio[ext=webm]/bestaudio/best[acodec!=none]",
        }

    max_height = selection.get("max_height")
    if max_height:
        if has_ffmpeg():
            return {
                **common,
                "format": f"bestvideo[height<={max_height}][ext=mp4]+bestaudio[ext=m4a]/best[height<={max_height}][ext=mp4]/best[height<={max_height}]",
                "ffmpeg_location": os.path.dirname(FFMPEG_PATH),
                "merge_output_format": "mp4",
            }
        return {
            **common,
            "format": f"best[height<={max_height}][ext=mp4]/best[height<={max_height}]",
        }

    if _is_instagram(url):
        return {
            **common,
            "format": "dash_sep-0/dash_sep_fallback-0/mp4-0/best[ext=mp4]/best",
        }

    result = {
        **common,
        "format": "best[ext=mp4]/best[vcodec!=none][acodec!=none]/best",
    }
    if has_ffmpeg():
        result["ffmpeg_location"] = os.path.dirname(FFMPEG_PATH)
        result["merge_output_format"] = "mp4"
    return result


def find_downloaded_file(uid: str, expected_path: str | None = None, preferred_ext: str | None = None) -> str | None:
    if expected_path and os.path.exists(expected_path):
        return expected_path
    for filename in os.listdir(DOWNLOADS_DIR):
        if filename.startswith(uid):
            path = os.path.join(DOWNLOADS_DIR, filename)
            if preferred_ext and not path.lower().endswith(preferred_ext.lower()):
                continue
            return path
    return None


def download_media_asset(target_url: str, fmt: str, selection: dict | None = None) -> tuple[dict, str]:
    uid = uuid.uuid4().hex
    output_template = os.path.join(DOWNLOADS_DIR, f"{uid}.%(ext)s")
    ydl_opts = get_download_ydl_opts(fmt, output_template, target_url, selection)

    with yt_dlp.YoutubeDL(ydl_opts) as ydl:
        info_dict = ydl.extract_info(target_url, download=True)
        prepared_filename = ydl.prepare_filename(info_dict)

    expected_path = prepared_filename
    preferred_ext = ".mp3" if fmt == "mp3" else ".mp4"
    if fmt == "mp3":
        expected_path = os.path.splitext(prepared_filename)[0] + ".mp3"

    actual_file = find_downloaded_file(uid, expected_path, preferred_ext)
    if not actual_file or not os.path.exists(actual_file):
        raise FileNotFoundError("File not found after processing")

    return info_dict, actual_file

def get_ydl_opts(fmt: str, output_path: str, url: str = "") -> dict:
    common = {
        "outtmpl": output_path,
        "quiet": True,
        "no_warnings": True,
        "noplaylist": True,
        # Simula browser para evitar bloqueios
        "http_headers": {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
            "Accept-Language": "en-US,en;q=0.9",
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        },
    }

    # Instagram e TikTok precisam de cookies para downloads fiáveis
    if ((_is_instagram(url) or _is_tiktok(url)) and os.path.exists(COOKIES_FILE)):
        common["cookiefile"] = COOKIES_FILE

    if fmt == "mp3":
        if has_ffmpeg():
            return {
                **common,
                "format": "bestaudio/best",
                "ffmpeg_location": os.path.dirname(FFMPEG_PATH),
                "postprocessors": [{
                    "key": "FFmpegExtractAudio",
                    "preferredcodec": "mp3",
                    "preferredquality": "192",
                }],
            }
        else:
            return {
                **common,
                "format": "bestaudio[ext=m4a]/bestaudio[ext=webm]/bestaudio/best[acodec!=none]",
            }
    else:  # mp4
        if _is_instagram(url):
            # Instagram — formato específico que funciona sem merge
            return {
                **common,
                "format": "dash_sep-0/dash_sep_fallback-0/mp4-0/best[ext=mp4]/best",
            }
        return {
            **common,
            "format": "best[ext=mp4]/best[vcodec!=none][acodec!=none]/best",
        }


# ---------------------------------------------------------------------------
# Routes — Health
# ---------------------------------------------------------------------------

@app.route("/health", methods=["GET"])
def health():
    return jsonify({
        "status": "ok",
        "service": "bayels-tools-api",
        "instagram_cookies": os.path.exists(COOKIES_FILE),
    })


@app.route("/monitor", methods=["GET"])
def monitor():
    data = get_dashboard_data()
    stats = data.get("stats") or {}

    def esc(value):
        return (
            str(value or "")
            .replace("&", "&amp;")
            .replace("<", "&lt;")
            .replace(">", "&gt;")
            .replace('"', "&quot;")
        )

    def rows(items, columns):
        if not items:
            return f"<tr><td colspan='{len(columns)}'>Sem dados</td></tr>"
        html = []
        for item in items:
            cells = []
            for column in columns:
                key = column if isinstance(column, str) else column["key"]
                render = None if isinstance(column, str) else column.get("render")
                value = render(item) if render else item.get(key)
                if render is None and key == "exact_size_bytes":
                    value = format_bytes(value)
                cells.append(f"<td>{esc(value)}</td>")
            html.append("<tr>" + "".join(cells) + "</tr>")
        return "".join(html)

    html = f"""<!DOCTYPE html>
<html lang="pt">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Jessy API Monitor</title>
  <style>
    :root {{
      --bg: #f4f7f9;
      --card: #ffffff;
      --line: #d9e2e8;
      --ink: #13212b;
      --muted: #58707c;
      --accent: #156b7d;
      --accent-soft: #dff3f6;
      --ok: #1f8c5c;
    }}
    * {{ box-sizing: border-box; }}
    body {{
      margin: 0;
      font-family: "Segoe UI", Arial, sans-serif;
      background:
        radial-gradient(circle at top left, rgba(21,107,125,.13), transparent 25%),
        radial-gradient(circle at right, rgba(19,33,43,.07), transparent 20%),
        var(--bg);
      color: var(--ink);
    }}
    main {{
      max-width: 1380px;
      margin: 0 auto;
      padding: 28px 18px 42px;
    }}
    .hero, .panel {{
      background: rgba(255,255,255,.96);
      border: 1px solid var(--line);
      border-radius: 22px;
      padding: 20px;
      box-shadow: 0 16px 38px rgba(17, 35, 45, .06);
    }}
    .hero {{ margin-bottom: 18px; }}
    .pill {{
      display: inline-block;
      padding: 6px 11px;
      border-radius: 999px;
      background: var(--accent-soft);
      color: var(--accent);
      font-size: 12px;
      font-weight: 700;
      letter-spacing: .04em;
      text-transform: uppercase;
    }}
    .grid {{
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
      gap: 12px;
      margin: 18px 0;
    }}
    .card {{
      background: var(--card);
      border: 1px solid var(--line);
      border-radius: 18px;
      padding: 14px;
    }}
    .card strong {{
      display: block;
      font-size: 28px;
      margin-top: 8px;
    }}
    .panels {{
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(320px, 1fr));
      gap: 14px;
    }}
    .span-2 {{
      grid-column: span 2;
    }}
    table {{
      width: 100%;
      border-collapse: collapse;
      margin-top: 12px;
      font-size: 14px;
    }}
    th, td {{
      text-align: left;
      border-bottom: 1px solid var(--line);
      padding: 9px 8px;
      vertical-align: top;
    }}
    th {{ color: var(--muted); }}
    .ok {{ color: var(--ok); font-weight: 700; }}
    .muted {{ color: var(--muted); }}
    .nowrap {{ white-space: nowrap; }}
    @media (max-width: 960px) {{
      .span-2 {{ grid-column: span 1; }}
    }}
  </style>
</head>
<body>
  <main>
    <div class="hero">
      <span class="pill">Jessy API Monitor</span>
      <h1>Jessy API Monitor</h1>
      <p>Base de dados, conversas, contactos, comandos, IA e downloads pendentes.</p>
      <p>Estado da base de dados: <strong class="{'ok' if data.get('db_ok') else ''}">{'online' if data.get('db_ok') else 'offline'}</strong></p>
    </div>

    <div class="grid">
      <div class="card"><span>Utilizadores</span><strong>{stats.get('users', 0)}</strong></div>
      <div class="card"><span>Mensagens</span><strong>{stats.get('messages', 0)}</strong></div>
      <div class="card"><span>Downloads</span><strong>{stats.get('downloads', 0)}</strong></div>
      <div class="card"><span>Comandos</span><strong>{stats.get('commands', 0)}</strong></div>
      <div class="card"><span>Ativos 24h</span><strong>{stats.get('active_today', 0)}</strong></div>
      <div class="card"><span>CV ativos</span><strong>{stats.get('active_cv_sessions', 0)}</strong></div>
      <div class="card"><span>IA 24h</span><strong>{stats.get('ai_today', 0)}</strong></div>
      <div class="card"><span>Downloads pendentes</span><strong>{stats.get('pending_downloads', 0)}</strong></div>
      <div class="card"><span>Req API 24h</span><strong>{stats.get('api_today', 0)}</strong></div>
      <div class="card"><span>Latencia media 1h</span><strong>{stats.get('avg_ms', 0)} ms</strong></div>
    </div>

    <div class="panels">
      <div class="panel span-2">
        <h2>Conversas recentes</h2>
        <table>
          <thead><tr><th>Conversa</th><th>Ultima mensagem</th><th>Direcao</th><th>Total</th><th>Quando</th></tr></thead>
          <tbody>{rows(data.get('conversations', []), ['title', 'last_message', 'last_direction', 'total_messages', 'last_message_at'])}</tbody>
        </table>
      </div>

      <div class="panel">
        <h2>Contactos recentes</h2>
        <table>
          <thead><tr><th>JID</th><th>Nome</th><th>Mensagens</th><th>Ultima atividade</th></tr></thead>
          <tbody>{rows(data.get('contacts', []), ['jid', 'name', 'total_messages', 'last_seen'])}</tbody>
        </table>
      </div>

      <div class="panel">
        <h2>Downloads pendentes</h2>
        <table>
          <thead><tr><th>Tipo</th><th>Titulo</th><th>Estado</th><th>Tamanho</th><th>Utilizador</th></tr></thead>
          <tbody>{rows(data.get('pending_download_requests', []), ['request_kind', 'title', 'status', 'exact_size_bytes', 'jid'])}</tbody>
        </table>
      </div>

      <div class="panel">
        <h2>Utilizadores recentes</h2>
        <table>
          <thead><tr><th>JID</th><th>Nome</th><th>Ultima atividade</th></tr></thead>
          <tbody>{rows(data.get('recent_users', []), ['jid', 'name', 'last_seen'])}</tbody>
        </table>
      </div>

      <div class="panel">
        <h2>Downloads recentes</h2>
        <table>
          <thead><tr><th>Tipo</th><th>Consulta</th><th>Utilizador</th></tr></thead>
          <tbody>{rows(data.get('recent_downloads', []), ['type', 'query', 'jid'])}</tbody>
        </table>
      </div>

      <div class="panel">
        <h2>Comandos recentes</h2>
        <table>
          <thead><tr><th>Comando</th><th>Origem</th><th>Estado</th><th>Utilizador</th></tr></thead>
          <tbody>{rows(data.get('recent_commands', []), ['command_name', 'source', 'status', 'jid'])}</tbody>
        </table>
      </div>

      <div class="panel">
        <h2>Interacoes de IA</h2>
        <table>
          <thead><tr><th>Provider</th><th>Modelo</th><th>OK</th><th>Utilizador</th></tr></thead>
          <tbody>{rows(data.get('recent_ai', []), ['provider', 'model', 'success', 'jid'])}</tbody>
        </table>
      </div>

      <div class="panel">
        <h2>Sessoes de CV ativas</h2>
        <table>
          <thead><tr><th>Utilizador</th><th>Template</th><th>Passo</th><th>Campo</th></tr></thead>
          <tbody>{rows(data.get('active_cv_sessions', []), ['jid', 'template', 'step', 'last_prompted_field'])}</tbody>
        </table>
      </div>
    </div>
  </main>
</body>
</html>"""
    return html

@app.route("/upload-cookies", methods=["POST"])
def upload_cookies():
    """Upload cookies.txt para permitir downloads do Instagram/TikTok.
    Form-data: file=<cookies.txt no formato Netscape>
    """
    if "file" not in request.files:
        return jsonify({"error": "Envie o ficheiro com campo 'file'"}), 400
    f = request.files["file"]
    f.save(COOKIES_FILE)
    return jsonify({"status": "ok", "message": "Cookies guardados com sucesso"})


# ---------------------------------------------------------------------------
# Routes — Video / Audio download
# ---------------------------------------------------------------------------

@app.route("/info", methods=["POST"])
def info():
    """Return metadata about a video URL without downloading."""
    data = request.get_json(silent=True) or {}
    url = (data.get("url") or "").strip()
    if not url:
        return jsonify({"error": "url is required"}), 400

    ydl_opts = {"quiet": True, "no_warnings": True, "noplaylist": True, "skip_download": True}
    try:
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            meta = ydl.extract_info(url, download=False)
        return jsonify({
            "platform": detect_platform(url),
            "title": meta.get("title"),
            "duration": meta.get("duration"),
            "uploader": meta.get("uploader"),
            "thumbnail": meta.get("thumbnail"),
            "view_count": meta.get("view_count"),
            "like_count": meta.get("like_count"),
            "description": (meta.get("description") or "")[:300],
        })
    except yt_dlp.utils.DownloadError as e:
        return jsonify({"error": str(e)}), 422
    except Exception as e:
        return jsonify({"error": str(e)}), 500


@app.route("/media-options", methods=["POST"])
def media_options():
    data = request.get_json(silent=True) or {}
    value = (data.get("url") or data.get("query") or data.get("input") or "").strip()
    kind = (data.get("kind") or data.get("format") or "mp4").strip().lower()

    if not value:
        return jsonify({"error": "url, query or input is required"}), 400
    if kind not in ("mp3", "mp4"):
        return jsonify({"error": "kind must be 'mp3' or 'mp4'"}), 400

    try:
        resolved = resolve_media_target(value)
        options = build_audio_options(resolved["info"]) if kind == "mp3" else build_video_options(resolved["info"])
        if not options:
            return jsonify({"error": "Nenhuma opcao disponivel para este media"}), 422

        # Para vídeo: recommended = melhor qualidade (primeiro, já ordenado desc)
        # Para áudio: recommended = primeiro com auto_send ou o primeiro disponível
        if kind == "mp4":
            recommended = options[0]
        else:
            recommended = next((o for o in options if o.get("auto_send")), options[0])

        return jsonify({
            "kind": kind,
            "input": value,
            "target_url": resolved["target_url"],
            "platform": resolved["platform"],
            "title": resolved["title"],
            "duration": resolved["duration"],
            "uploader": resolved["uploader"],
            "thumbnail": resolved["thumbnail"],
            "auto_send_threshold_bytes": AUTO_SEND_BYTES,
            "video_confirm_threshold_bytes": VIDEO_CONFIRM_BYTES,
            "limit_bytes": WHATSAPP_LIMIT_BYTES,
            "recommended_option_id": recommended["id"],
            "options": options,
        })
    except yt_dlp.utils.DownloadError as exc:
        return jsonify({"error": str(exc)}), 422
    except Exception as exc:
        return jsonify({"error": str(exc)}), 500


@app.route("/search-candidates", methods=["POST"])
def search_candidates():
    data = request.get_json(silent=True) or {}
    query = (data.get("query") or "").strip()
    limit = int(data.get("limit", 10))

    if not query:
        return jsonify({"error": "query is required"}), 400

    try:
        results = search_media_candidates(query, limit=max(1, min(limit, 10)))
        return jsonify({
            "query": query,
            "total": len(results),
            "results": results,
        })
    except yt_dlp.utils.DownloadError as exc:
        return jsonify({"error": str(exc)}), 422
    except Exception as exc:
        return jsonify({"error": str(exc)}), 500


@app.route("/download", methods=["POST"])
def download():
    """Stream a downloaded video/audio file directly.

    Body: { "url": "...", "format": "mp4" | "mp3" }
    """
    data = request.get_json(silent=True) or {}
    url = (data.get("url") or "").strip()
    fmt = (data.get("format") or "mp4").strip().lower()

    if not url:
        return jsonify({"error": "url is required"}), 400
    if fmt not in ("mp3", "mp4"):
        return jsonify({"error": "format must be 'mp3' or 'mp4'"}), 400

    uid = uuid.uuid4().hex
    output_template = os.path.join(DOWNLOADS_DIR, f"{uid}.%(ext)s")
    ydl_opts = get_ydl_opts(fmt, output_template, url)

    try:
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info_dict = ydl.extract_info(url, download=True)
            filename = ydl.prepare_filename(info_dict)

        if fmt == "mp3":
            filename = os.path.splitext(filename)[0] + ".mp3"

        if not os.path.exists(filename):
            for f in os.listdir(DOWNLOADS_DIR):
                if f.startswith(uid):
                    filename = os.path.join(DOWNLOADS_DIR, f)
                    break

        if not os.path.exists(filename):
            return jsonify({"error": "File not found after processing"}), 500

        title = info_dict.get("title", "download").replace("/", "-").replace("\\", "-")
        safe_title = "".join(c for c in title if c.isalnum() or c in " -_.")[:80]
        cleanup_file(filename)
        return send_file(filename, mimetype="audio/mpeg" if fmt == "mp3" else "video/mp4",
                         as_attachment=True, download_name=f"{safe_title}.{fmt}")

    except yt_dlp.utils.DownloadError as e:
        return jsonify({"error": str(e)}), 422
    except Exception as e:
        return jsonify({"error": str(e)}), 500


@app.route("/download-link", methods=["POST"])
def download_link():
    """Download and return a temporary serve URL for a selected option."""
    data = request.get_json(silent=True) or {}
    url = (data.get("target_url") or data.get("url") or "").strip()
    fmt = (data.get("kind") or data.get("format") or "mp4").strip().lower()
    selection = {
        "audio_bitrate_kbps": data.get("audio_bitrate_kbps"),
        "max_height": data.get("max_height"),
    }

    if not url:
        return jsonify({"error": "url is required"}), 400
    if fmt not in ("mp3", "mp4"):
        return jsonify({"error": "format must be 'mp3' or 'mp4'"}), 400

    try:
        info_dict, filename = download_media_asset(url, fmt, selection)
        file_size = os.path.getsize(filename)
        if file_size > WHATSAPP_LIMIT_BYTES:
            cleanup_file(filename, delay=0)
            return jsonify({"error": "O ficheiro final excede o limite de 2 GB do WhatsApp"}), 422

        cleanup_file(filename, delay=300)

        return jsonify({
            "platform": detect_platform(url),
            "title": info_dict.get("title"),
            "format": fmt,
            "file_size_bytes": file_size,
            "file_size_label": format_bytes(file_size),
            "file_path": filename,
            "file_name": os.path.basename(filename),
            "serve_url": f"/serve/{os.path.basename(filename)}",
        })

    except yt_dlp.utils.DownloadError as e:
        return jsonify({"error": str(e)}), 422
    except Exception as e:
        return jsonify({"error": str(e)}), 500


@app.route("/clip", methods=["POST"])
def clip_video():
    """Recorta um segmento de vídeo ou áudio.

    Body: {
      "url": "https://...",
      "start": "HH:MM:SS" | "MM:SS" | seconds,
      "end":   "HH:MM:SS" | "MM:SS" | seconds,
      "format": "mp4" | "mp3"  (default: mp4)
    }
    """
    if not has_ffmpeg():
        return jsonify({"error": "FFmpeg nao encontrado no servidor. Instale o FFmpeg para usar esta funcionalidade."}), 503

    data = request.get_json(silent=True) or {}
    url   = (data.get("url") or "").strip()
    start = str(data.get("start") or "").strip()
    end   = str(data.get("end")   or "").strip()
    fmt   = (data.get("format") or "mp4").strip().lower()

    if not url:
        return jsonify({"error": "url is required"}), 400
    if not start or not end:
        return jsonify({"error": "start e end sao obrigatorios (ex: 00:01:30)"}), 400
    if fmt not in ("mp3", "mp4"):
        return jsonify({"error": "format deve ser mp4 ou mp3"}), 400

    def parse_time(t: str) -> float:
        """Converte 'HH:MM:SS', 'MM:SS' ou segundos para float."""
        t = t.strip()
        try:
            return float(t)
        except ValueError:
            pass
        parts = t.split(":")
        try:
            parts = [float(p) for p in parts]
            if len(parts) == 3:
                return parts[0] * 3600 + parts[1] * 60 + parts[2]
            if len(parts) == 2:
                return parts[0] * 60 + parts[1]
        except ValueError:
            pass
        raise ValueError(f"Formato de tempo invalido: '{t}'. Use HH:MM:SS ou MM:SS ou segundos.")

    try:
        start_sec = parse_time(start)
        end_sec   = parse_time(end)
    except ValueError as e:
        return jsonify({"error": str(e)}), 400

    if start_sec < 0:
        return jsonify({"error": "start nao pode ser negativo"}), 400
    if end_sec <= start_sec:
        return jsonify({"error": "end deve ser maior que start"}), 400
    if (end_sec - start_sec) > 3600:
        return jsonify({"error": "O corte nao pode ter mais de 60 minutos"}), 400

    def fmt_time(sec: float) -> str:
        h = int(sec // 3600)
        m = int((sec % 3600) // 60)
        s = sec % 60
        return f"{h:02d}:{m:02d}:{s:06.3f}"

    uid = uuid.uuid4().hex
    output_template = os.path.join(DOWNLOADS_DIR, f"{uid}.%(ext)s")
    section = f"*{fmt_time(start_sec)}-{fmt_time(end_sec)}"

    opts = {
        **base_ydl_opts(url, output_template),
        "download_ranges": yt_dlp.utils.download_range_func(None, [(start_sec, end_sec)]),
        "force_keyframes_at_cuts": True,
        "ffmpeg_location": os.path.dirname(FFMPEG_PATH),
    }

    if fmt == "mp3":
        opts["format"] = "bestaudio/best"
        opts["postprocessors"] = [{
            "key": "FFmpegExtractAudio",
            "preferredcodec": "mp3",
            "preferredquality": "192",
        }]
    else:
        opts["format"] = "bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/best"
        opts["merge_output_format"] = "mp4"

    try:
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(url, download=True)

        actual = find_downloaded_file(uid, preferred_ext=f".{fmt}")
        if not actual:
            # Tenta qualquer ficheiro com o uid
            actual = find_downloaded_file(uid)
        if not actual or not os.path.exists(actual):
            return jsonify({"error": "Ficheiro nao encontrado apos o corte"}), 500

        file_size = os.path.getsize(actual)
        if file_size > WHATSAPP_LIMIT_BYTES:
            cleanup_file(actual, delay=0)
            return jsonify({"error": "O corte excede o limite de 2 GB do WhatsApp"}), 422

        title = (info.get("title") or "clip").replace("/", "-")[:60]
        dur_label = f"{int((end_sec - start_sec) // 60)}m{int((end_sec - start_sec) % 60)}s"
        safe_title = f"{title}_corte_{dur_label}"
        mimetype = "audio/mpeg" if fmt == "mp3" else "video/mp4"
        cleanup_file(actual, delay=300)

        return send_file(
            actual,
            mimetype=mimetype,
            as_attachment=True,
            download_name=f"{safe_title}.{fmt}",
        )

    except yt_dlp.utils.DownloadError as e:
        return jsonify({"error": str(e)}), 422
    except Exception as e:
        return jsonify({"error": str(e)}), 500


@app.route("/serve/<filename>", methods=["GET"])
def serve(filename: str):
    """Serve a previously downloaded file."""
    safe_name = os.path.basename(filename)
    filepath = os.path.join(DOWNLOADS_DIR, safe_name)
    if not os.path.exists(filepath):
        return jsonify({"error": "File not found or expired"}), 404
    ext = os.path.splitext(safe_name)[1].lower()
    mimetype = "audio/mpeg" if ext == ".mp3" else "video/mp4"
    return send_file(filepath, mimetype=mimetype, as_attachment=True, download_name=safe_name)


# ---------------------------------------------------------------------------
# Routes — Document conversion
# ---------------------------------------------------------------------------

@app.route("/convert/pdf-to-docx", methods=["POST"])
def pdf_to_docx():
    """Convert an uploaded PDF to DOCX.

    Form-data: file=<pdf file>
    """
    try:
        from pdf2docx import Converter
    except ImportError:
        return jsonify({"error": "pdf2docx not installed. Run: pip install pdf2docx"}), 500

    try:
        pdf_path, original = save_upload("file")
    except ValueError as e:
        return jsonify({"error": str(e)}), 400

    if not original.lower().endswith(".pdf"):
        os.remove(pdf_path)
        return jsonify({"error": "File must be a PDF"}), 400

    uid = uuid.uuid4().hex
    docx_path = os.path.join(DOWNLOADS_DIR, f"{uid}.docx")

    try:
        cv = Converter(pdf_path)
        cv.convert(docx_path, start=0, end=None)
        cv.close()
    except Exception as e:
        return jsonify({"error": f"Conversion failed: {str(e)}"}), 500
    finally:
        cleanup_file(pdf_path, delay=0)

    base_name = os.path.splitext(original)[0]
    cleanup_file(docx_path, delay=300)
    return send_file(docx_path, mimetype="application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                     as_attachment=True, download_name=f"{base_name}.docx")


@app.route("/convert/docx-to-pdf", methods=["POST"])
def docx_to_pdf():
    """Convert an uploaded DOCX to PDF.

    Form-data: file=<docx file>
    Requires LibreOffice installed on the server (libreoffice --headless).
    """
    import subprocess
    import shutil

    if not shutil.which("libreoffice") and not shutil.which("soffice"):
        return jsonify({"error": "LibreOffice not installed. Run: sudo apt install libreoffice -y"}), 500

    try:
        docx_path, original = save_upload("file")
    except ValueError as e:
        return jsonify({"error": str(e)}), 400

    if not original.lower().endswith(".docx"):
        os.remove(docx_path)
        return jsonify({"error": "File must be a DOCX"}), 400

    try:
        cmd = ["libreoffice", "--headless", "--convert-to", "pdf",
               "--outdir", DOWNLOADS_DIR, docx_path]
        subprocess.run(cmd, check=True, capture_output=True, timeout=60)
    except subprocess.CalledProcessError as e:
        return jsonify({"error": f"Conversion failed: {e.stderr.decode()}"}), 500
    except Exception as e:
        return jsonify({"error": str(e)}), 500
    finally:
        cleanup_file(docx_path, delay=0)

    pdf_name = os.path.splitext(os.path.basename(docx_path))[0] + ".pdf"
    pdf_path = os.path.join(DOWNLOADS_DIR, pdf_name)

    if not os.path.exists(pdf_path):
        return jsonify({"error": "PDF not generated"}), 500

    base_name = os.path.splitext(original)[0]
    cleanup_file(pdf_path, delay=300)
    return send_file(pdf_path, mimetype="application/pdf",
                     as_attachment=True, download_name=f"{base_name}.pdf")


@app.route("/convert/image-to-pdf", methods=["POST"])
def image_to_pdf():
    """Convert one or more uploaded images (JPG/PNG/WEBP) to a single PDF.

    Form-data: files[]=<image1>, files[]=<image2>, ...
    """
    try:
        from PIL import Image
    except ImportError:
        return jsonify({"error": "Pillow not installed. Run: pip install Pillow"}), 500

    if "files[]" not in request.files:
        return jsonify({"error": "No files uploaded under field 'files[]'"}), 400

    uploaded = request.files.getlist("files[]")
    if not uploaded:
        return jsonify({"error": "No files received"}), 400

    images = []
    temp_paths = []

    for f in uploaded:
        uid = uuid.uuid4().hex
        ext = os.path.splitext(f.filename or "img.jpg")[1] or ".jpg"
        path = os.path.join(DOWNLOADS_DIR, f"{uid}{ext}")
        f.save(path)
        temp_paths.append(path)
        try:
            img = Image.open(path).convert("RGB")
            images.append(img)
        except Exception as e:
            for p in temp_paths:
                cleanup_file(p, delay=0)
            return jsonify({"error": f"Invalid image: {str(e)}"}), 400

    if not images:
        return jsonify({"error": "No valid images"}), 400

    uid = uuid.uuid4().hex
    pdf_path = os.path.join(DOWNLOADS_DIR, f"{uid}.pdf")

    first = images[0]
    rest = images[1:]
    first.save(pdf_path, save_all=True, append_images=rest)

    for p in temp_paths:
        cleanup_file(p, delay=0)
    cleanup_file(pdf_path, delay=300)

    return send_file(pdf_path, mimetype="application/pdf",
                     as_attachment=True, download_name="images.pdf")


# ---------------------------------------------------------------------------
# Routes — Image tools
# ---------------------------------------------------------------------------

@app.route("/image/compress", methods=["POST"])
def image_compress():
    """Compress an image (JPG/PNG/WEBP).

    Form-data: file=<image>, quality=<1-95> (default 70)
    """
    try:
        from PIL import Image
    except ImportError:
        return jsonify({"error": "Pillow not installed. Run: pip install Pillow"}), 500

    try:
        src_path, original = save_upload("file")
    except ValueError as e:
        return jsonify({"error": str(e)}), 400

    quality = int(request.form.get("quality", 70))
    quality = max(1, min(95, quality))

    uid = uuid.uuid4().hex
    ext = os.path.splitext(original)[1].lower() or ".jpg"
    out_path = os.path.join(DOWNLOADS_DIR, f"{uid}{ext}")

    try:
        img = Image.open(src_path)
        img.save(out_path, optimize=True, quality=quality)
    except Exception as e:
        return jsonify({"error": f"Compression failed: {str(e)}"}), 500
    finally:
        cleanup_file(src_path, delay=0)

    original_size = os.path.getsize(src_path) if os.path.exists(src_path) else 0
    new_size = os.path.getsize(out_path)
    cleanup_file(out_path, delay=300)

    base_name = os.path.splitext(original)[0]
    mime = "image/jpeg" if ext in (".jpg", ".jpeg") else f"image/{ext.strip('.')}"
    response = send_file(out_path, mimetype=mime, as_attachment=True,
                         download_name=f"{base_name}_compressed{ext}")
    response.headers["X-Original-Size"] = str(original_size)
    response.headers["X-Compressed-Size"] = str(new_size)
    return response


@app.route("/image/resize", methods=["POST"])
def image_resize():
    """Resize an image.

    Form-data: file=<image>, width=<px>, height=<px>
    If only one dimension is provided, aspect ratio is maintained.
    """
    try:
        from PIL import Image
    except ImportError:
        return jsonify({"error": "Pillow not installed. Run: pip install Pillow"}), 500

    try:
        src_path, original = save_upload("file")
    except ValueError as e:
        return jsonify({"error": str(e)}), 400

    width = request.form.get("width")
    height = request.form.get("height")

    if not width and not height:
        os.remove(src_path)
        return jsonify({"error": "Provide at least 'width' or 'height'"}), 400

    uid = uuid.uuid4().hex
    ext = os.path.splitext(original)[1].lower() or ".jpg"
    out_path = os.path.join(DOWNLOADS_DIR, f"{uid}{ext}")

    try:
        img = Image.open(src_path)
        orig_w, orig_h = img.size

        if width and height:
            new_size = (int(width), int(height))
        elif width:
            ratio = int(width) / orig_w
            new_size = (int(width), int(orig_h * ratio))
        else:
            ratio = int(height) / orig_h
            new_size = (int(orig_w * ratio), int(height))

        img = img.resize(new_size, Image.LANCZOS)
        img.save(out_path)
    except Exception as e:
        return jsonify({"error": f"Resize failed: {str(e)}"}), 500
    finally:
        cleanup_file(src_path, delay=0)

    cleanup_file(out_path, delay=300)
    base_name = os.path.splitext(original)[0]
    mime = "image/jpeg" if ext in (".jpg", ".jpeg") else f"image/{ext.strip('.')}"
    return send_file(out_path, mimetype=mime, as_attachment=True,
                     download_name=f"{base_name}_resized{ext}")


# ---------------------------------------------------------------------------
# Routes — QR Code
# ---------------------------------------------------------------------------

@app.route("/qrcode", methods=["POST"])
def generate_qrcode():
    """Generate a QR code image from any text or URL.

    Body: { "text": "https://...", "size": 10 }
    """
    try:
        import qrcode
    except ImportError:
        return jsonify({"error": "qrcode not installed. Run: pip install qrcode[pil]"}), 500

    data = request.get_json(silent=True) or {}
    text = (data.get("text") or "").strip()
    size = int(data.get("size", 10))

    if not text:
        return jsonify({"error": "text is required"}), 400

    uid = uuid.uuid4().hex
    out_path = os.path.join(DOWNLOADS_DIR, f"{uid}.png")

    qr = qrcode.QRCode(box_size=size, border=4)
    qr.add_data(text)
    qr.make(fit=True)
    img = qr.make_image(fill_color="black", back_color="white")
    img.save(out_path)

    cleanup_file(out_path, delay=300)
    return send_file(out_path, mimetype="image/png", as_attachment=True,
                     download_name="qrcode.png")


# ---------------------------------------------------------------------------
# Routes — Text tools
# ---------------------------------------------------------------------------

@app.route("/text/extract-from-pdf", methods=["POST"])
def extract_text_from_pdf():
    """Extract raw text from a PDF.

    Form-data: file=<pdf>
    """
    try:
        import pdfplumber
    except ImportError:
        return jsonify({"error": "pdfplumber not installed. Run: pip install pdfplumber"}), 500

    try:
        pdf_path, original = save_upload("file")
    except ValueError as e:
        return jsonify({"error": str(e)}), 400

    if not original.lower().endswith(".pdf"):
        os.remove(pdf_path)
        return jsonify({"error": "File must be a PDF"}), 400

    try:
        pages = []
        with pdfplumber.open(pdf_path) as pdf:
            for i, page in enumerate(pdf.pages, 1):
                pages.append({"page": i, "text": page.extract_text() or ""})
        full_text = "\n\n".join(p["text"] for p in pages)
        return jsonify({
            "filename": original,
            "total_pages": len(pages),
            "full_text": full_text,
            "pages": pages,
        })
    except Exception as e:
        return jsonify({"error": str(e)}), 500
    finally:
        cleanup_file(pdf_path, delay=0)


# ---------------------------------------------------------------------------
# Routes — Music Search
# ---------------------------------------------------------------------------

@app.route("/search-video", methods=["POST"])
def search_video():
    """Search for a video by name on YouTube and download as MP4.

    Body: { "query": "nome do vídeo" }
    """
    data = request.get_json(silent=True) or {}
    query = (data.get("query") or "").strip()

    if not query:
        return jsonify({"error": "query is required"}), 400

    search_url = f"ytsearch1:{query}"
    uid = uuid.uuid4().hex
    output_template = os.path.join(DOWNLOADS_DIR, f"{uid}.%(ext)s")

    ydl_opts = {
        "outtmpl": output_template,
        "quiet": True,
        "no_warnings": True,
        "noplaylist": True,
        "format": "best[ext=mp4]/best[vcodec!=none][acodec!=none]/best",
    }

    try:
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info_dict = ydl.extract_info(search_url, download=True)
            if "entries" in info_dict:
                info_dict = info_dict["entries"][0]

        actual_file = None
        for f in os.listdir(DOWNLOADS_DIR):
            if f.startswith(uid):
                actual_file = os.path.join(DOWNLOADS_DIR, f)
                break

        if not actual_file or not os.path.exists(actual_file):
            return jsonify({"error": "Vídeo não encontrado ou falha no download"}), 404

        return jsonify({
            "title": info_dict.get("title", query),
            "uploader": info_dict.get("uploader", ""),
            "duration": info_dict.get("duration", 0),
            "file_size_bytes": os.path.getsize(actual_file),
            "file_path": actual_file,
            "serve_url": f"/serve/{os.path.basename(actual_file)}",
        })

    except yt_dlp.utils.DownloadError as e:
        return jsonify({"error": str(e)}), 422
    except Exception as e:
        return jsonify({"error": f"Unexpected error: {str(e)}"}), 500


@app.route("/search-music", methods=["POST"])
def search_music():
    """Search for a song by name on YouTube and download as MP3.

    Body: { "query": "nome da música" }
    """
    data = request.get_json(silent=True) or {}
    query = (data.get("query") or "").strip()

    if not query:
        return jsonify({"error": "query is required"}), 400

    search_url = f"ytsearch1:{query}"
    uid = uuid.uuid4().hex
    output_template = os.path.join(DOWNLOADS_DIR, f"{uid}.%(ext)s")

    if has_ffmpeg():
        ydl_opts = {
            "outtmpl": output_template,
            "quiet": True,
            "no_warnings": True,
            "noplaylist": True,
            "format": "bestaudio/best",
            "ffmpeg_location": os.path.dirname(FFMPEG_PATH),
            "postprocessors": [{
                "key": "FFmpegExtractAudio",
                "preferredcodec": "mp3",
                "preferredquality": "192",
            }],
        }
    else:
        ydl_opts = {
            "outtmpl": output_template,
            "quiet": True,
            "no_warnings": True,
            "noplaylist": True,
            "format": "bestaudio[ext=m4a]/bestaudio[ext=webm]/bestaudio/best[acodec!=none]",
        }

    try:
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info_dict = ydl.extract_info(search_url, download=True)
            # ytsearch retorna uma lista — pegar o primeiro resultado
            if "entries" in info_dict:
                info_dict = info_dict["entries"][0]
            filename = ydl.prepare_filename(info_dict)

        # Procurar o ficheiro gerado com o uid
        actual_file = None
        for f in os.listdir(DOWNLOADS_DIR):
            if f.startswith(uid):
                actual_file = os.path.join(DOWNLOADS_DIR, f)
                break

        if not actual_file or not os.path.exists(actual_file):
            return jsonify({"error": "Música não encontrada ou falha no download"}), 404

        title = info_dict.get("title", query)
        uploader = info_dict.get("uploader", "")
        duration = info_dict.get("duration", 0)
        file_size = os.path.getsize(actual_file)

        return jsonify({
            "title": title,
            "uploader": uploader,
            "duration": duration,
            "file_size_bytes": file_size,
            "file_path": actual_file,
            "serve_url": f"/serve/{os.path.basename(actual_file)}",
        })

    except yt_dlp.utils.DownloadError as e:
        return jsonify({"error": str(e)}), 422
    except Exception as e:
        return jsonify({"error": f"Unexpected error: {str(e)}"}), 500


# ---------------------------------------------------------------------------
# Routes — Playlist
# ---------------------------------------------------------------------------

@app.route("/playlist-info", methods=["POST"])
def playlist_info():
    """Return metadata + video list of a YouTube playlist (no download).

    Body: { "url": "https://youtube.com/playlist?list=...", "limit": 50 }
    """
    data = request.get_json(silent=True) or {}
    url   = (data.get("url") or "").strip()
    limit = int(data.get("limit", 50))

    if not url:
        return jsonify({"error": "url is required"}), 400

    ydl_opts = {
        "quiet": True,
        "no_warnings": True,
        "extract_flat": True,   # só metadados, sem download
        "playlist_items": f"1-{limit}",
    }

    try:
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(url, download=False)

        if info.get("_type") != "playlist" and "entries" not in info:
            return jsonify({"error": "URL não é uma playlist válida"}), 422

        entries = info.get("entries") or []
        videos = []
        for e in entries:
            if not e:
                continue
            vid_id = e.get("id") or e.get("url", "")
            vid_url = e.get("url") or f"https://www.youtube.com/watch?v={vid_id}"
            if vid_url and not vid_url.startswith("http"):
                vid_url = f"https://www.youtube.com/watch?v={vid_url}"
            videos.append({
                "title":    e.get("title", "Sem título"),
                "url":      vid_url,
                "duration": e.get("duration"),
            })

        return jsonify({
            "playlist_title": info.get("title", "Playlist"),
            "uploader":       info.get("uploader", ""),
            "total":          len(videos),
            "videos":         videos,
        })

    except yt_dlp.utils.DownloadError as e:
        return jsonify({"error": str(e)}), 422
    except Exception as e:
        return jsonify({"error": str(e)}), 500


@app.route("/playlist-download-item", methods=["POST"])
def playlist_download_item():
    """Download a single playlist item. Used by the bot to stream one-by-one.

    Body: { "url": "https://...", "format": "mp4" | "mp3" }
    Returns: same as /download-link
    """
    data = request.get_json(silent=True) or {}
    url = (data.get("url") or "").strip()
    fmt = (data.get("format") or "mp4").strip().lower()

    if not url:
        return jsonify({"error": "url is required"}), 400
    if fmt not in ("mp3", "mp4"):
        return jsonify({"error": "format must be mp3 or mp4"}), 400

    uid = uuid.uuid4().hex
    output_template = os.path.join(DOWNLOADS_DIR, f"{uid}.%(ext)s")
    ydl_opts = get_ydl_opts(fmt, output_template, url)
    # Playlists passam URLs individuais aqui — garante que não baixa a playlist inteira
    ydl_opts["noplaylist"] = True

    try:
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info_dict = ydl.extract_info(url, download=True)
            filename  = ydl.prepare_filename(info_dict)

        if fmt == "mp3":
            filename = os.path.splitext(filename)[0] + ".mp3"

        if not os.path.exists(filename):
            for f in os.listdir(DOWNLOADS_DIR):
                if f.startswith(uid):
                    filename = os.path.join(DOWNLOADS_DIR, f)
                    break

        if not os.path.exists(filename):
            return jsonify({"error": "Ficheiro não encontrado após download"}), 500

        return jsonify({
            "title":          info_dict.get("title", ""),
            "format":         fmt,
            "file_size_bytes": os.path.getsize(filename),
            "file_path":      filename,
        })

    except yt_dlp.utils.DownloadError as e:
        return jsonify({"error": str(e)}), 422
    except Exception as e:
        return jsonify({"error": str(e)}), 500


# ---------------------------------------------------------------------------
# Routes — CV Generator
# ---------------------------------------------------------------------------

@app.route("/generate-cv", methods=["POST"])
def generate_cv():
    """Gera um CV em PDF a partir de dados JSON.

    Form-data:
      data  = JSON string com os dados do CV
      photo = ficheiro de imagem (opcional)
      template = executive | modern | minimal | creative (default: modern)

    Ou body JSON (sem foto):
      { "data": {...}, "template": "modern" }
    """
    from cv_generator import gerar_cv, TEMPLATES

    # Suporta tanto form-data (com foto) como JSON puro
    if request.content_type and "multipart" in request.content_type:
        import json as _json
        raw = request.form.get("data") or "{}"
        try:
            dados = _json.loads(raw)
        except Exception:
            return jsonify({"error": "Campo 'data' deve ser JSON válido"}), 400
        template = request.form.get("template", "modern").lower()
        photo_bytes = request.files["photo"].read() if "photo" in request.files else None
    else:
        body = request.get_json(silent=True) or {}
        dados = body.get("data", {})
        template = body.get("template", "modern").lower()
        photo_bytes = None

    if not dados:
        return jsonify({"error": "'data' é obrigatório"}), 400

    if template not in TEMPLATES:
        return jsonify({
            "error": f"Template inválido. Escolha: {', '.join(TEMPLATES.keys())}"
        }), 400

    try:
        pdf_bytes = gerar_cv(dados, template=template, photo_bytes=photo_bytes)
    except Exception as e:
        return jsonify({"error": f"Erro ao gerar CV: {str(e)}"}), 500

    nome = dados.get("nome", "cv").replace(" ", "_")
    filename = f"CV_{nome}_{template}.pdf"

    return send_file(
        io.BytesIO(pdf_bytes),
        mimetype="application/pdf",
        as_attachment=True,
        download_name=filename,
    )


@app.route("/cv-templates", methods=["GET"])
def cv_templates():
    """Lista os templates disponíveis."""
    return jsonify({
        "templates": [
            {"id": "executive", "name": "Executive", "description": "Clássico elegante com barra lateral azul escura e foto"},
            {"id": "modern",    "name": "Modern",    "description": "Design moderno com foto em destaque e layout 2 colunas"},
            {"id": "minimal",   "name": "Minimal",   "description": "Clean minimalista preto e branco, tipografia limpa"},
            {"id": "creative",  "name": "Creative",  "description": "Criativo com cor roxa de destaque e secções em caixas"},
        ]
    })


# ---------------------------------------------------------------------------
# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------

if __name__ == "__main__":
    port = int(os.environ.get("PORT", 5000))
    debug = os.environ.get("FLASK_DEBUG", "false").lower() == "true"
    app.run(host="0.0.0.0", port=port, debug=debug)

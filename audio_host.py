"""Chrome native host for downloading an audio-only track without a player."""

import base64
from contextlib import redirect_stdout
import json
from math import ceil
import os
from pathlib import Path
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import time


MAX_FILE = 200_000_000
MAX_AUDIO_INPUT = 1_000_000_000
MAX_CHUNK = 512 * 1024
MAX_WHOLE_AUDIO_SECONDS = 3 * 3600 + 10 * 60
MP3_BITRATE = 48_000


def receive(stream, max_message=4096):
    header = stream.read(4)
    if len(header) != 4:
        return None
    size, = struct.unpack("=I", header)
    if not 0 < size <= max_message:
        raise ValueError("Некорректная команда локального загрузчика.")
    message = json.loads(stream.read(size))
    if not isinstance(message, dict):
        raise ValueError("Некорректная команда локального загрузчика.")
    return message


def send(stream, **message):
    data = json.dumps(message, ensure_ascii=True, separators=(",", ":")).encode("utf-8")
    stream.write(struct.pack("=I", len(data)))
    stream.write(data)
    stream.flush()


def download(video, path, notify, max_size=MAX_AUDIO_INPUT):
    os.environ["YTDLP_NO_PLUGINS"] = "1"
    from yt_dlp import YoutubeDL
    from yt_dlp.utils import DownloadError

    last_update = 0

    def progress(event):
        nonlocal last_update
        current = time.monotonic()
        received = event.get("downloaded_bytes", 0)
        if received > max_size:
            raise ValueError(f"Размер аудиодорожки превышает {max_size // 1_000_000} МБ.")
        if event["status"] == "downloading" and current - last_update >= 0.5:
            last_update = current
            notify(type="progress", bytes=received, total=event.get("total_bytes") or event.get("total_bytes_estimate"),
                   elapsed=(event.get("elapsed") or 0) * 1000, eta=event.get("eta"))

    deno = Path(sys.executable).with_name("deno.exe" if os.name == "nt" else "deno")
    options = {
        "outtmpl": str(path.with_suffix(".%(ext)s")),
        "format": "worstaudio[ext=m4a][abr>=48]/worstaudio[ext=m4a]/worstaudio[ext=webm][acodec=opus]",
        "noplaylist": True,
        "quiet": True,
        "no_warnings": True,
        "noprogress": True,
        "socket_timeout": 10,
        "retries": 1,
        "extractor_retries": 0,
        "max_filesize": max_size,
        "js_runtimes": {"deno": {"path": str(deno)} if deno.is_file() else {}},
        "remote_components": [],
        "progress_hooks": [progress],
    }
    try:
        with YoutubeDL(options) as downloader:
            info = downloader.extract_info("https://www.youtube.com/watch?v=" + video, ie_key="Youtube", download=True)
    except DownloadError as error:
        message = str(error).lower()
        if "private video" in message or "granted access" in message:
            raise ValueError("YouTube требует аккаунт с доступом к видео.") from None
        if "timed out" in message:
            raise ValueError("YouTube не ответил локальному загрузчику вовремя.") from None
        raise ValueError("YouTube не выдал локальному загрузчику аудиодорожку.") from None
    if path.with_suffix(".webm").is_file():
        from imageio_ffmpeg import get_ffmpeg_exe

        notify(type="progress")
        opus = path.with_suffix(".opus")
        try:
            subprocess.run([get_ffmpeg_exe(), "-nostdin", "-v", "error", "-i", str(path.with_suffix(".webm")),
                            "-map", "0:a:0", "-c:a", "copy", str(opus)],
                           stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                           check=True, timeout=30, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        except subprocess.SubprocessError:
            raise ValueError("Не удалось подготовить дорожку Opus для NotebookLM.") from None
    return info.get("title") or video


def serve(input_stream, output_stream, get_audio=download):
    def notify(**message):
        send(output_stream, **message)

    command = receive(input_stream)
    if command is None:
        return
    video = command.get("id")
    action = command.get("type")
    if action not in ("download", "prepare") or not isinstance(video, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{11}", video):
        raise ValueError("Ожидается идентификатор видео YouTube.")
    legacy_request = "mode" not in command
    mode = command.get("mode", "split" if command.get("split") is True else "original")
    if mode not in ("original", "mp3", "split"):
        raise ValueError("Неизвестный формат подготовки аудио.")
    max_duration = command.get("maxDuration")
    if max_duration not in (None, MAX_WHOLE_AUDIO_SECONDS):
        raise ValueError("Некорректный порог длительности аудиодорожки.")
    root = Path(tempfile.gettempdir()) / "ytlm-audio"
    root.mkdir(exist_ok=True)
    for stale in root.glob("download-*"):
        try:
            if time.time() - stale.stat().st_mtime > 86400:
                shutil.rmtree(stale, ignore_errors=True)
        except FileNotFoundError:
            pass
    with tempfile.TemporaryDirectory(prefix="download-", dir=root) as folder:
        path = Path(folder) / "audio.m4a"
        if action == "prepare":
            write_input(input_stream, path, command.get("size"), notify)
            title = ""
        else:
            title = get_audio(video, path, notify)
            if path.with_suffix(".opus").is_file():
                path = path.with_suffix(".opus")
        size = path.stat().st_size if path.is_file() else 0
        if not 0 < size <= MAX_AUDIO_INPUT:
            raise ValueError("Локальный загрузчик не получил аудиофайл допустимого размера.")
        if legacy_request and mode == "original" and size > MAX_FILE:
            raise ValueError("Размер аудиодорожки превышает 200 МБ.")
        duration = audio_duration(path) if mode != "split" and (max_duration or mode == "mp3" or size > MAX_FILE) else 0
        split = mode == "split" or (max_duration is not None and duration > max_duration)
        if split or mode == "mp3" or size > MAX_FILE:
            files = prepare_mp3(path, notify, duration or audio_duration(path), force_split=split)
            sizes = [file.stat().st_size for file in files]
            if any(not 0 < size <= MAX_FILE for size in sizes):
                raise ValueError("Размер файла MP3 превышает допустимый предел.")
            notify(type="parts", sizes=sizes, title=title[:512], ext="mp3",
                   layout="balanced" if legacy_request else "mp3", maxDuration=max_duration)
        else:
            files, sizes = [path], [size]
            notify(type="file", size=size, title=title[:512], ext=path.suffix[1:], maxDuration=max_duration)
        while (command := receive(input_stream)) is not None and command.get("type") != "close":
            offset, length, part = command.get("offset"), command.get("length"), command.get("part", 0)
            if (command.get("type") != "read" or type(offset) is not int or type(length) is not int
                    or type(part) is not int or not 0 <= part < len(files)
                    or not 0 < length <= MAX_CHUNK or not 0 <= offset <= sizes[part] - length):
                raise ValueError("Некорректный диапазон чтения аудиофайла.")
            with files[part].open("rb") as audio:
                audio.seek(offset)
                notify(type="chunk", data=base64.b64encode(audio.read(length)).decode("ascii"))
    if command is not None:
        notify(type="closed")


def write_input(stream, path, size, notify):
    if type(size) is not int or not 0 < size <= MAX_AUDIO_INPUT:
        raise ValueError("Некорректный размер аудиодорожки из браузера.")
    notify(type="input-ready")
    with path.open("wb") as output:
        remaining = size
        while remaining:
            command = receive(stream, 4 * ceil(MAX_CHUNK / 3) + 512) or {}
            if command.get("type") != "input" or not isinstance(command.get("data"), str):
                raise ValueError("Браузер прервал передачу аудиодорожки.")
            chunk = base64.b64decode(command["data"], validate=True)
            if not 0 < len(chunk) <= min(MAX_CHUNK, remaining):
                raise ValueError("Некорректный размер блока аудиодорожки.")
            output.write(chunk)
            remaining -= len(chunk)
            notify(type="input-ready")
    if (receive(stream) or {}).get("type") != "finish":
        raise ValueError("Браузер не подтвердил завершение передачи аудиодорожки.")


def mp3_part_count(size):
    # Allow for MP3 frame alignment and container headers.
    return max(2, ceil(size / (MAX_FILE - 65_536)))


def run_ffmpeg(command, notify):
    notify(type="progress", stage="encoding")
    with subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                          stderr=subprocess.DEVNULL, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)) as process:
        deadline = time.monotonic() + 600
        while True:
            try:
                if process.wait(timeout=10) != 0:
                    raise ValueError("FFmpeg не смог декодировать аудиодорожку YouTube.")
                break
            except subprocess.TimeoutExpired:
                if time.monotonic() >= deadline:
                    process.kill()
                    raise ValueError("Подготовка MP3 заняла более 10 минут.")
                try:
                    notify(type="progress", stage="encoding")
                except BrokenPipeError:
                    process.kill()
                    raise


def audio_duration(path):
    from imageio_ffmpeg import get_ffmpeg_exe

    metadata = subprocess.run([get_ffmpeg_exe(), "-nostdin", "-hide_banner", "-i", str(path),
                               "-map", "0:a:0", "-t", "0", "-f", "null", "-"],
                              stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
                              timeout=15, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    duration_text = re.search(rb"\bDuration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)", metadata.stderr)
    if not duration_text or metadata.returncode != 0:
        raise ValueError("Не удалось определить длительность аудио для разбиения.")
    hours, minutes, seconds = map(float, duration_text.groups())
    duration = hours * 3600 + minutes * 60 + seconds
    if duration <= 0:
        raise ValueError("Не удалось определить длительность аудио для разбиения.")
    return duration


def prepare_mp3(path, notify, duration, force_split=False):
    from imageio_ffmpeg import get_ffmpeg_exe

    ffmpeg = [get_ffmpeg_exe(), "-nostdin", "-hide_banner"]
    mp3 = path.with_suffix(".mp3")
    run_ffmpeg([*ffmpeg, "-v", "error", "-xerror", "-threads", "1", "-i", str(path), "-map", "0:a:0",
                "-ac", "1", "-ar", "24000", "-c:a", "libmp3lame", "-b:a", str(MP3_BITRATE), str(mp3)], notify)
    size = mp3.stat().st_size
    if not force_split and size <= MAX_FILE:
        return [mp3]
    part_count = mp3_part_count(size)
    if part_count > 32:
        raise ValueError("Аудио требует более 32 частей.")
    cuts = ",".join(f"{duration * index / part_count:.6f}" for index in range(1, part_count))
    run_ffmpeg([*ffmpeg, "-v", "error", "-i", str(mp3), "-map", "0:a:0", "-c:a", "copy",
                "-f", "segment", "-segment_times", cuts, "-reset_timestamps", "1",
                str(path.parent / "part-%03d.mp3")], notify)
    files = sorted(path.parent.glob("part-*.mp3"))
    if len(files) != part_count:
        raise ValueError("Не удалось подготовить все части MP3.")
    return files


def main():
    if os.name == "nt":
        import msvcrt
        msvcrt.setmode(sys.stdin.fileno(), os.O_BINARY)
        msvcrt.setmode(sys.stdout.fileno(), os.O_BINARY)
    output = sys.stdout.buffer
    with redirect_stdout(sys.stderr):
        try:
            serve(sys.stdin.buffer, output)
        except BrokenPipeError:
            return
        except Exception as error:
            message = str(error) if isinstance(error, ValueError) else "Локальный загрузчик не смог обработать аудио."
            try:
                send(output, type="error", error=message)
            except BrokenPipeError:
                pass


if __name__ == "__main__":
    main()

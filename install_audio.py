import hashlib, os, shutil, subprocess, sys
from pathlib import Path
HERE = Path(__file__).resolve().parent
def windows_extension_id(path: str) -> str:
    if len(path) >= 2 and path[1] == ":":
        path = path[0].upper() + path[1:]
    digest = hashlib.sha256(path.encode("utf-16-le")).hexdigest()[:32]
    return digest.translate(str.maketrans("0123456789abcdef", "abcdefghijklmnop"))


def install_audio_host(output: Path) -> str:
    import winreg

    extension_id = windows_extension_id(str(output))
    name = "com.ytlm.audio_" + extension_id
    helper = Path(os.environ["LOCALAPPDATA"]) / "YTLM-Audio"
    helper.mkdir(parents=True, exist_ok=True)
    python = helper / "runtime" / "Scripts" / "python.exe"
    if not python.is_file():
        subprocess.run([sys.executable, "-m", "venv", str(helper / "runtime")], check=True, timeout=180)
    print("Installing the local audio downloader (yt-dlp, Deno and FFmpeg)...", flush=True)
    subprocess.run([str(python), "-m", "pip", "--disable-pip-version-check", "install",
                    "--upgrade", "--only-binary=:all:", "yt-dlp[default,deno]", "imageio-ffmpeg"],
                   check=True, timeout=240)
    shutil.copyfile(HERE / "audio_host.py", helper / "audio_host.py")
    launcher = helper / "audio_host.cmd"
    launcher.write_text(
        '@echo off\nsetlocal\n"%~dp0runtime\\Scripts\\python.exe" -I "%~dp0audio_host.py"\n',
        encoding="ascii", newline="\r\n")
    manifest = helper / (name + ".json")
    manifest.write_text(json.dumps({
        "name": name,
        "description": "YouTube to NotebookLM local audio downloader",
        "path": str(launcher),
        "type": "stdio",
        "allowed_origins": [f"chrome-extension://{extension_id}/"],
    }, indent=2), encoding="utf-8")
    with winreg.CreateKey(winreg.HKEY_CURRENT_USER, rf"Software\Google\Chrome\NativeMessagingHosts\{name}") as key:
        winreg.SetValueEx(key, "", 0, winreg.REG_SZ, str(manifest))
    return name


if __name__ == "__main__":
    if os.name != "nt":
        sys.exit("Windows only")
    install_audio_host(HERE / "extension")

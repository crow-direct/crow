"""Export a trusted local two-run report using Chromium and FFmpeg."""
import argparse
import math
import shutil
import subprocess
from pathlib import Path

from playwright.sync_api import sync_playwright


def record(report: Path, output: Path):
    if output.suffix.lower() != ".mp4" or output.exists():
        raise ValueError("Choose a new .mp4 output file")
    fps = 30
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=shutil.which("chromium"))
        page = browser.new_page(viewport={"width": 1280, "height": 720},
                                device_scale_factor=1.5, offline=True)
        page.route("**/*", lambda route: route.abort())
        page.set_content(report.read_text(encoding="utf-8"))
        if not page.is_visible("#watch"):
            raise ValueError("Expected a complete two-run report")
        page.add_style_tag(content="""
          #movie { width:100vw; border-radius:0 }
          #movie .tools { display:none }
        """)
        length = page.evaluate("() => { movie.showModal(); return duration; }")
        command = [
            "ffmpeg", "-loglevel", "error", "-n", "-f", "image2pipe", "-vcodec",
            "mjpeg", "-framerate", str(fps), "-i", "-", "-an", "-c:v", "libx264",
            "-pix_fmt", "yuv420p", "-preset", "fast", "-crf", "16",
            "-movflags", "+faststart", str(output.resolve()),
        ]
        with subprocess.Popen(command, stdin=subprocess.PIPE) as encoder:
            for frame in range(math.ceil(length * fps / 1000)):
                page.evaluate("ms => showFrame(ms)", frame * 1000 / fps)
                encoder.stdin.write(page.screenshot(type="jpeg", quality=96))
        if encoder.returncode:
            raise RuntimeError("FFmpeg could not finish the video")
        browser.close()
    print(f"Saved {output}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("report", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    record(args.report, args.output)

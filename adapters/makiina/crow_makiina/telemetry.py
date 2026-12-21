"""Normalize output-shaft positions for a single simulated actuator order."""
import csv
import math
from collections.abc import Iterable
from pathlib import Path

MAX_ROWS = 6000


def read_console_csv(path: Path) -> list[tuple[float, float]]:
    """Read both Telemetry CSV exports. Select measured output, never target."""
    path = Path(path)
    if path.stat().st_size > 4 * 1024 * 1024:
        raise ValueError("CSV exceeds 4 MiB. Export one short window.")
    with path.open(encoding="utf-8-sig", newline="") as stream:
        reader = csv.reader(stream, strict=True)
        header = next(reader, [])
        if len(set(header)) != len(header) or not {"time_s", "position_rad"} <= set(header):
            raise ValueError("Expected unique headers including time_s and position_rad")
        t, q = header.index("time_s"), header.index("position_rad")
        samples = []
        for row in reader:
            if len(samples) >= MAX_ROWS:
                raise ValueError("Too many rows. Export a single cycle and hold.")
            if len(row) != len(header):
                raise ValueError(f"CSV row {reader.line_num} has a different width")
            try:
                samples.append((float(row[t]), float(row[q])))
            except ValueError as exc:
                raise ValueError(f"Missing or invalid data at row {reader.line_num}") from exc
    return samples


def to_telemetry(samples: Iterable[tuple[float, float]]) -> dict:
    """(seconds, radians at output) -> actual, relative integer samples."""
    times, angles = [], []
    for index, (t, q) in enumerate(samples):
        if index >= MAX_ROWS:
            raise ValueError("Too many samples")
        if not math.isfinite(t) or not math.isfinite(q) or abs(t) > 1e10 or abs(q) > 1e5:
            raise ValueError(f"Invalid reading at sample {index}")
        if index == 0:
            t0, q0 = t, q
        ms = round((t - t0) * 1000)
        if times and ms <= times[-1]:
            raise ValueError(f"Duplicate or reversed millisecond at sample {index}")
        times.append(ms)
        angles.append(round(math.degrees(q - q0) * 1000))
    if len(times) < 2:
        raise ValueError("Need at least two measured samples")
    return {"t_ms": times, "q1_mdeg": angles}

"""Convert one simulated M output CSV to a Crow telemetry object on stdout."""
import argparse
import json
from pathlib import Path
from .telemetry import read_console_csv, to_telemetry

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("csv", type=Path)
args = parser.parse_args()
print(json.dumps(to_telemetry(read_console_csv(args.csv)), separators=(",", ":"), allow_nan=False))

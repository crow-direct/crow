"""Run only inside the MAKIINA kit. No physical transport, discovery or account."""
import csv
import math
import sys
import time
from pathlib import Path


def simulate(stationary=False):
    from makiina.actuator import Actuator
    from makiina.actuator_console.sim import SimWorld

    world = SimWorld(kind="fake", count=1)
    try:
        world.start()
        adapter, = world.adapters
        drive, = world.drives
        if not (adapter.get("sim") is True and adapter["interface"] == "virtual"
                and adapter["channel"] == drive.channel and drive.channel.startswith("makiina-actuator-sim-")
                and drive.size == "medium" and drive.ratio == 38):
            raise RuntimeError("Expected the kit's virtual M bench. No hardware fallback.")
        with Actuator(912, interface="virtual", channel=drive.channel) as motor:
            origin = motor.get_states().position
            motor.max_current = 3.0
            motor.max_velocity = 20.0
            motor.output_ramp = 1000.0
            motor.set_position_mode()
            try:
                start = time.perf_counter()
                while True:
                    before = time.perf_counter()
                    elapsed = before - start
                    offset = 0 if stationary or elapsed >= 5 else 0.05 * math.sin(math.tau * elapsed / 5)
                    motor.target_pos = origin + drive.ratio * offset
                    state = motor.get_states()
                    received = time.perf_counter()
                    yield received - start, state.position / drive.ratio
                    if received - start >= 5.3:
                        break
                    time.sleep(max(0.002, 0.01 - (time.perf_counter() - before)))
            finally:
                motor.set_free_mode()
    finally:
        world.stop()


if __name__ == "__main__":
    if len(sys.argv) != 3 or sys.argv[1] not in ("cycle", "stationary"):
        raise SystemExit("usage: capture.py cycle|stationary NEW.csv")
    samples = list(simulate(stationary=sys.argv[1] == "stationary"))
    with Path(sys.argv[2]).open("x", encoding="utf-8", newline="") as stream:
        writer = csv.writer(stream, lineterminator="\n")
        writer.writerow(["time_s", "position_rad"])
        writer.writerows((f"{t:.9f}", f"{q:.12f}") for t, q in samples)

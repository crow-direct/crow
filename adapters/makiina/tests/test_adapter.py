import math
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

from crow_makiina import read_console_csv, to_telemetry
from crow_makiina.capture import simulate


class AdapterTest(unittest.TestCase):
    def load(self, text):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "trace.csv"
            path.write_text(text, encoding="utf-8-sig")
            return to_telemetry(read_console_csv(path))

    def test_selects_output_not_target_in_both_console_exports(self):
        for extra in ["server_t", "wall_clock"]:
            with self.subTest(extra=extra):
                trace = self.load(
                    f"time_s,{extra},target,position_rad\n"
                    "6,abc,18,0.2\n6.011,xyz,36,0.25\n6.207,w,40,0.15\n"
                )
                self.assertEqual(trace, {"t_ms": [0, 11, 207], "q1_mdeg": [0, 2865, -2865]})

    def test_rejects_bad_columns_and_non_numbers(self):
        for text in [
            "time_s,target\n0,1\n1,2",
            "time_s,position_rad,position_rad\n0,0,1\n1,2,3",
            "time_s,position_rad\n0,0\n1,1,1",
            "time_s,position_rad\n0,0\n1,",
            "time_s,position_rad\n0,0\n1,nan",
        ]:
            with self.subTest(text=text), self.assertRaises(ValueError):
                self.load(text)

    def test_rejects_ambiguous_time_and_large_windows(self):
        for samples in [
            [], [(0, 0)], [(1, 0), (0, 0)], [(0, 0), (0.0002, 0)],
            [(0, 0), (math.inf, 1)], [(i, 0) for i in range(6001)],
        ]:
            with self.subTest(count=len(samples)), self.assertRaises(ValueError):
                to_telemetry(samples)

    def test_refuses_a_non_virtual_bench_before_opening_a_motor(self):
        motor = Mock()
        world = Mock(adapters=[{"sim": False}], drives=[Mock()])
        modules = {
            "makiina": SimpleNamespace(),
            "makiina.actuator": SimpleNamespace(Actuator=motor),
            "makiina.actuator_console.sim": SimpleNamespace(SimWorld=lambda **kwargs: world),
        }
        with patch.dict(sys.modules, modules), self.assertRaisesRegex(RuntimeError, "virtual"):
            list(simulate())
        motor.assert_not_called()
        world.stop.assert_called_once()

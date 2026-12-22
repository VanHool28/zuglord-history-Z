#!/usr/bin/env python3
"""Prüft index.json gegen die Paketdateien (Monate, Größen, SHA-256).

    python3 tools/test_index.py
"""
import hashlib
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def main() -> int:
    index = json.loads((ROOT / "index.json").read_text(encoding="utf-8"))
    packages = index["packages"]
    assert packages, "index.json enthält keine Pakete"
    months = [p["month"] for p in packages]
    assert months == sorted(months), "Monate nicht sortiert"
    assert len(months) == len(set(months)), "Monat doppelt in index.json"
    for pkg in packages:
        assert re.fullmatch(r"\d{4}-\d{2}", pkg["month"]), pkg
        path = ROOT / pkg["file"]
        assert path.is_file(), f"Datei fehlt: {pkg['file']}"
        assert path.name == f"month-{pkg['month']}.db.gz", pkg
        assert path.stat().st_size == pkg["size"], f"Größe falsch: {pkg['file']}"
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        assert digest == pkg["sha256"], f"SHA-256 falsch: {pkg['file']}"
    on_disk = {p.name for p in (ROOT / "packages").glob("month-*.db.gz")}
    in_index = {Path(p["file"]).name for p in packages}
    assert on_disk == in_index, f"Pakete auf Platte != index.json: {on_disk ^ in_index}"
    print(f"OK: index.json stimmt mit {len(packages)} Paketen überein "
          f"({months[0]} bis {months[-1]}), alle SHA-256 geprüft.")
    return 0


if __name__ == "__main__":
    sys.exit(main())

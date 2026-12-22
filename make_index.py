#!/usr/bin/env python3
"""Erzeugt index.json für das statische Update-Hosting der Zuglord Historie.

Die App lädt <Basis-URL>/index.json und daraus die Monatspakete als
Dateien. Jedes Paket steht mit Monat, Dateiname (relativ zur Basis-URL),
Größe in Bytes und SHA-256-Prüfsumme in der Liste; die App prüft Größe
und Prüfsumme nach dem Download, bevor sie ein Paket entpackt.

Beispiele:
    python3 tools/make_index.py                 # packages/ -> index.json
    python3 tools/make_index.py --prune         # zusätzlich Pakete älter
                                                # als 12 Monate löschen
Datenquelle: piebro/deutsche-bahn-data (Hugging Face, CC BY 4.0, DB-Daten).
Keine offiziellen DB-Angaben.
"""
import argparse
import hashlib
import json
import re
from datetime import date, datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PACKAGES_DIR = ROOT / "packages"
INDEX_PATH = ROOT / "index.json"
NAME_RE = re.compile(r"^month-(\d{4}-\d{2})\.db\.gz$")


def sha256_of(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def month_minus(month: str, count: int) -> str:
    year, mon = int(month[:4]), int(month[5:7])
    total = year * 12 + (mon - 1) - count
    return f"{total // 12:04d}-{total % 12 + 1:02d}"


def collect(packages_dir: Path) -> list:
    packages = []
    for path in sorted(packages_dir.glob("month-*.db.gz")):
        match = NAME_RE.match(path.name)
        if not match:
            continue
        packages.append({
            "month": match.group(1),
            "file": f"packages/{path.name}",
            "size": path.stat().st_size,
            "sha256": sha256_of(path),
        })
    packages.sort(key=lambda p: p["month"])
    return packages


def prune_old(packages_dir: Path, keep_months: int = 12) -> list:
    """Nur die letzten keep_months Monatspakete behalten (rollierendes Jahr)."""
    packages = collect(packages_dir)
    if len(packages) <= keep_months:
        return []
    newest = packages[-1]["month"]
    oldest_allowed = month_minus(newest, keep_months - 1)
    removed = []
    for pkg in packages:
        if pkg["month"] < oldest_allowed:
            (ROOT / pkg["file"]).unlink(missing_ok=True)
            removed.append(pkg["month"])
    return removed


def main() -> int:
    ap = argparse.ArgumentParser(description="index.json für Update-Hosting erzeugen")
    ap.add_argument("--prune", action="store_true",
                    help="Monatspakete älter als die letzten 12 Monate löschen")
    args = ap.parse_args()

    PACKAGES_DIR.mkdir(parents=True, exist_ok=True)
    removed = prune_old(PACKAGES_DIR) if args.prune else []
    packages = collect(PACKAGES_DIR)
    index = {
        "app": "Zuglord Historie",
        "generated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "source": "piebro/deutsche-bahn-data (Hugging Face, CC BY 4.0, DB-Daten)",
        "note": "Keine offiziellen DB-Angaben. Prüfungshilfe, keine DB-Auskunft.",
        "packages": packages,
    }
    INDEX_PATH.write_text(json.dumps(index, ensure_ascii=False, indent=2) + "\n",
                          encoding="utf-8")
    total_mb = sum(p["size"] for p in packages) / 1e6
    print(f"index.json: {len(packages)} Monatspakete "
          f"({packages[0]['month']} bis {packages[-1]['month']}), "
          f"gesamt {total_mb:.1f} MB" if packages else "index.json: keine Pakete")
    if removed:
        print(f"Alte Pakete gelöscht (>12 Monate): {', '.join(removed)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

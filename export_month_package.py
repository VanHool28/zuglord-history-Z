#!/usr/bin/env python3
"""Erzeugt ein kompaktes Monatspaket für den Offline-Modus der App.

Ein Monatspaket ist eine gzip-komprimierte, schlanke SQLite-Datenbank
(Stations-Wörterbuch, Zeiten als Minuten-Integer statt Text). Die App kann
es über die Dateiauswahl importieren; das Februar-2026-Paket wird zusätzlich
als Asset in die APK eingebettet.

Voraussetzung: Monat ist indexiert (siehe indexer.py).
Beispiele:
    python3 export_month_package.py --month 2026-02
    python3 export_month_package.py --month 2026-02 --embed
    python3 export_month_package.py --month 2026-03 --out ~/Downloads/

Ergebnis: month-YYYY-MM.db.gz (wenige MB statt 54 MB Roh-SQLite).
Datenquelle: piebro/deutsche-bahn-data (Hugging Face, CC BY 4.0, DB-Daten).
Keine offiziellen DB-Angaben.
"""
import argparse
import gzip
import shutil
import sqlite3
import tempfile
from datetime import datetime
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_DB = PROJECT_ROOT / "data" / "zuglord.sqlite3"
ASSETS_DIR = (PROJECT_ROOT / "android-app" / "app" / "src" / "main" / "assets")
EPOCH = datetime(1970, 1, 1)
FORMAT_VERSION = "1"


def to_epoch_minutes(iso):
    if not iso:
        return None
    return int((datetime.fromisoformat(iso) - EPOCH).total_seconds() // 60)


def delay_minutes(planned, changed):
    if planned and changed:
        return round((datetime.fromisoformat(changed)
                      - datetime.fromisoformat(planned)).total_seconds() / 60)
    return None


def build_compact_db(src_path: Path, month: str, dst_path: Path) -> dict:
    src = sqlite3.connect(f"file:{src_path}?mode=ro", uri=True)
    src.row_factory = sqlite3.Row
    months = [r[0] for r in src.execute("SELECT month FROM indexed_months")]
    if month not in months:
        src.close()
        raise SystemExit(
            f"Monat {month} ist nicht indexiert (vorhanden: {months}). "
            f"Erst: cd backend && .venv/bin/python indexer.py --month {month}")

    rows = src.execute(
        "SELECT * FROM stops WHERE month=? ORDER BY ride_id, station_num, "
        "COALESCE(departure_planned_time, arrival_planned_time)", (month,)).fetchall()
    src.close()

    if dst_path.exists():
        dst_path.unlink()
    con = sqlite3.connect(dst_path)
    con.executescript("""
        PRAGMA journal_mode=DELETE;
        PRAGMA page_size=4096;
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE stations (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE);
        CREATE TABLE rides (
            id INTEGER PRIMARY KEY,
            service_date TEXT NOT NULL,
            train_type TEXT NOT NULL,
            train_number TEXT NOT NULL,
            final_destination TEXT
        );
        CREATE INDEX idx_rides_train_date
            ON rides(train_type, train_number, service_date);
        CREATE TABLE stops (
            ride_id INTEGER NOT NULL,
            seq INTEGER NOT NULL,
            station_id INTEGER NOT NULL,
            arr_plan INTEGER, arr_delay INTEGER,
            dep_plan INTEGER, dep_delay INTEGER,
            delay_min INTEGER,
            flags INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (ride_id, seq)
        ) WITHOUT ROWID;
    """)
    con.executemany("INSERT INTO meta VALUES (?,?)", [
        ("format_version", FORMAT_VERSION),
        ("month", month),
        ("created_at", datetime.now().isoformat(timespec="seconds")),
        ("source", "piebro/deutsche-bahn-data (Hugging Face, CC BY 4.0, DB-Daten)"),
        ("note", "Keine offiziellen DB-Angaben."),
    ])

    station_ids = {}
    ride_ids = {}
    seq_by_ride = {}
    ride_rows, stop_rows = [], []
    for r in rows:
        if r["station_name"] not in station_ids:
            station_ids[r["station_name"]] = len(station_ids) + 1
        if r["ride_id"] not in ride_ids:
            ride_ids[r["ride_id"]] = len(ride_ids) + 1
            ride_rows.append((ride_ids[r["ride_id"]], r["service_date"],
                              r["train_type"], r["train_number"],
                              r["final_destination_station"]))
            seq_by_ride[r["ride_id"]] = 0
        seq = seq_by_ride[r["ride_id"]]
        seq_by_ride[r["ride_id"]] += 1
        flags = (int(bool(r["arrival_is_canceled"]))
                 | int(bool(r["departure_is_canceled"])) << 1
                 | int(bool(r["is_additional_stop"])) << 2
                 | int(bool(r["is_replacement_train"])) << 3)
        stop_rows.append((
            ride_ids[r["ride_id"]], seq, station_ids[r["station_name"]],
            to_epoch_minutes(r["arrival_planned_time"]),
            delay_minutes(r["arrival_planned_time"], r["arrival_change_time"]),
            to_epoch_minutes(r["departure_planned_time"]),
            delay_minutes(r["departure_planned_time"], r["departure_change_time"]),
            r["delay_in_min"], flags))

    con.executemany("INSERT INTO stations VALUES (?,?)",
                    [(i, n) for n, i in station_ids.items()])
    con.executemany("INSERT INTO rides VALUES (?,?,?,?,?)", ride_rows)
    con.executemany("INSERT INTO stops VALUES (?,?,?,?,?,?,?,?,?)", stop_rows)
    con.commit()
    con.execute("VACUUM")
    con.commit()
    con.close()
    return {"stops": len(stop_rows), "rides": len(ride_rows),
            "stations": len(station_ids)}


def main():
    ap = argparse.ArgumentParser(description="Monatspaket für Offline-App exportieren")
    ap.add_argument("--month", required=True, help="YYYY-MM, z. B. 2026-02")
    ap.add_argument("--db", default=str(DEFAULT_DB), help="SQLite-Index (data/zuglord.sqlite3)")
    ap.add_argument("--out", default=None,
                    help="Zieldatei oder Zielordner (Standard: data/packages/)")
    ap.add_argument("--embed", action="store_true",
                    help="Zusätzlich als Asset in die Android-App kopieren")
    args = ap.parse_args()

    filename = f"month-{args.month}.db.gz"
    if args.out and args.out.endswith(".gz"):
        out_path = Path(args.out).expanduser()
    else:
        out_dir = Path(args.out).expanduser() if args.out else PROJECT_ROOT / "data" / "packages"
        out_path = out_dir / filename
    out_path.parent.mkdir(parents=True, exist_ok=True)

    with tempfile.TemporaryDirectory() as tmp:
        compact = Path(tmp) / f"month-{args.month}.db"
        stats = build_compact_db(Path(args.db), args.month, compact)
        raw_size = compact.stat().st_size
        with open(compact, "rb") as fin, gzip.open(out_path, "wb", compresslevel=9) as fout:
            shutil.copyfileobj(fin, fout)

    print(f"Monatspaket: {out_path}")
    print(f"  {stats['rides']} Fahrten, {stats['stops']} Halte, "
          f"{stats['stations']} Bahnhöfe")
    print(f"  kompakte SQLite {raw_size/1e6:.1f} MB -> gzip {out_path.stat().st_size/1e6:.2f} MB")

    if args.embed:
        ASSETS_DIR.mkdir(parents=True, exist_ok=True)
        target = ASSETS_DIR / filename
        shutil.copyfile(out_path, target)
        print(f"  Als App-Asset eingebettet: {target}")


if __name__ == "__main__":
    main()

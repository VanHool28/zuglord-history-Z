#!/usr/bin/env python3
"""Indexer: lädt eine Monats-Parquet-Datei des öffentlichen Datensatzes
piebro/deutsche-bahn-data (Hugging Face, CC BY 4.0, DB-Daten), extrahiert
nur Fernverkehr (ICE/IC/EC) und legt die Halte in SQLite mit Index ab.

Danach beantwortet server.py Abfragen aus dem lokalen Index in
Millisekunden, statt bei jeder Anfrage ~337 MB Parquet zu durchsuchen.

Beispiel:
    .venv/bin/python indexer.py --month 2026-02
"""
import argparse
import os
import sqlite3
import sys
import time
import urllib.request
from datetime import datetime, timedelta
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_DB = PROJECT_ROOT / "data" / "zuglord.sqlite3"
CACHE_DIR = PROJECT_ROOT / "data" / "cache"
URL_TEMPLATE = (
    "https://huggingface.co/datasets/piebro/deutsche-bahn-data/resolve/main/"
    "monthly_processed_data/data-{month}.parquet"
)

SCHEMA = """
CREATE TABLE IF NOT EXISTS stops (
    month TEXT NOT NULL,
    ride_id TEXT NOT NULL,
    service_date TEXT NOT NULL,
    train_type TEXT NOT NULL,
    train_number TEXT NOT NULL,
    line_number TEXT,
    station_name TEXT NOT NULL,
    station_num INTEGER,
    final_destination_station TEXT,
    delay_in_min INTEGER,
    arrival_planned_time TEXT,
    arrival_change_time TEXT,
    departure_planned_time TEXT,
    departure_change_time TEXT,
    arrival_is_canceled INTEGER NOT NULL DEFAULT 0,
    departure_is_canceled INTEGER NOT NULL DEFAULT 0,
    is_additional_stop INTEGER NOT NULL DEFAULT 0,
    is_replacement_train INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_stops_train_date
    ON stops(train_type, train_number, service_date);
CREATE INDEX IF NOT EXISTS idx_stops_ride ON stops(ride_id);
CREATE INDEX IF NOT EXISTS idx_stops_month ON stops(month);
CREATE TABLE IF NOT EXISTS indexed_months (
    month TEXT PRIMARY KEY,
    indexed_at TEXT NOT NULL,
    stops INTEGER NOT NULL,
    rides INTEGER NOT NULL,
    source_url TEXT NOT NULL
);
"""


def download(month: str, dest: Path) -> None:
    url = URL_TEMPLATE.format(month=month)
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_suffix(".parquet.tmp")
    print(f"Lade {url} ...", flush=True)
    req = urllib.request.Request(url, headers={"User-Agent": "zuglord-historie/1.0"})
    downloaded = 0
    next_mark = 50 * 1024 * 1024
    with urllib.request.urlopen(req) as resp, open(tmp, "wb") as fh:
        total = int(resp.headers.get("Content-Length") or 0)
        while True:
            chunk = resp.read(1024 * 1024)
            if not chunk:
                break
            fh.write(chunk)
            downloaded += len(chunk)
            if downloaded >= next_mark:
                pct = f" ({downloaded * 100 // total} %)" if total else ""
                print(f"  {downloaded // (1024*1024)} MB{pct}", flush=True)
                next_mark += 50 * 1024 * 1024
    tmp.replace(dest)
    print(f"Download fertig: {dest} ({downloaded // (1024*1024)} MB)", flush=True)


def iso(value):
    return value.isoformat() if isinstance(value, datetime) else value


def main() -> int:
    ap = argparse.ArgumentParser(description="Monatsdaten indexieren (ICE/IC/EC -> SQLite)")
    ap.add_argument("--month", required=True, help="Monat im Format YYYY-MM, z. B. 2026-02")
    ap.add_argument("--db", default=str(DEFAULT_DB), help="Pfad zur SQLite-Datei")
    ap.add_argument("--parquet", default=None, help="Lokale Parquet-Datei statt Download")
    ap.add_argument("--keep-parquet", action="store_true",
                    help="Heruntergeladene Parquet-Datei im Cache behalten (sonst löschen)")
    ap.add_argument("--force", action="store_true", help="Monat auch dann neu indexieren, wenn schon vorhanden")
    args = ap.parse_args()

    try:
        datetime.strptime(args.month, "%Y-%m")
    except ValueError:
        print("Fehler: --month muss YYYY-MM sein, z. B. 2026-02", file=sys.stderr)
        return 2

    try:
        import duckdb
    except ImportError:
        print("Fehler: DuckDB fehlt. Bitte zuerst ./setup.sh ausführen "
              "(legt backend/.venv mit duckdb an) und dann .venv/bin/python indexer.py ... nutzen.",
              file=sys.stderr)
        return 2

    db_path = Path(args.db)
    db_path.parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(db_path)
    con.executescript(SCHEMA)
    already = con.execute("SELECT stops FROM indexed_months WHERE month=?", (args.month,)).fetchone()
    if already and not args.force:
        print(f"Monat {args.month} ist bereits indexiert ({already[0]} Halte). "
              f"Mit --force neu indexieren.")
        return 0

    parquet = Path(args.parquet) if args.parquet else CACHE_DIR / f"data-{args.month}.parquet"
    downloaded_here = False
    if not parquet.exists():
        download(args.month, parquet)
        downloaded_here = True

    started = time.time()
    print("Extrahiere ICE/IC/EC und schreibe SQLite-Index ...", flush=True)
    duck = duckdb.connect()
    query = f"""
        SELECT train_type, train_number, line_number, station_name,
               train_line_station_num, final_destination_station, delay_in_min,
               arrival_planned_time, arrival_change_time,
               departure_planned_time, departure_change_time,
               arrival_is_canceled, departure_is_canceled,
               is_additional_stop, is_replacement_train
        FROM read_parquet('{parquet.as_posix()}')
        WHERE train_type IN ('ICE', 'IC', 'EC')
        ORDER BY train_type, train_number,
                 COALESCE(departure_planned_time, arrival_planned_time),
                 train_line_station_num
    """
    cursor = duck.execute(query)

    # Fahrten gruppieren: neue Fahrt, wenn Zug wechselt, die Haltenummer
    # zurückspringt oder die planmäßige Zeit > 8 h springt / rückwärts läuft.
    # service_date = Datum des ersten Halts der Fahrt (Abfahrtstag).
    rows_out = []
    ride_seq = 0
    prev = None  # (train_key, station_num, planned_time)
    service_date = None
    ride_id = None

    def flush():
        if rows_out:
            con.executemany(
                "INSERT INTO stops VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", rows_out)
            rows_out.clear()

    with con:
        con.execute("DELETE FROM stops WHERE month=?", (args.month,))
        while True:
            batch = cursor.fetchmany(20000)
            if not batch:
                break
            for (ttype, tnum, line, station, snum, final_dest, delay,
                 arr_plan, arr_change, dep_plan, dep_change,
                 arr_canc, dep_canc, add_stop, repl) in batch:
                planned = dep_plan or arr_plan
                if planned is None:
                    continue
                train_key = (ttype, tnum)
                new_ride = (
                    prev is None
                    or prev[0] != train_key
                    or (snum is not None and prev[1] is not None and snum <= prev[1])
                    or planned < prev[2]
                    or planned - prev[2] > timedelta(hours=8)
                )
                if new_ride:
                    ride_seq += 1
                    ride_id = f"{args.month}-{ride_seq}"
                    service_date = planned.date().isoformat()
                prev = (train_key, snum, planned)
                rows_out.append((
                    args.month, ride_id, service_date, ttype, str(tnum), line,
                    station, snum, final_dest, delay,
                    iso(arr_plan), iso(arr_change), iso(dep_plan), iso(dep_change),
                    1 if arr_canc else 0, 1 if dep_canc else 0,
                    1 if add_stop else 0, 1 if repl else 0,
                ))
                if len(rows_out) >= 20000:
                    flush()
        flush()
        total_stops = con.execute(
            "SELECT COUNT(*) FROM stops WHERE month=?", (args.month,)).fetchone()[0]
        con.execute(
            "INSERT OR REPLACE INTO indexed_months VALUES (?,?,?,?,?)",
            (args.month, datetime.now().isoformat(timespec="seconds"),
             total_stops, ride_seq, URL_TEMPLATE.format(month=args.month)))
    con.execute("ANALYZE")
    con.commit()
    con.close()
    duck.close()

    if downloaded_here and not args.keep_parquet:
        parquet.unlink(missing_ok=True)
        print("Parquet-Cache gelöscht (Index bleibt). Mit --keep-parquet behalten.")
    print(f"Fertig: Monat {args.month}, {total_stops} Halte, {ride_seq} Fahrten, "
          f"{time.time() - started:.1f} s Indexierzeit, DB: {db_path} "
          f"({db_path.stat().st_size // (1024*1024)} MB)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

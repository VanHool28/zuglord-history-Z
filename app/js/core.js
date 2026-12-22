/*
 * Kernlogik der Web-Version "Zuglord Historie".
 * Portierung der Android-Logik (MainActivity.queryOffline/summarize und
 * backend/ticket_logic.py) – läuft im Browser und in Node-Tests.
 *
 * Daten: Monatspakete month-YYYY-MM.db.gz vom Update-Server sind
 * gzip-komprimierte, schlanke SQLite-Datenbanken (meta/stations/rides/stops,
 * Zeiten als Minuten seit Epoch, flags: Bit0 Ankunft ausgefallen,
 * Bit1 Abfahrt ausgefallen). Abfrage im Browser per sql.js (WASM).
 *
 * Urteil: Zugbindung aufgehoben bei Zugausfall, Haltausfall am Einstiegs-
 * oder Zielbahnhof oder Verspätung am Ziel >= 20 Min (historisch zählt die
 * tatsächliche Verspätung). Prüfungshilfe nach der 1-Jahr-Regel, keine
 * offizielle DB-Auskunft. Datenquelle: piebro/deutsche-bahn-data
 * (Hugging Face, CC BY 4.0).
 */
(function (global) {
  'use strict';

  function normalize(s) {
    return String(s || '').toLowerCase()
      .replace(/ä/g, 'ae').replace(/ö/g, 'oe')
      .replace(/ü/g, 'ue').replace(/ß/g, 'ss');
  }

  function stationMatches(station, query) {
    return !!query && normalize(station).indexOf(normalize(query)) !== -1;
  }

  function prevMonthOf(isoDate) {
    var y = parseInt(isoDate.slice(0, 4), 10);
    var m = parseInt(isoDate.slice(5, 7), 10) - 1;
    if (m === 0) { m = 12; y -= 1; }
    return y + '-' + (m < 10 ? '0' : '') + m;
  }

  /** Minuten seit 1970-01-01 00:00 UTC für ein ISO-Datum (wie im Paket). */
  function epochMinutesOfDate(isoDate) {
    var p = isoDate.split('-').map(Number);
    return Date.UTC(p[0], p[1] - 1, p[2]) / 60000;
  }

  function addOneYear(isoDate) {
    var p = isoDate.split('-').map(Number);
    var y = p[0] + 1, m = p[1], d = p[2];
    // 29.02. -> 28.02. im Folgejahr
    var lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
    if (d > lastDay) d = lastDay;
    return y + '-' + pad(m) + '-' + pad(d);
  }

  function pad(n) { return (n < 10 ? '0' : '') + n; }

  function formatGermanDate(isoDate) {
    var p = isoDate.split('-');
    return p[2] + '.' + p[1] + '.' + p[0];
  }

  function todayIso() {
    var d = new Date();
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }

  /** "2025-12" -> "01.12.2025", Monatsende für das letzte Paket. */
  function monthRangeText(months) {
    if (!months.length) return '';
    var sorted = months.slice().sort();
    var first = sorted[0], last = sorted[sorted.length - 1];
    var lastDay = new Date(Date.UTC(
      parseInt(last.slice(0, 4), 10), parseInt(last.slice(5, 7), 10), 0)).getUTCDate();
    return '01.' + first.slice(5, 7) + '.' + first.slice(0, 4) + ' bis ' +
      pad(lastDay) + '.' + last.slice(5, 7) + '.' + last.slice(0, 4) +
      ' (' + sorted.length + ' Monate)';
  }

  function summarize(train, date, serviceDate, stops, from, to, note) {
    var zugausfall = stops.length > 0 && stops.every(function (s) { return s.canceled; });
    var maxStop = null;
    stops.forEach(function (s) {
      if (s.delayMin != null && (maxStop === null || s.delayMin > maxStop.delayMin)) maxStop = s;
    });
    var fromStop = from ? stops.filter(function (s) { return stationMatches(s.station, from); })[0] : null;
    var toStop = to ? stops.filter(function (s) { return stationMatches(s.station, to); })[0] : null;
    var destination = toStop || stops[stops.length - 1];
    var arrivalDelay = destination.arrDelay != null ? destination.arrDelay : destination.delayMin;

    var gruende = [];
    if (zugausfall) gruende.push('Zugausfall: alle Halte dieser Fahrt sind ausgefallen.');
    if (toStop && toStop.canceled && !zugausfall)
      gruende.push('Haltausfall am Zielbahnhof ' + toStop.station + '.');
    if (fromStop && fromStop.canceled && !zugausfall)
      gruende.push('Haltausfall am Einstiegsbahnhof ' + fromStop.station + '.');
    if (arrivalDelay != null && arrivalDelay >= 20)
      gruende.push('Verspätung am Ziel ' + destination.station + ': ' + arrivalDelay + ' Min (≥ 20 Min).');
    var aufgehoben = gruende.length > 0;
    if (!aufgehoben) {
      gruende.push('Verspätung am Ziel ' + destination.station + ': ' +
        (arrivalDelay != null ? arrivalDelay : 'unbekannt') +
        ' Min (< 20 Min) und kein Zug-/Haltausfall.');
    }
    return {
      train: train, date: date, serviceDate: serviceDate, stops: stops,
      zugausfall: zugausfall,
      maxDelay: maxStop ? maxStop.delayMin : null,
      maxDelayStation: maxStop ? maxStop.station : null,
      arrivalDelay: arrivalDelay, destination: destination.station,
      aufgehoben: aufgehoben, gruende: gruende, note: note || null
    };
  }

  function queryAll(db, sql, params) {
    var stmt = db.prepare(sql);
    try {
      stmt.bind(params);
      var rows = [];
      while (stmt.step()) rows.push(stmt.get());
      return rows;
    } finally { stmt.free(); }
  }

  /**
   * Fahrt in einem geöffneten Monatspaket (sql.js-Database) suchen.
   * Wie Android: Fahrten mit Abfahrtstag = Datum plus Nachtfahrten vom
   * Vortag mit einem Halt an diesem Datum.
   * Liefert Liste von {serviceDate, stops}.
   */
  function findRidesInDb(db, type, number, date) {
    var dayStartMin = epochMinutesOfDate(date);
    var rideIds = {};   // id -> serviceDate
    var order = [];
    function add(id, serviceDate) {
      if (!(id in rideIds)) { rideIds[id] = serviceDate; order.push(id); }
    }
    queryAll(db,
      'SELECT id, service_date FROM rides WHERE train_type=? AND train_number=? AND service_date=?',
      [type, number, date]).forEach(function (r) { add(r[0], r[1]); });
    queryAll(db,
      'SELECT DISTINCT r.id, r.service_date FROM rides r JOIN stops st ON st.ride_id = r.id ' +
      'WHERE r.train_type=? AND r.train_number=? AND ' +
      '((st.arr_plan >= ? AND st.arr_plan < ?) OR (st.dep_plan >= ? AND st.dep_plan < ?))',
      [type, number, dayStartMin, dayStartMin + 1440, dayStartMin, dayStartMin + 1440]
    ).forEach(function (r) { add(r[0], r[1]); });

    return order.map(function (rideId) {
      var stops = queryAll(db,
        'SELECT s.name, st.arr_plan, st.arr_delay, st.dep_plan, st.dep_delay, st.delay_min, st.flags ' +
        'FROM stops st JOIN stations s ON s.id = st.station_id WHERE st.ride_id=? ORDER BY st.seq',
        [rideId]).map(function (r) {
          return {
            station: r[0], arrPlanMin: r[1], arrDelay: r[2],
            depPlanMin: r[3], depDelay: r[4], delayMin: r[5],
            canceled: (r[6] & 1) !== 0 || (r[6] & 2) !== 0
          };
        });
      return { serviceDate: rideIds[rideId], stops: stops };
    }).filter(function (c) { return c.stops.length > 0; });
  }

  /**
   * Komplette Prüfung über bereits geöffnete Monatspakete.
   * dbs: Liste von sql.js-Databases (Monat + ggf. Vormonat).
   * Wirft Error mit deutscher Meldung, wenn nichts gefunden wird.
   */
  function checkTicket(dbs, type, number, date, from, to) {
    var candidates = [];
    dbs.forEach(function (db) {
      findRidesInDb(db, type, number, date).forEach(function (c) { candidates.push(c); });
    });
    var filtered = candidates.filter(function (cand) {
      return (!from || cand.stops.some(function (s) { return stationMatches(s.station, from); })) &&
             (!to || cand.stops.some(function (s) { return stationMatches(s.station, to); }));
    });
    if (!filtered.length) {
      throw new Error('Keine Fahrt ' + type + ' ' + number + ' am ' + date + ' gefunden' +
        ((from || to) ? ' (mit den angegebenen Von/Bis-Angaben)' : '') +
        '. Zugnummer/Datum prüfen – Nachtfahrten stehen unter ihrem Startdatum.');
    }
    filtered.sort(function (a, b) {
      var da = a.serviceDate !== date ? 1 : 0, db2 = b.serviceDate !== date ? 1 : 0;
      if (da !== db2) return da - db2;
      return a.serviceDate < b.serviceDate ? -1 : a.serviceDate > b.serviceDate ? 1 : 0;
    });
    var first = filtered[0];
    var note = filtered.length > 1
      ? filtered.length + ' Fahrten ' + type + ' ' + number + ' an diesem Tag gefunden – ' +
        'gezeigt wird die Fahrt mit Abfahrtstag ' + first.serviceDate +
        '. Von/Bis eingrenzen, falls eine andere gemeint ist.'
      : null;
    return summarize(type + ' ' + number, date, first.serviceDate, first.stops, from, to, note);
  }

  /** Epoch-Minuten -> "HH:MM" (+ Tageshinweis relativ zum Reisedatum). */
  function formatEpochMinutes(epochMin, travelDate) {
    if (epochMin == null) return null;
    var d = new Date(epochMin * 60000);
    var iso = d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate());
    var time = pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes());
    if (iso === travelDate) return time;
    var diff = Math.round((epochMinutesOfDate(iso) - epochMinutesOfDate(travelDate)) / 1440);
    return time + ' (' + (diff > 0 ? '+' : '') + diff + ' Tag' + (Math.abs(diff) === 1 ? '' : 'e') + ')';
  }

  var api = {
    normalize: normalize, stationMatches: stationMatches,
    prevMonthOf: prevMonthOf, epochMinutesOfDate: epochMinutesOfDate,
    addOneYear: addOneYear, formatGermanDate: formatGermanDate,
    todayIso: todayIso, monthRangeText: monthRangeText,
    summarize: summarize, findRidesInDb: findRidesInDb,
    checkTicket: checkTicket, formatEpochMinutes: formatEpochMinutes
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.ZuglordCore = api;
})(typeof window !== 'undefined' ? window : globalThis);

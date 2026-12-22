/*
 * Zuglord Historie – Web-Version (statisch, kein eigener Server).
 *
 * Die Web-App liegt auf dem Update-Server in einem Unterordner (app/),
 * index.json und die Monatspakete month-YYYY-MM.db.gz liegen eine Ebene
 * darüber im Root – dieselben Dateien, die auch die Android-App nutzt.
 * Geladen wird nur das Monatspaket des geprüften Reisedatums (plus ggf.
 * Vormonat für Nachtfahrten); es wird in der Cache API zwischengespeichert,
 * Folgeprüfungen laufen offline und schnell. Abfrage per sql.js (WASM).
 */
(function () {
  'use strict';
  var Core = window.ZuglordCore;
  var DATA_BASE = new URL('..', window.location.href); // Root des Update-Servers
  var PACKAGE_CACHE = 'zuglord-monatspakete-v1';

  var $ = function (id) { return document.getElementById(id); };
  var els = {
    main: $('view-main'), settings: $('view-settings'),
    date: $('input-date'), type: $('input-type'), number: $('input-number'),
    from: $('input-from'), to: $('input-to'),
    form: $('check-form'), checkBtn: $('btn-check'),
    status: $('status'), verdict: $('verdict'),
    stopsBtn: $('btn-stops'), stops: $('stops'),
    coverageMain: $('coverage-main'), coverageSettings: $('coverage-settings'),
    cacheInfo: $('cache-info'),
    scanBtn: $('btn-scan'), scanView: $('view-scan'),
    scanVideo: $('scan-video'), scanStatus: $('scan-status')
  };

  var indexData = null;      // Inhalt von ../index.json
  var sqlPromise = null;     // sql.js-Initialisierung (lazy)
  var openDbs = {};          // Monat -> sql.js-Database (im Speicher)
  var stopsVisible = false;

  /* ---------- kleine Helfer ---------- */

  function setStatus(text, kind) {
    els.status.textContent = text || '';
    els.status.className = 'status' + (kind ? ' ' + kind : '');
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function mb(bytes) { return (bytes / 1048576).toFixed(1).replace('.', ',') + ' MB'; }

  /* ---------- Index + Monatspakete ---------- */

  async function loadIndex() {
    if (indexData) return indexData;
    var url = new URL('index.json', DATA_BASE).href;
    try {
      // Netzwerk zuerst (neue Monate), Cache als Offline-Rückfall
      var resp = await fetch(url, { cache: 'no-cache' });
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      var cache = await caches.open(PACKAGE_CACHE);
      cache.put(url, resp.clone());
      indexData = await resp.json();
    } catch (e) {
      var cached = await caches.match(url);
      if (!cached) {
        throw new Error('Datenverzeichnis (index.json) konnte nicht geladen werden. ' +
          'Bitte Internetverbindung prüfen.');
      }
      indexData = await cached.json();
    }
    return indexData;
  }

  function packageFor(month) {
    if (!indexData || !indexData.packages) return null;
    for (var i = 0; i < indexData.packages.length; i++) {
      if (indexData.packages[i].month === month) return indexData.packages[i];
    }
    return null;
  }

  function coveredMonths() {
    return indexData && indexData.packages
      ? indexData.packages.map(function (p) { return p.month; }) : [];
  }

  async function gunzip(buffer) {
    if (typeof DecompressionStream !== 'undefined') {
      try {
        var stream = new Blob([buffer]).stream()
          .pipeThrough(new DecompressionStream('gzip'));
        return new Uint8Array(await new Response(stream).arrayBuffer());
      } catch (e) { /* weiter mit pako */ }
    }
    return window.pako.ungzip(new Uint8Array(buffer));
  }

  function initSql() {
    if (!sqlPromise) {
      sqlPromise = window.initSqlJs({
        locateFile: function (file) { return 'vendor/' + file; }
      });
    }
    return sqlPromise;
  }

  /** Monatspaket laden (Cache API), entpacken, als SQLite öffnen. */
  async function openMonth(month, onProgress) {
    if (openDbs[month]) return openDbs[month];
    var pkg = packageFor(month);
    if (!pkg) return null;
    var url = new URL(pkg.file, DATA_BASE).href;
    var cache = await caches.open(PACKAGE_CACHE);
    var resp = await cache.match(url);
    var fromCache = !!resp;
    if (!resp) {
      if (onProgress) onProgress('Lade Monatspaket ' + month + ' (' + mb(pkg.size) + ') …');
      resp = await fetch(url);
      if (!resp.ok) throw new Error('Monatspaket ' + month + ' konnte nicht geladen werden (HTTP ' + resp.status + ').');
      cache.put(url, resp.clone());
    }
    var gz = await resp.arrayBuffer();
    var raw = await gunzip(gz);
    var SQL = await initSql();
    var db = new SQL.Database(raw);
    openDbs[month] = db;
    db._fromCache = fromCache;
    return db;
  }

  /* ---------- Prüfung ---------- */

  async function check() {
    var date = els.date.value.trim();
    var type = els.type.value;
    var number = els.number.value.trim();
    var from = els.from.value.trim();
    var to = els.to.value.trim();

    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return setStatus('Bitte ein Reisedatum wählen.', 'error');
    }
    if (!number || !/^\d+$/.test(number)) {
      return setStatus('Bitte eine Zugnummer eintragen, z. B. 1021.', 'error');
    }
    try {
      localStorage.setItem('zuglord-last', JSON.stringify(
        { date: date, type: type, number: number, from: from, to: to }));
    } catch (e) { /* privater Modus */ }

    els.checkBtn.disabled = true;
    els.verdict.innerHTML = '';
    els.stops.innerHTML = '';
    els.stops.classList.add('hidden');
    els.stopsBtn.classList.add('hidden');
    stopsVisible = false;
    els.stopsBtn.textContent = '🚉 Alle Halte anzeigen';
    var started = performance.now();

    try {
      setStatus('Prüfe ' + type + ' ' + number + ' am ' + Core.formatGermanDate(date) + ' …');
      await loadIndex();
      var month = date.slice(0, 7);
      // Vormonat nur am Monatsersten nötig (Nachtfahrt vom Vortag),
      // sonst reicht ein Paket – spart ca. 3–4 MB Download.
      var wanted = date.slice(8, 10) === '01'
        ? [month, Core.prevMonthOf(date)] : [month];
      var months = wanted.filter(function (m) { return packageFor(m); });
      if (!months.length) {
        throw new Error('Das Reisedatum ' + Core.formatGermanDate(date) +
          ' liegt außerhalb der Abdeckung. Abgedeckt ist ' +
          Core.monthRangeText(coveredMonths()) +
          '. Der aktuelle Monat erscheint erst nach Monatsende in den historischen Daten.');
      }
      var dbs = [];
      for (var i = 0; i < months.length; i++) {
        dbs.push(await openMonth(months[i], function (t) { setStatus(t); }));
      }
      var result = Core.checkTicket(dbs, type, number, date, from, to);
      var elapsed = Math.max(1, Math.round(performance.now() - started));
      var fromCache = dbs.every(function (d) { return d._fromCache; });
      setStatus(result.train + ' am ' + date + ' · ' +
        (fromCache ? 'aus Zwischenspeicher' : 'online geladen') + ' · ' + elapsed + ' ms' +
        (result.serviceDate !== date ? ' · Fahrt ab ' + result.serviceDate : ''), 'ok');
      renderVerdict(result, date);
    } catch (e) {
      setStatus(e.message || 'Abfrage fehlgeschlagen.', 'error');
    } finally {
      els.checkBtn.disabled = false;
    }
  }

  function renderVerdict(result, travelDate) {
    var html = '';
    html += '<div class="verdict-box ' + (result.aufgehoben ? 'aufgehoben' : 'nicht') + '">' +
      (result.aufgehoben
        ? '✅ Zugbindung war<br>AUFGEHOBEN'
        : '❌ Zugbindung war<br>NICHT aufgehoben') + '</div>';

    if (result.aufgehoben) {
      var validUntil = Core.addOneYear(travelDate);
      var expired = Core.todayIso() > validUntil;
      html += '<p class="validity ' + (expired ? 'expired' : 'ok') + '">' +
        'Ungenutzt gültig bis ' + Core.formatGermanDate(validUntil) + '<br>' +
        '(Reisedatum + 1 Jahr) – ' + (expired ? '⛔ VERFALLEN' : '✅ noch gültig') + '</p>';
    } else {
      html += '<p class="validity none">Keine 1-Jahres-Gültigkeit aus ' +
        'aufgehobener Zugbindung ableitbar.</p>';
    }

    html += '<ul class="gruende">' + result.gruende.map(function (g) {
      return '<li>' + esc(g) + '</li>';
    }).join('') + '</ul>';

    html += '<p class="facts">Zugausfall: ' + (result.zugausfall ? 'ja' : 'nein') +
      ' · Größte Verspätung: ' +
      (result.maxDelay != null ? '+' + result.maxDelay + ' Min' : '–') +
      (result.maxDelayStation ? ' (' + esc(result.maxDelayStation) + ')' : '') +
      '<br>Verspätung am Ziel (' + esc(result.destination) + '): ' +
      (result.arrivalDelay != null ? '+' + result.arrivalDelay + ' Min' : '–') + '</p>';

    if (result.note) html += '<p class="note">ℹ️ ' + esc(result.note) + '</p>';
    html += '<p class="disclaimer">Prüfungshilfe nach der 1-Jahr-Regel – ' +
      'keine offizielle DB-Auskunft. Historisch zählt die tatsächliche ' +
      'Verspätung am Ziel.</p>';
    els.verdict.innerHTML = html;

    renderStops(result, travelDate);
    // Halte direkt aufgeklappt zeigen – der Platz oben ist frei,
    // der Knopf dient nur noch zum Ausblenden.
    stopsVisible = true;
    els.stops.classList.remove('hidden');
    els.stopsBtn.textContent = '🚉 Halte ausblenden';
    els.stopsBtn.classList.remove('hidden');
  }

  function renderStops(result, travelDate) {
    els.stops.innerHTML = '<h3 class="stops-title">Alle Halte (' +
      result.stops.length + ')</h3>' + result.stops.map(function (stop) {
      var delay = stop.delayMin;
      var cls = stop.canceled ? 'canceled'
        : delay == null ? '' : delay >= 20 ? 'late20' : delay >= 6 ? 'late6' : 'ontime';
      var times = [];
      var arrPlan = Core.formatEpochMinutes(stop.arrPlanMin, travelDate);
      if (arrPlan) {
        var arrActual = stop.arrDelay != null && stop.arrPlanMin != null
          ? Core.formatEpochMinutes(stop.arrPlanMin + stop.arrDelay, travelDate) : null;
        times.push('Ankunft ' + arrPlan + (arrActual && arrActual !== arrPlan ? ' → ' + arrActual : ''));
      }
      var depPlan = Core.formatEpochMinutes(stop.depPlanMin, travelDate);
      if (depPlan) {
        var depActual = stop.depDelay != null && stop.depPlanMin != null
          ? Core.formatEpochMinutes(stop.depPlanMin + stop.depDelay, travelDate) : null;
        times.push('Abfahrt ' + depPlan + (depActual && depActual !== depPlan ? ' → ' + depActual : ''));
      }
      var delayText = stop.canceled ? 'Halt ausgefallen'
        : delay == null ? 'Verspätung unbekannt'
        : delay <= 0 ? 'pünktlich' : '+' + delay + ' Min Verspätung';
      var delayCls = stop.canceled || (delay != null && delay >= 20) ? 'bad'
        : delay != null && delay >= 6 ? 'mid' : 'good';
      return '<div class="stop ' + cls + '">' +
        '<div class="name">' + esc(stop.station) +
        (stop.canceled ? ' <span class="ausfall">❌ AUSFALL</span>' : '') + '</div>' +
        (times.length ? '<div class="times">' + esc(times.join(' · ')) + '</div>' : '') +
        '<div class="delay ' + delayCls + '">' + esc(delayText) + '</div></div>';
    }).join('');
  }

  /* ---------- Ticket-Scan (Kamera + ZXing, lazy geladen) ---------- */

  var scanStream = null, scanTimer = null, zxingPromise = null;

  function loadZxing() {
    if (window.ZXing) return Promise.resolve(window.ZXing);
    if (!zxingPromise) {
      zxingPromise = new Promise(function (resolve, reject) {
        var s = document.createElement('script');
        s.src = 'vendor/zxing-library.min.js';
        s.onload = function () { resolve(window.ZXing); };
        s.onerror = function () { reject(new Error('Scanner konnte nicht geladen werden.')); };
        document.head.appendChild(s);
      });
    }
    return zxingPromise;
  }

  async function startScan() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setStatus('Kamera-Scan ist in diesem Browser nicht verfügbar ' +
        '(Kamera braucht HTTPS und einen aktuellen Browser). ' +
        'Bitte die Daten von Hand eintragen.', 'error');
      return;
    }
    els.scanView.classList.remove('hidden');
    els.scanStatus.textContent = 'Kamera wird gestartet …';
    try {
      var ZXing = await loadZxing();
      scanStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment' }, audio: false
      });
      els.scanVideo.srcObject = scanStream;
      await els.scanVideo.play();
      els.scanStatus.textContent = '';
      scanLoop(ZXing);
    } catch (e) {
      stopScan();
      setStatus('Kamera konnte nicht gestartet werden (' +
        (e && e.name === 'NotAllowedError'
          ? 'Zugriff verweigert – bitte Kamera-Erlaubnis erteilen'
          : (e.message || e.name || 'Fehler')) +
        '). Bitte die Daten von Hand eintragen.', 'error');
    }
  }

  function scanLoop(ZXing) {
    var reader = new ZXing.AztecCodeReader();
    var canvas = document.createElement('canvas');
    var ctx = canvas.getContext('2d', { willReadFrequently: true });
    var busy = false;

    scanTimer = setInterval(async function () {
      if (busy || !scanStream) return;
      var v = els.scanVideo;
      if (!v.videoWidth) return;
      busy = true;
      try {
        // Mitte des Bildes in voller Auflösung auswerten (Aztec ist dicht)
        var size = Math.min(v.videoWidth, v.videoHeight);
        canvas.width = size; canvas.height = size;
        ctx.drawImage(v, (v.videoWidth - size) / 2, (v.videoHeight - size) / 2,
          size, size, 0, 0, size, size);
        var source = new ZXing.HTMLCanvasElementLuminanceSource(canvas);
        var bitmap = new ZXing.BinaryBitmap(new ZXing.HybridBinarizer(source));
        var result = reader.decode(bitmap);
        var raw = result.getRawBytes ? result.getRawBytes() : result.rawBytes;
        var bytes = raw && raw.length ? new Uint8Array(raw)
          : new TextEncoder().encode(result.getText());
        await handleScannedTicket(bytes);
      } catch (e) {
        if (e && e.name === 'TicketParseException') {
          els.scanStatus.textContent = e.message;
        }
        // NotFound/Checksum/Format: einfach weiter scannen
      } finally {
        busy = false;
      }
    }, 250);
  }

  async function handleScannedTicket(bytes) {
    var data = await window.ZuglordTicketParser.parseTicket(bytes);
    stopScan();
    // Alle Felder aus dem Scan übernehmen oder leeren – alte Werte
    // (z. B. ICE 1021) dürfen nicht stehen bleiben.
    els.date.value = data.date || '';
    if (data.trainType) els.type.value = data.trainType;
    els.number.value = data.trainNumber || '';
    els.from.value = data.from || '';
    els.to.value = data.to || '';
    var missing = [];
    if (!data.date) missing.push('Reisedatum');
    if (!data.trainType) missing.push('Zugtyp');
    if (!data.trainNumber && !data.bindingLifted) missing.push('Zugnummer (Ticket ohne Zugbindung?)');
    if (!data.from) missing.push('Von');
    if (!data.to) missing.push('Bis/Ziel');
    setStatus('Ticket gelesen – bitte Felder prüfen und dann „Ticket prüfen“ tippen.' +
      (missing.length ? ' Nicht im Code gefunden: ' + missing.join(', ') + ' – bitte ergänzen.' : '') +
      (data.note ? ' ' + data.note : ''), 'ok');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function stopScan() {
    if (scanTimer) { clearInterval(scanTimer); scanTimer = null; }
    if (scanStream) {
      scanStream.getTracks().forEach(function (t) { t.stop(); });
      scanStream = null;
    }
    els.scanVideo.srcObject = null;
    els.scanView.classList.add('hidden');
  }

  /* ---------- Einstellungen / Cache ---------- */

  async function refreshCoverage() {
    try {
      await loadIndex();
      var text = 'Abgedeckt: ' + Core.monthRangeText(coveredMonths()) +
        ' (historische Daten, nur ICE/IC/EC).';
      els.coverageMain.textContent = text;
      els.coverageSettings.textContent = text;
    } catch (e) {
      els.coverageMain.textContent = '';
      els.coverageSettings.textContent = e.message;
    }
  }

  async function refreshCacheInfo() {
    try {
      var cache = await caches.open(PACKAGE_CACHE);
      var keys = await cache.keys();
      var months = keys.map(function (r) { return r.url; })
        .filter(function (u) { return /month-\d{4}-\d{2}\.db\.gz$/.test(u); })
        .map(function (u) { return u.match(/month-(\d{4}-\d{2})/)[1]; })
        .sort();
      var sizeText = '';
      if (navigator.storage && navigator.storage.estimate) {
        var est = await navigator.storage.estimate();
        if (est.usage) sizeText = ' Belegt ca. ' + mb(est.usage) + '.';
      }
      els.cacheInfo.textContent = months.length
        ? 'Zwischengespeicherte Monatspakete: ' + months.join(', ') + '.' + sizeText
        : 'Noch keine Monatspakete zwischengespeichert.' + sizeText;
    } catch (e) {
      els.cacheInfo.textContent = 'Zwischenspeicher nicht verfügbar.';
    }
  }

  async function clearCache() {
    await caches.delete(PACKAGE_CACHE);
    Object.keys(openDbs).forEach(function (m) { try { openDbs[m].close(); } catch (e) {} });
    openDbs = {};
    indexData = null;
    await refreshCacheInfo();
    await refreshCoverage();
    setStatus('Zwischenspeicher geleert. Monatspakete werden bei der nächsten Prüfung neu geladen.', 'ok');
  }

  function showSettings(show) {
    els.main.classList.toggle('hidden', show);
    els.settings.classList.toggle('hidden', !show);
    els.scanBtn.classList.toggle('hidden', show);
    window.scrollTo(0, 0);
    if (show) { refreshCoverage(); refreshCacheInfo(); }
  }

  /* ---------- Start ---------- */

  function restoreLast() {
    try {
      var last = JSON.parse(localStorage.getItem('zuglord-last') || 'null');
      if (last) {
        if (last.date) els.date.value = last.date;
        if (last.type) els.type.value = last.type;
        if (last.number) els.number.value = last.number;
        if (last.from) els.from.value = last.from;
        if (last.to) els.to.value = last.to;
        return;
      }
    } catch (e) { /* ignorieren */ }
    els.date.value = '2026-02-04';
    els.number.value = '1021';
    els.from.value = 'Köln';
    els.to.value = 'Nürnberg';
  }

  els.form.addEventListener('submit', function (ev) {
    ev.preventDefault();
    check();
  });
  els.stopsBtn.addEventListener('click', function () {
    stopsVisible = !stopsVisible;
    els.stops.classList.toggle('hidden', !stopsVisible);
    els.stopsBtn.textContent = stopsVisible
      ? '🚉 Halte ausblenden' : '🚉 Alle Halte anzeigen';
  });
  els.scanBtn.addEventListener('click', startScan);
  $('btn-scan-close').addEventListener('click', stopScan);
  $('btn-settings').addEventListener('click', function () { showSettings(true); });
  $('btn-back').addEventListener('click', function () { showSettings(false); });
  $('btn-clear-cache').addEventListener('click', clearCache);

  restoreLast();
  // Deep-Link: ?date=2026-02-04&type=ICE&number=1021&from=Köln&to=Nürnberg&check=1
  var params = new URLSearchParams(window.location.search);
  if (params.get('date')) els.date.value = params.get('date');
  if (params.get('type')) els.type.value = params.get('type');
  if (params.get('number')) els.number.value = params.get('number');
  if (params.get('from')) els.from.value = params.get('from');
  if (params.get('to')) els.to.value = params.get('to');
  refreshCoverage();
  if (params.get('check') === '1') check();
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').catch(function () { /* optional */ });
  }
})();

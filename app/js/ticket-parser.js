/*
 * Parser für DB-Ticket-Barcodes nach UIC 918.3 ("#UT"-Hülle).
 * 1:1-Portierung von android-app/.../TicketParser.kt.
 *
 * Aufbau: "#UT" + Version "01"/"02" + RICS-Code + Schlüssel-ID +
 * Signatur (50/64 Bytes) + 4 Bytes Länge + zlib-komprimierte Container
 * (6 Bytes ID + 2 Bytes Version + 4 Bytes Gesamtlänge + Nutzdaten).
 * Ausgewertet: "0080BL" (S015 von, S016 bis, S021 Strecke/Zug,
 * S031 gültig ab) und "U_TLAY" (Ticket-Text) als Rückfallquelle.
 *
 * Die Signatur wird NICHT geprüft – nur Reisedaten zum Vorbefüllen.
 * Nichts wird gespeichert oder gesendet. U_FLEX (UIC 918.9) im Container und dynamische DOSIPAS-Codes
 * werden ebenfalls gelesen (uper.js/fcb-schemas.js).
 */
(function (global) {
  'use strict';

  function TicketParseException(message) {
    var e = new Error(message);
    e.name = 'TicketParseException';
    return e;
  }

  function ascii(data, from, to) {
    var s = '';
    for (var i = from; i < to && i < data.length; i++) s += String.fromCharCode(data[i]);
    return s;
  }

  function utf8(data, from, length) {
    var slice = data.subarray(from, from + length);
    if (typeof TextDecoder !== 'undefined') {
      return new TextDecoder('utf-8').decode(slice).trim();
    }
    // Node-Fallback
    return Buffer.from(slice).toString('utf8').trim();
  }

  /** zlib entpacken: DecompressionStream, sonst pako (vendor). */
  async function defaultInflate(data) {
    if (typeof DecompressionStream !== 'undefined') {
      try {
        var stream = new Blob([data]).stream()
          .pipeThrough(new DecompressionStream('deflate'));
        var buf = await new Response(stream).arrayBuffer();
        return new Uint8Array(buf);
      } catch (e) { /* weiter mit pako */ }
    }
    if (global.pako && global.pako.inflate) {
      return global.pako.inflate(data);
    }
    throw TicketParseException('Ticketdaten konnten nicht entpackt werden.');
  }

  function parseContainers(data) {
    var result = [];
    var offset = 0;
    while (offset + 12 <= data.length) {
      var id = ascii(data, offset, offset + 6);
      var version = ascii(data, offset + 6, offset + 8);
      var length = parseInt(ascii(data, offset + 8, offset + 12), 10);
      if (isNaN(length) || length < 12 || offset + length > data.length) break;
      result.push({ id: id, version: version, body: data.subarray(offset + 12, offset + length) });
      offset += length;
    }
    return result;
  }

  function parseDbSBlocks(body, version) {
    var result = {};
    if (body.length < 3) return result;
    var aLength = version === '02' ? 46 : 26;
    var auftragCount = parseInt(ascii(body, 2, 3), 10);
    if (isNaN(auftragCount)) return result;
    var offset = 3 + auftragCount * aLength;
    if (offset + 2 > body.length) return result;
    var sCount = parseInt(ascii(body, offset, offset + 2), 10);
    if (isNaN(sCount)) return result;
    offset += 2;
    for (var i = 0; i < sCount; i++) {
      if (offset + 8 > body.length) return result;
      var type = ascii(body, offset, offset + 4);
      var length = parseInt(ascii(body, offset + 4, offset + 8), 10);
      if (isNaN(length) || length < 0 || offset + 8 + length > body.length) return result;
      var value = utf8(body, offset + 8, length);
      if (type.charAt(0) === 'S' && !(type in result)) result[type] = value;
      offset += 8 + length;
    }
    return result;
  }

  function parseTlayTexts(body) {
    var texts = [];
    if (body.length < 8) return texts;
    var count = parseInt(ascii(body, 4, 8), 10);
    if (isNaN(count)) return texts;
    var offset = 8;
    for (var i = 0; i < count; i++) {
      if (offset + 13 > body.length) return texts;
      var length = parseInt(ascii(body, offset + 9, offset + 13), 10);
      if (isNaN(length) || length < 0 || offset + 13 + length > body.length) return texts;
      texts.push(utf8(body, offset + 13, length));
      offset += 13 + length;
    }
    return texts;
  }

  function germanDateToIso(value) {
    if (!value) return null;
    var m = /(\d{2})\.(\d{2})\.(\d{4})/.exec(value);
    return m ? m[3] + '-' + m[2] + '-' + m[1] : null;
  }

  function cleanStation(value) {
    if (!value) return null;
    var cleaned = value.trim().replace(/\+[Cc]ity$/, '').trim();
    return cleaned || null;
  }


  // ---------- U_FLEX (UIC 918.9) / DOSIPAS ----------
  // Decoder + Schemata: js/uper.js + js/fcb-schemas.js (ticketish, MIT).
  function fcbSchema(version) {
    var schemas = global.ZuglordFcbSchemas;
    if (!schemas) return null;
    if (version === 1 || version === 13) return schemas.fcb1;
    if (version === 2) return schemas.fcb2;
    if (version === 3) return schemas.fcb3;
    return null;
  }

  function isoFromIssuing(issuing, dayOffset) {
    if (!issuing || !issuing.issuingYear || issuing.issuingDay == null ||
        dayOffset == null) return null;
    var d = new Date(Date.UTC(issuing.issuingYear, 0, issuing.issuingDay));
    d.setUTCDate(d.getUTCDate() + dayOffset);
    return d.toISOString().slice(0, 10);
  }

// ---------- Teilstrecken (Legs) ----------
  // Ein Leg: {type, number, from, to, date, local}
  // Fernverkehr = ICE/IC/EC mit Nummer. Nahverkehr (S-Bahn/RE/RB/NV)
  // wird nur als Hinweis vermerkt, nie als Prüfstrecke eingetragen.
  var FV_TYPES = { ICE: 1, IC: 1, EC: 1, ECE: 1 };

  function normType(t) {
    if (!t) return null;
    t = String(t).toUpperCase().trim();
    if (t === 'ECE') return 'EC';
    return FV_TYPES[t] ? t : null;
  }

  /** "IC2166" / "IC 2166" / "2166" / "IC" -> {type, number} */
  function parseTrainRef(ref, numFallback, typeHint) {
    var type = null, number = null;
    if (ref != null && String(ref).trim() !== '') {
      var m = /^\s*(ICE|ECE|IC|EC|RJ|NJ)?\s*-?\s*(\d{1,5})?\s*$/i
        .exec(String(ref).trim());
      if (m && (m[1] || m[2])) {
        type = normType(m[1]);
        number = m[2] || null;
      } else {
        var m2 = /\b(ICE|ECE|IC|EC)\s?-?\s?(\d{1,5})\b/i.exec(String(ref));
        if (m2) { type = normType(m2[1]); number = m2[2]; }
      }
    }
    if (!number && numFallback != null && String(numFallback).trim() !== '')
      number = String(numFallback).trim();
    if (!type) type = normType(typeHint);
    return { type: type, number: number };
  }

  /** Produkthinweis wie "IC Fahrkarte" / "ICE Fahrkarte" -> Typ. */
  function typeHintFromProduct(product) {
    if (!product) return null;
    var m = /^\s*(ICE|ECE|IC|EC)\b/i.exec(String(product));
    return m ? normType(m[1]) : null;
  }

  function legFromLink(link, issuing, typeHint) {
    if (!link) return null;
    var ref = parseTrainRef(link.trainIA5, link.trainNum, typeHint);
    return {
      type: ref.type, number: ref.number,
      from: cleanStation(link.fromStationNameUTF8 || link.fromStationIA5),
      to: cleanStation(link.toStationNameUTF8 || link.toStationIA5),
      date: isoFromIssuing(issuing, link.travelDate),
      local: false
    };
  }

  /**
   * Reisedaten aus dekodiertem U_FLEX ziehen. Sucht rekursiv im ganzen
   * Dokument nach trainLinks und Reservierungen (auch in
   * returnDescription/includedAddOns/extension), damit Teilstrecken
   * nicht verloren gehen, wenn sie nicht direkt in validRegion stehen.
   */
  function extractFlex(ticket) {
    var out = { date: null, from: null, to: null, texts: [], legs: [],
                typeHint: null, localLeg: false, viaCodes: [] };
    if (!ticket) return out;
    var issuing = ticket.issuingDetail || {};

    function addLeg(leg) {
      if (!leg) return;
      var dup = out.legs.some(function (l) {
        return l.type === leg.type && l.number === leg.number &&
          l.from === leg.from && l.to === leg.to && l.date === leg.date;
      });
      if (!dup) out.legs.push(leg);
    }

    function walk(node, depth) {
      if (!node || typeof node !== 'object' || depth > 12) return;
      if (Array.isArray(node)) {
        node.forEach(function (n) { walk(n, depth + 1); });
        return;
      }
      if (node.__choice__ === 'trainLink' && node.value) {
        addLeg(legFromLink(node.value, issuing, out.typeHint));
        return; // Wert nicht noch als Reservierung doppelt zählen
      }
      if (node.__choice__ === 'zones' || node.__choice__ === 'lines') {
        out.localLeg = true; // Verbund-/Nahverkehrs-Gültigkeit
      }
      if (node.__choice__ === 'viaStations' && node.value) {
        (function collectVia(n) {
          if (!n || typeof n !== 'object') return;
          if (Array.isArray(n)) { n.forEach(collectVia); return; }
          if (n.stationIA5) out.viaCodes.push(String(n.stationIA5).trim());
          collectVia(n.route);
        })(node.value);
      }
      // Relevante Textwerte (Zugbindung/Via) einsammeln,
      // ohne Personendaten zu übernehmen
      Object.keys(node).forEach(function (k) {
        var v = node[k];
        if (typeof v === 'string' && v.length >= 4 && v.length <= 300 &&
            !/passenger|holder/i.test(k) &&
            /zugbindung|\bvia\b/i.test(v) &&
            out.texts.indexOf(v) < 0) out.texts.push(v);
      });
      // Reservierung oder sonstiges Objekt mit Zug + Strecke
      if ((node.trainIA5 != null || node.trainNum != null) &&
          (node.serviceBrandAbrUTF8 || node.departureTime != null) &&
          node.__choice__ == null) {
        var ref = parseTrainRef(node.trainIA5, node.trainNum,
          node.serviceBrandAbrUTF8 || node.serviceBrandNameUTF8);
        if (ref.number) addLeg({
          type: ref.type, number: ref.number,
          from: cleanStation(node.fromStationNameUTF8 || node.fromStationIA5),
          to: cleanStation(node.toStationNameUTF8 || node.toStationIA5),
          date: isoFromIssuing(issuing, node.departureDate),
          local: false
        });
      }
      Object.keys(node).forEach(function (k) { walk(node[k], depth + 1); });
    }

    (ticket.transportDocument || []).forEach(function (doc) {
      var t = doc && doc.ticket;
      if (!t || !t.value) return;
      var v = t.value;
      if (v.fromStationNameUTF8 && !out.from)
        out.from = cleanStation(v.fromStationNameUTF8);
      if (v.toStationNameUTF8 && !out.to)
        out.to = cleanStation(v.toStationNameUTF8);
      if (!out.date && v.validFromDay != null)
        out.date = isoFromIssuing(issuing, v.validFromDay);
      if (!out.typeHint) out.typeHint = typeHintFromProduct(v.productIdIA5);
      if (v.validRegionDesc) out.texts.push(v.validRegionDesc);
      if (v.productIdIA5) out.texts.push(v.productIdIA5);
      if (v.infoText) out.texts.push(String(v.infoText));
    });
    walk(ticket.transportDocument || [], 0);
    // Legs ohne Typ mit Produkthinweis ergänzen (z. B. nur trainNum)
    out.legs.forEach(function (l) { if (!l.type) l.type = out.typeHint; });
    return out;
  }

  function parseFlexRecord(version, body) {
    var schema = fcbSchema(version);
    if (!schema || !global.ZuglordUper) return null;
    try {
      return extractFlex(global.ZuglordUper.decodeUper(schema, body));
    } catch (e) { return null; }
  }

  /** DOSIPAS (dynamischer Code, z. B. DB Navigator): Header + FCB-Daten. */
  function parseDosipas(data) {
    var schemas = global.ZuglordFcbSchemas;
    if (!schemas || !global.ZuglordUper) return null;
    var versions = [2, 1];
    for (var i = 0; i < versions.length; i++) {
      try {
        var header = global.ZuglordUper.decodeUper(
          schemas['header' + versions[i]], data);
        if (!header || header.format !== 'U' + versions[i]) continue;
        var l2 = header.level2SignedData || {};
        var l1 = l2.level1Data || {};
        var records = (l1.dataSequence || []).slice();
        if (l2.level2Data) records.push(l2.level2Data);
        for (var j = 0; j < records.length; j++) {
          var m = /^FCB(\d+)$/.exec(records[j].dataFormat || '');
          if (m) {
            var flex = parseFlexRecord(parseInt(m[1], 10), records[j].data);
            if (flex) return flex;
          }
        }
        return { date: null, from: null, to: null, texts: [], legs: [], dosipas: true };
      } catch (e) { /* nächste Header-Version versuchen */ }
    }
    return null;
  }

/**
   * Teilstrecken aus Texten ziehen (0080BL S021, U_TLAY), z. B.
   * "IC2166 Nürnberg - Pforzheim", "Nürnberg - Pforzheim IC 2166",
   * "NV*N-Hbf 12:34 IC2166" (NV = Nahverkehr vor/nach Fernverkehr).
   */
  function legsFromTexts(texts) {
    var legs = [], localLeg = false;
    texts.forEach(function (line) {
      var segments = String(line).split(/[;|\n]/);
      segments.forEach(function (seg) {
        var s = seg.trim();
        if (!s) return;
        if (/\bNV\b|Nahverkehr|S-Bahn|\bS\s?\d{1,2}\b|\bRE\s?\d|\bRB\s?\d/i.test(s) &&
            !/\b(ICE|ECE|IC|EC)\s?-?\s?\d/i.test(s)) {
          localLeg = true;
        }
        if (/^NV\b/i.test(s) || /\bNV\s*\*/i.test(s)) localLeg = true;
        var m = /\b(ICE|ECE|IC|EC)\s?-?\s?(\d{1,5})\b/i.exec(s);
        if (!m) return;
        var leg = { type: normType(m[1]), number: m[2],
                    from: null, to: null, date: null, local: false };
        var rest = (s.slice(0, m.index) + ' ' +
                    s.slice(m.index + m[0].length)).trim();
        rest = rest.replace(/\bNV\b\s*\*?/i, '').trim();
        var route = /^(.+?)\s*(?:-|–|—|>|→|nach)\s*(.+)$/i.exec(rest);
        if (route && !/^\d{1,2}:\d{2}/.test(route[1].trim())) {
          leg.from = cleanStation(route[1].replace(/\d{1,2}:\d{2}\s*$/, ''));
          leg.to = cleanStation(route[2].replace(/^\d{1,2}:\d{2}\s*/, ''));
          // Nur echte Stationsnamen (keine Kürzel/Zeiten wie "F-Flugh 14:09")
          var nameOk = function (x) {
            return x && x.length >= 3 && !/\d/.test(x) &&
              /^[A-Za-zÄÖÜäöüß]/.test(x);
          };
          if (!nameOk(leg.from) || !nameOk(leg.to)) {
            leg.from = null; leg.to = null;
          }
        }
        var dup = legs.some(function (l) {
          return l.type === leg.type && l.number === leg.number &&
            l.from === leg.from && l.to === leg.to;
        });
        if (!dup) legs.push(leg);
      });
    });
    return { legs: legs, localLeg: localLeg };
  }


  /** Sichere Zuordnung von Via-Kürzeln (DB-Streckenkürzel). Nur
   *  eindeutige Fälle; unbekannte Kürzel werden nicht geraten. */
  var VIA_STATIONS = { PF: 'Pforzheim Hbf' };

  function bindingLiftedIn(texts) {
    return texts.some(function (t) {
      return /zugbindung\s*:?\s*(ist\s+)?aufgehoben|aufgehobene\s+zugbindung/i
        .test(t);
    });
  }

  /** Letztes Kürzel einer Via-Angabe, z. B. "Via: <1080> (AA*SGM*…)*VAI*PF". */
  function viaCodesFromTexts(texts) {
    var codes = [];
    texts.forEach(function (line) {
      var m = /\bvia\b\s*:?\s*(.+)$/i.exec(String(line));
      if (!m) return;
      var tokens = m[1].toUpperCase().split(/[^A-ZÄÖÜ0-9]+/)
        .filter(function (t) {
          return t.length >= 1 && t.length <= 6 && /[A-ZÄÖÜ]/.test(t);
        });
      if (tokens.length) codes.push(tokens[tokens.length - 1]);
    });
    return codes;
  }

  function finishTicket(date, from, to, texts, formatName, extra) {
    extra = extra || {};
    var legs = (extra.legs || []).slice();
    var fromTexts = legsFromTexts(texts);
    fromTexts.legs.forEach(function (l) {
      var existing = legs.filter(function (x) {
        return x.number === l.number &&
          (x.type === l.type || !x.type || !l.type);
      })[0];
      if (existing) {
        if (!existing.type) existing.type = l.type;
        if (!existing.from) existing.from = l.from;
        if (!existing.to) existing.to = l.to;
      } else legs.push(l);
    });
    var localLeg = !!(extra.localLeg || fromTexts.localLeg);
    var fvLegs = legs.filter(function (l) { return l.type && l.number; });
    var chosen = fvLegs[0] || null;
    var trainType = chosen ? chosen.type : (extra.typeHint || null);
    var trainNumber = chosen ? chosen.number : null;
    if (chosen) {
      if (chosen.date) date = chosen.date;
      // Fernverkehrs-Teilstrecke statt Gesamtstrecke eintragen
      if (chosen.from) from = chosen.from;
      if (chosen.to) to = chosen.to;
    }
    var bindingLifted = bindingLiftedIn(texts);
    var notes = [];
    if (bindingLifted) {
      notes.push('✅ Im Ticket steht bereits: Zugbindung aufgehoben. ' +
        'Die ursprüngliche Zugnummer wurde vom DB Navigator ' +
        'entfernt – zur Gegenprüfung Zugnummer von Hand eintragen.');
    }
    // Via-Endknoten (z. B. *PF = Pforzheim Hbf) als Ziel der
    // Fernverkehrs-Teilstrecke, wenn keine Teilstrecke gefunden wurde
    // und das Gesamtziel per Nahverkehr erreicht wird.
    var viaCodes = (extra.viaCodes || []).concat(viaCodesFromTexts(texts));
    var viaCode = viaCodes.length ? viaCodes[viaCodes.length - 1] : null;
    var viaDest = viaCode ? VIA_STATIONS[String(viaCode).toUpperCase()] : null;
    if (viaDest && !(chosen && chosen.to) && extra.overallTo &&
        extra.overallTo.toLowerCase().indexOf(
          viaDest.split(' ')[0].toLowerCase()) < 0) {
      to = viaDest;
      notes.push('Als Ziel ist ' + viaDest + ' eingetragen (letzter ' +
        'Fernverkehrsknoten laut Via-Angabe). ' + extra.overallTo +
        ' wird per Nahverkehr erreicht und ist nicht in den ' +
        'Offline-Daten.');
    }
    if (fvLegs.length > 1) {
      notes.push('Im Ticket stehen mehrere Fernverkehrszüge (' +
        fvLegs.map(function (l) { return l.type + ' ' + l.number; })
          .join(', ') +
        '). Eingetragen ist der erste – bitte prüfen.');
    }
    var legDiffers = chosen && ((chosen.from && extra.overallFrom &&
        chosen.from !== extra.overallFrom) ||
      (chosen.to && extra.overallTo && chosen.to !== extra.overallTo));
    if (chosen && (localLeg || legDiffers)) {
      notes.push('Eingetragen ist nur die Fernverkehrs-Teilstrecke' +
        (chosen && chosen.from && chosen.to
          ? ' (' + chosen.from + ' → ' + chosen.to + ')' : '') +
        '. Der Nahverkehrs-Teil (z. B. S-Bahn) ist nicht in den ' +
        'Offline-Daten und wird nicht geprüft.');
    }
    if (!trainNumber && !bindingLifted) {
      notes.push('Im Ticket steht keine Zugnummer/Zugbindung für einen ' +
        'Fernverkehrszug. Zugtyp und Zugnummer bitte von Hand ' +
        'eintragen – alte Werte wurden geleert.');
    }
    var joined = texts.join('\n');
    if (!date) date = germanDateToIso(joined);
    if (!from || !to) {
      var route = /\bvon\s+(.+?)\s+nach\s+(.+?)(?:\n|$)/i.exec(joined);
      if (route) {
        if (!from) from = cleanStation(route[1]);
        if (!to) to = cleanStation(route[2]);
      }
    }
    if (!date && !trainNumber && !from && !to) {
      throw TicketParseException(
        'Code gelesen (' + formatName + '), aber keine Reisedaten ' +
        '(Datum/Zug/Strecke) darin gefunden. Bitte Daten von Hand ' +
        'eintragen und Keks die genaue Meldung nennen.');
    }
    return { date: date, trainType: trainType, trainNumber: trainNumber,
             from: from, to: to,
             note: notes.length ? notes.join(' ') : null,
             bindingLifted: bindingLifted };
  }

  /**
   * Ticket-Bytes parsen. inflateFn optional (Tests/Node).
   * Liefert {date, trainType, trainNumber, from, to, note}.
   */
  async function parseTicket(data, inflateFn) {
    if (!data || data.length < 20) {
      throw TicketParseException(
        'Code zu kurz oder leer. Bitte den großen Aztec-Code des ' +
        'Tickets scannen oder die Daten von Hand eintragen.');
    }
    if (ascii(data, 0, 3) !== '#UT') {
      var dosipas = parseDosipas(data);
      if (dosipas) {
        return finishTicket(dosipas.date, dosipas.from, dosipas.to,
          dosipas.texts, 'DOSIPAS/UIC 918.9',
          { legs: dosipas.legs, typeHint: dosipas.typeHint,
            localLeg: dosipas.localLeg, viaCodes: dosipas.viaCodes,
            overallFrom: dosipas.from, overallTo: dosipas.to });
      }
      throw TicketParseException(
        'Code gelesen, aber kein bekanntes DB-Ticket-Format ' +
        '(weder UIC 918.3 noch DOSIPAS/918.9). Bitte den großen ' +
        'Aztec-Code des Tickets scannen, Daten von Hand eintragen ' +
        'und Keks die genaue Meldung nennen.');
    }
    var version = parseInt(ascii(data, 3, 5), 10);
    if (isNaN(version)) throw TicketParseException('Barcode-Version nicht lesbar.');
    var signatureLength;
    if (version === 1) signatureLength = 50;
    else if (version === 2) signatureLength = 64;
    else throw TicketParseException(
      'Barcode-Version ' + version + ' wird nicht unterstützt. ' +
      'Bitte Daten von Hand eintragen und Keks die Meldung nennen.');
    var payloadStart = 14 + signatureLength + 4;
    if (data.length <= payloadStart) throw TicketParseException('Barcode unvollständig.');

    var uncompressed;
    try {
      uncompressed = await (inflateFn || defaultInflate)(data.subarray(payloadStart));
    } catch (e) {
      if (e && e.name === 'TicketParseException') throw e;
      throw TicketParseException(
        'Ticketdaten konnten nicht entpackt werden (UIC 918.3). ' +
        'Bitte erneut scannen oder von Hand eintragen.');
    }
    if (!uncompressed || uncompressed.length === 0 || uncompressed.length > 1000000) {
      throw TicketParseException(
        'Ticketdaten konnten nicht entpackt werden (UIC 918.3). ' +
        'Bitte erneut scannen oder von Hand eintragen.');
    }

    var containers = parseContainers(uncompressed);
    if (!containers.length) {
      throw TicketParseException(
        'Code gelesen (UIC 918.3), aber keine Ticketdaten darin gefunden. ' +
        'Bitte Daten von Hand eintragen und Keks die Meldung nennen.');
    }

    var date = null, from = null, to = null, texts = [];
    var legs = [], typeHint = null, localLeg = false, viaCodes = [];
    var overallFrom = null, overallTo = null;
    var containerIds = containers.map(function (c) { return c.id; });
    containers.forEach(function (c) {
      if (c.id === 'U_FLEX') {
        var flex = parseFlexRecord(parseInt(c.version, 10), c.body);
        if (flex) {
          if (!date) date = flex.date;
          if (!from) from = flex.from;
          if (!to) to = flex.to;
          if (!overallFrom) overallFrom = flex.from;
          if (!overallTo) overallTo = flex.to;
          if (!typeHint) typeHint = flex.typeHint;
          if (flex.localLeg) localLeg = true;
          legs = legs.concat(flex.legs || []);
          texts = texts.concat(flex.texts);
          viaCodes = viaCodes.concat(flex.viaCodes || []);
        }
      } else if (c.id === '0080BL') {
        var s = parseDbSBlocks(c.body, c.version);
        if (!date) date = germanDateToIso(s['S031']);
        if (!from) from = cleanStation(s['S015']);
        if (!to) to = cleanStation(s['S016']);
        if (!overallFrom) overallFrom = cleanStation(s['S015']);
        if (!overallTo) overallTo = cleanStation(s['S016']);
        // Produktklasse: A = ICE, B = IC/EC, C = Nahverkehr
        var pc = s['S003'] || s['S002'];
        if (!typeHint && pc === 'A') typeHint = 'ICE';
        if (!typeHint && (pc === 'B' || pc === '1')) typeHint = 'IC';
        if (!typeHint && pc === '2') typeHint = 'ICE';
        if (pc === 'C' || pc === '0') localLeg = true;
        // Alle S-Blöcke als Textquelle (außer Namen S023/S028)
        Object.keys(s).forEach(function (k) {
          if (k !== 'S023' && k !== 'S028') texts.push(s[k]);
        });
      } else if (c.id === 'U_TLAY') {
        texts = texts.concat(parseTlayTexts(c.body));
      }
    });

    return finishTicket(date, from, to, texts,
      'UIC 918.3, Inhalt: ' + containerIds.join(', '),
      { legs: legs, typeHint: typeHint, localLeg: localLeg,
        viaCodes: viaCodes,
        overallFrom: overallFrom, overallTo: overallTo });
  }

  var api = { parseTicket: parseTicket, TicketParseException: TicketParseException };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.ZuglordTicketParser = api;
})(typeof window !== 'undefined' ? window : globalThis);

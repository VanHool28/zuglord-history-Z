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
 * Nichts wird gespeichert oder gesendet. Neue Formate (UIC 918.9 /
 * DOSIPAS / U_FLEX, VDV) werden nicht gelesen.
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

  /**
   * Ticket-Bytes parsen. inflateFn optional (Tests/Node).
   * Liefert {date, trainType, trainNumber, from, to, note}.
   */
  async function parseTicket(data, inflateFn) {
    if (!data || data.length < 20 || ascii(data, 0, 3) !== '#UT') {
      throw TicketParseException(
        'Kein DB-Ticket-Barcode nach UIC 918.3 erkannt. ' +
        'Bitte den großen Aztec-Code des Online-/Handytickets scannen ' +
        'oder die Daten von Hand eintragen.');
    }
    var version = parseInt(ascii(data, 3, 5), 10);
    if (isNaN(version)) throw TicketParseException('Barcode-Version nicht lesbar.');
    var signatureLength;
    if (version === 1) signatureLength = 50;
    else if (version === 2) signatureLength = 64;
    else throw TicketParseException(
      'Barcode-Version ' + version + ' wird nicht unterstützt ' +
      '(neues Format, z. B. UIC 918.9). Bitte Daten von Hand eintragen.');
    var payloadStart = 14 + signatureLength + 4;
    if (data.length <= payloadStart) throw TicketParseException('Barcode unvollständig.');

    var uncompressed;
    try {
      uncompressed = await (inflateFn || defaultInflate)(data.subarray(payloadStart));
    } catch (e) {
      if (e && e.name === 'TicketParseException') throw e;
      throw TicketParseException(
        'Ticketdaten konnten nicht entpackt werden. ' +
        'Bitte erneut scannen oder von Hand eintragen.');
    }
    if (!uncompressed || uncompressed.length === 0 || uncompressed.length > 1000000) {
      throw TicketParseException(
        'Ticketdaten konnten nicht entpackt werden. ' +
        'Bitte erneut scannen oder von Hand eintragen.');
    }

    var containers = parseContainers(uncompressed);
    if (!containers.length) {
      throw TicketParseException('Keine Ticketdaten im Barcode gefunden.');
    }

    var date = null, from = null, to = null, texts = [];
    containers.forEach(function (c) {
      if (c.id === '0080BL') {
        var s = parseDbSBlocks(c.body, c.version);
        if (!date) date = germanDateToIso(s['S031']);
        if (!from) from = cleanStation(s['S015']);
        if (!to) to = cleanStation(s['S016']);
        if (s['S021']) texts.push(s['S021']);
        if (s['S001']) texts.push(s['S001']);
      } else if (c.id === 'U_TLAY') {
        texts = texts.concat(parseTlayTexts(c.body));
      }
    });

    var joined = texts.join('\n');
    var trainMatches = [];
    var trainRe = /\b(ICE|ECE|IC|EC)\s?-?\s?(\d{1,5})\b/g;
    var m;
    while ((m = trainRe.exec(joined)) !== null) trainMatches.push(m);
    var firstTrain = trainMatches[0] || null;
    var trainType = firstTrain ? (firstTrain[1] === 'ECE' ? 'EC' : firstTrain[1]) : null;
    var trainNumber = firstTrain ? firstTrain[2] : null;
    var note = trainMatches.length > 1
      ? 'Im Ticket stehen mehrere Züge (' +
        trainMatches.map(function (t) { return t[0]; }).join(', ') +
        '). Eingetragen ist der erste – bitte prüfen.'
      : null;

    if (!date) date = germanDateToIso(joined);
    if (!from || !to) {
      var route = /\bvon\s+(.+?)\s+nach\s+(.+?)(?:\n|$)/i.exec(joined);
      if (route) {
        if (!from) from = cleanStation(route[1]);
        if (!to) to = cleanStation(route[2]);
      } else {
        for (var i = 0; i < texts.length; i++) {
          var rm = /^([A-Za-zÄÖÜäöüß][^-\n]{2,}?)\s+-\s+([A-Za-zÄÖÜäöüß][^-\n]{2,})$/
            .exec(texts[i].trim());
          if (!rm) continue;
          if (!from) from = cleanStation(rm[1]);
          if (!to) to = cleanStation(rm[2]);
          break;
        }
      }
    }

    if (!date && !trainNumber && !from && !to) {
      throw TicketParseException(
        'Barcode gelesen, aber keine Reisedaten (Datum/Zug/Strecke) darin gefunden. ' +
        'Bitte Daten von Hand eintragen.');
    }
    return {
      date: date, trainType: trainType, trainNumber: trainNumber,
      from: from, to: to, note: note
    };
  }

  var api = { parseTicket: parseTicket, TicketParseException: TicketParseException };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.ZuglordTicketParser = api;
})(typeof window !== 'undefined' ? window : globalThis);

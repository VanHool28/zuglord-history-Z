/*
 * Minimaler Decoder für unaligned PER (X.691), schema-getrieben.
 * Portiert aus dem Open-Source-Projekt ticketish (MIT OR EUPL-1.2,
 * https://github.com/s8n/ticketish), Schemata aus den UIC-ASN.1-Specs.
 * Unterstützt SEQUENCE (mit Erweiterungen), CHOICE, ENUMERATED,
 * SEQUENCE OF, INTEGER, IA5String, UTF8String, OCTET/BIT STRING,
 * OBJECT IDENTIFIER, BOOLEAN, OPTIONAL/DEFAULT.
 */
(function (global) {
  'use strict';

  function BitReader(data) { this.data = data; this.pos = 0; }
  BitReader.prototype.bit = function () {
    if (this.pos >= this.data.length * 8) throw new Error('read past end');
    var b = (this.data[this.pos >> 3] >> (7 - (this.pos & 7))) & 1;
    this.pos++;
    return b;
  };
  BitReader.prototype.bits = function (n) {
    var v = 0;
    for (var i = 0; i < n; i++) v = v * 2 + this.bit();
    return v;
  };
  BitReader.prototype.bytes = function (n) {
    var out = new Uint8Array(n);
    for (var i = 0; i < n; i++) out[i] = this.bits(8);
    return out;
  };

  function bitWidth(range) {
    var b = 0, v = 1;
    while (v < range) { v *= 2; b++; }
    return b;
  }

  function Decoder(schema, reader) { this.schema = schema; this.r = reader; }

  Decoder.prototype.resolve = function (t) {
    var seen = 0;
    while (t.kind === 'ref') {
      t = this.schema.types[t.name];
      if (!t) throw new Error('unresolved type');
      if (++seen > 100) throw new Error('type cycle');
    }
    return t;
  };
  Decoder.prototype.lengthDet = function () {
    if (this.r.bit() === 0) return { n: this.r.bits(7), more: false };
    if (this.r.bit() === 0) return { n: this.r.bits(14), more: false };
    var m = this.r.bits(6);
    if (m < 1 || m > 4) throw new Error('invalid length fragment');
    return { n: m * 16384, more: true };
  };
  Decoder.prototype.count = function (size) {
    if (size && size.max < 65536) {
      if (size.min === size.max) return { n: size.min, more: false };
      return { n: size.min + this.r.bits(bitWidth(size.max - size.min + 1)), more: false };
    }
    return this.lengthDet();
  };
  Decoder.prototype.normallySmall = function () {
    if (this.r.bit() === 0) return this.r.bits(6);
    var d = this.lengthDet();
    if (d.more) throw new Error('oversized normally-small');
    var v = 0;
    for (var i = 0; i < d.n; i++) v = v * 256 + this.r.bits(8);
    return v;
  };
  Decoder.prototype.normallySmallLength = function () {
    if (this.r.bit() === 0) return this.r.bits(6) + 1;
    var d = this.lengthDet();
    if (d.more) throw new Error('oversized ext count');
    return d.n;
  };
  Decoder.prototype.openTypeBytes = function () {
    var chunks = [], total = 0, d;
    do {
      d = this.lengthDet();
      var c = this.r.bytes(d.n);
      chunks.push(c); total += c.length;
    } while (d.more);
    if (chunks.length === 1) return chunks[0];
    var out = new Uint8Array(total), off = 0;
    chunks.forEach(function (c) { out.set(c, off); off += c.length; });
    return out;
  };

  Decoder.prototype.decodeType = function (t) {
    t = this.resolve(t);
    switch (t.kind) {
      case 'sequence': return this.decodeSequence(t);
      case 'choice': return this.decodeChoice(t);
      case 'enum': return this.decodeEnum(t);
      case 'seqof': return this.decodeSeqOf(t);
      case 'int': return this.decodeInt(t);
      case 'ia5': return this.decodeIA5(t);
      case 'utf8': return new TextDecoder('utf-8').decode(this.openTypeBytes());
      case 'octets': return this.decodeOctets(t);
      case 'bits': return this.decodeBits(t);
      case 'oid': return this.decodeOid();
      case 'bool': return this.r.bit() === 1;
      default: throw new Error('unsupported kind ' + t.kind);
    }
  };
  Decoder.prototype.decodeSequence = function (t) {
    var self = this;
    var root = t.fields.filter(function (f) { return !f.extension; });
    var ext = t.fields.filter(function (f) { return f.extension; });
    var extPresent = t.ext ? this.r.bit() === 1 : false;
    var presence = root.map(function (f) {
      return (f.optional || f.default !== undefined) ? self.r.bit() === 1 : true;
    });
    var out = {};
    root.forEach(function (f, i) {
      if (presence[i]) out[f.name] = self.decodeType(f.type);
      else if (f.default !== undefined) out[f.name] = f.default;
    });
    if (extPresent) {
      var n = this.normallySmallLength(), pres = [], i, bytes, field;
      for (i = 0; i < n; i++) pres.push(this.r.bit() === 1);
      for (i = 0; i < n; i++) {
        if (!pres[i]) continue;
        bytes = this.openTypeBytes();
        field = ext[i];
        if (field) out[field.name] =
          new Decoder(this.schema, new BitReader(bytes)).decodeType(field.type);
      }
    }
    return out;
  };
  Decoder.prototype.decodeChoice = function (t) {
    if (t.ext && this.r.bit() === 1) {
      var idx = this.normallySmall();
      var bytes = this.openTypeBytes();
      var alt = t.extAlternatives[idx];
      if (alt) return { __choice__: alt.name,
        value: new Decoder(this.schema, new BitReader(bytes)).decodeType(alt.type) };
      return { __choice__: '_ext' + idx, value: bytes };
    }
    var i = t.alternatives.length > 1 ? this.r.bits(bitWidth(t.alternatives.length)) : 0;
    var a = t.alternatives[i];
    if (!a) throw new Error('invalid choice index');
    return { __choice__: a.name, value: this.decodeType(a.type) };
  };
  Decoder.prototype.decodeEnum = function (t) {
    if (t.ext && this.r.bit() === 1) {
      var idx = this.normallySmall();
      return t.extAlternatives[idx] || ('_ext' + idx);
    }
    var i = t.root.length > 1 ? this.r.bits(bitWidth(t.root.length)) : 0;
    if (t.root[i] === undefined) throw new Error('invalid enum index');
    return t.root[i];
  };
  Decoder.prototype.decodeSeqOf = function (t) {
    var out = [], d;
    do {
      d = this.count(t.size);
      for (var i = 0; i < d.n; i++) out.push(this.decodeType(t.of));
    } while (d.more);
    return out;
  };
  Decoder.prototype.decodeInt = function (t) {
    if (t.min !== null && t.min !== undefined &&
        t.max !== null && t.max !== undefined) {
      var range = t.max - t.min + 1;
      return range === 1 ? t.min : t.min + this.r.bits(bitWidth(range));
    }
    var d = this.lengthDet();
    if (d.more || d.n > 7 || d.n === 0) throw new Error('oversized integer');
    var bytes = this.r.bytes(d.n), v = 0, i;
    if (t.min !== null && t.min !== undefined) {
      for (i = 0; i < bytes.length; i++) v = v * 256 + bytes[i];
      return t.min + v;
    }
    v = (bytes[0] & 0x80) ? -1 : 0;
    for (i = 0; i < bytes.length; i++) v = v * 256 + bytes[i];
    return v;
  };
  Decoder.prototype.decodeIA5 = function (t) {
    var s = '', d;
    do {
      d = this.count(t.size);
      for (var i = 0; i < d.n; i++) s += String.fromCharCode(this.r.bits(7));
    } while (d.more);
    return s;
  };
  Decoder.prototype.decodeOctets = function (t) {
    if (t.size && t.size.max < 65536) {
      if (t.size.min === t.size.max) return this.r.bytes(t.size.min);
      return this.r.bytes(t.size.min +
        this.r.bits(bitWidth(t.size.max - t.size.min + 1)));
    }
    return this.openTypeBytes();
  };
  Decoder.prototype.decodeBits = function (t) {
    var n;
    if (t.size && t.size.max < 65536) {
      n = t.size.min === t.size.max ? t.size.min
        : t.size.min + this.r.bits(bitWidth(t.size.max - t.size.min + 1));
    } else {
      var d = this.lengthDet();
      if (d.more) throw new Error('fragmented bit string');
      n = d.n;
    }
    var bytes = new Uint8Array(Math.ceil(n / 8));
    for (var i = 0; i < n; i++) if (this.r.bit()) bytes[i >> 3] |= 0x80 >> (i & 7);
    return { length: n, bytes: bytes };
  };
  Decoder.prototype.decodeOid = function () {
    var d = this.lengthDet();
    if (d.more) throw new Error('oversized OID');
    var bytes = this.r.bytes(d.n), arcs = [], v = 0;
    for (var i = 0; i < bytes.length; i++) {
      v = v * 128 + (bytes[i] & 0x7f);
      if ((bytes[i] & 0x80) === 0) {
        if (arcs.length === 0) {
          var first = Math.min(Math.floor(v / 40), 2);
          arcs.push(first, v - first * 40);
        } else arcs.push(v);
        v = 0;
      }
    }
    return arcs.join('.');
  };

  function decodeUper(schema, data) {
    return new Decoder(schema, new BitReader(data))
      .decodeType(schema.types[schema.root]);
  }

  var api = { decodeUper: decodeUper };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.ZuglordUper = api;
})(typeof window !== 'undefined' ? window : globalThis);

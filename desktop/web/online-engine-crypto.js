/* 在线源加密算法：同步 SHA-256 / HMAC-SHA256 / SHA-512 / MD5 / AES-ECB / AES-CBC。
 * 从 online-engine.js 拆出；纯同步计算，由 online-engine.js 传入 toBytes 并挂载回 ONLINE_ENGINE。
 */
window.ONLINE_ENGINE_CRYPTO = function (toBytes) {
  'use strict';

  // ================= 同步 SHA-256 / HMAC =================
  /* 源的 `Convert.hmacString` 是**同步**调用的（有的写在 getter 里），
     WebCrypto 只有异步版，所以这里必须自己带一份。拷贝漫画的签名就靠它。 */
  var K256 = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
    0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
    0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
    0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
    0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
    0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
    0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
    0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
    0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
  ];

  function ror(x, n) { return (x >>> n) | (x << (32 - n)); }

  function sha256(u8) {
    var l = u8.length;
    var withPad = new Uint8Array((((l + 9) >> 6) + 1) << 6);
    withPad.set(u8);
    withPad[l] = 0x80;
    var bits = l * 8;
    var dv = new DataView(withPad.buffer);
    dv.setUint32(withPad.length - 4, bits >>> 0, false);
    dv.setUint32(withPad.length - 8, Math.floor(bits / 4294967296), false);

    var H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
             0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
    var W = new Array(64);
    for (var off = 0; off < withPad.length; off += 64) {
      for (var i = 0; i < 16; i++) W[i] = dv.getUint32(off + i * 4, false);
      for (i = 16; i < 64; i++) {
        var s0 = ror(W[i - 15], 7) ^ ror(W[i - 15], 18) ^ (W[i - 15] >>> 3);
        var s1 = ror(W[i - 2], 17) ^ ror(W[i - 2], 19) ^ (W[i - 2] >>> 10);
        W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
      }
      var a = H[0], b = H[1], c = H[2], d = H[3],
          e = H[4], f = H[5], g = H[6], h = H[7];
      for (i = 0; i < 64; i++) {
        var S1 = ror(e, 6) ^ ror(e, 11) ^ ror(e, 25);
        var ch = (e & f) ^ (~e & g);
        var t1 = (h + S1 + ch + K256[i] + W[i]) >>> 0;
        var S0 = ror(a, 2) ^ ror(a, 13) ^ ror(a, 22);
        var maj = (a & b) ^ (a & c) ^ (b & c);
        var t2 = (S0 + maj) >>> 0;
        h = g; g = f; f = e; e = (d + t1) >>> 0;
        d = c; c = b; b = a; a = (t1 + t2) >>> 0;
      }
      H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0;
      H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
      H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0;
      H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
    }
    var out = new Uint8Array(32);
    var odv = new DataView(out.buffer);
    for (i = 0; i < 8; i++) odv.setUint32(i * 4, H[i], false);
    return out;
  }

  function hmacSha256(key, msg) {
    var k = key.length > 64 ? sha256(key) : key;
    var ipad = new Uint8Array(64), opad = new Uint8Array(64);
    for (var i = 0; i < 64; i++) {
      var b = i < k.length ? k[i] : 0;
      ipad[i] = b ^ 0x36;
      opad[i] = b ^ 0x5c;
    }
    var inner = new Uint8Array(64 + msg.length);
    inner.set(ipad); inner.set(msg, 64);
    var ih = sha256(inner);
    var outer = new Uint8Array(64 + 32);
    outer.set(opad); outer.set(ih, 64);
    return sha256(outer);
  }

  /* ---- SHA-512（ccc 拿它派生分页密钥，源的调用是同步的）----
     用 BigInt 写，代码短、可读；输入只有几十字节，慢不到哪去。
     ⚠ 填充长度按 `ceil((len+17)/128)*128` 算 —— 少算/多算一个块，
       哈希值完全不同，而且看起来就像"站方拒绝"。 */
  var K512 = [
    0x428a2f98d728ae22n, 0x7137449123ef65cdn, 0xb5c0fbcfec4d3b2fn, 0xe9b5dba58189dbbcn,
    0x3956c25bf348b538n, 0x59f111f1b605d019n, 0x923f82a4af194f9bn, 0xab1c5ed5da6d8118n,
    0xd807aa98a3030242n, 0x12835b0145706fben, 0x243185be4ee4b28cn, 0x550c7dc3d5ffb4e2n,
    0x72be5d74f27b896fn, 0x80deb1fe3b1696b1n, 0x9bdc06a725c71235n, 0xc19bf174cf692694n,
    0xe49b69c19ef14ad2n, 0xefbe4786384f25e3n, 0x0fc19dc68b8cd5b5n, 0x240ca1cc77ac9c65n,
    0x2de92c6f592b0275n, 0x4a7484aa6ea6e483n, 0x5cb0a9dcbd41fbd4n, 0x76f988da831153b5n,
    0x983e5152ee66dfabn, 0xa831c66d2db43210n, 0xb00327c898fb213fn, 0xbf597fc7beef0ee4n,
    0xc6e00bf33da88fc2n, 0xd5a79147930aa725n, 0x06ca6351e003826fn, 0x142929670a0e6e70n,
    0x27b70a8546d22ffcn, 0x2e1b21385c26c926n, 0x4d2c6dfc5ac42aedn, 0x53380d139d95b3dfn,
    0x650a73548baf63den, 0x766a0abb3c77b2a8n, 0x81c2c92e47edaee6n, 0x92722c851482353bn,
    0xa2bfe8a14cf10364n, 0xa81a664bbc423001n, 0xc24b8b70d0f89791n, 0xc76c51a30654be30n,
    0xd192e819d6ef5218n, 0xd69906245565a910n, 0xf40e35855771202an, 0x106aa07032bbd1b8n,
    0x19a4c116b8d2d0c8n, 0x1e376c085141ab53n, 0x2748774cdf8eeb99n, 0x34b0bcb5e19b48a8n,
    0x391c0cb3c5c95a63n, 0x4ed8aa4ae3418acbn, 0x5b9cca4f7763e373n, 0x682e6ff3d6b2b8a3n,
    0x748f82ee5defb2fcn, 0x78a5636f43172f60n, 0x84c87814a1f0ab72n, 0x8cc702081a6439ecn,
    0x90befffa23631e28n, 0xa4506cebde82bde9n, 0xbef9a3f7b2c67915n, 0xc67178f2e372532bn,
    0xca273eceea26619cn, 0xd186b8c721c0c207n, 0xeada7dd6cde0eb1en, 0xf57d4f7fee6ed178n,
    0x06f067aa72176fban, 0x0a637dc5a2c898a6n, 0x113f9804bef90daen, 0x1b710b35131c471bn,
    0x28db77f523047d84n, 0x32caab7b40c72493n, 0x3c9ebe0a15c9bebcn, 0x431d67c49c100d4cn,
    0x4cc5d4becb3e42b6n, 0x597f299cfc657e2an, 0x5fcb6fab3ad6faecn, 0x6c44198c4a475817n
  ];
  var MASK64 = (1n << 64n) - 1n;

  function rotr64(x, n) { return ((x >> n) | (x << (64n - n))) & MASK64; }

  function sha512(u8) {
    var l = u8.length;
    var total = Math.ceil((l + 17) / 128) * 128;
    var buf = new Uint8Array(total);
    buf.set(u8);
    buf[l] = 0x80;
    var dv = new DataView(buf.buffer);
    var bits = BigInt(l) * 8n;
    dv.setBigUint64(total - 16, bits >> 64n, false);
    dv.setBigUint64(total - 8, bits & MASK64, false);

    var H = [0x6a09e667f3bcc908n, 0xbb67ae8584caa73bn, 0x3c6ef372fe94f82bn,
             0xa54ff53a5f1d36f1n, 0x510e527fade682d1n, 0x9b05688c2b3e6c1fn,
             0x1f83d9abfb41bd6bn, 0x5be0cd19137e2179n];
    var W = new Array(80);
    for (var off = 0; off < total; off += 128) {
      for (var i = 0; i < 16; i++) W[i] = dv.getBigUint64(off + i * 8, false);
      for (i = 16; i < 80; i++) {
        var s0 = rotr64(W[i - 15], 1n) ^ rotr64(W[i - 15], 8n) ^ (W[i - 15] >> 7n);
        var s1 = rotr64(W[i - 2], 19n) ^ rotr64(W[i - 2], 61n) ^ (W[i - 2] >> 6n);
        W[i] = (W[i - 16] + s0 + W[i - 7] + s1) & MASK64;
      }
      var a = H[0], b = H[1], c = H[2], d = H[3],
          e = H[4], f = H[5], g = H[6], h = H[7];
      for (i = 0; i < 80; i++) {
        var S1 = rotr64(e, 14n) ^ rotr64(e, 18n) ^ rotr64(e, 41n);
        var ch = (e & f) ^ ((~e & MASK64) & g);
        var t1 = (h + S1 + ch + K512[i] + W[i]) & MASK64;
        var S0 = rotr64(a, 28n) ^ rotr64(a, 34n) ^ rotr64(a, 39n);
        var maj = (a & b) ^ (a & c) ^ (b & c);
        var t2 = (S0 + maj) & MASK64;
        h = g; g = f; f = e; e = (d + t1) & MASK64;
        d = c; c = b; b = a; a = (t1 + t2) & MASK64;
      }
      H[0] = (H[0] + a) & MASK64; H[1] = (H[1] + b) & MASK64;
      H[2] = (H[2] + c) & MASK64; H[3] = (H[3] + d) & MASK64;
      H[4] = (H[4] + e) & MASK64; H[5] = (H[5] + f) & MASK64;
      H[6] = (H[6] + g) & MASK64; H[7] = (H[7] + h) & MASK64;
    }
    var out = new Uint8Array(64);
    var odv = new DataView(out.buffer);
    for (i = 0; i < 8; i++) odv.setBigUint64(i * 8, H[i], false);
    return out;
  }

  // ---- MD5（同步；源的 Convert.md5 返回**字节**，不是十六进制串）----
  var MD5_K = [
    0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a,
    0xa8304613, 0xfd469501, 0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be,
    0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821, 0xf61e2562, 0xc040b340,
    0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
    0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8,
    0x676f02d9, 0x8d2a4c8a, 0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c,
    0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70, 0x289b7ec6, 0xeaa127fa,
    0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
    0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92,
    0xffeff47d, 0x85845dd1, 0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1,
    0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391
  ];
  var MD5_S = [7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
               5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
               4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
               6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21];

  function md5(u8) {
    var len = u8.length;
    var padded = new Uint8Array((((len + 8) >>> 6) + 1) << 6);
    padded.set(u8);
    padded[len] = 0x80;
    var dv = new DataView(padded.buffer);
    var bits = len * 8;
    dv.setUint32(padded.length - 8, bits >>> 0, true);
    dv.setUint32(padded.length - 4, Math.floor(bits / 4294967296), true);

    var a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
    for (var off = 0; off < padded.length; off += 64) {
      var M = [];
      for (var i = 0; i < 16; i++) M[i] = dv.getUint32(off + i * 4, true);
      var A = a0, B = b0, C = c0, D = d0;
      for (i = 0; i < 64; i++) {
        var F, g;
        if (i < 16) { F = (B & C) | (~B & D); g = i; }
        else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) % 16; }
        else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) % 16; }
        else { F = C ^ (B | ~D); g = (7 * i) % 16; }
        var tmp = D;
        D = C;
        C = B;
        var sum = (A + F + MD5_K[i] + M[g]) >>> 0;
        var sh = MD5_S[i];
        B = (B + ((sum << sh) | (sum >>> (32 - sh)))) >>> 0;
        A = tmp;
      }
      a0 = (a0 + A) >>> 0; b0 = (b0 + B) >>> 0;
      c0 = (c0 + C) >>> 0; d0 = (d0 + D) >>> 0;
    }
    var out = new Uint8Array(16);
    var odv = new DataView(out.buffer);
    odv.setUint32(0, a0, true); odv.setUint32(4, b0, true);
    odv.setUint32(8, c0, true); odv.setUint32(12, d0, true);
    return out;
  }

  // ---- AES-ECB 解密（jm 的接口把整段 JSON 加密了，源里是同步调用）----
  /* S 盒用生成法算出来，不手抄 256 个字节 —— 抄错一个就全崩，而且看不出来。 */
  var AES_SBOX = new Uint8Array(256), AES_INV = new Uint8Array(256);
  (function () {
    var p = 1, q = 1;
    var box = new Uint8Array(256), inv = new Uint8Array(256);
    do {
      p = (p ^ (p << 1) ^ ((p & 0x80) ? 0x1B : 0)) & 0xFF;
      q = (q ^ (q << 1)) & 0xFF; q = (q ^ (q << 2)) & 0xFF;
      q = (q ^ (q << 4)) & 0xFF;
      if (q & 0x80) q ^= 0x09;
      var x = (q ^ ((q << 1) | (q >> 7)) ^ ((q << 2) | (q >> 6)) ^
               ((q << 3) | (q >> 5)) ^ ((q << 4) | (q >> 4))) & 0xFF;
      box[p] = x ^ 0x63;
    } while (p !== 1);
    box[0] = 0x63;
    for (var i = 0; i < 256; i++) inv[box[i]] = i;
    AES_SBOX = box; AES_INV = inv;
  })();

  function xtime(b) { return ((b << 1) ^ ((b & 0x80) ? 0x1B : 0)) & 0xFF; }

  function gmul(a, b) {
    var r = 0;
    while (b) {
      if (b & 1) r ^= a;
      a = xtime(a);
      b >>= 1;
    }
    return r;
  }

  function aesKeySchedule(key) {
    var nk = key.length / 4, nr = nk + 6;
    var w = [];
    for (var i = 0; i < nk; i++) w.push(key.slice(i * 4, i * 4 + 4));
    var rcon = 1;
    for (i = nk; i < 4 * (nr + 1); i++) {
      var t = w[i - 1].slice();
      if (i % nk === 0) {
        t = [AES_SBOX[t[1]] ^ rcon, AES_SBOX[t[2]], AES_SBOX[t[3]], AES_SBOX[t[0]]];
        rcon = xtime(rcon);
      } else if (nk > 6 && i % nk === 4) {
        t = [AES_SBOX[t[0]], AES_SBOX[t[1]], AES_SBOX[t[2]], AES_SBOX[t[3]]];
      }
      var prev = w[i - nk];
      w.push([prev[0] ^ t[0], prev[1] ^ t[1], prev[2] ^ t[2], prev[3] ^ t[3]]);
    }
    return { w: w, nr: nr };
  }

  function aesDecryptBlock(block, ks) {
    var s = new Uint8Array(16);
    for (var i = 0; i < 16; i++) s[i] = block[i];
    var w = ks.w, nr = ks.nr;

    function addKey(r) {
      for (var c = 0; c < 4; c++) {
        for (var row = 0; row < 4; row++) s[c * 4 + row] ^= w[r * 4 + c][row];
      }
    }
    function invShift() {
      var t = s.slice();
      for (var c = 0; c < 4; c++) {
        for (var row = 1; row < 4; row++) {
          s[c * 4 + row] = t[((c - row + 4) % 4) * 4 + row];
        }
      }
    }
    function invSub() { for (var i = 0; i < 16; i++) s[i] = AES_INV[s[i]]; }
    function invMix() {
      for (var c = 0; c < 4; c++) {
        var a0 = s[c * 4], a1 = s[c * 4 + 1], a2 = s[c * 4 + 2], a3 = s[c * 4 + 3];
        s[c * 4]     = gmul(a0, 14) ^ gmul(a1, 11) ^ gmul(a2, 13) ^ gmul(a3, 9);
        s[c * 4 + 1] = gmul(a0, 9) ^ gmul(a1, 14) ^ gmul(a2, 11) ^ gmul(a3, 13);
        s[c * 4 + 2] = gmul(a0, 13) ^ gmul(a1, 9) ^ gmul(a2, 14) ^ gmul(a3, 11);
        s[c * 4 + 3] = gmul(a0, 11) ^ gmul(a1, 13) ^ gmul(a2, 9) ^ gmul(a3, 14);
      }
    }

    addKey(nr);
    for (var round = nr - 1; round >= 1; round--) {
      invShift(); invSub(); addKey(round); invMix();
    }
    invShift(); invSub(); addKey(0);
    return s;
  }

  function aesEcbDecrypt(data, key) {
    data = toBytes(data); key = toBytes(key);
    if (key.length !== 16 && key.length !== 24 && key.length !== 32) {
      throw new Error('AES 密钥长度必须是 16/24/32 字节，收到 ' + key.length);
    }
    if (data.length % 16 !== 0) {
      throw new Error('AES-ECB 密文长度不是 16 的倍数');
    }
    var ks = aesKeySchedule(key);
    var out = new Uint8Array(data.length);
    for (var off = 0; off < data.length; off += 16) {
      out.set(aesDecryptBlock(data.subarray(off, off + 16), ks), off);
    }
    return out;
  }

  /* CBC：ccc 拿它解分页密钥。**不剥 PKCS7** —— 源自己会按 padLen 截
     （它解密后自己读最后一位再 slice），这里再剥一次就会少一截。 */
  function aesCbcDecrypt(data, key, iv) {
    data = toBytes(data); key = toBytes(key); iv = toBytes(iv);
    if (key.length !== 16 && key.length !== 24 && key.length !== 32) {
      throw new Error('AES 密钥长度必须是 16/24/32 字节，收到 ' + key.length);
    }
    if (!iv || iv.length !== 16) {
      throw new Error('AES-CBC 的 IV 必须是 16 字节');
    }
    if (data.length % 16 !== 0) {
      throw new Error('AES-CBC 密文长度不是 16 的倍数');
    }
    var ks = aesKeySchedule(key);
    var out = new Uint8Array(data.length);
    var prev = iv;
    for (var off = 0; off < data.length; off += 16) {
      var blk = data.subarray(off, off + 16);
      var dec = aesDecryptBlock(blk, ks);
      for (var i = 0; i < 16; i++) out[off + i] = dec[i] ^ prev[i];
      prev = blk;
    }
    return out;
  }

  return {
    sha256: sha256,
    hmacSha256: hmacSha256,
    sha512: sha512,
    md5: md5,
    aesEcbDecrypt: aesEcbDecrypt,
    aesCbcDecrypt: aesCbcDecrypt
  };
};

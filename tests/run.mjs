// JetPass test runner: node tests/run.mjs
// Checks the hash code against Node's crypto and makes sure known passwords never change.
// Run with --update to rewrite tests/vectors.json (only when an output change is intended).
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash, createHmac, pbkdf2Sync, webcrypto, randomBytes } from 'node:crypto';

if (!globalThis.crypto) globalThis.crypto = webcrypto;

const root = new URL('../', import.meta.url);
const html = readFileSync(new URL('index.html', root), 'utf8');
const core = html.slice(html.indexOf('/* JP-CORE-START'), html.indexOf('/* JP-CORE-END */'));
const JP = new Function(core + '\nreturn JP;')();

let failed = 0, passed = 0;
const check = (name, ok, detail = '') => {
  if (ok) passed++;
  else { failed++; console.error(`FAIL ${name} ${detail}`); }
};
const hex = b => Buffer.from(b).toString('hex');

// 1. Hash functions vs Node crypto, across block boundaries
for (let len = 0; len <= 300; len++) {
  const m = randomBytes(len);
  check(`sha1 len=${len}`, hex(JP.sha1(m)) === createHash('sha1').update(m).digest('hex'));
  check(`sha256 len=${len}`, hex(JP.sha256(m)) === createHash('sha256').update(m).digest('hex'));
  check(`sha512 len=${len}`, hex(JP.sha512(m)) === createHash('sha512').update(m).digest('hex'));
  check(`sha3-512 len=${len}`, hex(JP.sha3_512(m)) === createHash('sha3-512').update(m).digest('hex'));
}

// 2. HMAC, including empty and long keys
for (const klen of [0, 1, 20, 63, 64, 65, 127, 128, 129, 200]) {
  const k = randomBytes(klen), m = randomBytes(77);
  check(`hmac-256 key=${klen}`, hex(JP.hmac('SHA-256', k, m)) === createHmac('sha256', k).update(m).digest('hex'));
  check(`hmac-512 key=${klen}`, hex(JP.hmac('SHA-512', k, m)) === createHmac('sha512', k).update(m).digest('hex'));
}

// 3. PBKDF2: pure JS and native path
for (const [p, s, it] of [['secret', 'SERIAL', 1000], ['', 'X', 1000], ['pässwörd', 'Ab-12', 2500]]) {
  const want = pbkdf2Sync(p, s, it, 32, 'sha256').toString('hex');
  const enc = x => new TextEncoder().encode(x);
  check(`pbkdf2Js ${p}/${s}`, hex(JP.pbkdf2Js(enc(p), enc(s), it)) === want);
  check(`pbkdf2 ${p}/${s}`, hex(await JP.pbkdf2(enc(p), enc(s), it)) === want);
}

// 3b. PBKDF2-HMAC-SHA3-512 (post-quantum default) vs Node, incl. long keys and the async pause points
for (const [klen, slen, it] of [[0, 1, 1], [8, 13, 2], [71, 5, 3], [72, 0, 1000], [73, 9, 1000], [200, 64, 8193], [8, 12, 20000]]) {
  const p = randomBytes(klen), s = randomBytes(slen);
  const want = pbkdf2Sync(p, s, it, 64, 'sha3-512').toString('hex');
  check(`pbkdf2Sha3 key=${klen} salt=${slen} iter=${it}`, hex(await JP.pbkdf2Sha3(p, s, it)) === want);
}
{
  let cancelled = false;
  try { await JP.pbkdf2Sha3(new Uint8Array(1), new Uint8Array(1), 100000, () => true); } catch (e) { cancelled = e.message === 'cancelled'; }
  check('pbkdf2Sha3 can be cancelled', cancelled);
}

// 4. Hex output can be checked with standard tools
{
  const out = await JP.generate('  abc123 ', 'secret', { algo: 'SHA-256', charset: 'hex', length: 64 });
  check('hex = sha256sum', out === createHash('sha256').update('ABC123secret').digest('hex'), out);
  const pq = await JP.generate('  abc123 ', 'secret', { charset: 'hex', length: 64 });
  check('default hex = pbkdf2 sha3-512', pq === pbkdf2Sync('secret', 'ABC123', 100000, 64, 'sha3-512').toString('hex').slice(0, 64), pq);
}

// 5. Behaviour rules
{
  const d = JP.DEFAULTS;
  check('default algorithm is post-quantum', d.algo === 'PBKDF2-SHA3-512' && d.algo === JP.PQ && JP.QUANTUM[d.algo] === 'yes');
  check('every algorithm has a post-quantum rating', JP.ALGOS.every(a => ['yes', 'partly', 'no'].includes(JP.QUANTUM[a])));
  check('JetPass 1 defaults differ only in algorithm', JSON.stringify({ ...JP.DEFAULTS_V1, algo: d.algo }) === JSON.stringify(d) && JP.DEFAULTS_V1.algo === 'SHA-256');
  const cs = JP.charsetChars(d);
  check('default charset has no Y/Z', !cs.some(c => 'YyZz'.includes(c)));
  check('default charset has no look-alikes', !cs.some(c => '0Oo1lI'.includes(c)));
  check('digits keep 0 and 1', JP.charsetChars({ ...d, charset: 'digits' }).join('') === '0123456789');
  check('empty input gives empty output', (await JP.generate('   ', 's', d)) === '');
  check('trim + case: same password', (await JP.generate(' ab-12 ', 's', d)) === (await JP.generate('AB-12', 's', d)));
  check('secret changes password', (await JP.generate('AB', 's1', d)) !== (await JP.generate('AB', 's2', d)));
  for (let i = 0; i < 200; i++) {
    const pw = await JP.generate('SN' + i, 'k', { ...d, iter: 1000 });
    if (!(pw.length === 12 && /[A-Z]/.test(pw) && /[a-z]/.test(pw) && /[0-9]/.test(pw))) { check('mix rule', false, pw); break; }
  }
  const s = JP.sanitize({ algo: 'HMAC-SHA-512', length: 99, charset: 'custom', custom: 'abc!', prefix: 'X-' });
  check('profile round trip', JSON.stringify(JP.profileDecode(JP.profileEncode(s))) === JSON.stringify(s));
  check('profile default code', JP.profileEncode(d) === 'JP2-e30');
  check('old JP1 default code = JetPass 1 defaults', JSON.stringify(JP.profileDecode('JP1-e30')) === JSON.stringify(JP.DEFAULTS_V1));
  check('JP2 default code = defaults', JSON.stringify(JP.profileDecode('JP2-e30')) === JSON.stringify(d));
  { // a JP1 code made by JetPass 1 for {"length":16} must keep SHA-256
    const old = JP.profileDecode('JP1-' + Buffer.from('{"length":16}').toString('base64url'));
    check('old JP1 code keeps SHA-256', old.algo === 'SHA-256' && old.length === 16);
    const oldHmac = JP.profileDecode('JP1-' + Buffer.from('{"algo":"HMAC-SHA-512"}').toString('base64url'));
    check('old JP1 code keeps its algorithm', oldHmac.algo === 'HMAC-SHA-512');
    const v1 = JP.profileEncode(JP.DEFAULTS_V1);
    check('JetPass 1 defaults as JP2 code', JSON.stringify(JP.profileDecode(v1)) === JSON.stringify(JP.DEFAULTS_V1), v1);
  }
  let bad = false;
  try { JP.profileDecode('garbage'); } catch { bad = true; }
  check('profile rejects garbage', bad);
  check('sanitize clamps length', JP.sanitize({ length: 99 }).length === 64);
}

// 6. Frozen vectors: outputs must never change between versions.
// JetPass 1 vectors: settings not listed used the JetPass 1 defaults (SHA-256), so that is added below.
const CASES = [
  ['DEFAULT', 'SN-4CE0460D0G', 'MySecret', {}],
  ['no secret', 'SN-4CE0460D0G', '', {}],
  ['unicode', 'Žltá škoda 42', 'tajné heslo', {}],
  ['sha512', 'PF3XK2LM', 'k', { algo: 'SHA-512' }],
  ['sha1', 'PF3XK2LM', 'k', { algo: 'SHA-1' }],
  ['hmac256', 'PF3XK2LM', 'k', { algo: 'HMAC-SHA-256' }],
  ['hmac512', 'PF3XK2LM', 'k', { algo: 'HMAC-SHA-512' }],
  ['pbkdf2', 'PF3XK2LM', 'k', { algo: 'PBKDF2-SHA-256', iter: 1000 }],
  ['order si + sep', 'PF3XK2LM', 'k', { order: 'si', sep: ':' }],
  ['upperdigits', 'ABC', 'k', { charset: 'upperdigits', length: 16 }],
  ['lowerdigits', 'ABC', 'k', { charset: 'lowerdigits', length: 16 }],
  ['pin', 'ABC', 'k', { charset: 'digits', length: 6 }],
  ['symbols', 'ABC', 'k', { charset: 'symbols', length: 20 }],
  ['hex 64+', 'ABC', 'k', { charset: 'hex', length: 64 }],
  ['custom', 'ABC', 'k', { charset: 'custom', custom: 'abcdef', length: 10 }],
  ['long', 'ABC', 'k', { length: 64 }],
  ['no filters', 'ABC', 'k', { noAmbig: false, noYZ: false, mix: false }],
  ['keep case strip', ' a b-c ', 'k', { textCase: 'keep', strip: true }],
  ['affix', 'ABC', 'k', { prefix: 'Bios-', suffix: '!' }],
];
// JetPass 2 vectors: post-quantum default (PBKDF2-SHA3-512)
const CASES_PQ = [
  ['PQ DEFAULT', 'SN-4CE0460D0G', 'MySecret', {}],
  ['PQ no secret', 'SN-4CE0460D0G', '', {}],
  ['PQ unicode', 'Žltá škoda 42', 'tajné heslo', {}],
  ['PQ long secret', 'PF3XK2LM', 'a much longer secret phrase that is over seventy-two bytes long, for HMAC key hashing', {}],
  ['PQ iter 1000', 'PF3XK2LM', 'k', { iter: 1000 }],
  ['PQ pin', 'ABC', 'k', { charset: 'digits', length: 6 }],
  ['PQ hex 64+', 'ABC', 'k', { charset: 'hex', length: 64 }],
];
const vecFile = new URL('tests/vectors.json', root);
const actual = {};
for (const [name, input, secret, opts] of CASES) actual[name] = await JP.generate(input, secret, { algo: 'SHA-256', ...opts });
for (const [name, input, secret, opts] of CASES_PQ) actual[name] = await JP.generate(input, secret, opts);
if (process.argv.includes('--update')) {
  writeFileSync(vecFile, JSON.stringify(actual, null, 2) + '\n');
  console.log('vectors.json updated');
} else {
  const want = JSON.parse(readFileSync(vecFile, 'utf8'));
  for (const name of Object.keys(actual)) check(`vector "${name}"`, want[name] === actual[name], `want ${want[name]} got ${actual[name]}`);
}

console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

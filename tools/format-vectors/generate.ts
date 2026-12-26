import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { bech32m } from 'bech32';
import {
  BECH32_CHARSET,
  HRP,
  MAX_TEXT_LENGTH,
  bytesToHex,
  digestHex,
  encodeBech32mId,
  encodeLegacyBech32Id,
  encodePayloadBytes,
  hexToBytes,
  markedGroup,
  paymentRefFromDigestHex,
  tryDecodeBech32m,
  tryDecodeLegacyBech32,
  utf8ToHex,
  type ReferenceFields,
} from './encode.ts';

interface ValidCase {
  readonly name: string;
  readonly fields: ReferenceFields;
  readonly payloadHex: string;
  readonly id: string;
  readonly digest: string;
  readonly paymentRef: string;
  readonly payable: boolean;
  readonly expect: 'ok';
}

interface RejectPayloadCase {
  readonly name: string;
  readonly payloadHex: string;
  readonly id?: string;
  readonly expect: { readonly code: string; readonly rule: string };
}

interface RejectTextCase {
  readonly name: string;
  readonly id: string;
  readonly expect: { readonly code: string; readonly rule: string };
}

interface MistypeCase {
  readonly name: string;
  readonly id: string;
  readonly substitutions: number;
  readonly expect: { readonly code: 'ID_TEXT_CHECKSUM'; readonly rule: 'T5' };
}

const NONCE = '9f3a6c1e5b7d2048aa61c3f09e4d7b12';
const AMOUNT_100M = '05f5e100';
const EXPIRY_2026 = '6955b900';
const BYTE_ORDER_MARK = 'efbbbf';

// Expected values from id/SPEC.md
const EXPECTED_SAMPLES: Readonly<
  Record<
    string,
    {
      readonly payloadHex: string;
      readonly id: string;
      readonly digest: string;
      readonly paymentRef: string;
      readonly mistypes: number;
    }
  >
> = {
  eip155: {
    payloadHex:
      '02010102210514a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a11411111111111111111111111111111111111111119f3a6c1e5b7d2048aa61c3f09e4d7b120114833589fcd6edb6e08f4c7c32d4f71b54bda02913020405f5e10003046955b900',
    id: 'zkpay1qgqszq3pq522rgdp5xs6rgdp5xs6rgdp5xs6rgdp5xs3gyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3r8e6ds09klfqfz4xrslsnexhkyspzjpntz0u6mkmdcy0f37r948hrd2tmgpfzvpqgp04uyqqxprf2kusquua06c',
    digest: '3f0600fcc50ceefd8f341971433bba95c028b157c678c103e8af2fc4e8466437',
    paymentRef: '7W301-Z651K',
    mistypes: 5053,
  },
  tron: {
    payloadHex:
      '020201042b6653dc14a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a21422222222222222222222222222222222222222229f3a6c1e5b7d2048aa61c3f09e4d7b120114a614f803b6fd780986a42c78ec9c7f77e6ded13c020405f5e10003046955b900',
    id: 'zkpay1qgpqzpptvefac99z52329g4z52329g4z52329g4z52329gs5yg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3znuaxc8jm05sy32npc0cfuntmzgq3ffs5lqpmdltcpxr2gtrcajw87alxmmgncqsyqh67zqqrq354twgq87kdwu',
    digest: 'f87796250abf1442afb298b85fec39e600e9aa4e2cdd48707fb118f9e4cdffb8',
    paymentRef: 'Z1VSC-98AQW',
    mistypes: 5146,
  },
  solana: {
    payloadHex:
      '0203012045296998a6f8e2a784db5d9f95e18fc23f70441a1039446801089879b08c7ef020a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a32033333333333333333333333333333333333333333333333333333333333333339f3a6c1e5b7d2048aa61c3f09e4d7b12012100c6fa7af3bedbad3a3d65f36aabc97431b1bbe4c2d2f6e0e47ca60203452f5d61020405f5e10003046955b900',
    id: 'zkpay1qgpszgz9995e3fhcu2ncfk6an727rr7z8acygxss89zxsqggnpumprr77qs28gar5w368gar5w368gar5w368gar5w368gar5w368gar5w368geqxvenxvenxvenxvenxvenxvenxvenxvenxvenxvenxvenxvenxvee7wnvredh6gzg4fsu8uy7f4a3yqfpqrr057hnhmd66w3avhek427fwscmrwlyctf0dc8y0jnqyq699awkzqsyqh67zqqrq354twgqfncdrt',
    digest: '0543e990967244e6b6f1f7b4d0c62a7afcc13f7739d3d6de9ce9aa6a64ae465a',
    paymentRef: '0N1YK-44PE9',
    mistypes: 8370,
  },
  tvm: {
    payloadHex:
      '02040104ffffff1120a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a42044444444444444444444444444444444444444444444444444444444444444449f3a6c1e5b7d2048aa61c3f09e4d7b120120b113a994b5024a16719f69139328eb759596c38a25f59028b146fecdc3621dfe020405f5e10003046955b900',
    id: 'zkpay1qgzqzp8llll3zg9y5jj2ff9y5jj2ff9y5jj2ff9y5jj2ff9y5jj2ff9y5jj2ff9y5ssyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3yl8fkpukmaypy25cwr7z0y67cjqystzyafjj6syjskwx0kjyun9r4ht9vkcw9ztavs9zc5dlkdcd3pmlszqszltcgqqvzxj4deqqz00sxf',
    digest: '8c00a4c37d25f5d97dc5490c4dd2aa751eb645e8fb58a269730c896a389b3391',
    paymentRef: 'HG0A9-GVX4Q',
    mistypes: 6944,
  },
  sui: {
    payloadHex:
      '0205010435834a8a20a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a52055555555555555555555555555555555555555555555555555555555555555559f3a6c1e5b7d2048aa61c3f09e4d7b12014e3078646261333436373265333063623036356231663933653361623535333138373638666436666566363663313539343263396637636238343665326639303065373a3a757364633a3a55534443020405f5e10003046955b900',
    id: 'zkpay1qgzszpp4sd9g5g995kj6tfd95kj6tfd95kj6tfd95kj6tfd95kj6tfd95kj6tfd955s924242424242424242424242424242424242424242424242424vl8fkpukmaypy25cwr7z0y67cjq98rq7ryvfsnxdpkxuex2vesvd3rqd34vgckvwfnv5ekzc34x5enzwphxcuxvepkvejkvd3kvvcn2wf5xf3nje3hvd3rsdpkv5exvwfsxpjnww36w4ekgce68f24x3zrqgzqta0pqqpsg624hyqqklx2aw',
    digest: '6c4196ee4465fdd917f19c9eab5e3eb2ce4b7f822d10f1e21138a25d2743bb1f',
    paymentRef: 'DH0SD-VJ4CQ',
    mistypes: 9238,
  },
  near: {
    payloadHex:
      '020801076d61696e6e657420a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a80d6d65726368616e742e6e6561729f3a6c1e5b7d2048aa61c3f09e4d7b12014031373230383632386638346635643661643333663064613362626265623237666663623339386561633530316133316264366164323031316533363133336131020405f5e10003046955b900',
    id: 'zkpay1qgyqzpmdv95kumn9wss2329g4z52329g4z52329g4z52329g4z52329g4z52329g4z5232qdd4jhycmgv9h8gtnwv4sh98e6ds09klfqfz4xrslsnexhkyspgqcnwv3s8qmrywrx8q6xvdtyxeskgvenvccxgcfnvf3xyetzxgmkvenrvgenjwr9v93n2vp3vyenzcnyxeskgv3sxyck2vekxyenxcf3qgzqta0pqqpsg624hyqqas9gv0',
    digest: '6106cafa2468e582f090c139e2d4e2faae43d83233e9e169e527c6d7667d8e90',
    paymentRef: 'C43CN-YH4D3',
    mistypes: 7750,
  },
};

const EXPECTED_MAX_512_DIGEST =
  'a73d459fe60ef5f2633424c7a88a665c702700f0e2a80b2f13016b488a29153d';
const EXPECTED_T6_ID =
  'zkpay1qgqszq3pq522rgdp5xs6rgdp5xs6rgdp5xs6rgdp5xs3gyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3r8e6ds09klfqfz4xrslsnexhkyspzjpntz0u6mkmdcy0f37r948hrd2tmgpfzvpqgp04uyqqxprf2kusqfqdrl6';

function assertEqual(actual: unknown, expected: unknown, label: string): void {
  if (actual !== expected) {
    throw new Error(
      `Reference assertion failed for ${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
  }
}

function buildValidCase(name: string, fields: ReferenceFields, payable = true): ValidCase {
  const bytes = encodePayloadBytes(fields);
  const payloadHex = bytesToHex(bytes);
  const id = encodeBech32mId(bytes);
  const digest = digestHex(bytes);
  const paymentRef = paymentRefFromDigestHex(digest);
  return { name, fields, payloadHex, id, digest, paymentRef, payable, expect: 'ok' };
}

function buildRejectFromBytes(
  name: string,
  bytes: Uint8Array,
  code: string,
  rule: string,
): RejectPayloadCase {
  const payloadHex = bytesToHex(bytes);
  if (bytes.length > 512) {
    return { name, payloadHex, expect: { code, rule } };
  }
  return { name, payloadHex, id: encodeBech32mId(bytes), expect: { code, rule } };
}

function buildRejectFromFields(
  name: string,
  fields: ReferenceFields,
  code: string,
  rule: string,
): RejectPayloadCase {
  return buildRejectFromBytes(name, encodePayloadBytes(fields), code, rule);
}

function generateAll(): Record<string, unknown> {
  const sampleFields: Readonly<Record<string, ReferenceFields>> = {
    eip155: {
      family: 0x01,
      scheme: 1,
      networkRef: '2105',
      anchor: 'a1'.repeat(20),
      destination: '11'.repeat(20),
      nonce: NONCE,
      terms: [
        { tag: 0x01, value: '833589fcd6edb6e08f4c7c32d4f71b54bda02913' },
        { tag: 0x02, value: AMOUNT_100M },
        { tag: 0x03, value: EXPIRY_2026 },
      ],
    },
    tron: {
      family: 0x02,
      scheme: 1,
      networkRef: '2b6653dc',
      anchor: 'a2'.repeat(20),
      destination: '22'.repeat(20),
      nonce: NONCE,
      terms: [
        { tag: 0x01, value: 'a614f803b6fd780986a42c78ec9c7f77e6ded13c' },
        { tag: 0x02, value: AMOUNT_100M },
        { tag: 0x03, value: EXPIRY_2026 },
      ],
    },
    solana: {
      family: 0x03,
      scheme: 1,
      networkRef: '45296998a6f8e2a784db5d9f95e18fc23f70441a1039446801089879b08c7ef0',
      anchor: 'a3'.repeat(32),
      destination: '33'.repeat(32),
      nonce: NONCE,
      terms: [
        { tag: 0x01, value: '00c6fa7af3bedbad3a3d65f36aabc97431b1bbe4c2d2f6e0e47ca60203452f5d61' },
        { tag: 0x02, value: AMOUNT_100M },
        { tag: 0x03, value: EXPIRY_2026 },
      ],
    },
    tvm: {
      family: 0x04,
      scheme: 1,
      networkRef: 'ffffff11',
      anchor: 'a4'.repeat(32),
      destination: '44'.repeat(32),
      nonce: NONCE,
      terms: [
        { tag: 0x01, value: 'b113a994b5024a16719f69139328eb759596c38a25f59028b146fecdc3621dfe' },
        { tag: 0x02, value: AMOUNT_100M },
        { tag: 0x03, value: EXPIRY_2026 },
      ],
    },
    sui: {
      family: 0x05,
      scheme: 1,
      networkRef: '35834a8a',
      anchor: 'a5'.repeat(32),
      destination: '55'.repeat(32),
      nonce: NONCE,
      terms: [
        {
          tag: 0x01,
          value: utf8ToHex(
            '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC',
          ),
        },
        { tag: 0x02, value: AMOUNT_100M },
        { tag: 0x03, value: EXPIRY_2026 },
      ],
    },
    near: {
      family: 0x08,
      scheme: 1,
      networkRef: utf8ToHex('mainnet'),
      anchor: 'a8'.repeat(32),
      destination: utf8ToHex('merchant.near'),
      nonce: NONCE,
      terms: [
        {
          tag: 0x01,
          value: utf8ToHex('17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1'),
        },
        { tag: 0x02, value: AMOUNT_100M },
        { tag: 0x03, value: EXPIRY_2026 },
      ],
    },
  };

  const familyOrder = ['eip155', 'tron', 'solana', 'tvm', 'sui', 'near'] as const;
  const validCases: ValidCase[] = [];

  for (const fam of familyOrder) {
    const f = sampleFields[fam];
    const exp = EXPECTED_SAMPLES[fam];
    if (f === undefined || exp === undefined) {
      throw new Error(`Missing sample definition for ${fam}`);
    }
    const vc = buildValidCase(`sample-${fam}`, f, true);
    assertEqual(vc.payloadHex, exp.payloadHex, `${fam} payloadHex`);
    assertEqual(vc.id, exp.id, `${fam} id`);
    assertEqual(vc.digest, exp.digest, `${fam} digest`);
    assertEqual(vc.paymentRef, exp.paymentRef, `${fam} paymentRef`);
    validCases.push(vc);
  }

  for (const fam of familyOrder) {
    const f = sampleFields[fam];
    if (f === undefined) throw new Error(`Missing sample ${fam}`);
    validCases.push(buildValidCase(`${fam}-bare`, { ...f, terms: [] }, true));
  }

  const eip = sampleFields['eip155'];
  const tron = sampleFields['tron'];
  const sol = sampleFields['solana'];
  const tvm = sampleFields['tvm'];
  const sui = sampleFields['sui'];
  const near = sampleFields['near'];
  if (!eip || !tron || !sol || !tvm || !sui || !near) {
    throw new Error('Missing base sample fields');
  }

  const [eipAssetTerm, eipAmountTerm, eipExpiryTerm] = eip.terms;
  if (!eipAssetTerm || !eipAmountTerm || !eipExpiryTerm) {
    throw new Error('Missing eip155 sample terms');
  }
  const [suiAssetTerm] = sui.terms;
  if (!suiAssetTerm) {
    throw new Error('Missing sui sample asset');
  }

  validCases.push(
    buildValidCase('eip155-asset-only', { ...eip, terms: [eipAssetTerm] }),
    buildValidCase('eip155-amount-only', { ...eip, terms: [eipAmountTerm] }),
    buildValidCase('eip155-expiry-only', { ...eip, terms: [eipExpiryTerm] }),
    buildValidCase(
      'eip155-unknown-optional',
      { ...eip, terms: [...eip.terms, { tag: 0x7f, value: '00' }] },
      true,
    ),
    buildValidCase(
      'eip155-unknown-must-understand',
      { ...eip, terms: [...eip.terms, { tag: 0xff, value: '00' }] },
      false,
    ),
    buildValidCase(
      'eip155-lowest-must-understand',
      { ...eip, terms: [...eip.terms, { tag: 0x80, value: '00' }] },
      false,
    ),
    buildValidCase('eip155-chain-past-uint32', { ...eip, networkRef: '02a15c308d' }),
    buildValidCase('tron-trc10', {
      ...tron,
      terms: [{ tag: 0x01, value: '100f4a10' }, ...tron.terms.slice(1)],
    }),
    buildValidCase('sui-two-generics', {
      ...sui,
      terms: [
        {
          tag: 0x01,
          value: utf8ToHex(
            '0x0000000000000000000000000000000000000000000000000000000000000abc::pool::LP<0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI,0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC>',
          ),
        },
        ...sui.terms.slice(1),
      ],
    }),
    buildValidCase('sui-long-asset', {
      ...sui,
      terms: [
        {
          tag: 0x01,
          value: utf8ToHex(
            '0x0000000000000000000000000000000000000000000000000000000000000abc::pool::Pool<0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI,0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC,0x0000000000000000000000000000000000000000000000000000000000000def::tkn::TKN>',
          ),
        },
        ...sui.terms.slice(1),
      ],
    }),
  );

  const max512 = buildValidCase('max-512', {
    ...eip,
    terms: [...eip.terms, { tag: 0x7f, value: '00'.repeat(410) }],
  });
  assertEqual(hexToBytes(max512.payloadHex).length, 512, 'max-512 payload byte length');
  assertEqual(max512.id.length, 832, 'max-512 text length');
  assertEqual(max512.digest, EXPECTED_MAX_512_DIGEST, 'max-512 digest');
  validCases.push(max512);

  const inLaterScheme = (fields: ReferenceFields): ReferenceFields => ({
    ...fields,
    scheme: 2,
    anchor: 'c1'.repeat(33),
    destination: 'd1',
    terms: [{ tag: 0x01, value: 'e1' }],
  });
  const ofUnknownFamily = (family: number): ReferenceFields => ({
    ...inLaterScheme(eip),
    family,
    scheme: 1,
    networkRef: '00',
  });

  for (const [fam, fields] of Object.entries({ eip155: eip, tron, solana: sol, tvm, sui, near })) {
    validCases.push(
      buildValidCase(`${fam}-later-scheme`, inLaterScheme(fields)),
      buildValidCase(`${fam}-zero-anchor`, {
        ...fields,
        anchor: '00'.repeat(fields.anchor.length / 2),
      }),
    );
  }
  validCases.push(
    buildValidCase('eip155-scheme-255', { ...inLaterScheme(eip), scheme: 0xff }),
    buildValidCase('eip155-later-scheme-254-byte-anchor', {
      ...inLaterScheme(eip),
      anchor: 'c1'.repeat(254),
    }),
    buildValidCase('eip155-later-scheme-255-byte-anchor', {
      ...inLaterScheme(eip),
      anchor: 'c1'.repeat(255),
    }),
    buildValidCase('unknown-family-one-byte', ofUnknownFamily(0xfe)),
    buildValidCase('unknown-family-escaped', ofUnknownFamily(0x0100)),
    buildValidCase('eip155-32-byte-chain-id', { ...eip, networkRef: 'ff'.repeat(32) }),
    buildValidCase('tron-chain-past-uint32', { ...tron, networkRef: '02a15c308d' }),
    buildValidCase('solana-zero-genesis', { ...sol, networkRef: '00'.repeat(32) }),
    buildValidCase('near-network-hyphens', { ...near, networkRef: utf8ToHex('-private-net-') }),
  );

  // -------------------------------------------------------------------------
  // reject-payload.json (P1..P7, P11, P12)
  // -------------------------------------------------------------------------
  const eipBytes = encodePayloadBytes(eip);
  const eipBareBytes = encodePayloadBytes({ ...eip, terms: [] });

  const mutateByte = (src: Uint8Array, index: number, value: number): Uint8Array => {
    const out = src.slice();
    out[index] = value;
    return out;
  };

  // P5: long length form 0xff 0x00 0x14 (20 < 255) for anchor
  const p5LongFormShort = new Uint8Array([
    0x02,
    0x01,
    0x01,
    0x02,
    0x21,
    0x05,
    0xff,
    0x00,
    0x14,
    ...hexToBytes('a1'.repeat(20)),
    0x14,
    ...hexToBytes('11'.repeat(20)),
    ...hexToBytes(NONCE),
  ]);

  // P3: escaped family 0xff 0x00 0x42 (< 0x0100)
  const p3EscapedTooSmall = new Uint8Array([0x02, 0xff, 0x00, 0x42, ...eipBytes.slice(2)]);

  const rejectPayloadCases: RejectPayloadCase[] = [
    buildRejectFromBytes(
      'p1-513-bytes',
      encodePayloadBytes({
        ...eip,
        terms: [...eip.terms, { tag: 0x7f, value: '00'.repeat(411) }],
      }),
      'ID_TOO_LONG',
      'P1',
    ),
    buildRejectFromBytes('p2-format-0x03', mutateByte(eipBytes, 0, 0x03), 'ID_FORMAT', 'P2'),
    buildRejectFromBytes('p2-format-0x01', mutateByte(eipBytes, 0, 0x01), 'ID_FORMAT', 'P2'),
    buildRejectFromBytes('p3-family-zero', mutateByte(eipBytes, 1, 0x00), 'ID_FAMILY', 'P3'),
    buildRejectFromBytes('p3-family-escaped-low', p3EscapedTooSmall, 'ID_FAMILY', 'P3'),
    buildRejectFromBytes('p4-scheme-zero', mutateByte(eipBytes, 2, 0x00), 'ID_SCHEME', 'P4'),
    buildRejectFromBytes('p5-long-length-short', p5LongFormShort, 'ID_LENGTH', 'P5'),
    buildRejectFromBytes(
      'p6-destination-truncated',
      eipBareBytes.slice(0, 40),
      'ID_TRUNCATED',
      'P6',
    ),
    buildRejectFromBytes('p6-nonce-15-bytes', eipBareBytes.slice(0, 63), 'ID_TRUNCATED', 'P6'),
    buildRejectFromBytes(
      'p6-trailing-partial-term',
      new Uint8Array([...eipBareBytes, 0x02, 0x04, 0x05, 0xf5]),
      'ID_TRUNCATED',
      'P6',
    ),
    buildRejectFromFields(
      'p7-empty-network-ref',
      { ...eip, networkRef: '', terms: [] },
      'ID_FIELD_EMPTY',
      'P7',
    ),
    buildRejectFromFields('p7-empty-anchor', { ...eip, anchor: '', terms: [] }, 'ID_FIELD_EMPTY', 'P7'),
    buildRejectFromFields(
      'p7-empty-destination',
      { ...eip, destination: '', terms: [] },
      'ID_FIELD_EMPTY',
      'P7',
    ),
    buildRejectFromFields(
      'p11-terms-out-of-order',
      { ...eip, terms: [eipAmountTerm, eipAssetTerm] },
      'ID_TERM_ORDER',
      'P11',
    ),
    buildRejectFromFields(
      'p11-duplicate-tag',
      { ...eip, terms: [eipAmountTerm, eipAmountTerm] },
      'ID_TERM_ORDER',
      'P11',
    ),
    buildRejectFromFields(
      'p11-tag-zero',
      { ...eip, terms: [{ tag: 0x00, value: '01' }] },
      'ID_TERM_ORDER',
      'P11',
    ),
    buildRejectFromFields(
      'p12-empty-asset',
      { ...eip, terms: [{ tag: 0x01, value: '' }] },
      'ID_TERM_VALUE',
      'P12',
    ),
    buildRejectFromFields(
      'p12-empty-asset-later-scheme',
      { ...inLaterScheme(eip), terms: [{ tag: 0x01, value: '' }] },
      'ID_TERM_VALUE',
      'P12',
    ),
    buildRejectFromFields(
      'p12-empty-asset-unknown-family',
      { ...ofUnknownFamily(0xfe), terms: [{ tag: 0x01, value: '' }] },
      'ID_TERM_VALUE',
      'P12',
    ),
    buildRejectFromFields(
      'p12-leading-zero-amount',
      { ...eip, terms: [{ tag: 0x02, value: '0005f5e100' }] },
      'ID_TERM_VALUE',
      'P12',
    ),
    buildRejectFromFields(
      'p12-zero-amount',
      { ...eip, terms: [{ tag: 0x02, value: '00' }] },
      'ID_TERM_VALUE',
      'P12',
    ),
    buildRejectFromFields(
      'p12-9-byte-quote-expiry',
      { ...eip, terms: [{ tag: 0x03, value: '010000000000000000' }] },
      'ID_TERM_VALUE',
      'P12',
    ),
  ];

  // -------------------------------------------------------------------------
  // reject-family.json (every F-<family>-1..4)
  // -------------------------------------------------------------------------
  const rejectFamilyCases: RejectPayloadCase[] = [
    // eip155
    buildRejectFromFields(
      'f-eip155-1-33-byte-chain-id',
      { ...eip, networkRef: `01${'00'.repeat(32)}` },
      'ID_NETWORK',
      'F-eip155-1',
    ),
    buildRejectFromFields(
      'f-eip155-2-anchor-19-bytes',
      { ...eip, anchor: 'a1'.repeat(19) },
      'ID_ANCHOR',
      'F-eip155-2',
    ),
    buildRejectFromFields(
      'f-eip155-3-zero-destination',
      { ...eip, destination: '00'.repeat(20) },
      'ID_DESTINATION',
      'F-eip155-3',
    ),
    buildRejectFromFields(
      'f-eip155-4-zero-asset',
      { ...eip, terms: [{ tag: 0x01, value: '00'.repeat(20) }] },
      'ID_TERM_VALUE',
      'F-eip155-4',
    ),
    // tron
    buildRejectFromFields(
      'f-tron-1-leading-zero-chain-id',
      { ...tron, networkRef: '002b6653dc' },
      'ID_NETWORK',
      'F-tron-1',
    ),
    buildRejectFromFields(
      'f-tron-2-anchor-21-bytes',
      { ...tron, anchor: `41${'a2'.repeat(20)}` },
      'ID_ANCHOR',
      'F-tron-2',
    ),
    buildRejectFromFields(
      'f-tron-3-zero-destination',
      { ...tron, destination: '00'.repeat(20) },
      'ID_DESTINATION',
      'F-tron-3',
    ),
    buildRejectFromFields(
      'f-tron-4-zero-trc20-asset',
      { ...tron, terms: [{ tag: 0x01, value: '00'.repeat(20) }] },
      'ID_TERM_VALUE',
      'F-tron-4',
    ),
    buildRejectFromFields(
      'f-tron-4-trc10-9-byte-id',
      { ...tron, terms: [{ tag: 0x01, value: `1001${'00'.repeat(8)}` }] },
      'ID_TERM_VALUE',
      'F-tron-4',
    ),
    buildRejectFromFields(
      'f-tron-4-trc10-without-marker',
      { ...tron, terms: [{ tag: 0x01, value: '110f4a10' }] },
      'ID_TERM_VALUE',
      'F-tron-4',
    ),
    // solana
    buildRejectFromFields(
      'f-solana-1-genesis-31-bytes',
      { ...sol, networkRef: sol.networkRef.slice(0, 62) },
      'ID_NETWORK',
      'F-solana-1',
    ),
    buildRejectFromFields(
      'f-solana-2-anchor-31-bytes',
      { ...sol, anchor: 'a3'.repeat(31) },
      'ID_ANCHOR',
      'F-solana-2',
    ),
    buildRejectFromFields(
      'f-solana-3-destination-31-bytes',
      { ...sol, destination: '33'.repeat(31) },
      'ID_DESTINATION',
      'F-solana-3',
    ),
    buildRejectFromFields(
      'f-solana-3-zero-destination',
      { ...sol, destination: '00'.repeat(32) },
      'ID_DESTINATION',
      'F-solana-3',
    ),
    buildRejectFromFields(
      'f-solana-4-token-program-0x02',
      {
        ...sol,
        terms: [
          {
            tag: 0x01,
            value: '02c6fa7af3bedbad3a3d65f36aabc97431b1bbe4c2d2f6e0e47ca60203452f5d61',
          },
        ],
      },
      'ID_TERM_VALUE',
      'F-solana-4',
    ),
    buildRejectFromFields(
      'f-solana-4-zero-mint',
      {
        ...sol,
        terms: [
          {
            tag: 0x01,
            value: `00${'00'.repeat(32)}`,
          },
        ],
      },
      'ID_TERM_VALUE',
      'F-solana-4',
    ),
    // tvm
    buildRejectFromFields(
      'f-tvm-1-network-3-bytes',
      { ...tvm, networkRef: 'ffff11' },
      'ID_NETWORK',
      'F-tvm-1',
    ),
    buildRejectFromFields(
      'f-tvm-2-anchor-31-bytes',
      { ...tvm, anchor: 'a4'.repeat(31) },
      'ID_ANCHOR',
      'F-tvm-2',
    ),
    buildRejectFromFields(
      'f-tvm-3-destination-33-bytes',
      { ...tvm, destination: '44'.repeat(33) },
      'ID_DESTINATION',
      'F-tvm-3',
    ),
    buildRejectFromFields(
      'f-tvm-3-zero-destination',
      { ...tvm, destination: '00'.repeat(32) },
      'ID_DESTINATION',
      'F-tvm-3',
    ),
    buildRejectFromFields(
      'f-tvm-4-asset-31-bytes',
      { ...tvm, terms: [{ tag: 0x01, value: 'b1'.repeat(31) }] },
      'ID_TERM_VALUE',
      'F-tvm-4',
    ),
    buildRejectFromFields(
      'f-tvm-4-zero-asset',
      { ...tvm, terms: [{ tag: 0x01, value: '00'.repeat(32) }] },
      'ID_TERM_VALUE',
      'F-tvm-4',
    ),
    // sui
    buildRejectFromFields(
      'f-sui-1-network-3-bytes',
      { ...sui, networkRef: '35834a' },
      'ID_NETWORK',
      'F-sui-1',
    ),
    buildRejectFromFields(
      'f-sui-2-anchor-31-bytes',
      { ...sui, anchor: 'a5'.repeat(31) },
      'ID_ANCHOR',
      'F-sui-2',
    ),
    buildRejectFromFields(
      'f-sui-3-destination-31-bytes',
      { ...sui, destination: '55'.repeat(31) },
      'ID_DESTINATION',
      'F-sui-3',
    ),
    buildRejectFromFields(
      'f-sui-3-zero-destination',
      { ...sui, destination: '00'.repeat(32) },
      'ID_DESTINATION',
      'F-sui-3',
    ),
    buildRejectFromFields(
      'f-sui-4-space-after-comma',
      {
        ...sui,
        terms: [
          {
            tag: 0x01,
            value: utf8ToHex(
              '0x0000000000000000000000000000000000000000000000000000000000000abc::pool::LP<0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI, 0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC>',
            ),
          },
        ],
      },
      'ID_TERM_VALUE',
      'F-sui-4',
    ),
    buildRejectFromFields(
      'f-sui-4-native-sui-asset',
      {
        ...sui,
        terms: [
          {
            tag: 0x01,
            value: utf8ToHex(
              '0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI',
            ),
          },
        ],
      },
      'ID_TERM_VALUE',
      'F-sui-4',
    ),
    buildRejectFromFields(
      'f-sui-4-text-after-the-type',
      { ...sui, terms: [{ tag: 0x01, value: `${suiAssetTerm.value}${utf8ToHex('>')}` }] },
      'ID_TERM_VALUE',
      'F-sui-4',
    ),
    buildRejectFromFields(
      'f-sui-4-byte-order-mark',
      { ...sui, terms: [{ tag: 0x01, value: `${BYTE_ORDER_MARK}${suiAssetTerm.value}` }] },
      'ID_TERM_VALUE',
      'F-sui-4',
    ),
    // near
    buildRejectFromFields(
      'f-near-1-byte-order-mark',
      { ...near, networkRef: `${BYTE_ORDER_MARK}${near.networkRef}` },
      'ID_NETWORK',
      'F-near-1',
    ),
    buildRejectFromFields(
      'f-near-1-uppercase-network',
      { ...near, networkRef: utf8ToHex('Mainnet') },
      'ID_NETWORK',
      'F-near-1',
    ),
    buildRejectFromFields(
      'f-near-2-anchor-31-bytes',
      { ...near, anchor: 'a8'.repeat(31) },
      'ID_ANCHOR',
      'F-near-2',
    ),
    buildRejectFromFields(
      'f-near-3-uppercase-account',
      { ...near, destination: utf8ToHex('Alice.near') },
      'ID_DESTINATION',
      'F-near-3',
    ),
    buildRejectFromFields(
      'f-near-3-leading-hyphen',
      { ...near, destination: utf8ToHex('-alice.near') },
      'ID_DESTINATION',
      'F-near-3',
    ),
    buildRejectFromFields(
      'f-near-3-double-dot',
      { ...near, destination: utf8ToHex('alice..near') },
      'ID_DESTINATION',
      'F-near-3',
    ),
    buildRejectFromFields(
      'f-near-3-1-character',
      { ...near, destination: utf8ToHex('a') },
      'ID_DESTINATION',
      'F-near-3',
    ),
    buildRejectFromFields(
      'f-near-3-65-characters',
      { ...near, destination: utf8ToHex('a'.repeat(65)) },
      'ID_DESTINATION',
      'F-near-3',
    ),
    buildRejectFromFields(
      'f-near-4-invalid-asset-account',
      { ...near, terms: [{ tag: 0x01, value: utf8ToHex('alice-_near') }] },
      'ID_TERM_VALUE',
      'F-near-4',
    ),
    buildRejectFromFields(
      'f-near-1-underscore',
      { ...near, networkRef: utf8ToHex('private_net') },
      'ID_NETWORK',
      'F-near-1',
    ),
    buildRejectFromFields(
      'f-near-1-33-characters',
      { ...near, networkRef: utf8ToHex('n'.repeat(33)) },
      'ID_NETWORK',
      'F-near-1',
    ),
    ...(
      [
        ['eip155', eip, '0001'],
        ['tron', tron, '002b6653dc'],
        ['solana', sol, sol.networkRef.slice(2)],
        ['tvm', tvm, 'ffff11'],
        ['sui', sui, '35834a'],
        ['near', near, utf8ToHex('Mainnet')],
      ] as const
    ).map(([fam, fields, networkRef]) =>
      buildRejectFromFields(
        `f-${fam}-1-later-scheme`,
        { ...inLaterScheme(fields), networkRef },
        'ID_NETWORK',
        `F-${fam}-1`,
      ),
    ),
  ];

  // -------------------------------------------------------------------------
  // reject-text.json (T1..T7)
  // -------------------------------------------------------------------------
  const eipSampleId = EXPECTED_SAMPLES['eip155']?.id ?? '';
  const t6LegacyId = encodeLegacyBech32Id(eipBytes);
  assertEqual(t6LegacyId, EXPECTED_T6_ID, 't6 legacy bech32 id');

  // T7: flip the single trailing padding bit of the 98-byte eip155 sample and re-encode valid bech32m checksum
  const eipWords = bech32m.toWords(eipBytes);
  const badPadWords = [...eipWords];
  const lastWordIdx = badPadWords.length - 1;
  badPadWords[lastWordIdx] = (badPadWords[lastWordIdx] ?? 0) ^ 1;
  const t7BadPaddingId = bech32m.encode(HRP, badPadWords, MAX_TEXT_LENGTH);

  const rejectTextCases: RejectTextCase[] = [
    {
      name: 't1-length-833',
      id: `${max512.id}q`,
      expect: { code: 'ID_TEXT_LENGTH', rule: 'T1' },
    },
    {
      name: 't1-length-51',
      id: `zkpay1${'q'.repeat(45)}`,
      expect: { code: 'ID_TEXT_LENGTH', rule: 'T1' },
    },
    {
      name: 't2-mixed-case',
      id: `Zkpay1${eipSampleId.slice(6)}`,
      expect: { code: 'ID_TEXT_CASE', rule: 'T2' },
    },
    {
      name: 't3-wrong-hrp',
      id: `other1${eipSampleId.slice(6)}`,
      expect: { code: 'ID_TEXT_HRP', rule: 'T3' },
    },
    {
      name: 't3-kelvin-sign-hrp',
      id: `z\u212Apay1${eipSampleId.slice(6)}`,
      expect: { code: 'ID_TEXT_HRP', rule: 'T3' },
    },
    {
      name: 't4-invalid-charset-b',
      id: `${eipSampleId.slice(0, 10)}b${eipSampleId.slice(11)}`,
      expect: { code: 'ID_TEXT_CHARSET', rule: 'T4' },
    },
    {
      name: 't4-kelvin-sign-data',
      id: (() => {
        const idx = eipSampleId.indexOf('k', 6);
        if (idx < 6) throw new Error('Expected lowercase k in eip155 sample data part');
        return `${eipSampleId.slice(0, idx)}\u212A${eipSampleId.slice(idx + 1)}`;
      })(),
      expect: { code: 'ID_TEXT_CHARSET', rule: 'T4' },
    },
    {
      name: 't5-bad-checksum',
      id: `${eipSampleId.slice(0, -1)}${eipSampleId.endsWith('q') ? 'p' : 'q'}`,
      expect: { code: 'ID_TEXT_CHECKSUM', rule: 'T5' },
    },
    {
      name: 't6-bech32-constant',
      id: t6LegacyId,
      expect: { code: 'ID_TEXT_BECH32', rule: 'T6' },
    },
    {
      name: 't7-nonzero-padding',
      id: t7BadPaddingId,
      expect: { code: 'ID_TEXT_PADDING', rule: 'T7' },
    },
  ];

  // -------------------------------------------------------------------------
  // mistype.json (exhaustive single-char substitution sweep with bech32 2.0.0)
  // -------------------------------------------------------------------------
  const mistypeCases: MistypeCase[] = [];
  let totalSubstitutions = 0;

  for (const fam of familyOrder) {
    const exp = EXPECTED_SAMPLES[fam];
    if (exp === undefined) throw new Error(`Missing expected sample for ${fam}`);
    const id = exp.id;
    const prefixLen = `${HRP}1`.length;
    let count = 0;
    for (let i = prefixLen; i < id.length; i += 1) {
      const orig = id[i];
      for (const ch of BECH32_CHARSET) {
        if (ch === orig) continue;
        const mutated = `${id.slice(0, i)}${ch}${id.slice(i + 1)}`;
        if (tryDecodeBech32m(mutated) !== null) {
          throw new Error(`Mistype unexpectedly verified as bech32m: ${mutated}`);
        }
        if (tryDecodeLegacyBech32(mutated) !== null) {
          throw new Error(`Mistype unexpectedly verified as legacy bech32: ${mutated}`);
        }
        count += 1;
      }
    }
    assertEqual(count, exp.mistypes, `${fam} mistype count`);
    totalSubstitutions += count;
    mistypeCases.push({
      name: `mistype-${fam}`,
      id,
      substitutions: count,
      expect: { code: 'ID_TEXT_CHECKSUM', rule: 'T5' },
    });
  }
  assertEqual(totalSubstitutions, 42_501, 'total mistype substitutions');

  // -------------------------------------------------------------------------
  // Digest helpers: payment-ref.json and marked-group.json
  // -------------------------------------------------------------------------
  const paymentRefCases = [
    ...familyOrder.map((fam) => {
      const exp = EXPECTED_SAMPLES[fam];
      if (exp === undefined) throw new Error(`Missing expected sample for ${fam}`);
      const derived = paymentRefFromDigestHex(exp.digest);
      assertEqual(derived, exp.paymentRef, `payment-ref ${fam}`);
      return { name: `ref-${fam}`, digest: exp.digest, paymentRef: derived };
    }),
    { name: 'parse-lowercase', input: '7w301-z651k', paymentRef: '7W301-Z651K' },
    { name: 'parse-no-hyphen', input: '7W301Z651K', paymentRef: '7W301-Z651K' },
    { name: 'parse-crockford-aliases', input: '7W3O1 Z65lK', paymentRef: '7W301-Z651K' },
  ];

  const evmMg = markedGroup('0x9F3a6c1e5B7D2048aA61c3f09E4D7B12AA61C3F0');
  const tronMg = markedGroup('TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t');
  const nearMg = markedGroup('merchant.near');
  assertEqual(evmMg.index, 3, 'markedGroup evm index');
  assertEqual(tronMg.index, 2, 'markedGroup tron index');
  assertEqual(nearMg.index, -1, 'markedGroup near named index');

  const markedGroupCases = [
    {
      name: 'marked-eip155',
      address: '0x9F3a6c1e5B7D2048aA61c3f09E4D7B12AA61C3F0',
      groups: evmMg.groups,
      index: evmMg.index,
    },
    {
      name: 'marked-tron',
      address: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
      groups: tronMg.groups,
      index: tronMg.index,
    },
    {
      name: 'marked-near-named',
      address: 'merchant.near',
      groups: nearMg.groups,
      index: nearMg.index,
    },
  ];

  return {
    'valid.json': { fileVersion: 1, cases: validCases },
    'reject-payload.json': { fileVersion: 1, cases: rejectPayloadCases },
    'reject-family.json': { fileVersion: 1, cases: rejectFamilyCases },
    'reject-text.json': { fileVersion: 1, cases: rejectTextCases },
    'mistype.json': { fileVersion: 1, cases: mistypeCases },
    'payment-ref.json': { fileVersion: 1, cases: paymentRefCases },
    'marked-group.json': { fileVersion: 1, cases: markedGroupCases },
  };
}

function main(): void {
  const outDir = path.resolve(import.meta.dirname, '..', '..', 'vectors', 'format');
  const files = generateAll();
  const names = Object.keys(files).sort();
  const sumLines: string[] = [];

  for (const name of names) {
    const content = `${JSON.stringify(files[name], null, 2)}\n`;
    const filePath = path.join(outDir, name);
    fs.writeFileSync(filePath, content, 'utf8');
    const hash = crypto.createHash('sha256').update(content, 'utf8').digest('hex');
    sumLines.push(`${hash}  ${name}`);
  }

  fs.writeFileSync(path.join(outDir, 'SHA256SUMS'), `${sumLines.join('\n')}\n`, 'utf8');
  console.log(
    `OK: generated ${String(names.length)} format vector files + SHA256SUMS in ${outDir} (42,501 mistypes verified)`,
  );
}

main();

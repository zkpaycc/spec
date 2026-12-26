import { bytesToHex, computeCreate2Address, hexToBytes, strip0x } from './deposit-vectors/derive.ts';
import type { SchemeRecord } from './validate-schemes.ts';

export interface Eip155Record extends SchemeRecord {
  readonly anchor: {
    readonly value: string | null;
    readonly nick_proxy_salt: string | null;
    readonly factory_initcode_hash: string | null;
    readonly implementation_initcode_hash: string | null;
  };
  readonly nick_proxy: { readonly address: string };
  readonly fee_gas: number | null;
  readonly fee_overhead: number | null;
}

interface Mismatch {
  readonly pointer: string;
  readonly message: string;
}

/** The factory deploys its implementation without a salt. */
const NO_SALT = '00'.repeat(32);

export function isEip155Record(record: SchemeRecord): record is Eip155Record {
  return record.scheme.startsWith('eip155/');
}

function create2Address(deployer: string, salt: string, initcodeHash: string): string {
  const toBytes = (hex: string): Uint8Array => hexToBytes(strip0x(hex));
  const address = computeCreate2Address(toBytes(deployer), toBytes(salt), toBytes(initcodeHash));
  return `0x${bytesToHex(address)}`;
}

export function implementationAddress({ anchor }: Eip155Record): string {
  const { value: factory, implementation_initcode_hash: initcodeHash } = anchor;
  if (factory === null || initcodeHash === null) {
    throw new Error('the scheme record has no factory or no implementation yet');
  }
  return create2Address(factory, NO_SALT, initcodeHash);
}

/** Finds an anchor that the recorded creation code does not give, so that a record never mixes two contracts. */
export function checkEip155Anchor({ anchor, nick_proxy: proxy, deployments }: Eip155Record): Mismatch[] {
  const { value, nick_proxy_salt: salt, factory_initcode_hash: initcodeHash } = anchor;
  const mismatches: Mismatch[] = [];
  if (value !== null && salt !== null && initcodeHash !== null) {
    const factory = create2Address(proxy.address, salt, initcodeHash);
    if (value.toLowerCase() !== factory) {
      const message = `factory_initcode_hash gives the factory ${factory}, not ${value}`;
      mismatches.push({ pointer: '/anchor/value', message });
    }
  }
  for (const [i, deployment] of deployments.entries()) {
    if (deployment.anchor === value) continue;
    const message = `${deployment.anchor} is not the factory in anchor.value, ${String(value)}`;
    mismatches.push({ pointer: `/deployments/${String(i)}/anchor`, message });
  }
  return mismatches;
}

/** Compares a record with the `build.json` of the release that it names. */
export function checkEip155Build(record: Eip155Record, buildJson: string): Mismatch[] {
  const build = JSON.parse(buildJson) as Readonly<Record<string, unknown>>;
  const { anchor, treasury, fee_gas: feeGas, fee_overhead: feeOverhead } = record;
  const recorded: readonly (readonly [field: string, pointer: string, value: unknown])[] = [
    ['factory', '/anchor/value', anchor.value],
    ['saltFactory', '/anchor/nick_proxy_salt', anchor.nick_proxy_salt],
    ['factoryInitcodeHash', '/anchor/factory_initcode_hash', anchor.factory_initcode_hash],
    [
      'implementationInitcodeHash',
      '/anchor/implementation_initcode_hash',
      anchor.implementation_initcode_hash,
    ],
    ['treasury', '/treasury', treasury],
    ['feeGas', '/fee_gas', feeGas],
    ['feeOverhead', '/fee_overhead', feeOverhead],
  ];
  return recorded
    .filter(([field, , value]) => build[field] !== value)
    .map(([field, pointer, value]) => ({
      pointer,
      message: `${JSON.stringify(value)} is not the ${field} of the released build.json, ${JSON.stringify(build[field])}`,
    }));
}

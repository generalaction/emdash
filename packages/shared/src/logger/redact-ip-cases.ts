/**
 * Generated address inputs for the differential redaction test: every address form in every
 * context, upper and lower case, raw and JSON-serialized once and twice. Shared with the one-off
 * check that the reference below reproduces main's redaction exactly.
 */

export const ADDRESS_FORMS: Array<[string, string]> = [
  ['full', '2001:0db8:85a3:0000:0000:8a2e:0370:7334'],
  ['full, two-digit groups', '1:22:33:44:55:66:77:88'],
  ['compressed', '2001:db8::1'],
  ['loopback', '::1'],
  ['trailing compression', 'fe80::'],
  ['leading compression', '::abcd'],
  ['middle compression', '2001:db8:0:0:1::1'],
  ['IPv4-mapped', '::ffff:192.0.2.1'],
  ['IPv4-embedded', '64:ff9b::192.0.2.1'],
  ['full with an IPv4 tail', '0:0:0:0:0:ffff:192.0.2.1'],
  ['zone', 'fe80::1%eth0'],
  ['URI-encoded zone', 'fe80::1%25eth0'],
  ['IPv4', '192.0.2.1'],
  ['IPv4, two-digit parts', '10.20.30.40'],
];

export const ADDRESS_CONTEXTS: Array<[string, string, string]> = [
  ['bare', '', ''],
  ['in a sentence', 'addr ', ' end'],
  ['bracketed', '[', ']'],
  ['bracketed with a port', '[', ']:22'],
  ['with a port', '', ':22'],
  ['in a Node connect error', 'connect ECONNREFUSED ', ':22'],
  ['after key:', 'host:', ''],
  ['after key=', 'host=', ''],
  ['in double quotes', '"', '"'],
  ['in single quotes', "'", "'"],
  ['after a line break', 'failed:\n', ''],
  ['after a tab', 'failed:\t', ''],
  ['after a carriage return', 'failed\r', ''],
  ['before a comma', '', ','],
  ['in parentheses', '(', ')'],
  ['before a semicolon', '', ';'],
  ['ending a sentence', 'from ', '.'],
  ['with a prefix length', '', '/64'],
  ['as a JSON value', '{"ip":"', '"}'],
];

export const SERIALIZATIONS: Array<[string, (text: string) => string]> = [
  ['raw', (text) => text],
  ['JSON once', (text) => JSON.stringify(text)],
  ['JSON twice', (text) => JSON.stringify(JSON.stringify(text))],
];

export type AddressCase = {
  label: string;
  address: string;
  input: string;
  /** The serialized context alone, to tell address fragments from context text. */
  context: string;
};

export function addressCases(): AddressCase[] {
  const cases: AddressCase[] = [];
  for (const [form, lower] of ADDRESS_FORMS) {
    // Upper case changes the hex digits only; a zone name is not an address digit.
    const zone = lower.indexOf('%');
    const upper =
      zone < 0 ? lower.toUpperCase() : lower.slice(0, zone).toUpperCase() + lower.slice(zone);
    for (const address of lower === upper ? [lower] : [lower, upper]) {
      for (const [where, before, after] of ADDRESS_CONTEXTS) {
        for (const [how, serialize] of SERIALIZATIONS) {
          cases.push({
            label: `${form} ${address === lower ? 'lower' : 'upper'} ${where}, ${how}`,
            address,
            input: serialize(`${before}${address}${after}`),
            context: serialize(`${before}\u0000${after}`),
          });
        }
      }
    }
  }
  return cases;
}

/** Every substring of `address` at least `min` characters long. */
export function fragments(address: string, min: number): string[] {
  const found = new Set<string>();
  for (let start = 0; start < address.length; start++) {
    for (let end = start + min; end <= address.length; end++) found.add(address.slice(start, end));
  }
  return [...found];
}

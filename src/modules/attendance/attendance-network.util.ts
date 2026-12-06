import { BlockList, isIP } from 'net';

/**
 * Branch networks for attendance: the public IP addresses (or CIDR ranges) of a
 * branch's internet line / Wi-Fi. A faked GPS location does not change the
 * phone's network address, so a check-in can be tied to "on the branch network".
 */

/** «::ffff:1.2.3.4» (IPv4 seen through an IPv6 socket) → «1.2.3.4»; trims zone ids. */
export function normalizeIp(ip: string | null | undefined): string | null {
  if (!ip) return null;
  let v = ip.trim();
  if (v.toLowerCase().startsWith('::ffff:') && isIP(v.slice(7)) === 4) v = v.slice(7);
  v = v.split('%')[0];
  return isIP(v) ? v : null;
}

/** One entry: an IP («41.33.10.5», «2c0f:fc88::1») or a CIDR range («41.33.10.0/24», «2c0f:fc88:1::/48»). */
export function parseNetwork(entry: string): { address: string; prefix: number | null; family: 'ipv4' | 'ipv6' } | null {
  const [addr, bits, extra] = entry.trim().split('/');
  if (extra !== undefined) return null;
  const v = normalizeIp(addr);
  if (!v) return null;
  const family = isIP(v) === 4 ? 'ipv4' : 'ipv6';
  if (bits === undefined) return { address: v, prefix: null, family };
  if (!/^\d{1,3}$/.test(bits)) return null;
  const prefix = Number(bits);
  if (prefix < 8 || prefix > (family === 'ipv4' ? 32 : 128)) return null;
  return { address: v, prefix, family };
}

/** Clean + validate a list typed by HR; throws the first invalid entry. */
export function cleanNetworks(list: string[] | null | undefined): string[] {
  const out: string[] = [];
  for (const raw of list ?? []) {
    const s = raw.trim();
    if (!s) continue;
    const n = parseNetwork(s);
    if (!n) throw new Error(s);
    const v = n.prefix === null ? n.address : `${n.address}/${n.prefix}`;
    if (!out.includes(v)) out.push(v);
  }
  return out;
}

/** Is `ip` inside one of the branch networks? */
export function ipInNetworks(ip: string | null | undefined, networks: string[] | null | undefined): boolean {
  const v = normalizeIp(ip);
  if (!v || !networks?.length) return false;
  const list = new BlockList();
  for (const e of networks) {
    const n = parseNetwork(e);
    if (!n) continue;
    if (n.prefix === null) list.addAddress(n.address, n.family);
    else list.addSubnet(n.address, n.prefix, n.family);
  }
  return list.check(v, isIP(v) === 4 ? 'ipv4' : 'ipv6');
}

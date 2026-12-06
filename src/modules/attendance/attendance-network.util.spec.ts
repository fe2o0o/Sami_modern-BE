import { cleanNetworks, ipInNetworks, normalizeIp } from './attendance-network.util';

describe('attendance network', () => {
  it('normalises IPv4-mapped IPv6 and rejects junk', () => {
    expect(normalizeIp('::ffff:41.33.10.5')).toBe('41.33.10.5');
    expect(normalizeIp(' 41.33.10.5 ')).toBe('41.33.10.5');
    expect(normalizeIp('not-an-ip')).toBeNull();
    expect(normalizeIp(undefined)).toBeNull();
  });

  it('matches exact IPs and CIDR ranges (v4 + v6)', () => {
    const nets = ['41.33.10.5', '197.50.0.0/16', '2c0f:fc88:1::/48'];
    expect(ipInNetworks('41.33.10.5', nets)).toBe(true);
    expect(ipInNetworks('::ffff:41.33.10.5', nets)).toBe(true);
    expect(ipInNetworks('41.33.10.6', nets)).toBe(false);
    expect(ipInNetworks('197.50.200.1', nets)).toBe(true);
    expect(ipInNetworks('197.51.0.1', nets)).toBe(false);
    expect(ipInNetworks('2c0f:fc88:1:abcd::9', nets)).toBe(true);
    expect(ipInNetworks('2c0f:fc88:2::9', nets)).toBe(false);
    expect(ipInNetworks('41.33.10.5', [])).toBe(false);
    expect(ipInNetworks(null, nets)).toBe(false);
  });

  it('cleans HR input and refuses invalid entries', () => {
    expect(cleanNetworks([' 41.33.10.5 ', '', '41.33.10.5', '10.0.0.0/8'])).toEqual(['41.33.10.5', '10.0.0.0/8']);
    expect(() => cleanNetworks(['41.33.10.300'])).toThrow('41.33.10.300');
    expect(() => cleanNetworks(['10.0.0.0/4'])).toThrow();
    expect(() => cleanNetworks(['10.0.0.0/24/1'])).toThrow();
  });
});

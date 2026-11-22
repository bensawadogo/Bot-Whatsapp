/**
 * Tests — garde d'URL sortante (anti-SSRF de premier niveau).
 * Les URL d'images sont téléchargées par Evolution API / Meta, pas par AfriBot.
 */
import { isSafePublicHttpsUrl } from '../src/shared/url.guard';

describe('isSafePublicHttpsUrl — URL acceptées', () => {
  it.each([
    'https://img.example.com/riz.jpg',
    'https://cdn.example.com:443/a/b.png?x=1',
    'https://res.cloudinary.com/demo/image/upload/v1/sample.jpg',
    'https://8.8.8.8/image.jpg',
  ])('%s', url => {
    expect(isSafePublicHttpsUrl(url)).toBe(true);
  });
});

describe('isSafePublicHttpsUrl — URL refusées', () => {
  it.each([
    ['http (non chiffré)', 'http://img.example.com/riz.jpg'],
    ['schéma file', 'file:///etc/passwd'],
    ['schéma ftp', 'ftp://img.example.com/riz.jpg'],
    ['javascript', 'javascript:alert(1)'],
    ['chaîne vide', ''],
    ['pas une URL', 'pas une url'],
    ['localhost', 'https://localhost/x.jpg'],
    ['localhost majuscules', 'https://LOCALHOST/x.jpg'],
    ['loopback IPv4', 'https://127.0.0.1/x.jpg'],
    ['loopback 127.x', 'https://127.1.2.3/x.jpg'],
    ['IP privée 10/8', 'https://10.0.0.5/x.jpg'],
    ['IP privée 172.16/12', 'https://172.20.0.2/x.jpg'],
    ['IP privée 192.168/16', 'https://192.168.1.10/x.jpg'],
    ['métadonnées cloud (link-local)', 'https://169.254.169.254/latest/meta-data/'],
    ['CGNAT', 'https://100.64.0.1/x.jpg'],
    ['0.0.0.0', 'https://0.0.0.0/x.jpg'],
    ['loopback IPv6', 'https://[::1]/x.jpg'],
    ['IPv6 ULA', 'https://[fd12:3456::1]/x.jpg'],
    ['IPv6 link-local', 'https://[fe80::1]/x.jpg'],
    ['IPv4 mappé en IPv6', 'https://[::ffff:127.0.0.1]/x.jpg'],
    ['métadonnées cloud mappées en IPv6 (hex)', 'https://[::ffff:a9fe:a9fe]/x.jpg'],
    ['IPv4 compatible IPv6', 'https://[::7f00:1]/x.jpg'],
    ['NAT64 vers loopback', 'https://[64:ff9b::7f00:1]/x.jpg'],
    ['hôte Docker sans point', 'https://afribot_evolution/x.jpg'],
    ['hôte interne .internal', 'https://db.internal/x.jpg'],
    ['hôte .local', 'https://printer.local/x.jpg'],
    ['identifiants intégrés', 'https://user:pass@img.example.com/x.jpg'],
    ['port non standard', 'https://img.example.com:8080/x.jpg'],
  ])('%s', (_label, url) => {
    expect(isSafePublicHttpsUrl(url)).toBe(false);
  });
});
